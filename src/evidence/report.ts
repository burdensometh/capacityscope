import { estimate } from '../capacity/envelope.js';
import { fromExact, Ratio } from '../capacity/rational.js';
import type { Envelope, CoefficientCalibration } from '../capacity/envelope.js';
import type { Visit } from '../fixture/protocol.js';
import { canonical, ensure, fingerprint, key, order } from '../inputs.js';
import { maxRate } from '../load/model.js';
import type { Sample, SampleBlock, StagePlan } from '../load/model.js';
import { schedule } from '../load/schedule.js';
import type { Scheduled } from '../load/schedule.js';
import type { BlockRef } from '../store/blocks.js';
import type { Topology } from '../topology/graph.js';
import type { DependencyEvidence, EvidenceBundle } from './model.js';
import { TraceCheck } from './trace.js';

function quantile(input: number[], p: number): number | null {
  return input.length === 0 ? null : input[Math.ceil(input.length * p) - 1]!;
}

function checkSample(sample: Sample, planned: Scheduled, plan: StagePlan): void {
  ensure(sample.ordinal === planned.ordinal && sample.request === planned.request &&
    sample.scheduled === planned.scheduled && sample.entry === planned.entry, 'sample schedule identity differs');
  ensure(sample.attempts.length <= plan.maxAttempts, 'sample exceeds attempt budget');
  if (sample.outcome === 'drop') {
    ensure(sample.attempts.length === 0 && (sample.reason === 'aborted' || sample.reason === 'concurrency' || sample.reason === 'lateness'),
      'dropped sample contains incompatible attempt data');
    return;
  }
  ensure(sample.reason === null &&
    (sample.outcome === 'aborted' || sample.attempts.at(-1)?.outcome === sample.outcome),
  'request terminal result differs from attempt result');
  for (let i = 0; i < sample.attempts.length; i += 1) {
    const attempt = sample.attempts[i]!;
    ensure(attempt.number === i + 1 && Number.isSafeInteger(attempt.elapsed) && attempt.elapsed >= 0 &&
      Number.isSafeInteger(attempt.started) && attempt.started >= 0 && Array.isArray(attempt.visits),
    'invalid attempt timing or sequence');
  }
}

type InstanceStats = DependencyEvidence['annotated'][number];

function summarizeVisit(
  topology: Topology,
  byService: Map<string, DependencyEvidence>,
  byInstance: Map<string, InstanceStats>,
  visit: Visit,
): void {
  const summary = byService.get(visit.service);
  ensure(summary, 'sample refers to an unrecognized service: ' + visit.service);
  const instance = topology.instances.get(visit.instance);
  if (visit.instance !== 'unrouted') {
    ensure(instance?.service === visit.service && (visit.units === 0 || visit.units === instance.cost),
      'sample has mismatched worker identity or work units');
  } else {
    ensure(visit.outcome === 'unavailable' && visit.units === 0, 'unrouted service did work');
  }
  summary.calls += 1;
  summary.workUnits += visit.units;
  summary.healthy += Number(visit.outcome === 'ok');
  summary.failures += Number(visit.outcome !== 'ok');
  summary.paused += Number(visit.outcome === 'paused');
  summary.overloaded += Number(visit.outcome === 'overload');
  summary.fallback += Number(visit.fallback);
  const id = key(visit.service, visit.instance, visit.generation);
  let bucket = byInstance.get(id);
  if (bucket === undefined) {
    bucket = { instance: visit.instance, generation: visit.generation, calls: 0, workUnits: 0 };
    byInstance.set(id, bucket);
    summary.annotated.push(bucket);
  }
  bucket.calls += 1;
  bucket.workUnits += visit.units;
}

export function deriveEnvelope(topology: Topology, plan: StagePlan): Envelope {
  return estimate(topology, {
    graph: topology.graph.id,
    revision: topology.graph.revision,
    shares: plan.shares,
    offered: maxRate(plan),
    failedDomains: [],
    overrides: [],
  });
}

export function publishEvidence(
  topology: Topology,
  plan: StagePlan,
  ref: BlockRef,
  block: SampleBlock,
  envelope: Envelope,
): EvidenceBundle {
  ensure(plan.run === block.run && plan.stage === block.stage && plan.graphHash === block.graphHash &&
    plan.graphHash === envelope.graphHash, 'evidence inputs are from different phases or graphs');
  const offered = schedule(plan.pace, plan.shares);
  ensure(offered.length === block.rows.length, 'sample coverage does not match scheduled request count');
  const prediction = new Map(envelope.rows.map(row => [row.service, fromExact(row.unitDemandPerEntry)]));
  const dependencies: DependencyEvidence[] = Array.from(topology.services.keys()).sort(order).map(service => ({
    service, calls: 0, workUnits: 0, healthy: 0, failures: 0, paused: 0, overloaded: 0, fallback: 0,
    predictedVisits: (prediction.get(service) ?? Ratio.whole(0)).multiply(Ratio.whole(offered.length)).json(),
    annotated: [],
  }));
  const byService = new Map(dependencies.map(row => [row.service, row]));
  const byInstance = new Map<string, InstanceStats>();
  const timing: number[] = [];
  const trace = new TraceCheck(topology, envelope.instanceEvidence);
  const counts = { ok: 0, failed: 0, timeout: 0, drop: 0, aborted: 0 };
  let launched = 0;
  let attempts = 0;
  for (let i = 0; i < block.rows.length; i += 1) {
    const sample = block.rows[i]!;
    checkSample(sample, offered[i]!, plan);
    trace.verify(sample);
    ensure(Object.hasOwn(counts, sample.outcome), 'invalid request terminal result');
    counts[sample.outcome] += 1;
    if (sample.attempts.length > 0) {
      launched += 1;
      timing.push(sample.attempts.reduce((acc, attempt) => acc + attempt.elapsed, 0));
    }
    attempts += sample.attempts.length;
    for (const attempt of sample.attempts) {
      for (const visit of attempt.visits) {
        summarizeVisit(topology, byService, byInstance, visit);
      }
    }
  }
  for (const row of dependencies) {
    row.annotated.sort((a, b) => order(key(a.instance, a.generation), key(b.instance, b.generation)));
  }
  timing.sort((a, b) => a - b);
  const data: Omit<EvidenceBundle, 'fingerprint'> = {
    v: 1, run: block.run, stage: block.stage, phase: plan.phase,
    graphHash: block.graphHash, blockDigest: ref.digest,
    planFingerprint: fingerprint('capacityscope/stage/v1', plan),
    estimate: envelope.fingerprint, startedAt: block.startedAt, duration: block.duration, complete: block.complete,
    offered: offered.length, launched, attempts, ...counts,
    p50Ms: quantile(timing, 0.50), p95Ms: quantile(timing, 0.95), dependencies,
  };
  return { ...data, fingerprint: fingerprint('capacityscope/evidence/v1', data) };
}

export function compareEvidence(before: EvidenceBundle, after: EvidenceBundle) {
  ensure(before.graphHash === after.graphHash, 'stages used different graphs');
  const base = new Map(before.dependencies.map(row => [row.service, row]));
  return {
    before: before.fingerprint,
    after: after.fingerprint,
    beforeSuccessPpm: successPpm(before),
    afterSuccessPpm: successPpm(after),
    dependencies: after.dependencies.map(row => {
      const old = base.get(row.service)!;
      return {
        service: row.service,
        calls: row.calls - old.calls,
        units: row.workUnits - old.workUnits,
        fallback: row.fallback - old.fallback,
        failures: row.failures - old.failures,
      };
    }),
  };
}

export function successPpm(row: EvidenceBundle): number {
  return row.offered === 0 ? 0 : Math.floor(row.ok * 1_000_000 / row.offered);
}

export function calibration(topology: Topology, bundle: EvidenceBundle, block: SampleBlock): CoefficientCalibration {
  ensure(bundle.graphHash === topology.hash && bundle.complete && bundle.attempts === bundle.offered &&
    bundle.ok === bundle.offered && bundle.run === block.run && bundle.stage === block.stage,
  'calibration requires complete single-attempt traffic with evidence from the same graph');
  const parents = new Map<string, number>();
  const calls = new Map<string, number>();
  const edges = new Map(topology.graph.edges.map(row => [row.id, row]));
  for (const sample of block.rows) {
    const kind = topology.entry(sample.entry).class;
    for (const visit of sample.attempts[0]?.visits ?? []) {
      ensure(visit.outcome === 'ok' && !visit.fallback, 'calibration excludes retried and fallback dependency paths');
      const from = key(visit.service, kind);
      parents.set(from, (parents.get(from) ?? 0) + 1);
      if (visit.edge !== null) {
        const edge = edges.get(visit.edge);
        ensure(edge?.class === kind && edge.to === visit.service, 'calibration visit has invalid edge');
        calls.set(edge.id, (calls.get(edge.id) ?? 0) + 1);
      }
    }
  }
  const observations = topology.graph.edges.flatMap(edge => {
    const count = parents.get(key(edge.from, edge.class)) ?? 0;
    return count === 0 ? [] : [{ edge: edge.id, class: edge.class, calls: calls.get(edge.id) ?? 0, parents: count }];
  });
  return { graphHash: topology.hash, observations, evidence: bundle.fingerprint };
}

export function verifyEvidence(record: EvidenceBundle, recomputed: EvidenceBundle): void {
  ensure(canonical(record) === canonical(recomputed), 'stored evidence differs from sample recomputation');
}
