import { ensure, fields, identifier, integer, list, object, fingerprint, order, unique } from '../inputs.js';
import type { Topology } from '../topology/graph.js';
import { estimateInput } from '../topology/model.js';
import type { EstimateInput } from '../topology/model.js';
import { allows, compareEnvelope, estimate } from './envelope.js';
import type { Envelope } from './envelope.js';
import { fromExact } from './rational.js';
import type { Exact } from './rational.js';

export interface Scenario {
  id: string;
  domains: string[];
  overrides: {instance: string; rate: number}[];
}

export interface Sweep {
  base: EstimateInput;
  minimumRate: number;
  cases: Scenario[];
}

function scenario(value: unknown): Scenario {
  const row = object(value, 'scenario');
  fields(row, ['id', 'domains', 'overrides']);
  const normalized = estimateInput({
    graph: 'scenario',
    shares: [{ entry: 'scenario', weight: 1 }],
    offered: 0,
    failedDomains: row.domains,
    overrides: row.overrides,
  });
  return { id: identifier(row.id, 'scenario id'), domains: normalized.failedDomains, overrides: normalized.overrides };
}

export function sweepInput(value: unknown): Sweep {
  const row = object(value, 'sweep request');
  fields(row, ['base', 'minimumRate', 'cases']);
  const base = estimateInput(row.base);
  const cases = list(row.cases, 'scenarios', 120, 1).map(scenario);
  unique(cases, row => row.id, 'scenario id');
  return { base, minimumRate: integer(row.minimumRate, 'minimum protected rate', 1, 1_000_000), cases };
}

interface CaseResult {
  id: string;
  permitted: boolean;
  rate: Exact | null;
  limiting: string[];
  impacted: string[];
  estimate: string;
  decisions: string[];
  visitedEdges: number;
}

function evaluateCase(topology: Topology, baseline: Envelope, load: EstimateInput, check: Scenario, minimum: number): CaseResult {
  const combined = new Map(load.overrides.map(row => [row.instance, row]));
  for (const row of check.overrides) {
    combined.set(row.instance, row);
  }
  const caseInput = {
    ...load,
    failedDomains: [...new Set([...load.failedDomains, ...check.domains])],
    overrides: [...combined.values()],
  };
  const result = estimate(topology, caseInput);
  const comparison = compareEnvelope(baseline, result);
  const permitted = allows(result, minimum);
  const decisions: string[] = [];
  if (!permitted) {
    decisions.push('below-protected-rate');
  }
  if (comparison.dependencies.length === 0) {
    decisions.push('unchanged-envelope');
  }
  if (result.rows.some(row => fromExact(row.headroom).n < 0n)) {
    decisions.push('over-offered-rate');
  }
  return {
    id: check.id, permitted, limiting: result.limiting, impacted: comparison.dependencies.map(row => row.service),
    rate: result.maxEntryRate, estimate: result.fingerprint, decisions, visitedEdges: result.exploredEdges,
  };
}

function rank(a: CaseResult, b: CaseResult): number {
  if (a.rate === null) {
    return b.rate === null ? order(a.id, b.id) : -1;
  }
  if (b.rate === null) {
    return 1;
  }
  return fromExact(a.rate).compare(fromExact(b.rate)) || order(a.id, b.id);
}

export function sweep(topology: Topology, input: Sweep) {
  ensure(input.base.graph === topology.graph.id && (input.base.revision === undefined ||
    input.base.revision === topology.graph.revision), 'sweep graph changed');
  const baseline = estimate(topology, input.base);
  const cases = input.cases.map(row => evaluateCase(topology, baseline, input.base, row, input.minimumRate)).sort(rank);
  const data = {
    graphHash: topology.hash,
    base: baseline.fingerprint,
    minimumRate: input.minimumRate,
    worst: cases[0]!.id,
    blocked: cases.filter(row => !row.permitted).map(row => row.id),
    cases,
  };
  return { ...data, fingerprint: fingerprint('capacityscope/sweep/v1', data) };
}
