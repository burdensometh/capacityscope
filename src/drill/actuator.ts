import type { Boundary, Clock } from '../clock.js';
import { parseAction } from '../fixture/protocol.js';
import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import type { FixtureFleet } from '../fixture/setup.js';
import { confirmReadback, verifyReceipt } from '../evidence/recovery.js';
import { ensure, fingerprint, message, order } from '../inputs.js';
import type { Drill } from '../store/projection.js';
import type { ActionHistory } from '../evidence/recovery.js';
import type { Repository } from '../store/repository.js';
import type { Topology } from '../topology/graph.js';

export interface ChangeTarget {
  instance: string;
  expectedRate: number;
  newRate: number;
  generation: string;
}

export function targetsFor(topology: Topology, run: Drill['plan'], states: WorkerState[]): ChangeTarget[] {
  const state = new Map(states.map(row => [row.instance, row]));
  return topology.resolveScope(run.domains).flatMap(instance => {
    const live = state.get(instance.id);
    ensure(live && live.action === null && live.rate === live.initialRate && live.initialRate === instance.rate,
      'target is not at its expected initial capacity: ' + instance.id);
    const effect = Math.max(1, Math.ceil(live.rate * run.reductionPpm / 1_000_000));
    return live.rate === 0 ? [] : [{
      instance: instance.id, expectedRate: live.rate, newRate: Math.max(0, live.rate - effect), generation: live.generation,
    }];
  });
}

export function capacityViews(states: WorkerState[]) {
  return states.map(row => ({ instance: row.instance, rate: row.rate, generation: row.generation }));
}

export class Actuator {
  constructor(
    private readonly repository: Repository,
    private readonly fleet: FixtureFleet,
    private readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {}

  async apply(run: Drill, targets: ChangeTarget[], deadlineUtc: number, signal: AbortSignal): Promise<void> {
    for (const target of targets) {
      signal.throwIfAborted();
      const id = fingerprint('capacityscope/action/v1', [run.id, run.graphHash, target.instance, target.generation]);
      const intent = parseAction({
        ...target, id, run: run.id, deadlineUtc,
        operation: target.newRate === 0 ? 'pause' : 'throttle',
      });
      await this.repository.append({ kind: 'drill.intent', intent });
      await this.boundary('drill.afterIntent', id);
      signal.throwIfAborted();
      const applied = await this.fleet.apply(intent);
      verifyReceipt(intent, applied, 'applied');
      await this.boundary('drill.afterEffect', id);
      const state = await this.fleet.state(intent.instance);
      ensure(state.generation === intent.generation && state.rate === intent.newRate && state.action === id,
        'worker read-back does not confirm application');
      await this.repository.append({ kind: 'drill.receipt', receipt: applied });
    }
  }

  async restore(run: Drill): Promise<WorkerState[]> {
    const orderOfApplication = Array.from(run.actions.values()).reverse();
    const states: WorkerState[] = [];
    const errors: string[] = [];
    for (const action of orderOfApplication) {
      try {
        states.push(await this.restoreAction(action));
      } catch (error) {
        errors.push(action.intent.instance + ' ' + message(error));
      }
    }
    ensure(errors.length === 0, 'restoration remains unverified for ' + errors.join(', '));
    return states.sort((a, b) => order(a.instance, b.instance));
  }

  private async restoreAction(action: ActionHistory): Promise<WorkerState> {
    const { intent } = action;
    const known = await this.fleet.readBack(intent);
    if (known !== null) {
      ensure(fingerprint('intent', intent) === fingerprint('intent', known.intent),
        'fixture receipt belongs to different intent content');
      this.checkObserved(action.applied, known.applied);
      if (action.applied === null) {
        await this.repository.append({ kind: 'drill.receipt', receipt: known.applied });
      }
      const reverted = known.reverted ?? await this.fleet.revert(intent);
      this.checkObserved(action.reverted, reverted);
      if (action.reverted === null) {
        await this.repository.append({ kind: 'drill.receipt', receipt: reverted });
      }
    } else {
      ensure(action.applied === null, 'fixture lost a previously issued receipt');
    }
    const state = await this.fleet.state(intent.instance);
    confirmReadback(action, state);
    return state;
  }

  earliestDeadlineUtc(run: Drill): number | null {
    const deadlines = Array.from(run.actions.values()).map(row => row.intent.deadlineUtc);
    return deadlines.length === 0 ? null : Math.min(...deadlines);
  }

  private checkObserved(durable: ActionReceipt | null, observed: ActionReceipt): void {
    if (durable) {
      ensure(fingerprint('receipt', observed) === fingerprint('receipt', durable), 'controller and fixture receipts diverge');
    }
  }
}
