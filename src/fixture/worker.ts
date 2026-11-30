import { chmod, readFile } from 'node:fs/promises';
import { timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { Topology } from '../topology/graph.js';
import type { Instance } from '../topology/model.js';
import { close, json, listener, onLoopback, onSocket, requestBody } from '../http-io.js';
import { absent, ensure, fields, identifier, InputError, list, object } from '../inputs.js';
import { WorkerLedger } from './workers.js';
import { FixtureCounters } from './counters.js';
import { bundlePath, controlPath, loadFleet, readSpec } from './setup.js';
import type { Manager } from './setup.js';
import { executeCalls, PeerSet } from './calls.js';
import { parseAction, parseWork } from './protocol.js';
import type { Peer, Visit, WorkResult } from './protocol.js';

class RateMeter {
  private readonly windows = new Map<string, { tick: number; spent: number }>();

  reserve(id: string, units: number, rate: number): boolean {
    const tick = Math.floor(performance.now() / 1_000);
    const held = this.windows.get(id);
    const already = held?.tick === tick ? held.spent : 0;
    if (already + units > rate) {
      return false;
    }
    this.windows.set(id, { tick, spent: already + units });
    return true;
  }
}

function trusted(request: IncomingMessage, token: string): void {
  const presented = request.headers['x-fixture-token'];
  if (typeof presented !== 'string' || !/^[0-9a-f]{64}$/.test(presented) ||
      !timingSafeEqual(Buffer.from(presented), Buffer.from(token))) {
    throw new InputError('fixture access denied', 403, 'fixture_access');
  }
}

async function worker(specPath: string): Promise<void> {
  const spec = readSpec(JSON.parse(await readFile(specPath, 'utf8')));
  const topology = new Topology(spec.graph);
  ensure(topology.hash === spec.graphHash, 'worker graph fingerprint differs');
  const managed = topology.byDomain.get(spec.domain);
  ensure(managed?.length, 'worker does not own a domain');
  const instances = new Map(managed.map(row => [row.id, row]));
  const ledger = await WorkerLedger.open(bundlePath(spec.root, spec.domain + '.state.json'), managed, spec.generation);
  const meter = new RateMeter();
  const counters = new FixtureCounters();
  let peers = new PeerSet([]);
  let configured = false;
  const socket = controlPath(spec.root, spec.domain);

  const workServer = listener(async (request, response) => {
    trusted(request, spec.token);
    const path = /^\/work\/([A-Za-z0-9_-]+)$/.exec(request.url ?? '');
    if (request.method !== 'POST' || !path || !configured) {
      absent('fixture work entry is unavailable');
    }
    const id = path[1]!;
    const instance = instances.get(id);
    if (!instance) {
      absent('fixture instance not found');
    }
    const work = parseWork(await requestBody(request, 16_384));
    const entry = topology.entry(work.entry);
    ensure(entry.class === work.class && work.path.length <= 24, 'invalid fixture call evidence');
    if (work.path.length === 0) {
      ensure(entry.service === instance.service, 'root work arrived at another service');
    }
    const snapshot = ledger.state(instance.id);
    const root = localVisit(instance, snapshot.generation, work.path);
    const result: WorkResult = {
      run: work.run, stage: work.stage, entry: work.entry, request: work.request, attempt: work.attempt,
      instance: id, generation: snapshot.generation, outcome: 'ok', visits: [root],
    };
    const complete = counters.enter(work, root);
    try {
      if (snapshot.rate === 0) {
        root.outcome = 'paused';
      } else if (!meter.reserve(id, instance.cost, snapshot.rate)) {
        root.outcome = 'overload';
      } else {
        root.units = instance.cost;
        const downstream = await executeCalls(topology, peers, instance.service, work, spec.token, AbortSignal.timeout(3_000));
        if (!downstream.ok) {
          root.outcome = 'dependency';
        }
        result.visits.push(...downstream.visits);
      }
    } catch (error) {
      root.outcome = 'dependency';
      throw error;
    } finally {
      complete(root);
    }
    result.outcome = root.outcome;
    json(response, result);
  });
  const port = await onLoopback(workServer, 0);
  const manager: Manager = {
    domain: spec.domain,
    generation: spec.generation,
    graphHash: spec.graphHash,
    port,
    pid: process.pid,
    instances: managed.map(row => row.id),
  };

  const control = listener(async (request, response) => {
    trusted(request, spec.token);
    const path = (request.url ?? '').split('/').slice(1);
    const resource = path[0];
    if (request.method === 'GET') {
      if (path.length === 1 && resource === 'state') {
        json(response, manager);
        return;
      }
      if (resource === 'workers' && path.length <= 2) {
        json(response, path.length === 1 ? ledger.states() : ledger.state(identifier(path[1], 'instance')));
        return;
      }
      if (resource === 'counters' && path.length === 3) {
        json(response, counters.view(identifier(path[1], 'run'), identifier(path[2], 'stage')));
        return;
      }
      if (resource === 'actions' && path.length === 3) {
        json(response, ledger.evidence(identifier(path[2], 'action'), identifier(path[1], 'instance')));
        return;
      }
    }
    if (request.method !== 'POST' || path.length > 2 || (path.length === 2 && !(resource === 'actions' && path[1] === 'query'))) {
      absent('unknown fixture control entry');
    }
    const body = await requestBody(request, 16_384);
    switch (resource) {
      case 'actions':
        if (path[1] === 'query') {
          json(response, batchEvidence(body, ledger));
          return;
        }
        json(response, await ledger.apply(parseAction(body)));
        return;
      case 'revert': {
        const input = object(body, 'revert request');
        fields(input, ['id', 'instance', 'generation']);
        json(response, await ledger.revert(
          identifier(input.id, 'action'), identifier(input.instance, 'instance'), identifier(input.generation, 'generation'),
        ));
        return;
      }
      case 'refresh': {
        const record = await loadFleet(spec.root);
        ensure(record.token === spec.token && record.graphHash === spec.graphHash, 'fleet does not belong to worker');
        const actual = record.managers.find(row => row.domain === spec.domain);
        ensure(actual?.generation === spec.generation && actual.port === port, 'fleet does not contain this worker');
        const nodes: Peer[] = [];
        for (const session of record.managers) {
          for (const id of session.instances) {
            const instance = topology.instances.get(id);
            ensure(instance?.domain === session.domain, 'invalid worker assignment');
            nodes.push({ instance: id, service: instance.service, domain: instance.domain,
              generation: session.generation, port: session.port });
          }
        }
        peers = new PeerSet(nodes);
        configured = true;
        json(response, { configured });
        return;
      }
      case 'shutdown':
        json(response, { closing: true });
        await shutdown();
        return;
      default:
        absent('unknown fixture control entry');
    }
  });
  let closing: Promise<void> | undefined;
  function shutdown(): Promise<void> {
    closing ??= (async () => {
      await Promise.all([close(control), close(workServer)]);
    })();
    return closing;
  }
  try {
    await onSocket(control, socket);
    await chmod(socket, 0o600);
    process.once('SIGTERM', () => { void shutdown(); });
    process.once('SIGINT', () => { void shutdown(); });
  } catch (error) {
    await close(workServer);
    throw error;
  }
}

function localVisit(instance: Instance, generation: string, path: string[]): Visit {
  return {
    service: instance.service, instance: instance.id, generation, path, edge: null,
    fallback: false, units: 0, outcome: 'ok',
  };
}

function batchEvidence(body: unknown, ledger: WorkerLedger) {
  const input = object(body, 'action query');
  fields(input, ['actions']);
  const queries = list(input.actions, 'action query', 96, 1).map(row => {
    const data = object(row, 'queried action');
    fields(data, ['id', 'instance']);
    return { id: identifier(data.id, 'action'), instance: identifier(data.instance, 'instance') };
  });
  const rows = ledger.evidenceBatch(queries);
  return {
    rows: rows.map(row => ({
      id: row.id,
      instance: row.instance,
      state: ledger.state(row.instance),
      receipt: row.receipt,
    })),
  };
}

const spec = process.argv[2];
ensure(spec, 'worker requires a local spec');
await worker(spec);
