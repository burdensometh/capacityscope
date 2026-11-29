import test from 'node:test';
import assert from 'node:assert/strict';
import { SendBudget } from '../dist/load/budget.js';
import { drill, graph, load } from '../scripts/scenario.mjs';
import { barrier, setup } from './helper.mjs';

function loadPlan(id, revision = 1, overrides = {}) {
  const row = load(id);
  return { id: row.id, graph: row.graph, revision, ...row.recipe, ...overrides };
}

function drillPlan(id, revision = 1, overrides = {}) {
  const row = drill(id);
  const { recipe, ...rest } = row;
  return { ...rest, revision, recipe, ...overrides };
}

function revision2() {
  const next = structuredClone(graph());
  next.revision = 2;
  next.instances.find(row => row.id === 'cheap-b').rate = 120;
  return next;
}

async function provisionSecond(f) {
  await f.controller.publishGraph(revision2());
  await f.controller.provision('checkout', 2);
  f.fleets.add(f.controller.fixturePath(f.controller.graph('checkout', 2)));
}

test('send budget enforces one shared ceiling and transfers units on release', async () => {
  const budget = new SendBudget(2);
  assert.equal(budget.tryAcquire(), true);
  assert.equal(budget.tryAcquire(), true);
  assert.equal(budget.tryAcquire(), false);
  assert.equal(budget.inUse, 2);
  assert.equal(budget.peak, 2);
  const next = budget.acquire(new AbortController().signal);
  budget.release();
  assert.equal(await next, true);
  assert.equal(budget.inUse, 2);
  budget.release();
  budget.release();
  assert.equal(budget.inUse, 0);
  const controller = new AbortController();
  budget.tryAcquire();
  budget.tryAcquire();
  const blocked = budget.acquire(controller.signal);
  assert.equal(budget.tryAcquire(), false);
  controller.abort();
  assert.equal(await blocked, false);
  assert.equal(budget.inUse, 2);
  budget.release();
  budget.release();
  assert.equal(budget.inUse, 0);
});

test('separate fixtures run concurrently while one fixture admits a single run', async t => {
  const gate = barrier();
  const f = await setup(t, {boundary:(point,id) => point === 'load.beforeDrain' && id.startsWith('hold/baseline') ? gate.pause() : undefined});
  await provisionSecond(f);

  await f.controller.startRun(drillPlan('hold'));
  await gate.ready;
  try {
    assert.equal(f.controller.run('hold').phase, 'baseline');
    assert.deepEqual(f.controller.status().active, ['hold']);
    const second = await f.controller.startLoad(loadPlan('side', 2));
    assert.equal(second.kind, 'load');
    await f.controller.awaitSettled('side');
    assert.equal(f.controller.records.projection.selected('side').stages[0].evidence.ok, 3);
    assert.equal(f.controller.run('hold').phase, 'baseline');
    await assert.rejects(f.controller.startLoad(loadPlan('rival')), /in-flight|reconcile/);
    assert.equal(f.controller.status().sendConcurrency.limit, 32);
    assert.ok(f.controller.status().sendConcurrency.peak >= 1);
  } finally {
    gate.release();
  }
  await f.controller.awaitSettled('hold');
  assert.equal(f.controller.run('hold').phase, 'recovered');
  assert.deepEqual(f.controller.status().active, []);
});

test('aborting one run leaves the other sealed evidence readable', async t => {
  const f = await setup(t);
  await provisionSecond(f);

  await f.controller.startLoad(loadPlan('keep'));
  await f.controller.awaitSettled('keep');
  const kept = f.controller.records.projection.selected('keep').stages[0];
  const fingerprint = kept.evidence.fingerprint;
  const seal = kept.ref.digest;

  await f.controller.startRun(drillPlan('cancel', 2));
  await f.controller.abortRun('cancel');
  await f.controller.awaitSettled('cancel');
  assert.equal(f.controller.run('cancel').phase, 'blocked');

  const current = f.controller.records.projection.selected('keep').stages[0];
  assert.equal(current.evidence.fingerprint, fingerprint);
  assert.equal(current.ref.digest, seal);
  assert.equal((await f.controller.records.blocks.read(current.ref)).rows.length, current.plan.pace
    .reduce((total, rung) => total + Math.ceil(rung.rate * rung.durationMs / 1_000), 0));
});

test('restart keeps both fixtures sealed results readable and nothing active', async t => {
  const f = await setup(t);
  await provisionSecond(f);

  await f.controller.startLoad(loadPlan('keep'));
  await f.controller.startLoad(loadPlan('side', 2));
  await f.controller.awaitSettled('keep');
  await f.controller.awaitSettled('side');

  const restarted = await f.reopen();
  assert.deepEqual(restarted.status().active, []);
  assert.deepEqual(restarted.records.projection.active(), []);
  assert.equal(restarted.records.projection.selected('keep').stages[0].evidence.ok, 3);
  assert.equal(restarted.records.projection.selected('side').stages[0].evidence.ok, 3);
});

test('a repeated run id returns the original while another fixture is busy', async t => {
  const gate = barrier();
  const f = await setup(t, {boundary:(point,id) => point === 'load.beforeDrain' && id.startsWith('slow/baseline') ? gate.pause() : undefined});
  await provisionSecond(f);

  await f.controller.startLoad(loadPlan('once', 2));
  await f.controller.awaitSettled('once');
  const original = f.controller.run('once');
  await f.controller.startRun(drillPlan('slow'));
  await gate.ready;
  try {
    const repeat = await f.controller.startLoad(loadPlan('once', 2));
    assert.deepEqual(repeat, original);
    await assert.rejects(f.controller.startLoad(loadPlan('once', 2, {concurrency:2})),
      /different input/);
  } finally {
    gate.release();
  }
  await f.controller.awaitSettled('slow');
});
