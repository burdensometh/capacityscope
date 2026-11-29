import { absent, conflict, ensure, fingerprint, order } from '../inputs.js';
import type { CallEdge, Entry, GraphRevision, Instance, Pool } from './model.js';

export class Topology {
  readonly hash: string;
  readonly services: Map<string, number>;
  readonly instances: Map<string, Instance>;
  readonly entries: Map<string, Entry>;
  readonly pools = new Map<string, Pool>();
  readonly poolOfService = new Map<string, string>();
  readonly byService = new Map<string, Instance[]>();
  readonly byDomain = new Map<string, Instance[]>();
  readonly outgoing = new Map<string, CallEdge[]>();
  readonly ordered: string[];

  constructor(readonly graph: GraphRevision) {
    this.hash = fingerprint('capacityscope/graph/v1', graph);
    this.services = new Map(graph.services.map((row, index) => [row.id, index]));
    this.instances = new Map(graph.instances.map(row => [row.id, row]));
    this.entries = new Map(graph.entries.map(row => [row.id, row]));
    for (const row of graph.instances) {
      this.validateService(row.service);
      group(this.byService, row.service, row);
      group(this.byDomain, row.domain, row);
    }
    for (const row of graph.entries) {
      this.validateService(row.service);
    }
    for (const row of graph.edges) {
      this.validateService(row.from);
      this.validateService(row.to);
      if (row.fallback !== null) {
        this.validateService(row.fallback);
        ensure(row.fallback !== row.to, 'fallback must differ from primary');
      }
      group(this.outgoing, row.from, row);
    }
    for (const row of graph.pools ?? []) {
      this.pools.set(row.id, row);
      for (const service of row.services) {
        this.poolOfService.set(service, row.id);
      }
    }
    this.ordered = this.topologicalOrder();
  }

  private validateService(id: string): void {
    ensure(this.services.has(id), 'unknown service ' + id);
  }

  private topologicalOrder(): string[] {
    const incoming = new Map(this.graph.services.map(row => [row.id, 0]));
    for (const edge of this.graph.edges) {
      for (const target of targets(edge)) {
        incoming.set(target, incoming.get(target)! + 1);
      }
    }
    const ready = Array.from(incoming).filter(([, n]) => n === 0).map(([id]) => id).sort(order);
    for (let index = 0; index < ready.length; index += 1) {
      for (const edge of this.outgoing.get(ready[index]!) ?? []) {
        for (const target of targets(edge)) {
          const next = incoming.get(target)! - 1;
          incoming.set(target, next);
          if (next === 0) {
            ready.push(target);
          }
        }
      }
    }
    ensure(ready.length === incoming.size, 'service graph and fallbacks must be acyclic');
    return ready;
  }

  resolveScope(domains: readonly string[]): Instance[] {
    const result: Instance[] = [];
    for (const domain of domains) {
      const members = this.byDomain.get(domain);
      if (!members) {
        absent('failure domain does not exist: ' + domain);
      }
      for (const member of members) {
        result.push(member);
      }
    }
    return result.sort((a, b) => order(a.id, b.id));
  }

  entry(id: string): Entry {
    const row = this.entries.get(id);
    if (!row) {
      absent('entry does not exist: ' + id);
    }
    return row;
  }
}

function group<T>(map: Map<string, T[]>, id: string, row: T): void {
  const previous = map.get(id) ?? [];
  previous.push(row);
  map.set(id, previous);
}

function targets(edge: CallEdge): string[] {
  return edge.fallback === null ? [edge.to] : [edge.to, edge.fallback];
}

export class GraphRegistry {
  private readonly graphs = new Map<string, Topology[]>();

  prepare(graph: GraphRevision): { topology: Topology; existing: boolean } {
    const topology = new Topology(graph);
    const rows = this.graphs.get(graph.id) ?? [];
    const prior = rows[graph.revision - 1];
    if (prior) {
      if (prior.hash !== topology.hash) {
        conflict('graph revision already has different content');
      }
      return { topology: prior, existing: true };
    }
    if (graph.revision !== rows.length + 1) {
      conflict('graph revisions must be contiguous');
    }
    return { topology, existing: false };
  }

  publishGraph(graph: GraphRevision): Topology {
    const { topology, existing } = this.prepare(graph);
    if (!existing) {
      const rows = this.graphs.get(graph.id) ?? [];
      rows.push(topology);
      this.graphs.set(graph.id, rows);
    }
    return topology;
  }

  get(id: string, revision?: number): Topology {
    const list = this.graphs.get(id);
    const row = revision === undefined ? list?.at(-1) : list?.[revision - 1];
    if (!row) {
      absent('graph revision does not exist: ' + id);
    }
    return row;
  }

  list(): Topology[] {
    return Array.from(this.graphs.values()).map(rows => rows.at(-1)!);
  }
}
