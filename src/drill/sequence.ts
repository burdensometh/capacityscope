import { allows, estimate } from '../capacity/envelope.js';
import type { Envelope } from '../capacity/envelope.js';
import type { Boundary, Clock } from '../clock.js';
import { successPpm } from '../evidence/report.js';
import type { EvidenceBundle } from '../evidence/model.js';
import { compactProbe, maxRate } from '../load/model.js';
import type { LoadRecipe, StagePlan } from '../load/model.js';
import { StageRunner } from '../load/runner.js';
import type { FixtureFleet } from '../fixture/setup.js';
import { ensure, message } from '../inputs.js';
import type { Drill, Run } from '../store/projection.js';
import type { Repository } from '../store/repository.js';
import type { Topology } from '../topology/graph.js';
import { Actuator, capacityViews, targetsFor } from './actuator.js';
import type { ChangeTarget } from './actuator.js';
import { decisionPhase, drillDecision, isTerminal } from './contract.js';
import type { DrillPlan } from './model.js';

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
    const { shares, pace, concurrency, timeoutMs, maxAttempts } = recipe;
    const plan: StagePlan = {
      shares, pace, concurrency, timeoutMs, maxAttempts,
      run: run.id, stage: phase + '-' + (run.stages.length + 1), graphHash: run.graphHash, phase,
    };
    const active = capacityViews(await this.fleet.states());
    const envelope = estimate(this.topology, {
      graph: run.plan.graph, revision: run.plan.revision,
      shares: plan.shares, offered: maxRate(plan), failedDomains: [], overrides: [],
    }, active);
    await this.repository.append({ kind: 'stage.started', plan, envelope });
    const block = await this.runner.startStage(plan, signal);
    ensure(block.rows.length > 0, 'stage produced no samples and cannot establish the phase evidence');
    return this.repository.seal(this.topology, plan, block, envelope);
  }

  async startRun(run: Drill, signal: AbortSignal, finish: (run: Drill) => Promise<void>): Promise<void> {
    if (run.aborted || signal.aborted) {
      await this.phase(run, 'blocked', 'aborted before any effect');
      return;
    }
    const { recipe, minSuccessPpm } = run.plan;
    try {
      await this.phase(run, 'baseline');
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

  /**
   * Drives a drill to its terminal contract state. Every iteration asks
   * drillDecision() for the single legal next step, so online execution and a
   * post-restart reconciliation follow exactly the same receipt-driven ladder.
   */
  async reconcileRun(run: Drill, finish: (run: Drill) => Promise<void>, cause?: string): Promise<void> {
    let decision = drillDecision(run);
    if (isTerminal(decision)) {
      return;
    }
    let detail = cause ?? null;
    try {
      while (!isTerminal(decision)) {
        const target = decisionPhase(decision);
        if (target !== null && target !== run.phase) {
          await this.phase(run, target, detail ?? (decision.kind === 'restore-effects' && this.actuator.expired(run)
            ? 'action deadline elapsed'
            : null));
          detail = null;
        }
        switch (decision.kind) {
          case 'discover-effect':
          case 'restore-effects':
            await this.resolveEffects(run);
            break;
          case 'run-probe':
            await this.verifyReadback(run);
            await this.probe(run);
            break;
          case 'run-recovery':
            await this.recoveryTraffic(run);
            break;
          case 'seal-proof':
            await finish(run);
            break;
          default:
            ensure(false, 'drill contract returned an executable decision without a handler: ' + decision.kind);
        }
        decision = drillDecision(run);
      }
    } catch (error) {
      if (run.phase !== 'blocked' && run.proof === null) {
        await this.phase(run, 'blocked', message(error));
      }
    }
  }

  /**
   * Read every fixture back, recover any application receipt the controller
   * missed, revert durable effects, and journal one complete read-back.
   * Handles intent-only (confirmed no-op), lost-ack and applied actions alike.
   */
  private async resolveEffects(run: Drill): Promise<void> {
    const states = await this.actuator.restore(run);
    await this.repository.append({ kind: 'drill.readback', run: run.id, states });
  }

  /** Re-confirm a previously journaled read-back against the live fixture. */
  private async verifyReadback(run: Drill): Promise<void> {
    for (const state of run.readback) {
      const current = await this.fleet.state(state.instance);
      ensure(current.generation === state.generation && current.rate === state.rate && current.action === null,
        'fixture changed after readback');
    }
  }

  private async probe(run: Drill): Promise<void> {
    const ready = new AbortController().signal;
    const probe = await this.stage(run, 'probe', compactProbe(run.plan.recipe), ready);
    ensure(probe.complete && probe.ok > 0 && probe.ok === probe.offered, 'post-restore health probe did not succeed');
  }

  private async recoveryTraffic(run: Drill): Promise<void> {
    const ready = new AbortController().signal;
    const load = await this.stage(run, 'recovery', run.plan.recipe, ready);
    ensure(successPpm(load) >= run.plan.minSuccessPpm, 'recovery traffic did not meet the proof threshold');
  }

  async phase(run: Drill, phase: Drill['phase'], detail: string | null = null): Promise<void> {
    await this.repository.append({ kind: 'drill.phase', run: run.id, phase, detail });
  }
}
