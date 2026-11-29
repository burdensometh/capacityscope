import assert from 'node:assert/strict';
import test from 'node:test';
import { listen } from '../dist/api.js';
import { compareEnvelope, estimate } from '../dist/capacity/envelope.js';
import { Ratio } from '../dist/capacity/rational.js';
import { sweep } from '../dist/capacity/sweep.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { graph, pooledDrill, pooledGraph } from '../scripts/scenario.mjs';
import { setup } from './helper.mjs';

const base = {graph:'checkout', shares:[{entry:'shop', weight:1}], offered:6, failedDomains:[], overrides:[]};

function topology(draft = pooledGraph()) {
  return new Topology(graphRevision(draft));
}

test('a shared pool counts its supply once while each dependency keeps its own demand', () => {
  const pooled = topology();
  const output = estimate(pooled, base);
  const rows = new Map(output.rows.map(row => [row.service, row]));
  const [pool] = output.pools;

  // Two dependencies resolve to the same declared pool.
  assert.equal(rows.get('cache').pool, 'edge');
  assert.equal(rows.get('vault').pool, 'edge');
  assert.deepEqual(pool.services, ['cache', 'vault']);

  // Each dependency's demand stays queryable and distinct.
  assert.deepEqual(rows.get('cache').unitDemandPerEntry, Ratio.decimal('0.3').json());
  assert.deepEqual(rows.get('vault').unitDemandPerEntry, Ratio.decimal('0.2').json());
  const summedDemand = Ratio.decimal('0.3').add(Ratio.decimal('0.2'));
  assert.deepEqual(summedDemand.json(), Ratio.decimal('0.5').json());

  // The pool's supply is counted exactly once (4 + 6 = 10), not per dependency,
  // and each member row reports that same shared supply.
  assert.deepEqual(pool.effective, Ratio.whole(10).json());
  assert.deepEqual(rows.get('cache').effective, Ratio.whole(10).json());
  assert.deepEqual(rows.get('vault').effective, Ratio.whole(10).json());
  assert.deepEqual(pool.required, Ratio.whole(3).json()); // 0.5 visits/entry * 6 offered
  assert.deepEqual(rows.get('cache').required, Ratio.decimal('0.3').multiply(Ratio.whole(6)).json());
  assert.deepEqual(rows.get('vault').required, Ratio.decimal('0.2').multiply(Ratio.whole(6)).json());
  assert.deepEqual(output.maxEntryRate, Ratio.whole(20).json()); // 10 capacity / 0.5 visits
  assert.deepEqual(output.limiting, ['edge']);
});

test('removing one pool worker shrinks the supply seen by every member dependency', () => {
  const pooled = topology();
  const output = estimate(pooled, {...base, overrides:[{instance:'vault-c', rate:0}]});
  const rows = new Map(output.rows.map(row => [row.service, row]));
  assert.deepEqual(output.pools[0].effective, Ratio.whole(4).json());
  assert.deepEqual(output.pools[0].disabled, ['vault-c']);
  // Neither member may still claim the whole pool; the shared supply dropped once.
  assert.deepEqual(rows.get('cache').effective, Ratio.whole(4).json());
  assert.deepEqual(rows.get('vault').effective, Ratio.whole(4).json());
  assert.deepEqual(output.maxEntryRate, Ratio.whole(8).json());
  // Demand figures remain distinct per dependency.
  assert.deepEqual(rows.get('cache').unitDemandPerEntry, Ratio.decimal('0.3').json());
  assert.deepEqual(rows.get('vault').unitDemandPerEntry, Ratio.decimal('0.2').json());
});

test('removing a failure domain removes the same shared supply, not a copy per dependency', () => {
  const pooled = topology();
  const healthy = estimate(pooled, base);
  const failed = estimate(pooled, {...base, failedDomains:['core']});
  const pool = failed.pools[0];
  assert.deepEqual(pool.disabled, ['cache-b', 'vault-c']);
  assert.deepEqual(pool.effective, Ratio.whole(0).json());
  assert.deepEqual(failed.maxEntryRate, Ratio.whole(0).json());

  // One failed worker belonging to the pool also drops the entire shared supply once.
  const partial = estimate(pooled, {...base, overrides:[{instance:'cache-b', rate:0}]});
  assert.deepEqual(partial.pools[0].effective, Ratio.whole(6).json());
  assert.deepEqual(partial.pools[0].disabled, ['cache-b']);
  assert.deepEqual(partial.maxEntryRate, Ratio.whole(12).json());
  assert.deepEqual(partial.limiting, ['edge']);
  // The affected comparison still reports the two dependencies separately.
  const changes = compareEnvelope(healthy, failed).dependencies.map(row => row.service);
  assert.ok(changes.includes('cache'));
  assert.ok(changes.includes('vault'));
});

test('graphs without declared pools keep the historical envelope contract', () => {
  const legacy = new Topology(graphRevision(graph()));
  const output = estimate(legacy, {graph:'checkout', shares:[{entry:'shop', weight:1}], offered:10, failedDomains:[], overrides:[]});
  assert.equal('pools' in output, false);
  assert.equal('pool' in output.rows[0], false);
  // Byte-stable fingerprints reproduced from the frozen baseline.
  assert.equal(output.fingerprint, 'a4429f27f3de88f926745bd364d7f5175b5b8b39d0d657cc96ce89590d686536');
  const run = sweep(legacy, {
    base: {graph:'checkout', shares:[{entry:'shop', weight:1}], offered:10, failedDomains:[], overrides:[]},
    minimumRate: 10,
    cases: [{id:'r', domains:['risk'], overrides:[]}],
  });
  assert.equal(run.fingerprint, '68bb203a315269d7d940db6cd1a0e7667bc819128225bb78566b39a5784c9dae');
});

test('invalid pool declarations are rejected before estimation', () => {
  const cases = [
    build(draft => { draft.pools = [{id:'edge', services:['cache', 'absent']}]; }),
    build(draft => { draft.pools = [{id:'edge', services:['cache']}, {id:'other', services:['cache']}]; }),
    build(draft => { draft.pools = [{id:'web', services:['cache']}]; }),
    build(draft => { draft.pools = [{id:'edge', services:['cache', 'cache']}]; }),
  ];
  for (const draft of cases) {
    assert.throws(() => graphRevision(draft), /pool|service/);
  }
});

test('pool headroom below the protected rate blocks before any fault action', async t => {
  const f = await setup(t, {}, true, pooledGraph());
  const api = await listen(f.controller);
  t.after(() => api.close());
  const post = async (path, body) => {
    const response = await fetch(api.origin + '/v1/' + path, {
      method: 'POST', headers: {'content-type': 'application/json'}, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };

  // Healthy pool headroom = effective 10 - required 3 = 7, below the requested 15.
  assert.deepEqual(f.controller.graph('checkout').poolOfService.get('cache'), 'edge');
  assert.deepEqual(f.controller.graph('checkout').pools.size, 1);

  // A protected rate above the pool headroom must stop the drill at preflight.
  const refused = await post('drills', pooledDrill('too-tight', {minRate: 15}));
  assert.equal(refused.status, 400);
  assert.match(refused.body.message, /shared pool headroom/);
  assert.deepEqual(f.controller.records.projection.active(), []);
  const fleet = await f.controller.inspectFixture('checkout');
  assert.equal(fleet.affected, 0);

  // The same drill within the protected margin is accepted and runs.
  const accepted = await post('drills', pooledDrill('within-margin', {minRate: 5}));
  assert.equal(accepted.status, 202);
  await f.controller.awaitSettled('within-margin');
  const settled = await fetch(api.origin + '/v1/drills/within-margin');
  const view = await settled.json();
  assert.equal(view.phase, 'recovered', JSON.stringify(view));
});

function build(mutate) {
  const draft = pooledGraph();
  mutate(draft);
  return draft;
}
