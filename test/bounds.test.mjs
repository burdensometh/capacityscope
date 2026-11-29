import test from 'node:test';
import assert from 'node:assert/strict';
import { compareBounds, stageBounds, visitCeilings } from '../dist/evidence/bounds.js';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import { graph } from '../scripts/scenario.mjs';

// The scenario graph:
//   shop -> web
//   web  -(quote, coeff 1)-> price, fallback cheap
//   web  -(catalog, coeff 1)-> catalog
//   price -> cache ; catalog -> cache
// Every service except web is two hops from the entry, and `cheap` is reachable
// only through the quote fallback.

const topology = new Topology(graphRevision(graph()));
const plan = { run: 'b', stage: 'baseline-1', graphHash: topology.hash, phase: 'baseline', shares: [{ entry: 'shop', weight: 1 }], pace: [{ rate: 6, durationMs: 1000 }], concurrency: 4, timeoutMs: 100, maxAttempts: 1 };

function visit(service, instance, generation, units, outcome, extra = {}) {
  return { service, instance, generation, path: extra.path ?? [], edge: extra.edge ?? null, fallback: extra.fallback ?? false, units, outcome };
}

function okAttempt(number, visits) {
  return { number, started: 0, elapsed: 5, outcome: 'ok', visits };
}

function block(rows) {
  return { fmt: 1, run: 'b', stage: 'baseline-1', graphHash: topology.hash, startedAt: 0, duration: 10, complete: true, rows };
}

// One fully traced request: web -> price -> cache and web -> catalog -> cache.
function tracedRequest(ordinal, generation = 'g1') {
  return {
    ordinal, request: 'q' + (ordinal + 1), entry: 'shop', scheduled: ordinal * 100, outcome: 'ok', reason: null,
    attempts: [okAttempt(1, [
      visit('web', 'web-a', generation, 1, 'ok', { path: [] }),
      visit('price', 'price-a', generation, 2, 'ok', { path: ['quote-0'], edge: 'quote' }),
      visit('cache', 'cache-b', generation, 1, 'ok', { path: ['quote-0', 'price-cache-0'], edge: 'price-cache' }),
      visit('catalog', 'catalog-b', generation, 1, 'ok', { path: ['catalog-0'], edge: 'catalog' }),
      visit('cache', 'cache-b', generation, 1, 'ok', { path: ['catalog-0', 'catalog-cache-0'], edge: 'catalog-cache' }),
    ])],
  };
}

test('fully traced traffic collapses to the original exact counts', () => {
  const rows = [tracedRequest(0), tracedRequest(1)];
  const result = stageBounds(topology, plan, block(rows));
  assert.equal(result.exact, true);
  assert.equal(result.aligned, true);
  assert.equal(result.upper, result.lower);
  assert.equal(result.lower, result.traced);
  const cache = result.dependencies.find(row => row.service === 'cache');
  assert.equal(cache.lower, 4); // two requests, two cache visits each
  assert.equal(cache.upper, 4);
  const price = result.dependencies.find(row => row.service === 'price');
  assert.equal(price.lower, 4); // 2 units per request
});

test('a timed-out attempt raises the upper bound by the planned path ceiling', () => {
  const good = tracedRequest(0);
  const lost = {
    ordinal: 1, request: 'q2', entry: 'shop', scheduled: 100, outcome: 'timeout', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 100, outcome: 'timeout', visits: [] }],
  };
  const result = stageBounds(topology, plan, block([good, lost]));
  assert.equal(result.exact, false);
  assert.equal(result.unresolvedAttempts, 1);
  assert.equal(result.unresolvedSamples, 1);
  const cache = result.dependencies.find(row => row.service === 'cache');
  // cache: 2 traced units, ceiling 2 visits * cost 1 = 2.
  assert.equal(cache.lower, 2);
  assert.equal(cache.upper, 4);
  const price = result.dependencies.find(row => row.service === 'price');
  // price: ceiling 1 visit * cost 2 = 2 units.
  assert.equal(price.lower, 2);
  assert.equal(price.upper, 4);
});

test('losing a request to a partly-observed attempt only charges the unseen remainder', () => {
  // The root web visit and a price visit succeeded, then the deadline fired.
  const lost = {
    ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'timeout', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 100, outcome: 'timeout', visits: [
      visit('web', 'web-a', 'g1', 1, 'ok', { path: [] }),
      visit('price', 'price-a', 'g1', 2, 'ok', { path: ['quote-0'], edge: 'quote' }),
    ] }],
  };
  const result = stageBounds(topology, plan, block([lost]));
  // price already shows its full 2-unit ceiling, so nothing unknown remains.
  assert.equal(result.dependencies.find(row => row.service === 'price').unknown, 0);
  // cache could still be visited by the lost response: ceiling 2, seen 0.
  assert.equal(result.dependencies.find(row => row.service === 'cache').unknown, 2);
});

test('aligned live counters add only their surplus, and count occluded work once', () => {
  const rows = [tracedRequest(0)];
  const counters = [
    // Same generation as the trace: 2 cache units traced, counter saw 5.
    { instance: 'cache-b', generation: 'g1', units: 5, ingress: 3 },
    // price traced 1 unit; counter shows the same 1.
    { instance: 'price-a', generation: 'g1', units: 2, ingress: 1 },
  ];
  const result = stageBounds(topology, plan, block(rows), counters);
  assert.equal(result.aligned, true);
  const cache = result.dependencies.find(row => row.service === 'cache');
  assert.equal(cache.traced, 2);
  assert.equal(cache.counterExtra, 3); // 5 - 2
  assert.equal(cache.lower, 5);
  assert.equal(cache.upper, 5); // no unresolved attempts
  assert.equal(cache.exact, false); // counter surplus is not in the trace
  const price = result.dependencies.find(row => row.service === 'price');
  assert.equal(price.counterExtra, 0); // fully covered by the trace
  assert.equal(price.lower, 2);
});

test('a vanished timeout is covered once by the counter instead of twice', () => {
  const rows = [tracedRequest(0)];
  // price-a did work for a response that never returned: trace shows 2 of 4.
  const lost = {
    ordinal: 1, request: 'q2', entry: 'shop', scheduled: 100, outcome: 'timeout', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 100, outcome: 'timeout', visits: [] }],
  };
  const counters = [{ instance: 'price-a', generation: 'g1', units: 4, ingress: 2 }];
  const result = stageBounds(topology, plan, block([...rows, lost]), counters);
  const price = result.dependencies.find(row => row.service === 'price');
  // trace 2 + counter surplus 2 = 4 confirmed; the counter fills the unknown.
  assert.equal(price.lower, 4);
  assert.equal(price.upper, 4);
  assert.equal(price.unknown, 0);
});

test('counter rows from another boot generation are unaligned, not folded in', () => {
  const rows = [tracedRequest(0)];
  const counters = [{ instance: 'cache-b', generation: 'g2', units: 9, ingress: 9 }];
  const result = stageBounds(topology, plan, block(rows), counters);
  assert.equal(result.aligned, false);
  const cache = result.dependencies.find(row => row.service === 'cache');
  assert.equal(cache.aligned, false);
  assert.equal(cache.counterExtra, 0);
  assert.equal(cache.lower, 2); // trace only
  assert.equal(result.exact, false);
});

test('two-stage deltas only state a direction the interval supports', () => {
  const baseRows = [tracedRequest(0)];
  const moreRows = [tracedRequest(0), tracedRequest(1)];
  const before = stageBounds(topology, plan, block(baseRows));
  const after = stageBounds(topology, plan, block(moreRows));
  const delta = compareBounds(before, after);
  assert.equal(delta.exact, true);
  assert.equal(delta.direction, 'increase');
  const cache = delta.dependencies.find(row => row.service === 'cache');
  assert.equal(cache.units, 2); // 4 - 2
  assert.equal(cache.lower, 2);
  assert.equal(cache.upper, 2);
  assert.equal(cache.direction, 'increase');
});

test('overlapping intervals leave the direction indeterminate', () => {
  const lost = {
    ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'timeout', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 100, outcome: 'timeout', visits: [] }],
  };
  const before = stageBounds(topology, plan, block([tracedRequest(0)]));
  const after = stageBounds(topology, plan, block([tracedRequest(0), lost]));
  const delta = compareBounds(before, after);
  assert.equal(delta.exact, false);
  const cache = delta.dependencies.find(row => row.service === 'cache');
  assert.equal(cache.units, 0);
  assert.equal(cache.lower, 0); // exact 2 .. 4 band over an exact 2 base
  assert.equal(cache.upper, 2);
  assert.equal(cache.direction, 'indeterminate');
  // Overall the unknown work alone cannot prove growth or loss.
  assert.equal(delta.direction, 'indeterminate');
});

test('a confirmed drop beyond the unknown band proves a decrease', () => {
  // before: 4 traced cache units; after: 0 traced but one lost attempt.
  const before = stageBounds(topology, plan, block([tracedRequest(0), tracedRequest(1)]));
  const after = stageBounds(topology, plan, block([{
    ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'timeout', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 100, outcome: 'timeout', visits: [] }],
  }]));
  const cache = compareBounds(before, after).dependencies.find(row => row.service === 'cache');
  assert.equal(cache.units, -4);
  assert.equal(cache.lower, -4);
  assert.equal(cache.upper, -2);
  assert.equal(cache.direction, 'decrease');
});

test('unreachable peers leave unseen remainder and an inexact stage', () => {
  const lost = {
    ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'failed', reason: null,
    attempts: [{ number: 1, started: 0, elapsed: 5, outcome: 'failed', visits: [
      visit('web', 'web-a', 'g1', 1, 'ok', { path: [] }),
      // The price worker was reachable in the registry but the call failed.
      visit('price', 'price-a', 'g1', 0, 'unavailable', { path: ['quote-0'], edge: 'quote' }),
    ] }],
  };
  const bounds = stageBounds(topology, plan, block([lost]));
  assert.equal(bounds.exact, false);
  assert.ok(bounds.unresolvedAttempts >= 1);
  // price could still have done work behind the failed call.
  assert.ok(bounds.dependencies.find(row => row.service === 'price').upper >= 2);
});

test('visit ceilings over-approximate branches, fallbacks and the entry', () => {
  const reach = visitCeilings(topology, 'web');
  assert.equal(reach.get('web'), 1);
  assert.equal(reach.get('price'), 1);
  assert.equal(reach.get('cheap'), 1); // fallback target is counted too
  assert.equal(reach.get('catalog'), 1);
  assert.equal(reach.get('cache'), 2); // price-cache + catalog-cache
});
