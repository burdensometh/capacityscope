import test from 'node:test';
import assert from 'node:assert/strict';
import { listen } from '../dist/api.js';
import { FixtureFleet } from '../dist/fixture/setup.js';
import { fingerprint } from '../dist/inputs.js';
import { options } from '../scripts/scenario.mjs';
import { setup } from './helper.mjs';

async function makeApi(t, controller) {
  const api = await listen(controller);
  t.after(()=>api.close());
  return async function call(path, data, code = data === undefined ? 200 : undefined) {
    const result = await fetch(api.origin+'/v1/'+path,data===undefined?undefined:{
      method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(data),
    });
    if (code === undefined) assert.ok(result.ok, await result.clone().text());
    else assert.equal(result.status,code,await result.clone().text());
    return result.json();
  };
}

function drill(id, tiers, overrides={}) {
  return {
    id, graph:'checkout', revision:1, domains:['risk'], tiers,
    minSuccessPpm:1000000, ttlMs:10000, recipe:options(), ...overrides,
  };
}

/** Directly throttle a worker so a later real observation set changes. */
async function preThrottle(f, instance, rate) {
  const topology = f.controller.graph('checkout');
  const fleet = await FixtureFleet.open(f.fixturePath, topology);
  const state = await fleet.state(instance);
  assert.equal(state.action, null);
  const id = fingerprint('capacityscope/action/v1', ['manual', topology.hash, instance, state.generation]);
  return fleet.apply({
    id, run:'manual', instance, generation:state.generation,
    expectedRate:state.rate, newRate:rate, operation:rate === 0 ? 'pause' : 'throttle',
    deadlineUtc:Date.now()+60_000,
  });
}

test('declares ordered tiers and executes the first eligible one under one observation set', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);

  // 50% and 100% reductions both sustain their protected rates; 50% is first.
  const tiers = [{reductionPpm:500_000,minRate:20},{reductionPpm:1_000_000,minRate:4}];
  await call('drills', drill('gentle', tiers), 202);
  await f.controller.awaitSettled('gentle');
  const run = await call('drills/gentle');
  assert.equal(run.selectedTier, 0);
  assert.equal(run.executedTier, 0);
  const preflight = await call('drills/gentle/preflight');
  assert.deepEqual(preflight.tiers, tiers);
  assert.equal(preflight.creation.preflight.selected, 0);
  assert.deepEqual(preflight.creation.preflight.tiers.map(row => row.eligible), [true, true]);
  assert.equal(preflight.execution.preflight.selected, 0);

  const actions = await call('drills/gentle/actions');
  assert.equal(actions.actions[0].applied.before, 80);
  assert.equal(actions.actions[0].applied.after, 40);
  const evidence = await call('drills/gentle/evidence');
  const degraded = evidence.stages.find(x => x.phase === 'degraded');
  assert.equal(degraded.estimate, preflight.execution.preflight.tiers[0].degradedFingerprint);
  assert.equal((await call('drills/gentle/proof')).effect, 'verified-degradation');
});

test('declaration order, not reduction size, decides among eligible tiers', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  const tiers = [{reductionPpm:1_000_000,minRate:4},{reductionPpm:500_000,minRate:20}];
  await call('drills', drill('ordered', tiers), 202);
  await f.controller.awaitSettled('ordered');
  assert.equal((await call('drills/ordered')).executedTier, 0);
  const actions = await call('drills/ordered/actions');
  assert.equal(actions.actions[0].applied.after, 0);
  assert.equal(actions.actions[0].reverted.after, 80);
});

test('refuses a drill when no declared tier can protect the load, without any action', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  await call('drills', drill('hopeless', [{reductionPpm:1_000_000,minRate:81}]), 400);
  assert.deepEqual(f.controller.records.projection.active(), []);
  assert.equal((await call('fixtures/checkout')).affected, 0);
});

test('re-observing before execution re-selects a tier and keeps its original basis', async t => {
  let throttled = false;
  const f = await setup(t, {boundary: async (point, id) => {
    // After the healthy baseline has been sent, shrink a shared dependency so
    // only the deeper reduction stays sustainable.
    if (point === 'load.beforeDrain' && id.startsWith('rechoose/baseline') && !throttled) {
      throttled = true;
      await preThrottle(f, 'cache-b', 30);
    }
  }});
  const call = await makeApi(t, f.controller);
  const tiers = [{reductionPpm:500_000,minRate:20},{reductionPpm:1_000_000,minRate:4}];
  await call('drills', drill('rechoose', tiers), 202);
  await f.controller.awaitSettled('rechoose');
  const run = await call('drills/rechoose');
  assert.equal(run.selectedTier, 0);
  assert.equal(run.executedTier, 1);

  const preflight = await call('drills/rechoose/preflight');
  assert.equal(preflight.creation.preflight.tiers[0].eligible, true);
  assert.equal(preflight.execution.preflight.tiers[0].eligible, false);
  assert.equal(preflight.execution.preflight.tiers[1].eligible, true);
  assert.equal(preflight.creation.envelope.instanceEvidence.find(r => r.instance === 'cache-b').rate, 80);
  assert.equal(preflight.execution.envelope.instanceEvidence.find(r => r.instance === 'cache-b').rate, 30);

  const actions = await call('drills/rechoose/actions');
  assert.equal(actions.actions[0].applied.before, 80);
  assert.equal(actions.actions[0].applied.after, 0);
  assert.equal(actions.actions[0].reverted.after, 80);
  assert.equal((await call('drills/rechoose/proof')).effect, 'verified-degradation');
  assert.equal(preflight.execution.preflight.selected, 1);
});

test('blocks explicitly without any action when re-observation leaves no eligible tier', async t => {
  let throttled = false;
  const f = await setup(t, {boundary: async (point, id) => {
    if (point === 'load.beforeDrain' && id.startsWith('barren/baseline') && !throttled) {
      throttled = true;
      await preThrottle(f, 'cache-b', 18);
    }
  }});
  const call = await makeApi(t, f.controller);
  const tiers = [{reductionPpm:500_000,minRate:20},{reductionPpm:1_000_000,minRate:20}];
  await call('drills', drill('barren', tiers), 202);
  await f.controller.awaitSettled('barren');
  const run = await call('drills/barren');
  assert.equal(run.selectedTier, 0);
  assert.equal(run.executedTier, null);
  assert.equal(run.phase, 'blocked');

  const preflight = await call('drills/barren/preflight');
  assert.equal(preflight.creation.preflight.selected, 0);
  assert.equal(preflight.execution.preflight.selected, null);
  assert.deepEqual(preflight.execution.preflight.tiers.map(row => row.eligible), [false, false]);
  assert.deepEqual(preflight.execution.preflight.tiers.map(row => row.reason),
    ['degraded-below-protected-rate', 'degraded-below-protected-rate']);

  const actions = await call('drills/barren/actions');
  assert.equal(actions.requested, 0);
  assert.equal(actions.applied, 0);
  assert.equal((await call('fixtures/checkout')).affected, 1); // only the injected manual effect
});

test('execution preflight is journaled in the drill timeline', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  await call('drills', drill('trace', [{reductionPpm:1_000_000,minRate:4}]), 202);
  await f.controller.awaitSettled('trace');
  const timeline = await call('timeline/trace?limit=50');
  const kinds = timeline.entries.map(row => row.kind);
  assert.ok(kinds.includes('drill.preflight'));
  assert.equal(timeline.entries.find(row => row.kind === 'drill.preflight').phase, 'preflight');
});

test('a single legacy reduction still parses as one ordered tier', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  await call('drills', {
    id:'legacy', graph:'checkout', revision:1, domains:['risk'],
    reductionPpm:1_000_000, minRate:4, minSuccessPpm:1000000, ttlMs:10000, recipe:options(),
  }, 202);
  await f.controller.awaitSettled('legacy');
  const preflight = await call('drills/legacy/preflight');
  assert.deepEqual(preflight.tiers, [{reductionPpm:1_000_000,minRate:4}]);
  assert.equal((await call('drills/legacy')).executedTier, 0);
});
