import { join } from 'node:path';
import { noFaults, systemClock } from '../clock.js';
import type { Boundary, Clock } from '../clock.js';
import { estimate } from '../capacity/envelope.js';
import { calibration } from '../evidence/report.js';
import { FixtureFleet, stopFleet } from '../fixture/setup.js';
import { reportFleet } from '../fixture/inspection.js';
import { rotateDomain } from '../fixture/rotation.js';
import { compareCounters } from '../evidence/counter-audit.js';
import { absent, canonical, conflict, ensure, message, Serial } from '../inputs.js';
import { SendBudget } from '../load/budget.js';
import type { LoadPlan } from '../load/model.js';
import { latestEvidence, runView, stageOf } from '../store/projection.js';
import type { Drill, Run } from '../store/projection.js';
import { Repository } from '../store/repository.js';
import type { Topology } from '../topology/graph.js';
import type { EstimateInput, GraphRevision } from '../topology/model.js';
import type { DrillPlan } from './model.js';
import { preflight, RunSequence } from './sequence.js';

interface Flight {
  run: string;
  fixture: string;
  done: Promise<void>;
  abort: AbortController;
}

export interface ControllerOptions {
  clock?: Clock;
  boundary?: Boundary;
  sendConcurrency?: number;
}

export class Controller {
  readonly records: Repository;
  /** One flight per fixture key: a fixture runs at most one measurement or drill. */
  private readonly flights = new Map<string, Flight>();
  private readonly meta = new Serial();
  private closing = false;
  private readonly failures = new Map<string, string>();
  private readonly budget: SendBudget;

  constructor(
    readonly root: string,
    readonly fixtures: string,
    repository: Repository,
    readonly clock: Clock,
    private readonly boundary: Boundary,
    sendConcurrency = 32,
  ) {
    this.records = repository;
    this.budget = new SendBudget(sendConcurrency);
  }

  static async open(
    root: string,
    fixtures: string,
    options: ControllerOptions = {},
  ): Promise<Controller> {
    const clock = options.clock ?? systemClock;
    const boundary = options.boundary ?? noFaults;
    return new Controller(root, fixtures, await Repository.open(root, clock, boundary), clock, boundary,
      options.sendConcurrency);
  }

  graph(id: string, revision?: number): Topology {
    return this.records.projection.graphs.get(id, revision);
  }

  status() {
    return {
      format: 1,
      writer: !this.closing,
      prefix: this.records.status(),
      active: Array.from(this.flights.values(), flight => flight.run),
      fixtures: Array.from(this.flights.values(), flight => ({ run: flight.run, fixture: flight.fixture })),
      sendConcurrency: { limit: this.budget.limit, inUse: this.budget.inUse, peak: this.budget.peak },
      pending: this.records.projection.active().map(row => row.id),
    };
  }

  run(id: string) {
    const row = this.records.projection.selected(id);
    return { ...runView(row), failure: this.failures.get(id) ?? null };
  }

  publishGraph(graph: GraphRevision) {
    return this.write(async () => {
      const { topology, existing } = this.records.projection.graphs.prepare(graph);
      if (!existing) {
        await this.records.append({ kind: 'graph.published', graph });
      }
      return { graph: topology.graph, hash: topology.hash };
    });
  }

  async inspectFixture(id: string, revision?: number) {
    const topology = this.graph(id, revision);
    try {
      const fleet = await FixtureFleet.open(this.fixturePath(topology), topology);
      return reportFleet(topology, await fleet.inspect(), true);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return reportFleet(topology, [], false);
      }
      throw error;
    }
  }

  async workerCounters(id: string, stage: string) {
    const run = this.records.projection.selected(id);
    const record = stageOf(run, stage);
    const topology = this.records.projection.topology(run);
    const fleet = await this.fleet(topology);
    await fleet.verifyRegistry();
    for (const evidence of record.envelope.instanceEvidence) {
      ensure(fleet.peers.peer(evidence.instance)?.generation === evidence.generation,
        'stage belongs to a different fixture generation');
    }
    const counters = await fleet.counters(id, stage);
    return { ...counters, audit: compareCounters(record.evidence, counters.rows) };
  }

  provision(id: string, revision: number) {
    return this.write(async () => {
      const topology = this.graph(id, revision);
      this.idle(topology);
      const fixture = await FixtureFleet.start(this.fixturePath(topology), topology);
      return { graphHash: fixture.topologyHash, workers: await fixture.states() };
    });
  }

  rotateFixture(id: string, revision: number, domain: string) {
    return this.write(async () => {
      const topology = this.graph(id, revision);
      this.idle(topology);
      return rotateDomain(this.fixturePath(topology), topology, domain);
    });
  }

  stopFixture(id: string, revision: number) {
    return this.write(async () => {
      const topology = this.graph(id, revision);
      this.idle(topology);
      await stopFleet(this.fixturePath(topology));
      return { stopped: true };
    });
  }

  async estimate(input: EstimateInput, observed?: {run: string; stage: string}) {
    const topology = this.graph(input.graph, input.revision);
    if (!observed) {
      return estimate(topology, input);
    }
    const selected = stageOf(this.records.projection.selected(observed.run), observed.stage);
    ensure(selected.ref && selected.evidence, 'calibration stage does not have a confirmed sample block');
    const block = await this.records.blocks.read(selected.ref);
    return estimate(topology, input, [], calibration(topology, selected.evidence, block));
  }

  startLoad(plan: LoadPlan) {
    return this.write(async () => {
      const prior = this.records.projection.maybe(plan.id);
      if (prior) {
        return this.repeat(prior, 'load', plan);
      }
      const topology = this.graph(plan.graph, plan.revision);
      for (const share of plan.shares) {
        topology.entry(share.entry);
      }
      this.idle(topology);
      const fleet = await this.fleet(topology);
      await fleet.verifyRegistry();
      await this.records.append({ kind: 'load.created', plan, graphHash: topology.hash });
      const run = this.records.projection.selected(plan.id);
      this.launch(run.id, topology, async signal => {
        await this.sequence(topology, fleet).stage(run, 'standalone', plan, signal);
      });
      return this.run(plan.id);
    });
  }

  startRun(plan: DrillPlan) {
    return this.write(async () => {
      const prior = this.records.projection.maybe(plan.id);
      if (prior) {
        return this.repeat(prior, 'drill', plan);
      }
      const topology = this.graph(plan.graph, plan.revision);
      this.idle(topology);
      const fleet = await this.fleet(topology);
      const { envelope, degraded } = await preflight(topology, fleet, plan);
      await this.records.append({ kind: 'drill.created', plan, graphHash: topology.hash, envelope, degraded });
      const run = this.records.projection.drill(plan.id);
      this.launch(run.id, topology, signal => this.sequence(topology, fleet).startRun(run, signal, current => this.finish(current)));
      return this.run(run.id);
    });
  }

  abortRun(id: string) {
    return this.write(async () => {
      const run = this.records.projection.drill(id);
      if (run.phase === 'recovered') {
        return this.run(id);
      }
      if (!run.aborted) {
        await this.records.append({ kind: 'drill.abort', run: id });
      }
      const flight = this.flights.get(this.fixtureKey(this.records.projection.topology(run)));
      if (flight?.run === id) {
        flight.abort.abort(new Error('drill aborted by operator'));
      } else if (run.actions.size > 0) {
        await this.resume(run, false);
      }
      return this.run(id);
    });
  }

  reconcileRun(id?: string) {
    return this.write(async () => {
      if (id !== undefined) {
        const selected = this.records.projection.selected(id);
        const running = this.flights.get(this.fixtureKey(this.records.projection.topology(selected)));
        if (running) {
          if (running.run !== selected.id) {
            conflict('another operation is in progress on this fixture');
          }
          return this.run(selected.id);
        }
        await this.resume(selected, true);
        return this.run(selected.id);
      }
      const active = this.records.projection.active();
      if (active.length === 0) {
        return { idle: true as const };
      }
      // Resume one unfinished run per fixture; separate fixtures recover in parallel.
      const resumed: Run[] = [];
      for (const selected of active) {
        const key = this.fixtureKey(this.records.projection.topology(selected));
        if (resumed.some(run => this.fixtureKey(this.records.projection.topology(run)) === key)) {
          continue;
        }
        if (this.flights.has(key)) {
          continue;
        }
        if (await this.resume(selected, true)) {
          resumed.push(selected);
        }
      }
      const oldest = resumed[0] ?? active[0]!;
      return this.run(oldest.id);
    });
  }

  async awaitSettled(id: string): Promise<void> {
    const flight = Array.from(this.flights.values()).find(row => row.run === id);
    if (flight) {
      await flight.done;
    }
    const failure = this.failures.get(id);
    if (failure) {
      throw new Error(failure);
    }
  }

  async close(): Promise<void> {
    await this.meta.run(async () => {
      this.closing = true;
      for (const flight of this.flights.values()) {
        flight.abort.abort(new Error('controller shutting down'));
      }
    });
    await Promise.all(Array.from(this.flights.values(), flight => flight.done));
    await this.records.close();
  }

  private async resume(run: Run, exclusive: boolean): Promise<boolean> {
    if (run.kind === 'drill' && (run.phase === 'recovered' || (run.phase === 'blocked' && run.actions.size === 0))) {
      return false;
    }
    if (run.kind === 'load' && latestEvidence(run, 'standalone')) {
      return false;
    }
    const topology = this.records.projection.topology(run);
    if (exclusive) {
      this.idle(topology, run.id);
    }
    const fleet = await this.fleet(topology);
    const sequence = this.sequence(topology, fleet);
    this.launch(run.id, topology, async signal => {
      if (run.kind === 'load') {
        await sequence.stage(run, 'standalone', run.plan, signal);
      } else {
        await sequence.reconcileRun(run, current => this.finish(current));
      }
    });
    return true;
  }

  private sequence(topology: Topology, fleet: FixtureFleet): RunSequence {
    return new RunSequence(this.records, topology, fleet, this.budget, this.clock, this.boundary);
  }

  private finish(run: Drill): Promise<void> {
    return this.meta.run(async () => {
      const proof = this.records.projection.constructProof(run, this.clock.now());
      await this.boundary('drill.beforeProof', run.id);
      await this.records.append({ kind: 'drill.proof', run: run.id, proof });
    });
  }

  private write<T>(job: () => Promise<T>): Promise<T> {
    return this.meta.run(() => {
      if (this.closing) {
        conflict('controller is shutting down');
      }
      return job();
    });
  }

  private repeat(prior: Run, kind: Run['kind'], plan: LoadPlan | DrillPlan) {
    if (prior.kind !== kind || canonical(prior.plan) !== canonical(plan)) {
      conflict('run id is already bound to different input');
    }
    return this.run(prior.id);
  }

  private launch(run: string, topology: Topology, next: (signal: AbortSignal) => Promise<void>): void {
    const key = this.fixtureKey(topology);
    ensure(!this.flights.has(key), 'another workload is already running on this fixture');
    const abort = new AbortController();
    this.failures.delete(run);
    const done = Promise.resolve().then(() => next(abort.signal)).catch((error: unknown) => {
      this.failures.set(run, message(error));
    }).finally(() => {
      this.flights.delete(key);
    });
    this.flights.set(key, { run, fixture: key, abort, done });
  }

  /** Reject work that targets a fixture which is busy or leaves an unfinished run behind. */
  private idle(topology: Topology, except?: string): void {
    const key = this.fixtureKey(topology);
    if (this.flights.has(key)) {
      conflict('another fixture workload is in-flight');
    }
    if (this.records.projection.active().some(run => run.id !== except &&
      this.fixtureKey(this.records.projection.topology(run)) === key)) {
      conflict('reconcile the unfinished workload before starting a new one');
    }
  }

  private fixtureKey(topology: Topology): string {
    return topology.hash.slice(0, 20);
  }

  fixturePath(topology: Topology): string {
    return join(this.fixtures, this.fixtureKey(topology));
  }

  private async fleet(topology: Topology): Promise<FixtureFleet> {
    try {
      return await FixtureFleet.open(this.fixturePath(topology), topology);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        absent('fixture has not been provisioned for this graph revision');
      }
      throw error;
    }
  }
}
