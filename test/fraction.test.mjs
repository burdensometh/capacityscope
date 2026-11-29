import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision, edgeRatio } from '../dist/topology/model.js';
import { estimate } from '../dist/capacity/envelope.js';
import { Ratio } from '../dist/capacity/rational.js';
import { callCount, entropy } from '../dist/fixture/protocol.js';
import { Controller } from '../dist/drill/controller.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { listen } from '../dist/api.js';
import { options } from '../scripts/scenario.mjs';

function graphWith(edge) {
  return {
    id: 'thirds',
    revision: 1,
    services: [{ id: 'web' }, { id: 'cache' }],
    instances: [
      { id: 'web-a', service: 'web', domain: 'core', rate: 100, cost: 1 },
      { id: 'cache-a', service: 'cache', domain: 'edge', rate: 20, cost: 1 },
    ],
    entries: [{ id: 'shop', service: 'web', class: 'interactive' }],
    edges: [{ id: 'visit', from: 'web', to: 'cache', class: 'interactive', fallback: null, ...edge }],
  };
}

const estimateQuery = {
  graph: 'thirds',
  shares: [{ entry: 'shop', weight: 1 }],
  offered: 30,
  failedDomains: [],
  overrides: [],
};

function work(request) {
  return { run: 'r', stage: 's', entry: 'shop', request, attempt: 1, class: 'interactive', path: [] };
}

test('exact thirds fraction gives precise capacity boundaries without float rounding', () => {
  const topology = new Topology(graphRevision(graphWith({ fraction: { numerator: 1, denominator: 3 } })));
  const envelope = estimate(topology, estimateQuery);
  const cache = envelope.rows.find(row => row.service === 'cache');
  assert.deepEqual(cache.unitDemandPerEntry, { numerator: '1', denominator: '3' });
  assert.deepEqual(cache.required, Ratio.whole(10).json());
  assert.deepEqual(envelope.maxEntryRate, Ratio.whole(60).json());
  assert.deepEqual(envelope.limiting, ['cache']);
  const single = estimate(topology, { ...estimateQuery, offered: 1 });
  assert.deepEqual(single.rows.find(row => row.service === 'cache').required, { numerator: '1', denominator: '3' });
  assert.deepEqual(single.rows.find(row => row.service === 'cache').headroom, { numerator: '59', denominator: '3' });
});

test('fraction edges canonicalize so equivalent inputs share one fingerprint and retry contract', () => {
  const a = new Topology(graphRevision(graphWith({ fraction: { numerator: 1, denominator: 3 } })));
  const b = new Topology(graphRevision(graphWith({ fraction: { numerator: 2, denominator: 6 } })));
  assert.deepEqual(b.graph.edges[0].fraction, { numerator: 1, denominator: 3 });
  assert.equal(a.hash, b.hash);
  const dual = graphRevision(graphWith({ coefficient: '0.25', fraction: { numerator: 1, denominator: 4 } }));
  assert.deepEqual(dual.edges[0], {
    id: 'visit', from: 'web', to: 'cache', class: 'interactive',
    fraction: { numerator: 1, denominator: 4 }, fallback: null,
  });
  assert.throws(
    () => graphRevision(graphWith({ coefficient: '0.25', fraction: { numerator: 1, denominator: 3 } })),
    /coefficient and fraction disagree/,
  );
  assert.throws(() => graphRevision(graphWith({})), /requires a coefficient or fraction/);
  assert.throws(
    () => graphRevision(graphWith({ fraction: { numerator: 17, denominator: 1 } })),
    /fraction exceeds 16/,
  );
  assert.throws(
    () => graphRevision(graphWith({ fraction: { numerator: 1, denominator: 0 } })),
    /fraction denominator/,
  );
});

test('v1 decimal strings keep their exact wire shape and legacy fixture draw', () => {
  const topology = new Topology(graphRevision(graphWith({ coefficient: '0.25' })));
  assert.deepEqual(topology.graph.edges[0], {
    id: 'visit', from: 'web', to: 'cache', class: 'interactive',
    coefficient: '0.25', fallback: null,
  });
  assert.equal(edgeRatio(topology.graph.edges[0]).compare(Ratio.fraction(1n, 4n)), 0);
  const edge = topology.graph.edges[0];
  for (let index = 1; index <= 5_000; index += 1) {
    const request = work('q' + index);
    const legacy = entropy(JSON.stringify([request.request, request.path, edge.id])) % 1_000_000n;
    const expected = legacy < 250_000n ? 1 : 0;
    assert.equal(callCount(edge, request), expected);
  }
});

test('fraction fixture draw is reproducible and uses the same probability for every call', () => {
  const topology = new Topology(graphRevision(graphWith({ fraction: { numerator: 1, denominator: 3 } })));
  const edge = topology.graph.edges[0];
  const counts = [];
  for (let index = 1; index <= 3_000; index += 1) {
    const request = work('q' + index);
    const first = callCount(edge, request);
    assert.equal(callCount(edge, request), first);
    assert.ok(first === 0 || first === 1);
    counts.push(first);
  }
  const fired = counts.reduce((sum, value) => sum + value, 0);
  assert.ok(fired > 800 && fired < 1_200, 'thirds draw must converge near one third, got ' + fired);
  const whole = new Topology(graphRevision(graphWith({ fraction: { numerator: 5, denominator: 2 } }))).graph.edges[0];
  const wholeCount = callCount(whole, work('q1'));
  assert.ok(wholeCount === 2 || wholeCount === 3);
});

test('fraction graph replays identically and drives a real fixture load run', async t => {
  const path = await mkdtemp(join(tmpdir(), 'scope-fraction-'));
  const root = join(path, 'db');
  const fixtures = join(path, 'fleet');
  const controller = await Controller.open(root, fixtures);
  let fixturePath;
  t.after(async () => {
    await controller.close();
    if (fixturePath) await stopFleet(fixturePath);
    await rm(path, { recursive: true, force: true });
  });
  const graph = graphWith({ fraction: { numerator: 1, denominator: 3 } });
  const published = await controller.publishGraph(graphRevision(graph));
  const republished = await controller.publishGraph(graphRevision({ ...graph, edges: [{
    ...graph.edges[0], fraction: { numerator: 2, denominator: 6 },
  }] }));
  assert.equal(republished.hash, published.hash);
  await assert.rejects(
    controller.publishGraph(graphRevision({ ...graph, edges: [{
      ...graph.edges[0], fraction: { numerator: 1, denominator: 2 },
    }] })),
    /different content/,
  );
  await controller.provision('thirds', 1);
  fixturePath = controller.fixturePath(controller.graph('thirds'));
  const recipe = options({ pace: [{ rate: 6, durationMs: 500 }], maxAttempts: 1 });
  await controller.startLoad({ id: 'thirds-run', graph: 'thirds', revision: 1, ...recipe });
  await controller.awaitSettled('thirds-run');
  const run = controller.records.projection.selected('thirds-run');
  const evidence = run.stages[0].evidence;
  assert.equal(evidence.complete, true);
  const cache = evidence.dependencies.find(row => row.service === 'cache');
  assert.deepEqual(cache.predictedVisits, { numerator: '1', denominator: '1' });
  const block = await controller.records.blocks.read(run.stages[0].ref);
  const perRequest = block.rows.map(sample =>
    sample.attempts[0]?.visits.filter(visit => visit.service === 'cache').length ?? 0);
  assert.ok(perRequest.every(fanout => fanout === 0 || fanout === 1),
    'fractional edge must fire at most once per request, got ' + perRequest.join(','));
  assert.equal(cache.calls, perRequest.reduce((sum, value) => sum + value, 0));

  const api = await listen(controller, 0);
  t.after(() => api.close());
  const response = await fetch(api.origin + '/v1/graphs/thirds?revision=1');
  const body = await response.json();
  assert.deepEqual(body.graph.edges[0].fraction, { numerator: 1, denominator: 3 });
});
