import type { Topology } from '../topology/graph.js';
import { fallbackPermitted } from '../topology/model.js';
import type { CallEdge } from '../topology/model.js';
import { primaryTrigger } from '../fixture/protocol.js';
import type { Visit } from '../fixture/protocol.js';
import { ensure, key } from '../inputs.js';
import type { Attempt, Sample } from '../load/model.js';

export class TraceCheck {
  private readonly byEdge: Map<string, CallEdge>;
  private readonly generations: Map<string, string>;

  constructor(
    private readonly topology: Topology,
    instances: {instance: string; generation: string}[],
  ) {
    this.byEdge = new Map(topology.graph.edges.map(row => [row.id, row]));
    this.generations = new Map(instances.map(row => [row.instance, row.generation]));
  }

  verify(sample: Sample): void {
    const entry = this.topology.entry(sample.entry);
    for (const attempt of sample.attempts) {
      this.verifyAttempt(entry.service, entry.class, attempt);
    }
  }

  private verifyAttempt(entry: string, requestClass: string, attempt: Attempt): void {
    const paths = new Map<string, Set<string>>();
    const calls = new Map<string, Visit[]>();
    let rootHealthy = false;
    for (const visit of attempt.visits) {
      this.verifyGeneration(visit);
      if (visit.path.length === 0) {
        ensure(visit.edge === null && visit.service === entry && !visit.fallback, 'invalid root work receipt');
        rootHealthy ||= visit.outcome === 'ok';
      } else {
        const edge = visit.edge === null ? undefined : this.byEdge.get(visit.edge);
        ensure(edge && edge.class === requestClass && (visit.fallback ? edge.fallback : edge.to) === visit.service,
          'child visit does not match graph or request class');
        const parentPath = visit.path.slice(0, visit.fallback ? -2 : -1);
        ensure(paths.get(key(...parentPath))?.has(edge.from), 'child visit has no matching parent');
        if (visit.fallback) {
          ensure(visit.path.at(-1) === 'fallback', 'fallback path does not match its route');
        }
      }
      const id = key(...visit.path);
      const touched = paths.get(id) ?? new Set();
      touched.add(visit.service);
      paths.set(id, touched);
      const group = calls.get(id) ?? [];
      group.push(visit);
      calls.set(id, group);
    }
    for (const visit of attempt.visits) {
      if (visit.fallback) {
        this.verifyRoute(visit, calls);
      }
    }
    ensure(attempt.outcome !== 'ok' || rootHealthy, 'successful request lacks a successful root visit');
  }

  private verifyRoute(visit: Visit, calls: Map<string, Visit[]>): void {
    const edge = this.byEdge.get(visit.edge!)!;
    const base = key(...visit.path.slice(0, -1));
    const primaries = (calls.get(base) ?? []).filter(row => !row.fallback && row.edge === visit.edge);
    ensure(primaries.every(row => row.outcome !== 'ok'), 'alternate route used while the primary service was healthy');
    const trigger = primaries.length === 0 ? 'unavailable' : primaryTrigger(primaries.map(row => row.outcome));
    ensure(fallbackPermitted(edge, trigger),
      'alternate route used for an attribution the edge does not permit: ' + edge.id + '/' + trigger);
  }

  private verifyGeneration(visit: Visit): void {
    const registered = this.generations.get(visit.instance);
    if (registered !== undefined) {
      ensure(registered === visit.generation, 'visit belongs to another worker boot generation');
    } else {
      ensure(visit.outcome === 'unavailable' || this.generations.size === 0, 'successful visit used an unbound instance');
    }
  }
}
