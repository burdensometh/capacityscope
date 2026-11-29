import { Ratio } from '../capacity/rational.js';
import { ensure, fields, identifier, integer, list, object, text, unique } from '../inputs.js';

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
}

export interface Entry {
  id: string;
  service: string;
  class: string;
}

export interface Pool {
  id: string;
  services: string[];
}

export interface GraphRevision {
  id: string;
  revision: number;
  services: Service[];
  instances: Instance[];
  edges: CallEdge[];
  entries: Entry[];
  pools?: Pool[];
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
  fields(row, ['id', 'from', 'to', 'class', 'coefficient', 'fallback']);
  const coefficient = text(row.coefficient, 'coefficient', 16);
  ensure(Ratio.decimal(coefficient).compare(Ratio.whole(16)) <= 0, 'call coefficient exceeds 16');
  return {
    id: identifier(row.id, 'edge id'),
    from: identifier(row.from, 'caller'),
    to: identifier(row.to, 'callee'),
    class: identifier(row.class, 'request class'),
    coefficient,
    fallback: row.fallback == null ? null : identifier(row.fallback, 'fallback service'),
  };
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

function pool(value: unknown): Pool {
  const row = object(value, 'pool');
  fields(row, ['id', 'services']);
  const services = list(row.services, 'pool services', 10_000, 1).map(value => identifier(value, 'pool service'));
  unique(services, value => value, 'pool service');
  return { id: identifier(row.id, 'pool id'), services };
}

export function graphRevision(value: unknown): GraphRevision {
  const row = object(value, 'graph');
  fields(row, ['id', 'revision', 'services', 'instances', 'edges', 'entries', 'pools']);
  const pools = row.pools === undefined ? undefined : list(row.pools, 'pools', 4_000).map(pool);
  const graph = {
    id: identifier(row.id, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    services: list(row.services, 'services', 10_000, 1).map(service),
    instances: list(row.instances, 'instances', 15_000, 1).map(instance),
    edges: list(row.edges, 'edges', 40_000).map(edge),
    entries: list(row.entries, 'entries', 100, 1).map(entry),
    ...(pools === undefined ? {} : { pools }),
  };
  unique(graph.services, item => item.id, 'service');
  unique(graph.instances, item => item.id, 'instance');
  unique(graph.edges, item => item.id, 'edge');
  unique(graph.entries, item => item.id, 'entry');
  validatePools(graph.services, graph.pools);
  return graph;
}

function validatePools(services: Service[], pools: Pool[] | undefined): void {
  if (pools === undefined) {
    return;
  }
  const known = new Set(services.map(row => row.id));
  const claimed = new Set<string>();
  unique(pools, row => row.id, 'pool');
  for (const pool of pools) {
    ensure(!known.has(pool.id), 'pool id must differ from service ids: ' + pool.id);
    for (const service of pool.services) {
      ensure(known.has(service), 'pool ' + pool.id + ' refers to an unknown service: ' + service);
      ensure(!claimed.has(service), 'service belongs to more than one shared pool: ' + service);
      claimed.add(service);
    }
  }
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
