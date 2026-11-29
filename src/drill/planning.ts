import { allows, estimate } from '../capacity/envelope.js';
import type { CapacityView, Envelope } from '../capacity/envelope.js';
import { canonical, ensure } from '../inputs.js';
import { maxRate } from '../load/model.js';
import type { EstimateInput } from '../topology/model.js';
import type { Topology } from '../topology/graph.js';
import type { ChangeTarget, DrillPlan, DrillPreflight, DrillTier, TierOutcome } from './model.js';

export interface ScopeWorker {
  instance: string;
  expectedRate: number;
  generation: string;
}

/** The estimate query implied by a drill plan. */
export function planQuery(plan: DrillPlan): EstimateInput {
  return {
    graph: plan.graph, revision: plan.revision, offered: maxRate(plan.recipe),
    shares: plan.recipe.shares, failedDomains: [], overrides: [],
  };
}

export function verifyObservationSet(topology: Topology, live: readonly CapacityView[]): Map<string, CapacityView> {
  const records = new Map<string, CapacityView>();
  for (const row of live) {
    ensure(topology.instances.has(row.instance) && !records.has(row.instance) &&
      /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/.test(row.generation) &&
      Number.isSafeInteger(row.rate) && row.rate >= 0 && row.rate <= topology.instances.get(row.instance)!.rate,
    'invalid instance observation for the graph revision');
    records.set(row.instance, row);
  }
  ensure(records.size === topology.instances.size, 'stage does not bind every fixture instance');
  return records;
}

/**
 * Bind every worker in the drill's failure domains to the same observation
 * set that produced the baseline envelope. Affected workers must still sit at
 * their graph-declared initial capacity: the reduction is measured against it.
 */
function scopeWorkers(topology: Topology, plan: DrillPlan, views: readonly CapacityView[]): ScopeWorker[] {
  const records = verifyObservationSet(topology, views);
  const scope = topology.resolveScope(plan.domains);
  ensure(scope.length > 0, 'plan does not affect an instance');
  return scope.map(instance => {
    const state = records.get(instance.id)!;
    ensure(state.rate === instance.rate, 'affected worker preflight lacks its initial capacity');
    return { instance: instance.id, expectedRate: state.rate, generation: state.generation };
  });
}

/** Derive one tier's worker changes from a scope bound to a single observation set. */
export function tierTargets(scope: readonly ScopeWorker[], tier: DrillTier): ChangeTarget[] {
  return scope.flatMap(worker => {
    const decrement = Math.max(1, Math.ceil(worker.expectedRate * tier.reductionPpm / 1_000_000));
    const newRate = Math.max(0, worker.expectedRate - decrement);
    return newRate === worker.expectedRate ? [] : [{
      instance: worker.instance, expectedRate: worker.expectedRate, newRate, generation: worker.generation,
    }];
  });
}

function afterEffect(views: readonly CapacityView[], targets: readonly ChangeTarget[]): CapacityView[] {
  const changed = new Map(targets.map(row => [row.instance, row.newRate]));
  return views.map(row => ({ ...row, rate: changed.get(row.instance) ?? row.rate }));
}

/**
 * Evaluate every declared tier, in declaration order, against one baseline
 * envelope. The first eligible tier is selected; when none is eligible the
 * selection is null and no effect may be applied.
 */
export function evaluateTiers(topology: Topology, plan: DrillPlan, baseline: Envelope): DrillPreflight {
  ensure(baseline.graphHash === topology.hash, 'preflight evidence belongs to another graph');
  const offered = maxRate(plan.recipe);
  const baselineAllowed = allows(baseline, offered);
  const scope = baselineAllowed ? scopeWorkers(topology, plan, baseline.instanceEvidence) : [];
  const outcomes = plan.tiers.map((tier, index): TierOutcome => {
    if (!baselineAllowed) {
      return {
        index, reductionPpm: tier.reductionPpm, minRate: tier.minRate, eligible: false,
        reason: 'baseline-below-offered-load', targets: [],
        degradedFingerprint: baseline.fingerprint, maxEntryRate: baseline.maxEntryRate, limiting: baseline.limiting,
      };
    }
    const targets = tierTargets(scope, tier);
    if (targets.length === 0) {
      return {
        index, reductionPpm: tier.reductionPpm, minRate: tier.minRate, eligible: false,
        reason: 'no-affected-workers', targets: [],
        degradedFingerprint: baseline.fingerprint, maxEntryRate: baseline.maxEntryRate, limiting: baseline.limiting,
      };
    }
    const degraded = estimate(topology, planQuery(plan), afterEffect(baseline.instanceEvidence, targets));
    const eligible = allows(degraded, tier.minRate);
    return {
      index, reductionPpm: tier.reductionPpm, minRate: tier.minRate, eligible,
      reason: eligible ? null : 'degraded-below-protected-rate', targets,
      degradedFingerprint: degraded.fingerprint, maxEntryRate: degraded.maxEntryRate, limiting: degraded.limiting,
    };
  });
  return { tiers: outcomes, selected: outcomes.find(row => row.eligible)?.index ?? null };
}

/**
 * Recompute a stored preflight from its baseline observations and require an
 * exact match. A null selection is valid for an execution preflight that
 * recorded an explicit block; callers that need a runnable drill check the
 * selection themselves.
 */
export function verifyStoredPreflight(
  topology: Topology, plan: DrillPlan, baseline: Envelope, stored: DrillPreflight,
): DrillPreflight {
  const expected = evaluateTiers(topology, plan, baseline);
  ensure(canonical(expected) === canonical(stored), 'stored tier preflight differs from its observations');
  return expected;
}

/**
 * Verify pre-tier journals, which stored a single degraded envelope computed
 * from overrides rather than post-effect observations. Returns the equivalent
 * evaluated preflight so the rest of the model sees one representation.
 */
export function verifyLegacyPair(topology: Topology, plan: DrillPlan, base: Envelope, proposed: Envelope): DrillPreflight {
  ensure(base.graphHash === topology.hash && proposed.graphHash === topology.hash,
    'plan evidence belongs to another graph');
  ensure(plan.tiers.length === 1, 'legacy drill must declare exactly one reduction');
  const tier = plan.tiers[0]!;
  const scope = scopeWorkers(topology, plan, base.instanceEvidence);
  const targets = tierTargets(scope, tier);
  ensure(targets.length > 0, 'plan does not affect an instance');
  const input = planQuery(plan);
  const expected = estimate(topology, {
    ...input, overrides: targets.map(row => ({ instance: row.instance, rate: row.newRate })),
  }, base.instanceEvidence);
  ensure(canonical(proposed) === canonical(expected),
    'planned capacity evidence differs from its instance observations');
  ensure(allows(base, input.offered) && allows(proposed, tier.minRate),
    'stored plan does not meet protected capacity');
  const evaluated = evaluateTiers(topology, plan, base);
  ensure(evaluated.selected === 0, 'stored plan does not select its sole reduction tier');
  return evaluated;
}
