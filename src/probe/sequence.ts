import { estimate } from '../capacity/envelope.js';
import type { Boundary, Clock } from '../clock.js';
import { capacityViews } from '../drill/actuator.js';
import type { FixtureFleet } from '../fixture/setup.js';
import { StageRunner } from '../load/runner.js';
import type { LoadRecipe, StagePlan } from '../load/model.js';
import { classifyRungs, deriveBoundary } from './boundary.js';
import type { StageShape } from './boundary.js';
import { nextRung } from './selector.js';
import type { ProbePlan } from './model.js';
import type { ProbeRun } from '../store/projection.js';
import type { Repository } from '../store/repository.js';
import type { Topology } from '../topology/graph.js';

/**
 * Runs a feedback capacity probe against real fixture traffic. Each iteration
 * picks one still-open rate rung, sends one sealed stage at that rate, then
 * re-derives the boundary from every sealed stage. The entry mix, graph
 * revision, duration, concurrency, timeout and retry cap stay fixed for the
 * whole probe; only the offered rate changes between stages.
 */
export class ProbeSequence {
  private readonly runner: StageRunner;

  constructor(
    private readonly repository: Repository,
    private readonly topology: Topology,
    private readonly fleet: FixtureFleet,
    private readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {
    this.runner = new StageRunner(topology, fleet, clock, boundary);
  }

  /** Stage recipe for one rung: the shared contract plus a single-rate pace. */
  private recipeFor(plan: ProbePlan, rate: number): LoadRecipe {
    return {
      shares: plan.shares,
      pace: [{ rate, durationMs: plan.durationMs }],
      concurrency: plan.concurrency,
      timeoutMs: plan.timeoutMs,
      maxAttempts: plan.maxAttempts,
    };
  }

  private shapes(run: ProbeRun): StageShape[] {
    return run.stages.map(record => ({
      stage: record.plan.stage,
      shares: record.plan.shares,
      concurrency: record.plan.concurrency,
      timeoutMs: record.plan.timeoutMs,
      maxAttempts: record.plan.maxAttempts,
      pace: record.plan.pace,
      evidence: record.evidence,
    }));
  }

  async run(run: ProbeRun, signal: AbortSignal): Promise<void> {
    const plan = run.plan;
    // Resume after a restart: classify whatever sealed stages already exist and
    // continue the ladder from the first rung that still lacks a verdict.
    for (;;) {
      const current = this.repository.projection.probe(run.id);
      const results = classifyRungs(plan, this.shapes(current));
      const rate = nextRung(plan, results);
      if (rate === null || signal.aborted) {
        await this.sealBoundary(run.id);
        return;
      }
      const recipe = this.recipeFor(plan, rate);
      const stagePlan: StagePlan = {
        ...recipe,
        run: run.id,
        stage: 'probe-' + (current.stages.length + 1),
        graphHash: run.graphHash,
        phase: 'probe',
      };
      const envelope = estimate(this.topology, {
        graph: this.topology.graph.id,
        revision: this.topology.graph.revision,
        shares: stagePlan.shares,
        offered: rate,
        failedDomains: [],
        overrides: [],
      }, capacityViews(await this.fleet.states()));
      await this.repository.append({ kind: 'stage.started', plan: stagePlan, envelope });
      const block = await this.runner.startStage(stagePlan, signal);
      await this.repository.seal(this.topology, stagePlan, block, envelope);
    }
  }

  /**
   * Freeze the boundary as a journal event. Boundary values are derived only
   * from complete, like-for-like stages; every other rung is listed separately
   * as insufficient and never moves a number.
   */
  private async sealBoundary(id: string): Promise<void> {
    const current = this.repository.projection.probe(id);
    if (current.boundary !== null) {
      return;
    }
    const results = classifyRungs(current.plan, this.shapes(current));
    const boundary = deriveBoundary(current.plan, results);
    const insufficient = results
      .filter(row => row.verdict === 'insufficient')
      .map(row => row.rate);
    await this.repository.append({ kind: 'probe.boundary', run: id, boundary, insufficient });
  }
}
