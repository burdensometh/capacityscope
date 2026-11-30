import test from 'node:test';
import assert from 'node:assert/strict';
import { access, mkdtemp, readFile, rm, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { Controller } from '../dist/drill/controller.js';
import { FixtureFleet, controlPath, loadFleet, readbackIpcCounters, resetReadbackIpcCounters, startWorker, stopFleet, waitForManager } from '../dist/fixture/setup.js';

const DOMAINS = 8;
const PER_DOMAIN = 8;
const WORK_TARGETS = DOMAINS * PER_DOMAIN;
const TARGETS = WORK_TARGETS + 1;
const ROTTEN_DOMAIN = 'd3';

function fleetGraph() {
  const domains = Array.from({ length: DOMAINS }, (_, d) => 'd' + d);
  const instances = [];
  for (let d = 0; d < DOMAINS; d += 1) {
    for (let i = 0; i < PER_DOMAIN; i += 1) {
      instances.push({
        id: 'w-' + d + '-' + i,
        service: 'work',
        domain: domains[d],
        rate: 100,
        cost: 1,
      });
    }
  }
  return {
    id: 'fleet',
    revision: 1,
    services: [{ id: 'gateway' }, { id: 'work' }],
    instances: [
      { id: 'gateway-a', service: 'gateway', domain: domains[0], rate: 400, cost: 1 },
      ...instances,
    ],
    entries: [{ id: 'ingress', service: 'gateway', class: 'interactive' }],
    edges: [
      { id: 'dispatch', from: 'gateway', to: 'work', class: 'interactive', coefficient: '1', fallback: null },
    ],
  };
}

const recipe = {
  shares: [{ entry: 'ingress', weight: 1 }],
  pace: [{ rate: 6, durationMs: 300 }],
  concurrency: 4,
  timeoutMs: 4000,
  maxAttempts: 1,
};

function drillPlan(id) {
  return {
    id,
    graph: 'fleet',
    revision: 1,
    domains: Array.from({ length: DOMAINS }, (_, d) => 'd' + d),
    reductionPpm: 100_000,
    minRate: 1,
    minSuccessPpm: 1_000_000,
    ttlMs: 20_000,
    recipe,
  };
}

async function harness(t, options = {}) {
  const path = await mkdtemp(join(tmpdir(), 'scope-fleet-'));
  const root = join(path, 'db');
  const fixtures = join(path, 'f');
  const controller = await Controller.open(root, fixtures, options);
  let fixturePath;
  t.after(async () => {
    await controller.close();
    if (fixturePath) await stopFleet(fixturePath);
    await rm(path, { recursive: true, force: true });
  });
  const graph = fleetGraph();
  await controller.publishGraph(graph);
  await controller.provision('fleet', 1);
  fixturePath = controller.fixturePath(controller.graph('fleet'));
  const topology = controller.graph('fleet');
  return { controller, fixturePath, topology, graph };
}

async function replaceWorkerGeneration(fixturePath, domain) {
  const record = await loadFleet(fixturePath);
  const manager = record.managers.find(row => row.domain === domain);
  assert.ok(manager, 'domain manager is registered');
  process.kill(manager.pid, 'SIGKILL');
  const socket = controlPath(fixturePath, domain);
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    const present = await access(socket).then(() => true, () => false);
    if (present) {
      break;
    }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
  await unlink(socket).catch(() => undefined);
  const specPath = join(fixturePath, domain + '.spec.json');
  const spec = JSON.parse(await readFile(specPath, 'utf8'));
  const replacement = { ...spec, generation: randomUUID() };
  await startWorker(replacement);
  return { before: manager.generation, after: replacement.generation, manager: await waitForManager(fixturePath, domain, record.token) };
}

async function killWorker(fixturePath, domain) {
  const record = await loadFleet(fixturePath);
  const manager = record.managers.find(row => row.domain === domain);
  assert.ok(manager, 'domain manager is registered');
  process.kill(manager.pid, 'SIGKILL');
  await unlink(controlPath(fixturePath, domain)).catch(() => undefined);
  return manager.generation;
}

test('64 confirmable targets reconcile with no more than eight read-back IPC exchanges', async t => {
  const f = await harness(t);
  resetReadbackIpcCounters();
  await f.controller.startRun(drillPlan('wide'));
  await f.controller.awaitSettled('wide');

  const run = f.controller.records.projection.drill('wide');
  assert.equal(run.phase, 'recovered');
  assert.equal(run.actions.size, TARGETS);
  assert.equal(run.readback.length, TARGETS);

  const counters = readbackIpcCounters();
  assert.equal(counters.instancesQueried, TARGETS, 'every target instance is covered by the batched read-back');
  assert.ok(counters.readbackRequests <= 8,
    'read-back IPC round trips must not exceed the eight fixture managers, saw ' + counters.readbackRequests);

  const reconcile = run.readbackCounts;
  assert.deepEqual(
    { actions: reconcile.actions, queried: reconcile.queried, confirmed: reconcile.confirmed,
      restored: reconcile.restored, unconfirmed: reconcile.unconfirmed, blocked: reconcile.blocked },
    { actions: TARGETS, queried: TARGETS, confirmed: TARGETS, restored: TARGETS, unconfirmed: 0, blocked: [] },
  );
  assert.equal(reconcile.managers, DOMAINS);

  const proof = run.proof;
  assert.equal(proof.receipts.length, TARGETS);
  const expectedRate = new Map(f.graph.instances.map(row => [row.id, row.rate]));
  const managerOf = new Map(f.graph.instances.map(row => [row.id, row.domain]));
  const ordinalsByManager = new Map();
  for (const row of proof.receipts) {
    assert.equal(row.reverted.ordinal > row.applied.ordinal, true);
    assert.equal(row.readBack.action, null);
    assert.equal(row.readBack.rate, expectedRate.get(row.readBack.instance));
    const domain = managerOf.get(row.readBack.instance);
    const group = ordinalsByManager.get(domain) ?? [];
    group.push(row.applied.ordinal);
    ordinalsByManager.set(domain, group);
  }
  for (const ordinals of ordinalsByManager.values()) {
    assert.equal(new Set(ordinals).size, ordinals.length, 'apply ordinals are unique within each fixture manager');
  }
});

test('a replaced instance generation blocks only the actions tied to the original generation', async t => {
  let releaseDrain;
  const drained = new Promise(resolve => { releaseDrain = resolve; });
  let holdDrain;
  const gate = new Promise(resolve => { holdDrain = resolve; });
  const f = await harness(t, {
    boundary: (point, id) => {
      if (point === 'load.beforeDrain' && id.startsWith('split/degraded')) {
        releaseDrain();
        return gate;
      }
    },
  });
  resetReadbackIpcCounters();

  await f.controller.startRun(drillPlan('split'));
  await drained;

  const rotated = await replaceWorkerGeneration(f.fixturePath, ROTTEN_DOMAIN);
  const replacement = await FixtureFleet.open(f.fixturePath, f.topology);
  const freshState = await replacement.state('w-3-0');
  assert.equal(freshState.generation, rotated.after);
  assert.equal(freshState.action, null);

  await f.controller.abortRun('split');
  holdDrain();
  await f.controller.awaitSettled('split');

  const run = f.controller.records.projection.drill('split');
  assert.equal(run.phase, 'blocked');
  assert.equal(run.actions.size, TARGETS);
  const counts = run.readbackCounts;
  assert.equal(counts.actions, TARGETS);
  assert.equal(counts.queried, TARGETS);
  assert.equal(counts.unconfirmed, PER_DOMAIN);
  assert.equal(counts.confirmed, TARGETS - PER_DOMAIN);
  assert.deepEqual(counts.blocked, Array.from({ length: PER_DOMAIN }, (_, i) => 'w-3-' + i));

  const ipc = readbackIpcCounters();
  assert.ok(ipc.readbackRequests <= 8,
    'blocked reconciliation must still batch read-backs per manager, saw ' + ipc.readbackRequests);
  assert.equal(ipc.instancesQueried, TARGETS);

  const retainedReverts = Array.from(run.actions.values())
    .filter(action => action.intent.instance.startsWith('w-3-') === false)
    .filter(action => action.reverted !== null);
  assert.equal(retainedReverts.length, TARGETS - PER_DOMAIN,
    'reverted receipts of independently restored targets are retained');
  const rotten = Array.from(run.actions.values()).filter(action => action.intent.instance.startsWith('w-3-'));
  for (const action of rotten) {
    assert.equal(action.intent.generation, rotated.before, 'blocked actions keep their original generation in the journal');
  }
});

test('an unreachable manager leaves only its actions unconfirmed while other targets restore', async t => {
  let releaseDrain;
  const drained = new Promise(resolve => { releaseDrain = resolve; });
  let holdDrain;
  const gate = new Promise(resolve => { holdDrain = resolve; });
  const f = await harness(t, {
    boundary: (point, id) => {
      if (point === 'load.beforeDrain' && id.startsWith('timeout/degraded')) {
        releaseDrain();
        return gate;
      }
    },
  });
  resetReadbackIpcCounters();

  await f.controller.startRun(drillPlan('timeout'));
  await drained;
  await killWorker(f.fixturePath, 'd5');

  await f.controller.abortRun('timeout');
  holdDrain();
  await f.controller.awaitSettled('timeout');

  const run = f.controller.records.projection.drill('timeout');
  assert.equal(run.phase, 'blocked');
  const counts = run.readbackCounts;
  assert.equal(counts.actions, TARGETS);
  assert.equal(counts.queried, TARGETS);
  assert.equal(counts.unconfirmed, PER_DOMAIN);
  assert.equal(counts.confirmed, TARGETS - PER_DOMAIN);
  assert.deepEqual(counts.blocked, Array.from({ length: PER_DOMAIN }, (_, i) => 'w-5-' + i));

  const ipc = readbackIpcCounters();
  assert.ok(ipc.readbackRequests <= DOMAINS,
    'the timed-out manager still costs one batched exchange, saw ' + ipc.readbackRequests);
  assert.equal(ipc.instancesQueried, TARGETS);

  const healthyReverts = Array.from(run.actions.values())
    .filter(action => action.intent.instance.startsWith('w-5-') === false)
    .filter(action => action.reverted !== null);
  assert.equal(healthyReverts.length, TARGETS - PER_DOMAIN,
    'restoration receipts of reachable targets are retained despite the partial outage');

  await f.controller.reconcileRun('timeout');
  await f.controller.awaitSettled('timeout');
  assert.equal(f.controller.records.projection.drill('timeout').phase, 'blocked',
    'a run stays blocked while any action remains unconfirmed');
  const again = f.controller.records.projection.drill('timeout').readbackCounts;
  assert.equal(again.unconfirmed, PER_DOMAIN);
  assert.equal(again.confirmed, TARGETS - PER_DOMAIN);
});

test('reconciliation resumes in reverse application order and keeps receipts of restored targets', async t => {
  const f = await harness(t);
  resetReadbackIpcCounters();
  await f.controller.startRun(drillPlan('ordered'));
  await f.controller.awaitSettled('ordered');
  const run = f.controller.records.projection.drill('ordered');
  assert.equal(run.phase, 'recovered');

  const managerOf = new Map(f.topology.graph.instances.map(row => [row.id, row.domain]));
  const byManager = new Map();
  for (const action of run.actions.values()) {
    const domain = managerOf.get(action.intent.instance);
    const group = byManager.get(domain) ?? [];
    group.push({ ordinal: action.applied.ordinal, reverted: action.reverted.ordinal, instance: action.intent.instance });
    byManager.set(domain, group);
  }
  assert.equal(byManager.size, DOMAINS);
  for (const group of byManager.values()) {
    const applied = group.map(row => row.ordinal);
    assert.deepEqual(applied, [...applied].sort((a, b) => a - b),
      'application order is preserved inside each fixture manager');
    for (const row of group) {
      assert.equal(row.reverted > row.ordinal, true, 'revert is committed after the original apply');
    }
  }

  const view = await f.controller.reconcileRun('ordered');
  assert.equal(view.phase, 'recovered');
  const prefix = f.controller.records.status().seq;
  await f.controller.reconcileRun('ordered');
  assert.equal(f.controller.records.status().seq, prefix, 'an already recovered run appends no new events');

  const counters = readbackIpcCounters();
  assert.ok(counters.readbackRequests <= 8);
  const receipts = Array.from(run.actions.values()).map(action => ({
    instance: action.intent.instance,
    applied: action.applied.id,
    reverted: action.reverted.id,
  }));
  assert.equal(new Set(receipts.map(row => row.applied)).size, TARGETS);
  assert.equal(new Set(receipts.map(row => row.reverted)).size, TARGETS);
});
