import { fingerprint, message, order } from '../inputs.js';
import type { WorkerState } from './protocol.js';
import type { Manager } from './setup.js';
import type { Topology } from '../topology/graph.js';

export interface ManagerCheck {
  domain: string;
  expectedGeneration: string;
  observedGeneration: string | null;
  state: 'ready' | 'unreachable' | 'generation-changed' | 'record-mismatch';
  detail: string | null;
  workers: WorkerState[];
}

export interface FleetCheck {
  graph: string;
  revision: number;
  graphHash: string;
  known: boolean;
  allReady: boolean;
  workers: number;
  affected: number;
  missing: string[];
  managers: ManagerCheck[];
  fingerprint: string;
}

function reason(current: Manager, expected: Manager): ManagerCheck['state'] {
  if (current.generation !== expected.generation) {
    return 'generation-changed';
  }
  return fingerprint('manager', current) === fingerprint('manager', expected)
    ? 'ready' : 'record-mismatch';
}

export async function inspectManager(
  expected: Manager,
  get: () => Promise<Manager>,
  list: () => Promise<WorkerState[]>,
): Promise<ManagerCheck> {
  const result: ManagerCheck = {
    domain: expected.domain, expectedGeneration: expected.generation, observedGeneration: null,
    state: 'unreachable', detail: null, workers: [],
  };
  try {
    const current = await get();
    result.observedGeneration = current.generation;
    result.state = reason(current, expected);
    if (result.state !== 'ready') {
      result.detail = 'local control registry differs from the worker';
      return result;
    }
    const workers = await list();
    const byId = new Map(workers.map(row => [row.instance, row]));
    if (workers.length !== expected.instances.length || expected.instances.some(id =>
      byId.get(id)?.generation !== expected.generation)) {
      result.state = 'record-mismatch';
      result.detail = 'worker state has a different generation or partial membership';
      return result;
    }
    result.workers = workers.sort((a, b) => order(a.instance, b.instance));
    return result;
  } catch (error) {
    result.state = 'unreachable';
    result.detail = message(error);
    return result;
  }
}

export function reportFleet(topology: Topology, managers: ManagerCheck[], known: boolean): FleetCheck {
  const ready = managers.filter(row => row.state === 'ready');
  const workers = ready.flatMap(row => row.workers);
  const seen = new Set(workers.map(row => row.instance));
  const missing = topology.graph.instances.map(row => row.id).filter(id => !seen.has(id)).sort(order);
  const data: Omit<FleetCheck, 'fingerprint'> = {
    graph: topology.graph.id, revision: topology.graph.revision, graphHash: topology.hash,
    known, allReady: known && missing.length === 0 && ready.length === managers.length,
    workers: workers.length, affected: workers.filter(row => row.action !== null).length,
    missing, managers: [...managers].sort((a, b) => order(a.domain, b.domain)),
  };
  return { ...data, fingerprint: fingerprint('capacityscope/fixture-readiness/v1', data) };
}
