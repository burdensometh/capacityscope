import { ensure, key, order } from '../inputs.js';
import type { Topology } from '../topology/graph.js';
import { fallbackPermitted } from '../topology/model.js';
import type { CallEdge } from '../topology/model.js';
import { callCount, entropy, primaryTrigger } from './protocol.js';
import type { FailureOutcome, Peer, Visit, WorkRequest, WorkResult } from './protocol.js';

export class PeerSet {
  private byService = new Map<string, Peer[]>();
  private direct = new Map<string, Peer>();

  constructor(peers: readonly Peer[]) {
    for (const peer of peers) {
      ensure(!this.direct.has(peer.instance), 'duplicate fixture peer');
      this.direct.set(peer.instance, peer);
      const rows = this.byService.get(peer.service) ?? [];
      rows.push(peer);
      this.byService.set(peer.service, rows);
    }
    for (const rows of this.byService.values()) {
      rows.sort((a, b) => order(a.instance, b.instance));
    }
  }

  candidates(service: string, identity: string): Peer[] {
    const rows = this.byService.get(service) ?? [];
    if (rows.length < 2) {
      return rows;
    }
    const start = Number(entropy(identity) % BigInt(rows.length));
    return rows.slice(start).concat(rows.slice(0, start));
  }

  peer(instance: string): Peer | undefined {
    return this.direct.get(instance);
  }
}

export async function sendWork(
  peer: Peer,
  value: WorkRequest,
  token: string,
  signal: AbortSignal,
): Promise<WorkResult> {
  const response = await fetch('http://127.0.0.1:' + peer.port + '/work/' + peer.instance, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-fixture-token': token,
    },
    body: JSON.stringify(value),
    redirect: 'error',
    signal,
  });
  const body = await response.json() as WorkResult;
  ensure(response.ok && body.run === value.run && body.stage === value.stage &&
    body.request === value.request && body.entry === value.entry && body.attempt === value.attempt &&
    body.generation === peer.generation && body.instance === peer.instance && Array.isArray(body.visits),
  'fixture returned mismatched execution evidence');
  return body;
}

function failed(service: string, peer: Peer | undefined, path: string[], edge: string | null): Visit {
  return {
    service,
    instance: peer?.instance ?? 'unrouted',
    generation: peer?.generation ?? 'unavailable',
    path,
    edge,
    fallback: false,
    units: 0,
    outcome: 'unavailable',
  };
}

export interface CallResult {
  ok: boolean;
  visits: Visit[];
  /** Final attribution for an unsuccessful call, after every available instance was tried. */
  trigger: FailureOutcome | null;
}

export async function tryService(
  peers: PeerSet,
  service: string,
  request: WorkRequest,
  token: string,
  signal: AbortSignal,
  edge: string | null,
  fallback: boolean,
  exhaust = false,
): Promise<CallResult> {
  const candidates = peers.candidates(service, key(request.request, ...request.path));
  const visits: Visit[] = [];
  if (candidates.length === 0) {
    return { ok: false, visits: [{ ...failed(service, undefined, request.path, edge), fallback }], trigger: 'unavailable' };
  }
  const outcomes: FailureOutcome[] = [];
  for (const peer of candidates) {
    if (signal.aborted) {
      break;
    }
    try {
      const result = await sendWork(peer, request, token, signal);
      const [root, ...children] = result.visits;
      ensure(root !== undefined && root.instance === peer.instance, 'fixture response has no local visit');
      visits.push({ ...root, edge, fallback }, ...children);
      if (result.outcome === 'ok') {
        return { ok: true, visits, trigger: null };
      }
      outcomes.push(result.outcome);
      // An application-level failure recurs across instances unless the caller asks
      // the primary service to finish every available attempt before attributing.
      if (result.outcome === 'dependency' && !exhaust) {
        break;
      }
    } catch {
      visits.push({ ...failed(service, peer, request.path, edge), fallback });
      outcomes.push('unavailable');
    }
  }
  return { ok: false, visits, trigger: outcomes.length === 0 ? 'unavailable' : primaryTrigger(outcomes) };
}

async function callEdge(
  peers: PeerSet,
  edge: CallEdge,
  request: WorkRequest,
  token: string,
  signal: AbortSignal,
): Promise<CallResult> {
  const visits: Visit[] = [];
  const count = callCount(edge.coefficient, request, edge.id);
  let ok = true;
  for (let index = 0; index < count; index += 1) {
    if (signal.aborted || visits.length >= 256) {
      return { ok: false, visits, trigger: null };
    }
    const value = { ...request, path: [...request.path, edge.id + '-' + index] };
    // A policy edge tries every available instance so the final attribution is
    // known before deciding. A legacy edge keeps its original short-circuit on
    // an application-level failure, preserving the current alternate behaviour.
    const exhaust = edge.fallbackOn !== undefined;
    const primary = await tryService(peers, edge.to, value, token, signal, edge.id, false, exhaust);
    visits.push(...primary.visits);
    if (primary.ok) {
      continue;
    }
    if (signal.aborted) {
      return { ok: false, visits, trigger: primary.trigger };
    }
    if (primary.trigger === null || !fallbackPermitted(edge, primary.trigger)) {
      ok = false;
      continue;
    }
    const alternative = { ...value, path: [...value.path, 'fallback'] };
    const next = await tryService(peers, edge.fallback!, alternative, token, signal, edge.id, true);
    visits.push(...next.visits);
    ok = ok && next.ok;
  }
  return { ok, visits, trigger: ok ? null : 'dependency' };
}

export async function executeCalls(
  topology: Topology,
  peers: PeerSet,
  service: string,
  request: WorkRequest,
  token: string,
  signal: AbortSignal,
): Promise<CallResult> {
  const visits: Visit[] = [];
  let ok = true;
  for (const edge of topology.outgoing.get(service) ?? []) {
    if (edge.class !== request.class) {
      continue;
    }
    const result = await callEdge(peers, edge, request, token, signal);
    visits.push(...result.visits);
    ok = ok && result.ok;
    if (visits.length >= 256 || signal.aborted) {
      return { ok: false, visits: visits.slice(0, 256), trigger: result.trigger };
    }
  }
  return { ok, visits, trigger: ok ? null : 'dependency' };
}
