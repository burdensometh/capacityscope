import { ensure, fingerprint, key, order } from '../inputs.js';
import type { Topology } from '../topology/graph.js';
import type { EntryShare, EstimateInput } from '../topology/model.js';
import { fromExact, Ratio, ZERO } from './rational.js';
import type { Exact } from './rational.js';

export interface CoefficientCalibration {
  graphHash: string;
  observations: {edge: string; class: string; calls: number; parents: number}[];
  evidence: string;
}

export interface CapacityView {
  instance: string;
  generation: string;
  rate: number;
}

export interface DependencyRow {
  service: string;
  unitDemandPerEntry: Exact;
  entryTraffic: Exact;
  required: Exact;
  effective: Exact;
  headroom: Exact;
  maxEntryRate: Exact | null;
  classVisits: {class: string; perEntry: Exact}[];
  disabled: string[];
  pool?: string;
}

export interface PoolRow {
  pool: string;
  services: string[];
  effective: Exact;
  required: Exact;
  headroom: Exact;
  maxEntryRate: Exact | null;
  disabled: string[];
}

export interface Envelope {
  fmt: 1;
  graph: string;
  revision: number;
  graphHash: string;
  offered: number;
  shares: EntryShare[];
  failedDomains: string[];
  instanceEvidence: CapacityView[];
  calibration: string | null;
  limiting: string[];
  maxEntryRate: Exact | null;
  exploredEdges: number;
  rows: DependencyRow[];
  pools?: PoolRow[];
  fingerprint: string;
}

function aggregate(target: Map<string, Ratio>, id: string, value: Ratio): void {
  if (value.n !== 0n) {
    target.set(id, (target.get(id) ?? ZERO).add(value));
  }
}

function calibrationFor(topology: Topology, calibration: CoefficientCalibration | undefined): Map<string, Ratio> {
  const signatures = new Map(topology.graph.edges.map(edge => [key(edge.id, edge.class), true]));
  const result = new Map<string, Ratio>();
  if (!calibration) {
    return result;
  }
  ensure(calibration.graphHash === topology.hash, 'calibration belongs to a different graph');
  for (const row of calibration.observations) {
    ensure(Number.isSafeInteger(row.parents) && row.parents > 0 && Number.isSafeInteger(row.calls) && row.calls >= 0,
      'invalid calibration counts');
    const id = key(row.edge, row.class);
    ensure(signatures.has(id) && !result.has(id), 'calibration edge or class is not unique in this graph');
    result.set(id, new Ratio(BigInt(row.calls), BigInt(row.parents)));
  }
  return result;
}

export function estimate(
  topology: Topology,
  input: EstimateInput,
  live: CapacityView[] = [],
  calibration?: CoefficientCalibration,
): Envelope {
  const failed = new Set(topology.resolveScope(input.failedDomains).map(row => row.id));
  const overrides = new Map(input.overrides.map(row => [row.instance, row.rate]));
  for (const id of overrides.keys()) {
    ensure(topology.instances.has(id), 'unknown capacity override ' + id);
  }
  const measured = new Map(live.map(row => [row.instance, row]));
  const available = new Map<string, Ratio>();
  const remaining = new Map<string, string[]>();
  for (const instance of topology.graph.instances) {
    const rate = failed.has(instance.id) ? 0 : overrides.get(instance.id) ?? measured.get(instance.id)?.rate ?? instance.rate;
    if (rate === 0) {
      const disabled = remaining.get(instance.service) ?? [];
      disabled.push(instance.id);
      remaining.set(instance.service, disabled);
    }
    aggregate(available, instance.service, Ratio.whole(rate).divide(Ratio.whole(instance.cost)));
  }
  const perService = new Map<string, Map<string, Ratio>>();
  function addVisit(service: string, kind: string, count: Ratio): void {
    if (count.n === 0n) {
      return;
    }
    const tally = perService.get(service) ?? new Map<string, Ratio>();
    aggregate(tally, kind, count);
    perService.set(service, tally);
  }
  const weight = input.shares.reduce((acc, row) => acc + BigInt(row.weight), 0n);
  ensure(weight > 0n, 'at least one entry share is required');
  const incoming = new Map<string, Ratio>();
  for (const row of input.shares) {
    const entry = topology.entry(row.entry);
    const share = new Ratio(BigInt(row.weight), weight);
    addVisit(entry.service, entry.class, share);
    aggregate(incoming, entry.service, share);
  }

  const coefficients = calibrationFor(topology, calibration);
  let exploredEdges = 0;
  for (const node of topology.ordered) {
    const visits = perService.get(node);
    if (!visits) {
      continue;
    }
    for (const edge of topology.outgoing.get(node) ?? []) {
      exploredEdges += 1;
      const count = visits.get(edge.class);
      if (!count) {
        continue;
      }
      const coefficient = coefficients.get(key(edge.id, edge.class)) ?? Ratio.decimal(edge.coefficient);
      const target = (available.get(edge.to)?.n ?? 0n) > 0n ? edge.to : edge.fallback ?? edge.to;
      addVisit(target, edge.class, count.multiply(coefficient));
    }
  }

  // A shared pool is a single supply. Its workers are counted once: every member
  // dependency draws on the same effective rate, the same failed/removed workers,
  // and the same headroom, while each dependency keeps its own demand figures.
  const pooled = topology.pools.size > 0;
  const members = new Map<string, string[]>();
  for (const service of Array.from(topology.services.keys()).sort(order)) {
    const id = topology.poolOfService.get(service) ?? service;
    const rows = members.get(id) ?? [];
    rows.push(service);
    members.set(id, rows);
  }
  const unitEffective = new Map<string, Ratio>();
  const unitVisits = new Map<string, Ratio>();
  const unitDisabled = new Map<string, string[]>();
  for (const [unit, services] of members) {
    let effective = ZERO;
    let visits = ZERO;
    const disabled: string[] = [];
    for (const service of services) {
      effective = effective.add(available.get(service) ?? ZERO);
      visits = visits.add(perServiceVisits(perService, service));
      disabled.push(...(remaining.get(service) ?? []));
    }
    unitEffective.set(unit, effective);
    unitVisits.set(unit, visits);
    unitDisabled.set(unit, disabled.sort(order));
  }

  const limiting: string[] = [];
  let max: Ratio | undefined;
  for (const unit of Array.from(members.keys()).sort(order)) {
    const visits = unitVisits.get(unit) ?? ZERO;
    if (visits.n === 0n) {
      continue;
    }
    const limit = (unitEffective.get(unit) ?? ZERO).divide(visits);
    if (!max || limit.compare(max) <= 0) {
      if (!max || limit.compare(max) < 0) {
        max = limit;
        limiting.length = 0;
      }
      limiting.push(unit);
    }
  }

  const offered = Ratio.whole(input.offered);
  const rows = Array.from(topology.services.keys()).sort(order).map(service => {
    const classes = Array.from(perService.get(service) ?? []).sort(([a], [b]) => order(a, b));
    const visits = classes.reduce((acc, [, n]) => acc.add(n), ZERO);
    const pool = topology.poolOfService.get(service);
    // Pool members see the same once-counted shared supply. Their demand stays
    // separate, and the shared limit applies to each of them.
    const effective = pool === undefined ? available.get(service) ?? ZERO : unitEffective.get(pool) ?? ZERO;
    const required = visits.multiply(offered);
    const sharedVisits = pool === undefined ? visits : unitVisits.get(pool) ?? ZERO;
    const sharedRequired = sharedVisits.multiply(offered);
    const maxEntryRate = sharedVisits.n === 0n ? null : effective.divide(sharedVisits);
    return {
      service,
      unitDemandPerEntry: visits.json(),
      entryTraffic: (incoming.get(service) ?? ZERO).multiply(offered).json(),
      required: required.json(),
      effective: effective.json(),
      headroom: effective.subtract(sharedRequired).json(),
      maxEntryRate: maxEntryRate?.json() ?? null,
      classVisits: classes.map(([kind, count]) => ({ class: kind, perEntry: count.json() })),
      disabled: (remaining.get(service) ?? []).sort(order),
      ...(pool === undefined ? {} : { pool }),
    };
  });
  const poolRows: PoolRow[] = [];
  if (pooled) {
    for (const [unit, services] of members) {
      if (!topology.pools.has(unit)) {
        continue;
      }
      const effective = unitEffective.get(unit) ?? ZERO;
      const visits = unitVisits.get(unit) ?? ZERO;
      const required = visits.multiply(offered);
      poolRows.push({
        pool: unit,
        services: [...services].sort(order),
        effective: effective.json(),
        required: required.json(),
        headroom: effective.subtract(required).json(),
        maxEntryRate: visits.n === 0n ? null : effective.divide(visits).json(),
        disabled: unitDisabled.get(unit) ?? [],
      });
    }
    poolRows.sort((a, b) => order(a.pool, b.pool));
  }
  const entryRate = max as Ratio | undefined;
  const output: Omit<Envelope, 'fingerprint'> = {
    fmt: 1,
    graph: input.graph,
    revision: topology.graph.revision,
    graphHash: topology.hash,
    offered: input.offered,
    shares: input.shares,
    failedDomains: [...input.failedDomains].sort(order),
    instanceEvidence: [...live].sort((a, b) => order(a.instance, b.instance)),
    calibration: calibration?.evidence ?? null,
    limiting,
    maxEntryRate: entryRate?.json() ?? null,
    exploredEdges,
    rows,
    ...(pooled ? { pools: poolRows } : {}),
  };
  return { ...output, fingerprint: fingerprint('capacityscope/envelope/v1', output) };
}

function perServiceVisits(perService: Map<string, Map<string, Ratio>>, service: string): Ratio {
  return Array.from(perService.get(service) ?? []).reduce((acc, [, n]) => acc.add(n), ZERO);
}

export function allows(envelope: Envelope, targetRate: number): boolean {
  return envelope.maxEntryRate !== null && fromExact(envelope.maxEntryRate).compare(Ratio.whole(targetRate)) >= 0;
}

export function compareEnvelope(base: Envelope, affected: Envelope) {
  ensure(base.graphHash === affected.graphHash, 'envelopes refer to different graph revisions');
  const original = new Map(base.rows.map(row => [row.service, row]));
  const dependencies = affected.rows.flatMap(row => {
    const before = original.get(row.service)!;
    const headroom = fromExact(row.headroom).subtract(fromExact(before.headroom));
    const demand = fromExact(row.required).subtract(fromExact(before.required));
    const available = fromExact(row.effective).subtract(fromExact(before.effective));
    return headroom.n === 0n && demand.n === 0n && available.n === 0n
      ? [] : [{ service: row.service, demand: demand.json(), available: available.json(), headroom: headroom.json() }];
  });
  return { before: base.fingerprint, after: affected.fingerprint, dependencies };
}
