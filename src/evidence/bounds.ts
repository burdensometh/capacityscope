import { fingerprint, key, order } from '../inputs.js';
import type { WorkCounts } from '../fixture/counters.js';
import type { Attempt, SampleBlock, StagePlan } from '../load/model.js';
import type { Topology } from '../topology/graph.js';

/**
 * The fixture finishes its handler even when the controller's per-attempt
 * timeout fires before the response arrives.  That work is real, but it is not
 * in the response trace.  These helpers turn a sealed stage into a provable
 * interval per dependency:
 *
 *   lower  confirmed occupancy: response-trace units plus any aligned live
 *          counter units observed beyond the trace.  A counter that covers
 *          traced work only contributes its surplus, so overlap counts once.
 *   upper  traced units plus an allowance for responses that vanished.  That
 *          allowance is bounded by the plan's path ceilings (per-edge
 *          coefficients and per-service fanout propagated along the DAG) over
 *          the attempts that were actually launched, and it is joined with the
 *          counter surplus by `max` so a counter-confirmed unit is never
 *          counted twice.
 *
 * A counter row that cannot be reconciled with the trace — a different boot
 * generation or an unknown instance — is a source mismatch and is reported as
 * unaligned instead of being folded into the interval.  When nothing is
 * unknown and every source aligns, the interval collapses to the original
 * exact trace result.
 */

export interface DependencyBound {
  service: string;
  /** Original response-trace work units, preserved for fully covered stages. */
  traced: number;
  /** Work units confirmed by trace plus aligned counter surplus. */
  confirmed: number;
  /** Aligned live-counter units observed beyond the trace (deduplicated). */
  counterExtra: number;
  lower: number;
  upper: number;
  /** Upper minus lower: work the plan permits but the trace did not confirm. */
  unknown: number;
  exact: boolean;
  aligned: boolean;
  unresolvedAttempts: number;
  /** Largest work-unit cost one vanished attempt could add for this dependency. */
  maxUnitsPerAttempt: number;
}

export interface StageBounds {
  run: string;
  stage: string;
  traced: number;
  confirmed: number;
  lower: number;
  upper: number;
  exact: boolean;
  aligned: boolean;
  complete: boolean;
  unresolvedAttempts: number;
  unresolvedSamples: number;
  dependencies: DependencyBound[];
  fingerprint: string;
}

export interface BoundDelta {
  service: string;
  /** Original exact trace difference, kept for fully covered stages. */
  units: number;
  lower: number;
  upper: number;
  exact: boolean;
  aligned: boolean;
  direction: Direction;
}

export type Direction = 'increase' | 'decrease' | 'unchanged' | 'indeterminate' | 'unaligned';

interface InstanceTrace {
  service: string;
  units: number;
}

interface Accumulator {
  traced: Map<string, number>;
  instances: Map<string, InstanceTrace>;
  instanceGenerations: Map<string, Set<string>>;
  unknownCap: Map<string, number>;
  unresolved: Map<string, number>;
  maxCap: Map<string, number>;
}

function capacityOf(edge: { coefficient: string }): number {
  // `callCount` returns `whole` plus at most one extra call when the fraction is
  // nonzero, so ceil(coefficient) bounds the calls of a single edge.
  return Math.ceil(Number(edge.coefficient));
}

/**
 * Upper bound on visits to every service for one request entering
 * `entryService`.  Both the primary and fallback target of an edge are counted:
 * a request whose primary fails may visit both, and every request class is
 * followed, so the result is an over-approximation.  The service graph is
 * acyclic over both targets, so a single topological pass suffices.  Values
 * saturate far above the per-attempt ceiling to avoid overflow.
 */
export function visitCeilings(topology: Topology, entryService: string): Map<string, number> {
  const saturation = 1_000_000_000;
  const fanout = (service: string): number => Math.max(1, topology.byService.get(service)?.length ?? 0);
  const values = new Map<string, number>();
  const grow = (id: string, amount: number): void => {
    values.set(id, Math.min(saturation, (values.get(id) ?? 0) + amount));
  };
  // A single logical call to a service may walk all of its peer instances when
  // earlier ones fail, so even the entry visit is bounded by its fanout.
  values.set(entryService, fanout(entryService));
  for (const node of topology.ordered) {
    const current = values.get(node);
    if (current === undefined || current === 0) {
      continue;
    }
    for (const edge of topology.outgoing.get(node) ?? []) {
      const calls = capacityOf(edge);
      if (calls <= 0) {
        continue;
      }
      grow(edge.to, current * calls * fanout(edge.to));
      if (edge.fallback !== null) {
        grow(edge.fallback, current * calls * fanout(edge.fallback));
      }
    }
  }
  return values;
}

function serviceCost(topology: Topology, service: string): number {
  const rows = topology.byService.get(service) ?? [];
  return rows.reduce((max, row) => Math.max(max, row.cost), 1);
}

/**
 * An attempt whose terminal fixture response never reached the controller, or
 * that carries a child visit whose response was lost to an unreachable peer.
 * Such an attempt may have completed work that the trace cannot show.
 */
export function unresolved(attempt: Attempt): boolean {
  if (attempt.outcome === 'timeout' || attempt.outcome === 'aborted') {
    return true;
  }
  return attempt.visits.some(visit => visit.outcome === 'unavailable' && visit.instance !== 'unrouted');
}

function accumulate(acc: Accumulator, topology: Topology, block: SampleBlock): void {
  const ceilings = new Map<string, Map<string, number>>();
  const ceilingFor = (entryService: string): Map<string, number> => {
    let row = ceilings.get(entryService);
    if (row === undefined) {
      row = visitCeilings(topology, entryService);
      ceilings.set(entryService, row);
    }
    return row;
  };
  for (const sample of block.rows) {
    const entry = topology.entry(sample.entry);
    for (const attempt of sample.attempts) {
      for (const visit of attempt.visits) {
        if (visit.instance === 'unrouted') {
          continue;
        }
        acc.traced.set(visit.service, (acc.traced.get(visit.service) ?? 0) + visit.units);
        const id = key(visit.instance, visit.generation);
        const known = acc.instances.get(id);
        if (known === undefined) {
          acc.instances.set(id, { service: visit.service, units: visit.units });
        } else {
          known.units += visit.units;
        }
        const generations = acc.instanceGenerations.get(visit.instance) ?? new Set<string>();
        generations.add(visit.generation);
        acc.instanceGenerations.set(visit.instance, generations);
      }
      if (!unresolved(attempt)) {
        continue;
      }
      const reach = ceilingFor(entry.service);
      for (const service of topology.services.keys()) {
        // The path ceiling is the only safe per-service limiter: the fixture's
        // per-invocation return cap says nothing about nested aggregate work.
        const visits = reach.get(service) ?? 0;
        if (visits <= 0) {
          continue;
        }
        const cap = visits * serviceCost(topology, service);
        let seen = 0;
        for (const visit of attempt.visits) {
          if (visit.service === service) {
            seen += visit.units;
          }
        }
        acc.unknownCap.set(service, (acc.unknownCap.get(service) ?? 0) + Math.max(0, cap - seen));
        acc.unresolved.set(service, (acc.unresolved.get(service) ?? 0) + 1);
        acc.maxCap.set(service, Math.max(acc.maxCap.get(service) ?? 0, cap));
      }
    }
  }
}

interface CounterSummary {
  extra: Map<string, number>;
  unaligned: Set<string>;
  /** A counter row could not be attributed to any known instance. */
  unattributable: boolean;
}

function counterSummary(topology: Topology, acc: Accumulator, counters: readonly WorkCounts[]): CounterSummary {
  const extra = new Map<string, number>();
  const unaligned = new Set<string>();
  let unattributable = false;
  for (const row of counters) {
    const traced = acc.instances.get(key(row.instance, row.generation));
    if (traced !== undefined) {
      // The counter covers traced work: only its surplus is new occupancy.
      const beyond = Math.max(0, row.units - traced.units);
      if (beyond > 0) {
        extra.set(traced.service, (extra.get(traced.service) ?? 0) + beyond);
      }
      continue;
    }
    const instance = topology.instances.get(row.instance);
    if (instance === undefined) {
      unattributable = true;
      continue;
    }
    const generations = acc.instanceGenerations.get(row.instance);
    if (generations !== undefined) {
      // The instance appears in the trace only under another boot generation.
      unaligned.add(instance.service);
      continue;
    }
    // No traced response for this instance at all: the counter is the sole
    // source and its units are confirmed occupancy, counted once.
    if (row.units > 0) {
      extra.set(instance.service, (extra.get(instance.service) ?? 0) + row.units);
    }
  }
  return { extra, unaligned, unattributable };
}

export function stageBounds(
  topology: Topology,
  plan: StagePlan,
  block: SampleBlock,
  counters: readonly WorkCounts[] | null = null,
): StageBounds {
  const acc: Accumulator = {
    traced: new Map(), instances: new Map(), instanceGenerations: new Map(),
    unknownCap: new Map(), unresolved: new Map(), maxCap: new Map(),
  };
  accumulate(acc, topology, block);
  const summary = counters === null ? null : counterSummary(topology, acc, counters);
  const dependencies: DependencyBound[] = Array.from(topology.services.keys()).sort(order).map(service => {
    const traced = acc.traced.get(service) ?? 0;
    const extra = summary?.extra.get(service) ?? 0;
    const ceiling = acc.unknownCap.get(service) ?? 0;
    const aligned = !(summary?.unaligned.has(service) ?? false) && !(summary?.unattributable ?? false);
    // Confirmed occupancy is trace plus aligned counter surplus.  The plan's
    // path ceiling already upper-bounds every unit a vanished response could
    // have produced, so the two sources are joined by `max` rather than added:
    // counter surplus is a subset of that ceiling and must not be counted twice.
    const lower = traced + extra;
    const upper = traced + Math.max(ceiling, extra);
    const unknown = upper - lower;
    return {
      service, traced, confirmed: lower, counterExtra: extra, lower, upper, unknown,
      // Collapsed to the original trace only: no unknown work, no counter
      // surplus and every source reconciled.
      exact: unknown === 0 && extra === 0 && aligned && block.complete,
      aligned, unresolvedAttempts: acc.unresolved.get(service) ?? 0,
      maxUnitsPerAttempt: acc.maxCap.get(service) ?? 0,
    };
  });
  let unresolvedAttempts = 0;
  let unresolvedSamples = 0;
  for (const sample of block.rows) {
    if (sample.attempts.some(unresolved)) {
      unresolvedSamples += 1;
    }
    for (const attempt of sample.attempts) {
      if (unresolved(attempt)) {
        unresolvedAttempts += 1;
      }
    }
  }
  const data = {
    traced: dependencies.reduce((sum, row) => sum + row.traced, 0),
    confirmed: dependencies.reduce((sum, row) => sum + row.confirmed, 0),
    lower: dependencies.reduce((sum, row) => sum + row.lower, 0),
    upper: dependencies.reduce((sum, row) => sum + row.upper, 0),
    exact: dependencies.every(row => row.exact) && block.complete && !(summary?.unattributable ?? false),
    aligned: !(summary?.unattributable ?? false) && dependencies.every(row => row.aligned),
    complete: block.complete, unresolvedAttempts, unresolvedSamples, dependencies,
  };
  const stored = { run: block.run, stage: block.stage, ...data };
  return { ...stored, fingerprint: fingerprint('capacityscope/stage-bounds/v1', { run: plan.run, stage: plan.stage, graphHash: block.graphHash, ...data }) };
}

function directionOf(lower: number, upper: number, aligned: boolean): Direction {
  if (!aligned) {
    return 'unaligned';
  }
  if (lower > 0) {
    return 'increase';
  }
  if (upper < 0) {
    return 'decrease';
  }
  if (lower === 0 && upper === 0) {
    return 'unchanged';
  }
  return 'indeterminate';
}

function emptyBound(service: string): DependencyBound {
  return {
    service, traced: 0, confirmed: 0, counterExtra: 0, lower: 0, upper: 0, unknown: 0,
    exact: true, aligned: true, unresolvedAttempts: 0, maxUnitsPerAttempt: 0,
  };
}

/**
 * Two-stage interval difference.  `units` always carries the original exact
 * trace difference; `lower`/`upper` bracket it.  A change conclusion is only
 * stated when the whole interval lies on one side of zero.
 */
export function compareBounds(before: StageBounds, after: StageBounds) {
  const prior = new Map(before.dependencies.map(row => [row.service, row]));
  const later = new Map(after.dependencies.map(row => [row.service, row]));
  const services = Array.from(new Set([...prior.keys(), ...later.keys()])).sort(order);
  const dependencies: BoundDelta[] = services.map(service => {
    const old = prior.get(service) ?? emptyBound(service);
    const next = later.get(service) ?? emptyBound(service);
    const units = next.traced - old.traced;
    const lower = next.lower - old.upper;
    const upper = next.upper - old.lower;
    const aligned = old.aligned && next.aligned;
    const exact = old.exact && next.exact;
    return { service, units, lower, upper, exact, aligned, direction: directionOf(lower, upper, aligned) };
  });
  return {
    units: after.traced - before.traced,
    lower: after.lower - before.upper,
    upper: after.upper - before.lower,
    exact: before.exact && after.exact,
    aligned: before.aligned && after.aligned,
    direction: directionOf(after.lower - before.upper, after.upper - before.lower, before.aligned && after.aligned),
    unresolved: { before: before.unresolvedAttempts, after: after.unresolvedAttempts },
    dependencies,
  };
}
