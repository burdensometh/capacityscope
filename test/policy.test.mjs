import assert from 'node:assert/strict';
import test from 'node:test';
import { createServer } from 'node:http';
import { estimate } from '../dist/capacity/envelope.js';
import { executeCalls, PeerSet } from '../dist/fixture/calls.js';
import { publishEvidence } from '../dist/evidence/report.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { graph, policyGraph } from '../scripts/scenario.mjs';

function listen(handler) {
  const server = createServer((request, response) => {
    let body = '';
    request.setEncoding('utf8');
    request.on('data', part => { body += part; });
    request.on('end', () => {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify(handler(request.url, JSON.parse(body))));
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => {
    resolve({ server, port: server.address().port });
  }));
}

// Each peer answers with one root visit carrying the supplied outcome.
function worker(instance, service, generation, outcome, units = 0) {
  return listen((url, work) => ({
    run: work.run, stage: work.stage, entry: work.entry, request: work.request, attempt: work.attempt,
    instance, generation, outcome,
    visits: [{ service, instance, generation, path: work.path, edge: null, fallback: false, units, outcome }],
  }));
}

function request(path = []) {
  return { run: 'r', stage: 's', entry: 'shop', request: 'q1', attempt: 1, class: 'interactive', path };
}

async function closeAll(servers) {
  await Promise.all(servers.map(row => new Promise(resolve => row.server.close(resolve))));
}

function twoPriceGraph(fallbackOn) {
  const value = { ...graph(), id: 'policy', revision: 1 };
  value.services = [{ id: 'web' }, { id: 'price' }, { id: 'cheap' }];
  value.instances = [
    { id: 'web-a', service: 'web', domain: 'core', rate: 100, cost: 1 },
    { id: 'price-a', service: 'price', domain: 'risk', rate: 10, cost: 1 },
    { id: 'price-b', service: 'price', domain: 'risk', rate: 10, cost: 1 },
    { id: 'cheap-x', service: 'cheap', domain: 'core', rate: 100, cost: 1 },
  ];
  value.entries = [{ id: 'shop', service: 'web', class: 'interactive' }];
  const edge = { id: 'quote', from: 'web', to: 'price', class: 'interactive', coefficient: '1', fallback: 'cheap' };
  if (fallbackOn !== undefined) {
    edge.fallbackOn = fallbackOn;
  }
  value.edges = [edge];
  return value;
}

test('primary exhausts every available instance before attributing and switching', async () => {
  const topology = new Topology(graphRevision(twoPriceGraph(['paused'])));
  const slow = await worker('price-a', 'price', 'g', 'dependency');
  const fast = await worker('price-b', 'price', 'g', 'ok', 1);
  const alt = await worker('cheap-x', 'cheap', 'g', 'ok', 1);
  const peers = new PeerSet([
    { instance: 'price-a', service: 'price', domain: 'risk', port: slow.port, generation: 'g' },
    { instance: 'price-b', service: 'price', domain: 'risk', port: fast.port, generation: 'g' },
    { instance: 'cheap-x', service: 'cheap', domain: 'core', port: alt.port, generation: 'g' },
  ]);
  try {
    const result = await executeCalls(topology, peers, 'web', request(), 't', new AbortController().signal);
    assert.equal(result.ok, true);
    // The healthy sibling fulfils the call; the alternate is never touched.
    assert.equal(result.visits.some(row => row.fallback), false);
    assert.equal(result.visits.filter(row => row.service === 'price').length, 2);
  } finally {
    await closeAll([slow, fast, alt]);
  }
});

test('the final attribution, not the first error, decides whether the alternate is used', async () => {
  const topology = new Topology(graphRevision(twoPriceGraph(['paused'])));
  const paused = await worker('price-a', 'price', 'g', 'paused');
  const overloaded = await worker('price-b', 'price', 'g', 'overload');
  const alt = await worker('cheap-x', 'cheap', 'g', 'ok', 1);
  const peers = new PeerSet([
    { instance: 'price-a', service: 'price', domain: 'risk', port: paused.port, generation: 'g' },
    { instance: 'price-b', service: 'price', domain: 'risk', port: overloaded.port, generation: 'g' },
    { instance: 'cheap-x', service: 'cheap', domain: 'core', port: alt.port, generation: 'g' },
  ]);
  try {
    const result = await executeCalls(topology, peers, 'web', request(), 't', new AbortController().signal);
    assert.equal(result.ok, true);
    // Both instances were tried, and the paused attribution permits the alternate.
    assert.equal(result.visits.filter(row => row.service === 'price').length, 2);
    assert.equal(result.visits.filter(row => row.fallback).length, 1);
  } finally {
    await closeAll([paused, overloaded, alt]);
  }
});

test('an attribution outside the activation condition keeps the call on the failed primary', async () => {
  const topology = new Topology(graphRevision(twoPriceGraph(['overload'])));
  const paused = await worker('price-a', 'price', 'g', 'paused');
  const overloaded = await worker('price-b', 'price', 'g', 'overload');
  const alt = await worker('cheap-x', 'cheap', 'g', 'ok', 1);
  const peers = new PeerSet([
    { instance: 'price-a', service: 'price', domain: 'risk', port: paused.port, generation: 'g' },
    { instance: 'price-b', service: 'price', domain: 'risk', port: overloaded.port, generation: 'g' },
    { instance: 'cheap-x', service: 'cheap', domain: 'core', port: alt.port, generation: 'g' },
  ]);
  try {
    const result = await executeCalls(topology, peers, 'web', request(), 't', new AbortController().signal);
    assert.equal(result.ok, false);
    // Pause ranks above overload, so the final attribution is `paused`, which this
    // edge does not permit; the request ends on the failed primary, not the alternate.
    assert.equal(result.visits.filter(row => row.fallback).length, 0);
    assert.equal(result.visits.filter(row => row.service === 'price').length, 2);
  } finally {
    await closeAll([paused, overloaded, alt]);
  }
});

function evidencePlan(topology) {
  return {
    shares: [{ entry: 'shop', weight: 1 }], pace: [{ rate: 1, durationMs: 1000 }],
    concurrency: 1, timeoutMs: 1000, maxAttempts: 1,
    run: 'run', stage: 'degraded-1', graphHash: topology.hash, phase: 'degraded',
  };
}

function visit(service, instance, path, edge, fallback, units, outcome) {
  return { service, instance, generation: 'g', path, edge, fallback, units, outcome };
}

test('evidence records primary and alternate calls on one entrance and re-verifies the applied condition', () => {
  const topology = new Topology(graphRevision(policyGraph(1)));
  const plan = evidencePlan(topology);
  const envelope = estimate(topology, {
    graph: topology.graph.id, revision: 1, shares: plan.shares, offered: 1, failedDomains: [], overrides: [],
  });
  const block = {
    fmt: 1, run: 'run', stage: plan.stage, graphHash: topology.hash, startedAt: 0, duration: 1, complete: true,
    rows: [{
      ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'ok', reason: null,
      attempts: [{
        number: 1, started: 0, elapsed: 1, outcome: 'ok',
        visits: [
          visit('web', 'web-a', [], null, false, 1, 'ok'),
          visit('price', 'price-a', ['quote-0'], 'quote', false, 0, 'paused'),
          visit('cheap', 'cheap-b', ['quote-0', 'fallback'], 'quote', true, 1, 'ok'),
          visit('catalog', 'catalog-b', ['catalog-0'], 'catalog', false, 1, 'ok'),
          visit('cache', 'cache-b', ['catalog-0', 'catalog-cache-0'], 'catalog-cache', false, 1, 'ok'),
        ],
      }],
    }],
  };
  const ref = { digest: 'a'.repeat(64), rows: 1, bytes: 1, stage: plan.stage, run: plan.run, graphHash: topology.hash, encoding: 'gzip-ndjson-v1' };
  const evidence = publishEvidence(topology, plan, ref, block, envelope);
  assert.deepEqual(evidence.routes.find(row => row.edge === 'quote').fallbackOn, ['paused', 'overload']);
  const route = evidence.routes.find(row => row.edge === 'quote');
  assert.deepEqual([route.primary, route.alternate, route.switched], [1, 1, 1]);
  assert.deepEqual(route.triggers, [{ trigger: 'paused', count: 1 }]);
  // The catalog edge never switched but still reports its primary path.
  const catalog = evidence.routes.find(row => row.edge === 'catalog');
  assert.deepEqual([catalog.primary, catalog.alternate, catalog.switched], [1, 0, 0]);
  assert.equal(evidence.ok, 1);
});

test('evidence rejects a switch the edge policy does not allow', () => {
  const denied = policyGraph(1);
  denied.edges.find(row => row.id === 'quote').fallbackOn = ['overload'];
  const topology = new Topology(graphRevision(denied));
  const plan = evidencePlan(topology);
  const envelope = estimate(topology, {
    graph: topology.graph.id, revision: 1, shares: plan.shares, offered: 1, failedDomains: [], overrides: [],
  });
  const block = {
    fmt: 1, run: 'run', stage: plan.stage, graphHash: topology.hash, startedAt: 0, duration: 1, complete: true,
    rows: [{
      ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'ok', reason: null,
      attempts: [{
        number: 1, started: 0, elapsed: 1, outcome: 'ok',
        visits: [
          visit('web', 'web-a', [], null, false, 1, 'ok'),
          visit('price', 'price-a', ['quote-0'], 'quote', false, 0, 'paused'),
          visit('cheap', 'cheap-b', ['quote-0', 'fallback'], 'quote', true, 1, 'ok'),
        ],
      }],
    }],
  };
  const ref = { digest: 'b'.repeat(64), rows: 1, bytes: 1, stage: plan.stage, run: plan.run, graphHash: topology.hash, encoding: 'gzip-ndjson-v1' };
  assert.throws(() => publishEvidence(topology, plan, ref, block, envelope), /does not permit/);
});

test('a live drill on a policy edge switches on pause but re-verifies the recorded condition', async t => {
  const { listen } = await import('../dist/api.js');
  const { setup } = await import('./helper.mjs');
  const { drill } = await import('../scripts/scenario.mjs');
  const f = await setup(t, {}, true, policyGraph(1));
  const api = await listen(f.controller);
  t.after(() => api.close());
  const call = async (path, data, code = data === undefined ? 200 : undefined) => {
    const result = await fetch(api.origin + '/v1/' + path, data === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    if (code === undefined) assert.ok(result.ok, await result.clone().text());
    else assert.equal(result.status, code, await result.clone().text());
    return result.json();
  };
  await call('drills', drill('policy', { graph: 'checkout', revision: 1, minRate: 4 }), 202);
  await f.controller.awaitSettled('policy');
  const evidence = await call('drills/policy/evidence');
  const degraded = evidence.stages.find(row => row.phase === 'degraded');
  assert.equal(degraded.dependencies.find(row => row.service === 'cheap').fallback, 3);
  const quote = degraded.routes.find(row => row.edge === 'quote');
  assert.deepEqual(quote.fallbackOn, ['paused', 'overload']);
  assert.equal(quote.switched, 3);
  assert.deepEqual(quote.triggers, [{ trigger: 'paused', count: 3 }]);
});

test('sealed policy evidence replays identically after reopening the journal', async t => {
  const { listen } = await import('../dist/api.js');
  const { setup } = await import('./helper.mjs');
  const { drill } = await import('../scripts/scenario.mjs');
  const { openRun } = await import('../dist/store/repository.js');
  const f = await setup(t, {}, true, policyGraph(1));
  const api = await listen(f.controller);
  t.after(() => api.close());
  await fetch(api.origin + '/v1/drills', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(drill('replay', { graph: 'checkout', revision: 1, minRate: 4 })),
  });
  await f.controller.awaitSettled('replay');
  const live = f.controller.records.projection.drill('replay');
  const degraded = live.stages.find(row => row.plan.phase === 'degraded');
  await f.controller.close();
  const replayed = await openRun(f.root);
  const stage = replayed.projection.drill('replay').stages.find(row => row.plan.stage === degraded.plan.stage);
  assert.deepEqual(stage.evidence.routes, degraded.evidence.routes);
  assert.equal(stage.evidence.fingerprint, degraded.evidence.fingerprint);
});
