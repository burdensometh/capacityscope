import { join } from 'node:path';
import { noFaults, systemClock } from '../clock.js';
import type { Boundary, Clock } from '../clock.js';
import { estimate } from '../capacity/envelope.js';
import { calibration } from '../evidence/report.js';
import { FixtureFleet, stopFleet } from '../fixture/setup.js';
import { reportFleet } from '../fixture/inspection.js';
import { rotateDomain } from '../fixture/rotation.js';
import { compareCounters } from '../evidence/counter-audit.js';
import { compareBounds, stageBounds } from '../evidence/bounds.js';
import type { StageBounds } from '../evidence/bounds.js';
import { absent, canonical, conflict, ensure, message, Serial } from '../inputs.js';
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
  done: Promise<void>;
  abort: AbortController;
}

export class Controller {
  readonly records: Repository;
  private readonly meta = new Serial();
  private flight: Flight | undefined;
  private closing = false;
  private readonly failures = new Map<string, string>();

  constructor(
    readonly root: string,
    readonly fixtures: string,
    repository: Repository,
    readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {
    this.records = repository;
  }

  static async open(
    root: string,
    fixtures: string,
    options: {clock?: Clock; boundary?: Boundary} = {},
  ): Promise<Controller> {
    const clock = options.clock ?? systemClock;
    const boundary = options.boundary ?? noFaults;
    return new Controller(root, fixtures, await Repository.open(root, clock, boundary), clock, boundary);
  }

  graph(id: string, revision?: number): Topology {
    return this.records.projection.graphs.get(id, revision);
  }

  status() {
    return {
      format: 1,
      writer: !this.closing,
      prefix: this.records.status(),
      active: this.flight?.run ?? null,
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

  /**
   * Provable per-dependency work interval for a sealed stage.  When the fixture
   * fleet is reachable its live counters reconcile the low side; otherwise the
   * bound is trace-only.  Counter rows from another boot generation surface as
   * `unaligned` rather than being folded in.  For a committed historical prefix
   * use `readStageBounds`, which never touches live fixtures.
   */
  async stageBounds(id: string, stage: string): Promise<StageBounds> {
    const run = this.records.projection.selected(id);
    const record = stageOf(run, stage);
    if (!record.ref) {
      absent('stage samples are not sealed');
    }
    const topology = this.records.projection.topology(run);
    const block = await this.records.blocks.read(record.ref);
    let counters = null as Awaited<ReturnType<FixtureFleet['counters']>>['rows'] | null;
    try {
      const fleet = await this.fleet(topology);
      counters = (await fleet.counters(id, stage)).rows;
    } catch {
      counters = null;
    }
    return stageBounds(topology, record.plan, block, counters);
  }

  async stageComparison(id: string, before: string, after: string) {
    const run = this.records.projection.selected(id);
    const a = stageOf(run, before);
    const b = stageOf(run, after);
    ensure(a.openedSeq < b.openedSeq && a.ref && b.ref, 'comparison requires two sealed stages in time order');
    const topology = this.records.projection.topology(run);
    const [blockA, blockB] = await Promise.all([this.records.blocks.read(a.ref), this.records.blocks.read(b.ref)]);
    let countersA = null as Awaited<ReturnType<FixtureFleet['counters']>>['rows'] | null;
    let countersB = countersA;
    try {
      const fleet = await this.fleet(topology);
      countersA = (await fleet.counters(id, before)).rows;
      countersB = (await fleet.counters(id, after)).rows;
    } catch {
      countersA = null;
      countersB = null;
    }
    return compareBounds(
      stageBounds(topology, a.plan, blockA, countersA),
      stageBounds(topology, b.plan, blockB, countersB),
    );
  }

  provision(id: string, revision: number) {
    return this.write(async () => {
      this.available();
      const topology = this.graph(id, revision);
      const fixture = await FixtureFleet.start(this.fixturePath(topology), topology);
      return { graphHash: fixture.topologyHash, workers: await fixture.states() };
    });
  }

  rotateFixture(id: string, revision: number, domain: string) {
    return this.write(async () => {
      this.available();
      const topology = this.graph(id, revision);
      return rotateDomain(this.fixturePath(topology), topology, domain);
    });
  }

  stopFixture(id: string, revision: number) {
    return this.write(async () => {
      this.available();
      await stopFleet(this.fixturePath(this.graph(id, revision)));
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
      this.available();
      const topology = this.graph(plan.graph, plan.revision);
      for (const share of plan.shares) {
        topology.entry(share.entry);
      }
      const fleet = await this.fleet(topology);
      await fleet.verifyRegistry();
      await this.records.append({ kind: 'load.created', plan, graphHash: topology.hash });
      const run = this.records.projection.selected(plan.id);
      this.launch(run.id, async signal => {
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
      this.available();
      const topology = this.graph(plan.graph, plan.revision);
      const fleet = await this.fleet(topology);
      const { envelope, degraded } = await preflight(topology, fleet, plan);
      await this.records.append({ kind: 'drill.created', plan, graphHash: topology.hash, envelope, degraded });
      const run = this.records.projection.drill(plan.id);
      this.launch(run.id, signal => this.sequence(topology, fleet).startRun(run, signal, current => this.finish(current)));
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
      if (this.flight?.run === id) {
        this.flight.abort.abort(new Error('drill aborted by operator'));
      } else if (!this.flight && run.actions.size > 0) {
        await this.resume(run);
      }
      return this.run(id);
    });
  }

  reconcileRun(id?: string) {
    return this.write(async () => {
      if (this.flight) {
        if (id !== undefined && this.flight.run === id) {
          return this.run(id);
        }
        conflict('another operation is in progress');
      }
      const selected = id === undefined ? this.records.projection.active()[0] : this.records.projection.selected(id);
      if (!selected) {
        return { idle: true as const };
      }
      await this.resume(selected);
      return this.run(selected.id);
    });
  }

  async awaitSettled(id: string): Promise<void> {
    const flight = this.flight;
    if (flight?.run === id) {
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
      this.flight?.abort.abort(new Error('controller shutting down'));
    });
    await this.flight?.done;
    await this.records.close();
  }

  private async resume(run: Run): Promise<void> {
    if (run.kind === 'drill' && (run.phase === 'recovered' || (run.phase === 'blocked' && run.actions.size === 0))) {
      return;
    }
    if (run.kind === 'load' && latestEvidence(run, 'standalone')) {
      return;
    }
    const topology = this.records.projection.topology(run);
    const fleet = await this.fleet(topology);
    const sequence = this.sequence(topology, fleet);
    this.launch(run.id, async signal => {
      if (run.kind === 'load') {
        await sequence.stage(run, 'standalone', run.plan, signal);
      } else {
        await sequence.reconcileRun(run, current => this.finish(current));
      }
    });
  }

  private sequence(topology: Topology, fleet: FixtureFleet): RunSequence {
    return new RunSequence(this.records, topology, fleet, this.clock, this.boundary);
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

  private launch(run: string, next: (signal: AbortSignal) => Promise<void>): void {
    ensure(!this.flight, 'another workload is already running');
    const abort = new AbortController();
    this.failures.delete(run);
    const done = Promise.resolve().then(() => next(abort.signal)).catch((error: unknown) => {
      this.failures.set(run, message(error));
    }).finally(() => {
      this.flight = undefined;
    });
    this.flight = { run, abort, done };
  }

  private available(): void {
    if (this.flight) {
      conflict('another fixture workload is in-flight');
    }
    if (this.records.projection.active().length > 0) {
      conflict('reconcile the unfinished workload before starting a new one');
    }
  }

  fixturePath(topology: Topology): string {
    return join(this.fixtures, topology.hash.slice(0, 20));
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
