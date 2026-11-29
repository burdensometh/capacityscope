import { Ratio } from '../capacity/rational.js';
import { ensure, fields, identifier, integer, list, object, oneOf, text, unique } from '../inputs.js';

/**
 * Reasons a primary dependency call can fail. They mirror the fixture visit
 * outcomes so the same vocabulary is shared by plans, traffic and evidence.
 */
export const fallbackTriggers = ['paused', 'overload', 'dependency', 'unavailable'] as const;

export type FallbackTrigger = typeof fallbackTriggers[number];

/** Legacy graphs (no `fallbackOn`) keep the original "any failure" policy. */
export const defaultFallbackTriggers: readonly FallbackTrigger[] = fallbackTriggers;

export interface Service {
  id: string;
}

export interface Instance {
  id: string;
  service: string;
  domain: string;
  rate: number;
  cost: number;
}

export interface CallEdge {
  id: string;
  from: string;
  to: string;
  class: string;
  coefficient: string;
  fallback: string | null;
  /**
   * When the alternate route may be used. Absent on legacy edges, which default
   * to every failure reason so their stored behaviour and fingerprints are kept.
   */
  fallbackOn?: FallbackTrigger[];
}

export interface Entry {
  id: string;
  service: string;
  class: string;
}

export interface GraphRevision {
  id: string;
  revision: number;
  services: Service[];
  instances: Instance[];
  edges: CallEdge[];
  entries: Entry[];
}

export interface EntryShare {
  entry: string;
  weight: number;
}

export interface EstimateInput {
  graph: string;
  revision?: number;
  shares: EntryShare[];
  offered: number;
  failedDomains: string[];
  overrides: {instance: string; rate: number}[];
}

function service(value: unknown): Service {
  const row = object(value, 'service');
  fields(row, ['id']);
  return { id: identifier(row.id, 'service id') };
}

function instance(value: unknown): Instance {
  const row = object(value, 'instance');
  fields(row, ['id', 'service', 'domain', 'rate', 'cost']);
  return {
    id: identifier(row.id, 'instance id'),
    service: identifier(row.service, 'instance service'),
    domain: identifier(row.domain, 'failure domain'),
    rate: integer(row.rate, 'instance rate', 1, 1_000_000),
    cost: integer(row.cost ?? 1, 'instance work cost', 1, 100),
  };
}

function edge(value: unknown): CallEdge {
  const row = object(value, 'edge');
  fields(row, ['id', 'from', 'to', 'class', 'coefficient', 'fallback', 'fallbackOn']);
  const coefficient = text(row.coefficient, 'coefficient', 16);
  ensure(Ratio.decimal(coefficient).compare(Ratio.whole(16)) <= 0, 'call coefficient exceeds 16');
  const fallback = row.fallback == null ? null : identifier(row.fallback, 'fallback service');
  const result: CallEdge = {
    id: identifier(row.id, 'edge id'),
    from: identifier(row.from, 'caller'),
    to: identifier(row.to, 'callee'),
    class: identifier(row.class, 'request class'),
    coefficient,
    fallback,
  };
  if (row.fallbackOn !== undefined) {
    ensure(fallback !== null, 'fallbackOn requires a fallback service');
    const declared = list(row.fallbackOn, 'fallback triggers', fallbackTriggers.length, 1)
      .map(item => oneOf(item, 'fallback trigger', fallbackTriggers));
    unique(declared, item => item, 'fallback trigger');
    // Store the set in canonical vocabulary order so equal conditions share a fingerprint.
    result.fallbackOn = fallbackTriggers.filter(trigger => declared.includes(trigger));
  }
  return result;
}

function entry(value: unknown): Entry {
  const row = object(value, 'entry');
  fields(row, ['id', 'service', 'class']);
  return {
    id: identifier(row.id, 'entry id'),
    service: identifier(row.service, 'entry service'),
    class: identifier(row.class, 'request class'),
  };
}

export function graphRevision(value: unknown): GraphRevision {
  const row = object(value, 'graph');
  fields(row, ['id', 'revision', 'services', 'instances', 'edges', 'entries']);
  const graph = {
    id: identifier(row.id, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    services: list(row.services, 'services', 10_000, 1).map(service),
    instances: list(row.instances, 'instances', 15_000, 1).map(instance),
    edges: list(row.edges, 'edges', 40_000).map(edge),
    entries: list(row.entries, 'entries', 100, 1).map(entry),
  };
  unique(graph.services, item => item.id, 'service');
  unique(graph.instances, item => item.id, 'instance');
  unique(graph.edges, item => item.id, 'edge');
  unique(graph.entries, item => item.id, 'entry');
  return graph;
}

/** The activation condition stored on an edge, with legacy edges expanded to "any failure". */
export function fallbackTriggersOf(edge: CallEdge): readonly FallbackTrigger[] {
  return edge.fallbackOn ?? defaultFallbackTriggers;
}

/** Whether a failed primary call on this edge may be replaced by the alternate route. */
export function fallbackPermitted(edge: CallEdge, trigger: FallbackTrigger): boolean {
  return edge.fallback !== null && fallbackTriggersOf(edge).includes(trigger);
}

export function shares(value: unknown): EntryShare[] {
  const rows = list(value, 'shares', 32, 1).map(raw => {
    const row = object(raw, 'share');
    fields(row, ['entry', 'weight']);
    return { entry: identifier(row.entry, 'share entry'), weight: integer(row.weight, 'share weight', 1, 100_000) };
  });
  unique(rows, row => row.entry, 'share entry');
  return rows;
}

export function estimateInput(value: unknown): EstimateInput {
  const row = object(value, 'estimate request');
  fields(row, ['graph', 'revision', 'shares', 'offered', 'failedDomains', 'overrides']);
  const failedDomains = list(row.failedDomains ?? [], 'failed domains', 1_000).map(value => identifier(value, 'domain'));
  const overrides = list(row.overrides ?? [], 'capacity overrides', 15_000).map(value => {
    const raw = object(value, 'override');
    fields(raw, ['instance', 'rate']);
    return { instance: identifier(raw.instance, 'override instance'), rate: integer(raw.rate, 'rate', 0, 1_000_000) };
  });
  unique(failedDomains, value => value, 'failed domain');
  unique(overrides, value => value.instance, 'capacity override');
  return {
    graph: identifier(row.graph, 'graph'),
    revision: row.revision === undefined ? undefined : integer(row.revision, 'revision', 1, Number.MAX_SAFE_INTEGER),
    shares: shares(row.shares),
    offered: integer(row.offered, 'offered requests per second', 0, 1_000_000),
    failedDomains,
    overrides,
  };
}
