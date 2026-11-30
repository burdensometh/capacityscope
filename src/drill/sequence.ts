import { allows, estimate } from '../capacity/envelope.js';
import type { Envelope } from '../capacity/envelope.js';
import type { Boundary, Clock } from '../clock.js';
import { successPpm } from '../evidence/report.js';
import type { EvidenceBundle } from '../evidence/model.js';
import { compactProbe, maxRate } from '../load/model.js';
import type { LoadRecipe, StagePlan } from '../load/model.js';
import { StageRunner } from '../load/runner.js';
import type { FixtureFleet } from '../fixture/setup.js';
import { canonical, ensure, message } from '../inputs.js';
import { latestEvidence } from '../store/projection.js';
import type { Drill, Run } from '../store/projection.js';
import type { Repository } from '../store/repository.js';
import type { Topology } from '../topology/graph.js';
import { Actuator, capacityViews, targetsFor } from './actuator.js';
import type { ChangeTarget } from './actuator.js';
import type { DrillPhase, DrillPlan } from './model.js';

export interface Preflight {
  envelope: Envelope;
  degraded: Envelope;
  targets: ChangeTarget[];
}

export async function preflight(topology: Topology, fleet: FixtureFleet, plan: DrillPlan): Promise<Preflight> {
  await fleet.verifyRegistry();
  const states = await fleet.states();
  const targets = targetsFor(topology, plan, states);
  ensure(targets.length > 0, 'drill has no affected workers');
  const rate = maxRate(plan.recipe);
  const query = {
    graph: plan.graph, revision: plan.revision, offered: rate,
    shares: plan.recipe.shares, failedDomains: [], overrides: [],
  };
  const evidence = capacityViews(states);
  const envelope = estimate(topology, query, evidence);
  const degraded = estimate(topology, {
    ...query, overrides: targets.map(row => ({ instance: row.instance, rate: row.newRate })),
  }, evidence);
  ensure(allows(envelope, rate), 'baseline estimate cannot sustain planned load');
  ensure(allows(degraded, plan.minRate), 'degraded estimate falls below protected rate');
  return { envelope, degraded, targets };
}

function recipeOf(plan: LoadRecipe): LoadRecipe {
  return {
    shares: plan.shares, pace: plan.pace, concurrency: plan.concurrency,
    timeoutMs: plan.timeoutMs, maxAttempts: plan.maxAttempts,
    ...(plan.encoding === undefined ? {} : { encoding: plan.encoding }),
  };
}

export class RunSequence {
  private readonly actuator: Actuator;
  private readonly runner: StageRunner;

  constructor(
    private readonly repository: Repository,
    private readonly topology: Topology,
    private readonly fleet: FixtureFleet,
    private readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {
    this.runner = new StageRunner(topology, fleet, clock, boundary);
    this.actuator = new Actuator(repository, fleet, clock, boundary);
  }

  async stage(
    run: Run,
    phase: StagePlan['phase'],
    recipe: LoadRecipe,
    signal: AbortSignal,
  ): Promise<EvidenceBundle> {
    const { shares, pace, concurrency, timeoutMs, maxAttempts, encoding } = recipe;
    const reusable = run.stages.at(-1);
    const retried = reusable !== undefined && reusable.sealedSeq === null && reusable.plan.phase === phase &&
      canonical(recipeOf(reusable.plan)) === canonical(recipeOf(recipe));
    if (retried) {
      // A previous attempt started this stage but never sealed it, for example
      // after a crash between publishing a block and committing its journal
      // frame.  Re-run the same plan so the retry completes that publication
      // instead of leaving a duplicate, unsealed stage behind.
      const block = await this.runner.startStage(reusable.plan, signal);
      return this.repository.seal(this.topology, reusable.plan, block, reusable.envelope);
    }
    const plan: StagePlan = {
      shares, pace, concurrency, timeoutMs, maxAttempts, ...(encoding === undefined ? {} : { encoding }),
      run: run.id, stage: phase + '-' + (run.stages.length + 1), graphHash: run.graphHash, phase,
    };
    const active = capacityViews(await this.fleet.states());
    const envelope = estimate(this.topology, {
      graph: run.plan.graph, revision: run.plan.revision,
      shares: plan.shares, offered: maxRate(plan), failedDomains: [], overrides: [],
    }, active);
    await this.repository.append({ kind: 'stage.started', plan, envelope });
    const block = await this.runner.startStage(plan, signal);
    return this.repository.seal(this.topology, plan, block, envelope);
  }

  async startRun(run: Drill, signal: AbortSignal, finish: (run: Drill) => Promise<void>): Promise<void> {
    if (run.aborted || signal.aborted) {
      await this.phase(run, 'blocked', 'aborted before any effect');
      return;
    }
    const { recipe, minSuccessPpm } = run.plan;
    await this.phase(run, 'baseline');
    try {
      const baseline = await this.stage(run, 'baseline', recipe, signal);
      ensure(baseline.complete && successPpm(baseline) >= minSuccessPpm, 'baseline does not provide enough healthy traffic');
      await this.phase(run, 'applying');
      await this.effectWindow(run, signal);
    } catch (error) {
      if (run.actions.size === 0) {
        await this.phase(run, 'blocked', message(error));
        return;
      }
      await this.reconcileRun(run, finish, message(error));
      return;
    }
    await this.reconcileRun(run, finish);
  }

  private async effectWindow(run: Drill, signal: AbortSignal): Promise<void> {
    const current = await preflight(this.topology, this.fleet, run.plan);
    const alarm = new AbortController();
    const stopAlarm = new AbortController();
    const clockAlarm = this.clock.wait(run.plan.ttlMs, stopAlarm.signal).then(
      () => { alarm.abort(new Error('effect duration elapsed')); },
      error => { if (!stopAlarm.signal.aborted) { alarm.abort(error); } },
    );
    const effectSignal = AbortSignal.any([signal, alarm.signal]);
    const deadline = this.clock.now() + run.plan.ttlMs;
    try {
      await this.actuator.apply(run, current.targets, deadline, effectSignal);
      effectSignal.throwIfAborted();
      await this.phase(run, 'degraded');
      await this.stage(run, 'degraded', run.plan.recipe, effectSignal);
    } finally {
      stopAlarm.abort();
      await clockAlarm;
    }
  }

  async reconcileRun(run: Drill, finish: (run: Drill) => Promise<void>, cause?: string): Promise<void> {
    if (run.phase === 'recovered') {
      return;
    }
    if (run.actions.size === 0 || !latestEvidence(run, 'baseline')) {
      if (run.phase !== 'blocked') {
        await this.phase(run, 'blocked', cause ?? 'controller restarted before any effect was recorded');
      }
      return;
    }
    try {
      if (run.phase !== 'verifying') {
        if (run.phase !== 'restoring') {
          await this.phase(run, 'restoring', cause ?? (this.actuator.expired(run) ? 'action deadline elapsed' : null));
        }
        const states = await this.actuator.restore(run);
        await this.repository.append({ kind: 'drill.readback', run: run.id, states });
        await this.phase(run, 'verifying');
      } else {
        for (const state of run.readback) {
          const current = await this.fleet.state(state.instance);
          ensure(current.generation === state.generation && current.rate === state.rate && current.action === null,
            'fixture changed after readback');
        }
      }
      const ready = new AbortController().signal;
      const probe = await this.stage(run, 'probe', compactProbe(run.plan.recipe), ready);
      ensure(probe.complete && probe.ok === probe.offered, 'post-restore health probe did not succeed');
      const load = await this.stage(run, 'recovery', run.plan.recipe, ready);
      ensure(successPpm(load) >= run.plan.minSuccessPpm, 'recovery traffic did not meet the proof threshold');
      await finish(run);
    } catch (error) {
      if (run.phase !== 'blocked') {
        await this.phase(run, 'blocked', message(error));
      }
    }
  }

  async phase(run: Drill, phase: DrillPhase, detail: string | null = null): Promise<void> {
    await this.repository.append({ kind: 'drill.phase', run: run.id, phase, detail });
  }
}
