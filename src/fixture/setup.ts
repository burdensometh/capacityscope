import { randomBytes, randomUUID } from 'node:crypto';
import { spawn } from 'node:child_process';
import { mkdir, open, readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localRpc } from '../http-io.js';
import { absent, conflict, ensure, fingerprint, message, order } from '../inputs.js';
import type { Topology } from '../topology/graph.js';
import { graphRevision } from '../topology/model.js';
import type { GraphRevision } from '../topology/model.js';
import { atomicWrite, syncFolder } from '../store/atomic.js';
import { systemClock } from '../clock.js';
import type { Clock } from '../clock.js';
import type { ActionIntent, ActionReceipt, Peer, WorkerState } from './protocol.js';
import { PeerSet } from './calls.js';
import { inspectManager } from './inspection.js';
import { counterEvidence } from './counters.js';
import type { WorkCounts } from './counters.js';

export interface FixtureSpec {
  v: 1;
  root: string;
  domain: string;
  generation: string;
  token: string;
  graph: GraphRevision;
  graphHash: string;
}

export interface Manager {
  domain: string;
  generation: string;
  graphHash: string;
  port: number;
  pid: number;
  instances: string[];
}

interface FleetRecord {
  v: 1;
  graphHash: string;
  token: string;
  managers: Manager[];
}

interface Owned {
  intent: ActionIntent;
  applied: ActionReceipt;
  reverted: ActionReceipt | null;
}

export interface ActionObservation {
  id: string;
  instance: string;
  state: WorkerState;
  receipt: Owned | null;
}

export interface ActionQuery {
  id: string;
  instance: string;
}

export interface ReadbackExchange {
  domain: string;
  observations: ActionObservation[];
  unavailable: string[];
  error: string | null;
}

export interface ReadbackIpcCounters {
  readbackRequests: number;
  instancesQueried: number;
  totalRequests: number;
}

const ipcTelemetry = { readbackRequests: 0, instancesQueried: 0, totalRequests: 0 };

export function readbackIpcCounters(): ReadbackIpcCounters {
  return { ...ipcTelemetry };
}

export function resetReadbackIpcCounters(): ReadbackIpcCounters {
  const snapshot = { ...ipcTelemetry };
  ipcTelemetry.readbackRequests = 0;
  ipcTelemetry.instancesQueried = 0;
  ipcTelemetry.totalRequests = 0;
  return snapshot;
}

export function bundlePath(base: string, name: string): string {
  return join(base, name);
}

export function controlPath(root: string, domain: string): string {
  return bundlePath(root, domain + '.sock');
}

export function validateLocalFixture(topology: Topology): void {
  ensure(topology.graph.services.length <= 32 && topology.graph.instances.length <= 96 &&
    topology.byDomain.size <= 12 && topology.graph.entries.length <= 12, 'fixture graph exceeds local execution limits');
  const breadth = new Map<string, number>();
  for (const service of [...topology.ordered].reverse()) {
    const perKind = new Map<string, number>();
    for (const edge of topology.outgoing.get(service) ?? []) {
      const primary = breadth.get(edge.to)! + (topology.byService.get(edge.to)?.length ?? 0);
      const fallback = edge.fallback === null ? 0 : breadth.get(edge.fallback)! +
        (topology.byService.get(edge.fallback)?.length ?? 0);
      const total = (perKind.get(edge.class) ?? 0) + Math.ceil(Number(edge.coefficient)) * (primary + fallback);
      ensure(total < 200, 'fixture request fanout exceeds local execution limit');
      perKind.set(edge.class, total);
    }
    breadth.set(service, Math.max(1, ...perKind.values()) + 1);
  }
}

export class FixtureFleet {
  readonly topologyHash: string;
  readonly peers: PeerSet;
  private readonly managerFor = new Map<string, Manager>();

  private constructor(
    private readonly root: string,
    private readonly record: FleetRecord,
    topology: Topology,
  ) {
    this.topologyHash = record.graphHash;
    const nodes: Peer[] = [];
    for (const manager of record.managers) {
      for (const id of manager.instances) {
        const instance = topology.instances.get(id);
        ensure(instance?.domain === manager.domain && !this.managerFor.has(id), 'fixture registry does not match topology');
        ensure(Number.isInteger(manager.port) && manager.port > 0 && manager.port <= 65535, 'invalid registered port');
        this.managerFor.set(id, manager);
        nodes.push({ instance: id, service: instance.service, domain: manager.domain,
          generation: manager.generation, port: manager.port });
      }
    }
    ensure(nodes.length === topology.instances.size, 'fixture registry is incomplete');
    this.peers = new PeerSet(nodes);
  }

  static async start(root: string, topology: Topology): Promise<FixtureFleet> {
    validateLocalFixture(topology);
    root = resolve(root);
    ensure(Array.from(topology.byDomain.keys()).every(domain => Buffer.byteLength(controlPath(root, domain)) < 104), 'fixture directory is too long for its controls');
    await mkdir(root, { recursive: true, mode: 0o700 });
    const claim = await open(bundlePath(root, 'fleet.lock'), 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'EEXIST') {
        conflict('fixture directory already provisioned');
      }
      throw error;
    });
    await claim.close();
    await syncFolder(root);
    const token = randomBytes(32).toString('hex');
    const managers: Manager[] = [];
    const started: string[] = [];
    try {
      for (const domain of Array.from(topology.byDomain.keys()).sort(order)) {
        const spec: FixtureSpec = {
          v: 1,
          root,
          domain,
          generation: randomUUID(),
          token,
          graph: topology.graph,
          graphHash: topology.hash,
        };
        await startWorker(spec);
        started.push(domain);
      }
      for (const domain of started) {
        managers.push(await waitForManager(root, domain, token));
      }
      const record: FleetRecord = { v: 1, graphHash: topology.hash, token, managers };
      await atomicWrite(bundlePath(root, 'fleet.json'), JSON.stringify(record) + '\n');
      const fleet = new FixtureFleet(root, record, topology);
      await Promise.all(managers.map(row => fleet.rpc(row, '/refresh', {})));
      return fleet;
    } catch (error) {
      await Promise.allSettled(started.map(domain => localRpc(rootSocket(root, domain), '/shutdown', token, {})));
      throw error;
    }
  }

  static async open(root: string, topology: Topology): Promise<FixtureFleet> {
    const record = await loadFleet(root);
    ensure(record.graphHash === topology.hash, 'fixture fleet was launched for a different graph revision');
    return new FixtureFleet(root, record, topology);
  }

  async inspect() {
    return Promise.all(this.record.managers.map(manager => inspectManager(
      manager,
      () => this.rpc<Manager>(manager, '/state'),
      () => this.rpc<WorkerState[]>(manager, '/workers'),
    )));
  }

  async counters(run: string, stage: string) {
    const domains = this.record.managers.map(row => row.domain);
    const received = await Promise.all(this.record.managers.map(manager =>
      this.rpc<WorkCounts[]>(manager, '/counters/' + run + '/' + stage)));
    return counterEvidence(run, stage, received, domains);
  }

  async waitForIdle(run: string, stage: string, clock: Clock): Promise<void> {
    const until = clock.monotonic() + 5_000;
    let quiet = false;
    while (clock.monotonic() <= until) {
      const sample = await this.counters(run, stage);
      if (sample.total.active === 0) {
        if (quiet) {
          return;
        }
        quiet = true;
      } else {
        quiet = false;
      }
      await clock.wait(25);
    }
    conflict('fixture did not drain stage ' + stage);
  }

  get token(): string {
    return this.record.token;
  }

  async verifyRegistry(): Promise<void> {
    for (const registered of this.record.managers) {
      const current = await this.rpc<Manager>(registered, '/state');
      if (fingerprint('manager', current) !== fingerprint('manager', registered)) {
        conflict('fixture control identity is no longer current: ' + registered.domain);
      }
    }
  }

  async state(instance: string): Promise<WorkerState> {
    return this.rpc(this.manager(instance), '/workers/' + instance);
  }

  async states(): Promise<WorkerState[]> {
    const rows = await Promise.all(this.record.managers.map(manager => this.rpc<WorkerState[]>(manager, '/workers')));
    return rows.flat().sort((a, b) => order(a.instance, b.instance));
  }

  async apply(intent: ActionIntent): Promise<ActionReceipt> {
    return this.rpc(this.manager(intent.instance), '/actions', intent);
  }

  async readBack(intent: ActionIntent): Promise<Owned | null> {
    ipcTelemetry.readbackRequests += 1;
    ipcTelemetry.instancesQueried += 1;
    return this.rpc(this.manager(intent.instance), '/actions/' + intent.instance + '/' + intent.id);
  }

  async readBackBatch(queries: ActionQuery[]): Promise<ReadbackExchange[]> {
    const byManager = new Map<Manager, ActionQuery[]>();
    for (const query of queries) {
      const manager = this.manager(query.instance);
      const group = byManager.get(manager) ?? [];
      group.push(query);
      byManager.set(manager, group);
    }
    const settled = await Promise.allSettled(Array.from(byManager.entries()).map(async ([manager, group]) => {
      ipcTelemetry.readbackRequests += 1;
      ipcTelemetry.instancesQueried += group.length;
      const body = await this.rpc<{rows: ActionObservation[]}>(manager, '/actions/query', { actions: group });
      ensure(body.rows.length === group.length, 'fixture returned a partial action read-back');
      return { domain: manager.domain, group, observations: body.rows };
    }));
    const exchanges: ReadbackExchange[] = [];
    settled.forEach((outcome, index) => {
      const [manager, group] = Array.from(byManager.entries())[index]!;
      if (outcome.status === 'fulfilled') {
        exchanges.push({ domain: manager.domain, observations: outcome.value.observations, unavailable: [], error: null });
      } else {
        exchanges.push({
          domain: manager.domain,
          observations: [],
          unavailable: group.map(query => query.instance),
          error: message(outcome.reason),
        });
      }
    });
    return exchanges.sort((a, b) => order(a.domain, b.domain));
  }

  async revert(intent: ActionIntent): Promise<{ receipt: ActionReceipt; state: WorkerState }> {
    return this.rpc(this.manager(intent.instance), '/revert', {
      instance: intent.instance, generation: intent.generation, id: intent.id,
    });
  }

  async shutdown(): Promise<void> {
    await Promise.allSettled(this.record.managers.map(manager => this.rpc(manager, '/shutdown', {})));
  }

  private manager(instance: string): Manager {
    const row = this.managerFor.get(instance);
    if (!row) {
      absent('unregistered fixture instance ' + instance);
    }
    return row;
  }

  private rpc<T>(manager: Manager, path: string, payload?: unknown): Promise<T> {
    ipcTelemetry.totalRequests += 1;
    return localRpc(controlPath(this.root, manager.domain), path, this.record.token, payload);
  }
}

export async function loadFleet(root: string): Promise<FleetRecord> {
  const path = bundlePath(root, 'fleet.json');
  const record = JSON.parse(await readFile(path, 'utf8')) as FleetRecord;
  ensure(record.v === 1 && /^[0-9a-f]{64}$/.test(record.token) && Array.isArray(record.managers), 'invalid fixture registry');
  return record;
}

export async function stopFleet(root: string): Promise<void> {
  const record = await loadFleet(root);
  await Promise.allSettled(record.managers.map(row => localRpc(controlPath(root, row.domain), '/shutdown', record.token, {})));
}

export function readSpec(value: unknown): FixtureSpec {
  const spec = value as FixtureSpec;
  ensure(spec.v === 1 && resolve(spec.root) === spec.root && /^[0-9a-f]{64}$/.test(spec.token), 'invalid worker spec');
  return { ...spec, graph: graphRevision(spec.graph) };
}

function rootSocket(root: string, domain: string): string {
  return controlPath(root, domain);
}

export async function startWorker(spec: FixtureSpec): Promise<void> {
  const path = bundlePath(spec.root, spec.domain + '.spec.json');
  await atomicWrite(path, JSON.stringify(spec) + '\n');
  const program = fileURLToPath(new URL('./worker.js', import.meta.url));
  const output = await open(bundlePath(spec.root, spec.domain + '.log'), 'a', 0o600);
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, [program, path], {
        detached: true,
        stdio: ['ignore', output.fd, output.fd],
      });
      child.once('spawn', () => { child.unref(); resolve(); });
      child.once('error', reject);
    });
  } finally {
    await output.close();
  }
}

export async function waitForManager(root: string, domain: string, token: string): Promise<Manager> {
  const started = systemClock.monotonic();
  while (systemClock.monotonic() - started < 7_000) {
    try {
      return await localRpc(controlPath(root, domain), '/state', token);
    } catch {
      await systemClock.wait(35);
    }
  }
  throw new Error('fixture manager did not start: ' + domain);
}
