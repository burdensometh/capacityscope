import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../dist/drill/controller.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { drillPlan } from '../dist/drill/model.js';
import { openRun } from '../dist/store/repository.js';
import { multiEntryGraph, options } from '../scripts/scenario.mjs';

async function multiEntrySetup(t) {
  const path = await mkdtemp(join(tmpdir(), 'scope-gates-'));
  const root = join(path, 'db');
  const fixtures = join(path, 'f');
  const controller = await Controller.open(root, fixtures);
  t.after(async () => {
    await controller.close();
    await stopFleet(controller.fixturePath(controller.graph('checkout'))).catch(() => undefined);
    await rm(path, { recursive: true, force: true });
  });
  await controller.publishGraph(multiEntryGraph());
  await controller.provision('checkout', 1);
  return { controller, root };
}

function multiRecipe(overrides = {}) {
  return options({ shares: [{ entry: 'shop', weight: 1 }], ...overrides });
}

function gatePlan(id, overrides = {}) {
  return {
    id, graph: 'checkout', revision: 1,
    domains: ['risk'], reductionPpm: 1_000_000, minRate: 4, minSuccessPpm: 1_000_000,
    ttlMs: 10_000, recipe: multiRecipe(), ...overrides,
  };
}

test('a required entry with no planned recovery traffic keeps the drill blocked and is listed', async t => {
  const { controller } = await multiEntrySetup(t);
  // The recipe only schedules `shop`; the required `care` entry gets zero logical requests.
  const plan = gatePlan('uncovered', { entryGates: [{ entry: 'care', minSuccessPpm: 1 }] });
  await controller.startRun(drillPlan(plan));
  await controller.awaitSettled('uncovered');
  const view = controller.run('uncovered');
  assert.equal(view.phase, 'blocked');
  assert.match(view.detail, /recovery entry gates were not satisfied/);
  assert.match(view.detail, /care has no planned recovery traffic/);
  assert.equal(view.entryGates.length, 1);
  const gate = view.entryGates[0];
  assert.deepEqual(
    { entry: gate.entry, planned: gate.planned, ok: gate.ok, covered: gate.covered, passed: gate.passed },
    { entry: 'care', planned: 0, ok: 0, covered: false, passed: false },
  );
  assert.equal(view.proof, null);
});

test('the drill recovers once every required entry has planned traffic meeting its own gate', async t => {
  const { controller } = await multiEntrySetup(t);
  const recipe = multiRecipe({ shares: [{ entry: 'shop', weight: 1 }, { entry: 'care', weight: 1 }] });
  const plan = gatePlan('both-covered', {
    recipe,
    entryGates: [
      { entry: 'shop', minSuccessPpm: 1_000_000 },
      { entry: 'care', minSuccessPpm: 900_000 },
    ],
  });
  await controller.startRun(drillPlan(plan));
  await controller.awaitSettled('both-covered');
  const view = controller.run('both-covered');
  assert.equal(view.phase, 'recovered', view.detail);
  const proof = controller.records.projection.drill('both-covered').proof;
  assert.ok(proof);
  assert.deepEqual(proof.entryGates.map(row => row.entry).sort(), ['care', 'shop']);
  for (const gate of proof.entryGates) {
    assert.equal(gate.covered, true);
    assert.equal(gate.passed, true);
    assert.ok(gate.planned > 0);
  }
  // Each entry uses its own planned logical requests as the denominator.
  const totalPlanned = proof.entryGates.reduce((sum, row) => sum + row.planned, 0);
  const recovery = controller.records.projection.drill('both-covered').stages
    .map(row => row.evidence).find(row => row?.phase === 'recovery');
  assert.equal(totalPlanned, recovery.offered);
});

test('a plan without entry gates keeps the legacy overall recovery rule', async t => {
  const { controller } = await multiEntrySetup(t);
  const plan = drillPlan(gatePlan('legacy'));
  assert.deepEqual(plan.entryGates, []);
  await controller.startRun(plan);
  await controller.awaitSettled('legacy');
  const view = controller.run('legacy');
  assert.equal(view.phase, 'recovered', view.detail);
  assert.deepEqual(view.entryGates, []);
  const proof = controller.records.projection.drill('legacy').proof;
  // Legacy proofs carry no entry-gate field, so the v1 fingerprint shape is unchanged.
  assert.equal(Object.hasOwn(proof, 'entryGates'), false);
});

test('entry gate input is validated for shape, range and graph membership', async t => {
  const { controller } = await multiEntrySetup(t);
  // The parser enforces ranges and structural shape before the graph is consulted.
  assert.throws(() => drillPlan(gatePlan('bad-ppm', { entryGates: [{ entry: 'shop', minSuccessPpm: 0 }] })),
    /entry gate minimum successful coverage/);
  assert.throws(() => drillPlan(gatePlan('dup', {
    entryGates: [{ entry: 'shop', minSuccessPpm: 1 }, { entry: 'shop', minSuccessPpm: 2 }],
  })), /duplicate entry success gate/);
  assert.throws(() => drillPlan(gatePlan('bad-shape', { entryGates: [{ entry: 'shop' }] })),
    /entry gate minimum successful coverage/);
  // An unknown entry is rejected against the published topology when the run is created.
  await assert.rejects(
    controller.startRun(drillPlan(gatePlan('bad-entry', { entryGates: [{ entry: 'ghost', minSuccessPpm: 1 }] }))),
    /entry does not exist/,
  );
  assert.deepEqual(controller.records.projection.active(), []);
});

test('blocking entry gates survive an offline journal replay and remain listed', async t => {
  const { controller, root } = await multiEntrySetup(t);
  const plan = gatePlan('replay-block', { entryGates: [{ entry: 'care', minSuccessPpm: 1 }] });
  await controller.startRun(drillPlan(plan));
  await controller.awaitSettled('replay-block');
  assert.equal(controller.run('replay-block').phase, 'blocked');
  // Reopen the journal from scratch, exactly like an archive verification or cold restart.
  const replayed = await openRun(root);
  const drill = replayed.projection.drill('replay-block');
  assert.equal(drill.phase, 'blocked');
  assert.equal(drill.proof, null);
  assert.equal(drill.entryGates.length, 1);
  const gate = drill.entryGates[0];
  assert.equal(gate.entry, 'care');
  assert.equal(gate.covered, false);
  assert.equal(gate.passed, false);
  assert.match(drill.detail, /care has no planned recovery traffic/);
});

test('a satisfied entry gate proof is reproducible from the sealed samples after replay', async t => {
  const { controller, root } = await multiEntrySetup(t);
  const recipe = multiRecipe({ shares: [{ entry: 'shop', weight: 1 }, { entry: 'care', weight: 1 }] });
  const plan = gatePlan('replay-proof', { recipe, entryGates: [{ entry: 'care', minSuccessPpm: 1 }] });
  await controller.startRun(drillPlan(plan));
  await controller.awaitSettled('replay-proof');
  const sealed = controller.records.projection.drill('replay-proof').proof;
  assert.ok(sealed);
  const replayed = await openRun(root);
  const drill = replayed.projection.drill('replay-proof');
  assert.equal(drill.phase, 'recovered');
  assert.equal(drill.proof.fingerprint, sealed.fingerprint);
  assert.equal(drill.proof.entryGates[0].entry, 'care');
  assert.equal(drill.proof.entryGates[0].passed, true);
});
