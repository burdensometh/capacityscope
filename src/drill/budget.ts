import type { Clock } from '../clock.js';
import { ensure, identifier, integer } from '../inputs.js';

/**
 * Durable evidence for the persistent fault effect budget.
 *
 * `deadlineUtc` keeps the original v1 wall-clock cutoff that is also carried by
 * every action intent. The remaining fields anchor that same budget to a trusted
 * boot generation and a monotonic reading, so a wall-clock rollback cannot extend
 * the budget while the controller stays inside one boot.
 */
export interface EffectBudget {
  v: 1;
  run: string;
  ttlMs: number;
  bootGeneration: string;
  monotonicAnchor: number;
  monotonicDeadline: number;
  wallAnchorUtc: number;
  deadlineUtc: number;
}

export type BudgetReason =
  | 'active'
  | 'deadline-elapsed'
  | 'boot-generation-changed'
  | 'legacy-wall-deadline-elapsed'
  | 'legacy-pending';

export interface BudgetDecision {
  reason: BudgetReason;
  expired: boolean;
  detail: string;
  observed: {
    bootGeneration: string;
    monotonic: number | null;
    nowUtc: number;
  };
  budget: EffectBudget | null;
  legacyDeadlineUtc: number | null;
}

export function effectBudget(input: unknown): EffectBudget {
  const data = input as Record<string, unknown>;
  ensure(data && typeof data === 'object', 'effect budget must be an object');
  const ttlMs = integer(data.ttlMs, 'effect time limit', 250, 120_000);
  const monotonicAnchor = integer(data.monotonicAnchor, 'monotonic anchor', 0, Number.MAX_SAFE_INTEGER);
  const monotonicDeadline = integer(data.monotonicDeadline, 'monotonic deadline', 0, Number.MAX_SAFE_INTEGER);
  const wallAnchorUtc = integer(data.wallAnchorUtc, 'wall anchor', 0, Number.MAX_SAFE_INTEGER);
  const deadlineUtc = integer(data.deadlineUtc, 'deadline', 0, Number.MAX_SAFE_INTEGER);
  ensure(monotonicDeadline - monotonicAnchor === ttlMs && deadlineUtc - wallAnchorUtc === ttlMs,
    'effect budget anchors do not match its time limit');
  return {
    v: 1,
    run: identifier(data.run, 'budget run'),
    ttlMs,
    bootGeneration: identifier(data.bootGeneration, 'boot generation'),
    monotonicAnchor,
    monotonicDeadline,
    wallAnchorUtc,
    deadlineUtc,
  };
}

export function openBudget(run: string, ttlMs: number, clock: Clock): EffectBudget {
  // Monotonic clocks (e.g. performance.now()) are fractional; round the anchor
  // and derive the deadline by integer addition so the journaled evidence is
  // exact and survives the journal's integer frame validation.
  const monotonicAnchor = Math.round(clock.monotonic());
  const wallAnchorUtc = clock.now();
  return {
    v: 1,
    run,
    ttlMs,
    bootGeneration: clock.bootGeneration(),
    monotonicAnchor,
    monotonicDeadline: monotonicAnchor + ttlMs,
    wallAnchorUtc,
    deadlineUtc: wallAnchorUtc + ttlMs,
  };
}

/**
 * Decide whether a persisted effect budget still holds after a controller
 * restart. A budget anchored inside the current boot is judged solely on the
 * monotonic clock, so rolling the wall clock backwards cannot buy more fault
 * time. A budget from a prior boot generation cannot prove its remaining time
 * and is revoked immediately. Journals written before clock-generation evidence
 * existed fall back to their original v1 UTC cutoff.
 */
export function judgeBudget(
  budget: EffectBudget | null,
  clock: Clock,
  legacyDeadlineUtc: number | null = null,
): BudgetDecision {
  const bootGeneration = clock.bootGeneration();
  const nowUtc = clock.now();
  if (budget === null) {
    const expired = legacyDeadlineUtc !== null && legacyDeadlineUtc <= nowUtc;
    return {
      reason: expired ? 'legacy-wall-deadline-elapsed' : 'legacy-pending',
      expired,
      detail: expired
        ? 'v1 wall-clock cutoff ' + legacyDeadlineUtc + ' elapsed at ' + nowUtc +
          '; no clock-generation evidence is available'
        : 'no clock-generation evidence; relying on the v1 wall-clock cutoff',
      observed: { bootGeneration, monotonic: null, nowUtc },
      budget: null,
      legacyDeadlineUtc,
    };
  }
  const monotonic = clock.monotonic();
  const observed = { bootGeneration, monotonic, nowUtc };
  if (budget.bootGeneration !== bootGeneration) {
    return {
      reason: 'boot-generation-changed',
      expired: true,
      detail: 'controller booted into generation ' + bootGeneration +
        ' but the effect budget was anchored to ' + budget.bootGeneration +
        '; remaining fault time cannot be proven across boot generations',
      observed,
      budget,
      legacyDeadlineUtc: null,
    };
  }
  if (monotonic >= budget.monotonicDeadline) {
    return {
      reason: 'deadline-elapsed',
      expired: true,
      detail: 'monotonic effect deadline elapsed inside boot generation ' + bootGeneration,
      observed,
      budget,
      legacyDeadlineUtc: null,
    };
  }
  return {
    reason: 'active',
    expired: false,
    detail: 'effect budget remains provable inside boot generation ' + bootGeneration,
    observed,
    budget,
    legacyDeadlineUtc: null,
  };
}
