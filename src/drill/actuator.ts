import type { Boundary, Clock } from '../clock.js';
import { parseAction } from '../fixture/protocol.js';
import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import type { ActionObservation, FixtureFleet } from '../fixture/setup.js';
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

export interface ReconcileCounts {
  actions: number;
  queried: number;
  managers: number;
  confirmed: number;
  restored: number;
  unconfirmed: number;
  blocked: string[];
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

  async restore(run: Drill): Promise<{ states: WorkerState[]; counts: ReconcileCounts; errors: string[] }> {
    const actions = Array.from(run.actions.values());
    const exchanges = await this.fleet.readBackBatch(
      actions.map(action => ({ id: action.intent.id, instance: action.intent.instance })),
    );
    const observations = new Map<string, ActionObservation>();
    const unavailable = new Map<string, string>();
    for (const exchange of exchanges) {
      for (const observation of exchange.observations) {
        observations.set(observation.instance, observation);
      }
      if (exchange.error) {
        for (const instance of exchange.unavailable) {
          unavailable.set(instance, exchange.error);
        }
      }
    }
    const counts: ReconcileCounts = {
      actions: actions.length,
      queried: actions.length,
      managers: exchanges.length,
      confirmed: 0,
      restored: 0,
      unconfirmed: 0,
      blocked: [],
    };
    const errors: string[] = [];
    const states: WorkerState[] = [];
    for (const action of actions) {
      const instance = action.intent.instance;
      try {
        const outage = unavailable.get(instance);
        if (outage) {
          throw new Error('fixture read-back unavailable: ' + outage);
        }
        const observation = observations.get(instance);
        ensure(observation, 'fixture manager returned no observation for ' + instance);
        const state = await this.restoreAction(action, observation);
        states.push(state);
        counts.confirmed += 1;
        if (action.reverted !== null) {
          counts.restored += 1;
        }
      } catch (error) {
        counts.unconfirmed += 1;
        counts.blocked.push(instance);
        errors.push(instance + ' ' + message(error));
      }
    }
    counts.blocked.sort(order);
    return { states: states.sort((a, b) => order(a.instance, b.instance)), counts, errors };
  }

  private async restoreAction(action: ActionHistory, observation: ActionObservation): Promise<WorkerState> {
    const { intent } = action;
    const known = observation.receipt;
    let state = observation.state;
    if (known !== null) {
      ensure(known.intent.instance === intent.instance,
        'fixture receipt belongs to a different instance');
      ensure(fingerprint('intent', intent) === fingerprint('intent', known.intent),
        'fixture receipt belongs to different intent content');
      this.checkObserved(action.applied, known.applied);
      if (action.applied === null) {
        await this.repository.append({ kind: 'drill.receipt', receipt: known.applied });
      }
      if (known.reverted) {
        this.checkObserved(action.reverted, known.reverted);
        if (action.reverted === null) {
          await this.repository.append({ kind: 'drill.receipt', receipt: known.reverted });
        }
      } else {
        const result = await this.fleet.revert(intent);
        this.checkObserved(action.reverted, result.receipt);
        if (action.reverted === null) {
          await this.repository.append({ kind: 'drill.receipt', receipt: result.receipt });
        }
        state = result.state;
      }
    } else {
      ensure(action.applied === null, 'fixture lost a previously issued receipt');
    }
    confirmReadback(action, state);
    return state;
  }

  expired(run: Drill): boolean {
    return Array.from(run.actions.values()).some(row => row.intent.deadlineUtc <= this.clock.now());
  }

  private checkObserved(durable: ActionReceipt | null, observed: ActionReceipt): void {
    if (durable) {
      ensure(fingerprint('receipt', observed) === fingerprint('receipt', durable), 'controller and fixture receipts diverge');
    }
  }
}
