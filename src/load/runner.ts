import { noFaults, systemClock } from '../clock.js';
import type { Boundary, Clock } from '../clock.js';
import { tryService } from '../fixture/calls.js';
import type { FixtureFleet } from '../fixture/setup.js';
import { ensure } from '../inputs.js';
import type { Topology } from '../topology/graph.js';
import type { Attempt, Sample, SampleBlock, StagePlan } from './model.js';
import { schedule } from './schedule.js';
import { PaceFence } from './fence.js';
import type { SendBudget } from './budget.js';
import type { Scheduled } from './schedule.js';

export class StageRunner {
  constructor(
    private readonly topology: Topology,
    private readonly fixture: FixtureFleet,
    private readonly budget: SendBudget,
    private readonly clock: Clock = systemClock,
    private readonly boundary: Boundary = noFaults,
  ) {}

  async startStage(plan: StagePlan, signal: AbortSignal): Promise<SampleBlock> {
    ensure(plan.graphHash === this.topology.hash && this.fixture.topologyHash === plan.graphHash, 'stage graph does not match fixture');
    for (const share of plan.shares) {
      this.topology.entry(share.entry);
    }
    await this.fixture.verifyRegistry();
    const startedAt = this.clock.now();
    const start = this.clock.monotonic();
    const fence = new PaceFence(this.clock, plan);
    const all = schedule(plan.pace, plan.shares);
    const results = new Array<Sample>(all.length);
    const pending = new Set<Promise<void>>();

    try {
      for (const row of all) {
        const permit = await fence.permit(row, signal);
        if (permit !== 'send') {
          results[row.ordinal] = drop(row, permit);
          continue;
        }
        if (pending.size === plan.concurrency) {
          results[row.ordinal] = drop(row, 'concurrency');
          continue;
        }
        if (!this.budget.tryAcquire() && !await this.budget.acquire(signal)) {
          results[row.ordinal] = drop(row, 'aborted');
          continue;
        }
        if (fence.expired()) {
          this.budget.release();
          results[row.ordinal] = drop(row, signal.aborted ? 'aborted' : 'lateness');
          continue;
        }
        fence.dispatched();
        const work = this.execute(row, plan, start, signal).then(sample => {
          results[row.ordinal] = sample;
        }).finally(() => {
          pending.delete(work);
          this.budget.release();
        });
        pending.add(work);
      }
      await this.boundary('load.beforeDrain', plan.run + '/' + plan.stage);
    } finally {
      await this.drainStage(plan, pending);
    }
    return {
      fmt: 1, run: plan.run, stage: plan.stage, graphHash: plan.graphHash, startedAt,
      duration: fence.elapsed(),
      complete: !signal.aborted,
      rows: results,
    };
  }

  async drainStage(plan: StagePlan, pending: Set<Promise<void>>): Promise<void> {
    await Promise.all(pending);
    await this.fixture.waitForIdle(plan.run, plan.stage, this.clock);
  }

  private async execute(row: Scheduled, plan: StagePlan, stageStart: number, signal: AbortSignal): Promise<Sample> {
    const entry = this.topology.entry(row.entry);
    const attempts: Attempt[] = [];
    let outcome: Attempt['outcome'] = 'aborted';
    for (let attempt = 1; attempt <= plan.maxAttempts && !signal.aborted; attempt += 1) {
      const started = this.clock.monotonic();
      const timeout = AbortSignal.timeout(plan.timeoutMs);
      const result = await tryService(this.fixture.peers, entry.service, {
        run: plan.run, stage: plan.stage, entry: row.entry, request: row.request,
        attempt, class: entry.class, path: [],
      }, this.fixture.token, AbortSignal.any([signal, timeout]), null, false);
      outcome = signal.aborted ? 'aborted' : timeout.aborted ? 'timeout' : result.ok ? 'ok' : 'failed';
      attempts.push({
        number: attempt,
        started: milliseconds(started - stageStart),
        elapsed: milliseconds(this.clock.monotonic() - started),
        outcome,
        visits: result.visits,
      });
      if (outcome === 'ok' || outcome === 'aborted') {
        break;
      }
    }
    return { ...row, outcome, reason: null, attempts };
  }
}

function drop(row: Scheduled, reason: Sample['reason']): Sample {
  return { ...row, outcome: 'drop', reason, attempts: [] };
}

function milliseconds(value: number): number {
  return Math.max(0, Math.round(value));
}
