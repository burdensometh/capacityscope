import type { ActionHistory } from '../evidence/recovery.js';
import type { Drill } from '../store/projection.js';
import { latestEvidence } from '../store/projection.js';
import type { DrillPhase } from './model.js';

/**
 * Lifecycle of a single fault action, derived only from durable receipts and
 * the durable restoration read-back.
 *
 * - intent-only: the intent is journaled, no application effect was confirmed
 *   and no read-back has covered it yet. Its single legal next step is to read
 *   the fixture back.
 * - confirmed-noop: a read-back covered the worker at its original capacity,
 *   proving the intent never took effect. There is nothing to revert.
 * - lost-ack: a fixture read-back recovered an application receipt the
 *   controller never journaled. Its single legal next step is to persist that
 *   receipt and revert.
 * - applied: the effect is durable and still active. Its single legal next
 *   step is to revert it.
 * - full-revert: both receipts are durable and the worker is restored. Its
 *   single legal next step is fresh verification traffic, never another effect.
 */
export type ActionLifecycle = 'intent-only' | 'confirmed-noop' | 'lost-ack' | 'applied' | 'full-revert';

export interface ActionContract {
  id: string;
  instance: string;
  lifecycle: ActionLifecycle;
  appliedDurable: boolean;
  revertedDurable: boolean;
  readBackCovered: boolean;
}

/** The single business contract every drill surface uses to pick the next step. */
export type DrillDecision =
  | { kind: 'run-baseline'; reason: string }
  | { kind: 'discover-effect'; reason: string; pending: string[] }
  | { kind: 'restore-effects'; reason: string; pending: string[] }
  | { kind: 'run-probe'; reason: string }
  | { kind: 'run-recovery'; reason: string }
  | { kind: 'seal-proof'; reason: string }
  | { kind: 'recovered'; reason: string }
  | { kind: 'block-before-effect'; reason: string };

export interface DrillContract {
  run: string;
  phase: DrillPhase;
  decision: DrillDecision;
  /** Every known action, classified into its receipt lifecycle. */
  actions: ActionContract[];
  /** Stages that were started in the journal but never sealed. They are never skipped. */
  interruptedStages: string[];
  baselineSealed: boolean;
  probeSealed: boolean;
  recoverySealed: boolean;
}

export function actionLifecycle(action: ActionHistory, readBackCovered: boolean): ActionLifecycle {
  if (action.applied === null) {
    return readBackCovered ? 'confirmed-noop' : 'intent-only';
  }
  if (action.reverted === null) {
    return 'applied';
  }
  return 'full-revert';
}

/**
 * Classify an action using durable journal state, the durable read-back and any
 * application receipt a fixture read-back just recovered in memory. A durable
 * intent with no journaled apply receipt but a fixture-known application is the
 * lost-acknowledgement state: the effect is real, only its controller receipt
 * is missing. Once a read-back covers an intent-only worker it is a proven
 * no-op and must not be probed again.
 */
export function classifyAction(
  action: ActionHistory,
  readBackCovered: boolean,
  fixtureApplied: ActionHistory['applied'],
): ActionContract {
  const lifecycle: ActionLifecycle = action.applied === null
    ? (fixtureApplied !== null ? 'lost-ack' : actionLifecycle(action, readBackCovered))
    : actionLifecycle(action, readBackCovered);
  return {
    id: action.intent.id,
    instance: action.intent.instance,
    lifecycle,
    appliedDurable: action.applied !== null,
    revertedDurable: action.reverted !== null,
    readBackCovered,
  };
}

function actionsOf(run: Drill): ActionHistory[] {
  return Array.from(run.actions.values());
}

function readBackInstances(run: Drill): Set<string> {
  return new Set(run.readback.map(state => state.instance));
}

function pendingReverts(actions: ActionHistory[]): string[] {
  return actions.filter(action => action.applied !== null && action.reverted === null)
    .map(action => action.intent.id);
}

function unconfirmed(actions: ActionHistory[], covered: Set<string>): string[] {
  // An intent without an apply receipt is unresolved only until a read-back
  // proves whether it ever took effect.
  return actions
    .filter(action => action.applied === null && !covered.has(action.intent.instance))
    .map(action => action.intent.id);
}

/**
 * The authoritative, deterministic advancement rule for a drill.
 *
 * Online execution, journal/archive replay and the recovery checkpoint all
 * derive their answer from this one function. A given projection state has
 * exactly one legal next step; empty or interrupted sample stages are treated
 * as missing evidence and re-run under a fresh stage id rather than skipped.
 */
export function drillDecision(run: Drill): DrillDecision {
  if (run.proof !== null) {
    return { kind: 'recovered', reason: 'recovery proof is sealed; the drill never executes again' };
  }

  const actions = actionsOf(run);
  const covered = readBackInstances(run);
  const baseline = latestEvidence(run, 'baseline');
  if (!baseline) {
    return actions.length === 0
      ? { kind: 'block-before-effect', reason: 'no baseline traffic and no durable effect were recorded' }
      : { kind: 'run-baseline', reason: 'baseline evidence is missing while actions already exist' };
  }

  if (actions.length === 0) {
    return {
      kind: 'block-before-effect',
      reason: 'controller stopped before any fault intent became durable, so no effect can be assumed',
    };
  }

  // Receipt-driven ladder. Each rung has a single legal next step.
  const unconfirmedEffects = unconfirmed(actions, covered);
  if (unconfirmedEffects.length > 0) {
    return {
      kind: 'discover-effect',
      reason: 'read each fixture back to distinguish an intent that never took effect from a lost application receipt',
      pending: unconfirmedEffects,
    };
  }
  const awaitingRevert = pendingReverts(actions);
  if (awaitingRevert.length > 0) {
    return {
      kind: 'restore-effects',
      reason: 'durable effects are still active; revert them in reverse application order',
      pending: awaitingRevert,
    };
  }

  // Every action is fully reverted: only verification traffic remains.
  if (!latestEvidence(run, 'probe')) {
    return { kind: 'run-probe', reason: 'restored workers require a fresh, successful health probe' };
  }
  if (!latestEvidence(run, 'recovery')) {
    return { kind: 'run-recovery', reason: 'the recovery proof still needs fresh full-recipe traffic' };
  }
  return { kind: 'seal-proof', reason: 'all evidence and read-backs are present; publish the atomic recovery proof' };
}

export function drillContract(run: Drill, fixtureApplied: Map<string, ActionHistory['applied']> = new Map()): DrillContract {
  const covered = readBackInstances(run);
  const actions = actionsOf(run)
    .map(action => classifyAction(action, covered.has(action.intent.instance), fixtureApplied.get(action.intent.id) ?? null))
    .sort((a, b) => (a.instance < b.instance ? -1 : a.instance > b.instance ? 1 : 0));
  return {
    run: run.id,
    phase: run.phase,
    decision: drillDecision(run),
    actions,
    interruptedStages: run.stages.filter(stage => stage.sealedSeq === null).map(stage => stage.plan.stage),
    baselineSealed: latestEvidence(run, 'baseline') !== null,
    probeSealed: latestEvidence(run, 'probe') !== null,
    recoverySealed: latestEvidence(run, 'recovery') !== null,
  };
}

/**
 * The phase a decision moves the drill into before its side effect runs.
 * Returns null when the decision performs no phase transition (the run is
 * already in the phase that owns the step).
 */
export function decisionPhase(decision: DrillDecision): DrillPhase | null {
  switch (decision.kind) {
    case 'run-baseline':
      return 'baseline';
    case 'discover-effect':
    case 'restore-effects':
      return 'restoring';
    case 'run-probe':
    case 'run-recovery':
    case 'seal-proof':
      return 'verifying';
    case 'recovered':
    case 'block-before-effect':
      return null;
  }
}

export function isTerminal(decision: DrillDecision): boolean {
  return decision.kind === 'recovered' || decision.kind === 'block-before-effect';
}
