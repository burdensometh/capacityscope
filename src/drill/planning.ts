import { allows, estimate } from '../capacity/envelope.js';
import type { CapacityView, Envelope } from '../capacity/envelope.js';
import { canonical, ensure } from '../inputs.js';
import { maxRate } from '../load/model.js';
import type { Topology } from '../topology/graph.js';
import { assertEntryGateRequirements } from '../evidence/gates.js';
import type { DrillPlan } from './model.js';

export function verifyInitialPair(topology: Topology, plan: DrillPlan, base: Envelope, proposed: Envelope): void {
  ensure(base.graphHash === topology.hash && proposed.graphHash === topology.hash, 'plan evidence belongs to another graph');
  assertEntryGateRequirements(topology, plan.entryGates);
  const states = verifyObservationSet(topology, base.instanceEvidence);
  const expected = topology.resolveScope(plan.domains).map(instance => {
    const state = states.get(instance.id)!;
    ensure(state.rate === instance.rate, 'affected worker preflight lacks its initial capacity');
    const decrement = Math.max(1, Math.ceil(state.rate * plan.reductionPpm / 1_000_000));
    return { instance: state.instance, rate: Math.max(0, state.rate - decrement) };
  });
  ensure(expected.length > 0, 'plan does not affect an instance');
  const input = {
    graph: plan.graph, revision: plan.revision, offered: maxRate(plan.recipe),
    shares: plan.recipe.shares, failedDomains: [], overrides: [],
  };
  const original = estimate(topology, input, base.instanceEvidence);
  const changed = estimate(topology, { ...input, overrides: expected }, base.instanceEvidence);
  ensure(canonical(base) === canonical(original) && canonical(proposed) === canonical(changed),
    'planned capacity evidence differs from its instance observations');
  ensure(allows(original, input.offered) && allows(changed, plan.minRate), 'stored plan does not meet protected capacity');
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
