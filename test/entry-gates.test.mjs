import test from 'node:test';
import assert from 'node:assert/strict';
import { Topology } from '../dist/topology/graph.js';
import { graphRevision } from '../dist/topology/model.js';
import {
  assertEntryGateRequirements,
  blockingEntryGates,
  describeEntryGates,
  entrySuccessPpm,
  evaluateEntryGate,
  evaluateEntryGates,
} from '../dist/evidence/gates.js';
import { graph } from '../scripts/scenario.mjs';

function sample(entry, outcome) {
  return {
    ordinal: 0, request: 'q1', entry, scheduled: 0, outcome, reason: null,
    attempts: outcome === 'drop' ? [] : [{
      number: 1, started: 0, elapsed: 1, outcome, visits: [],
    }],
  };
}

function block(rows) {
  return {
    fmt: 1, run: 'r', stage: 'recovery-1', graphHash: 'g', startedAt: 0, duration: 1,
    complete: true, rows,
  };
}

const topology = new Topology(graphRevision(graph()));

test('entry success ppm uses planned logical requests as its denominator', () => {
  assert.equal(entrySuccessPpm(0, 0), 0);
  assert.equal(entrySuccessPpm(4, 3), 750_000);
  assert.equal(entrySuccessPpm(3, 3), 1_000_000);
});

test('a request with retries contributes exactly one terminal state to its entry gate', () => {
  const retried = {
    ordinal: 0, request: 'q1', entry: 'shop', scheduled: 0, outcome: 'ok', reason: null,
    attempts: [
      { number: 1, started: 0, elapsed: 1, outcome: 'failed', visits: [] },
      { number: 2, started: 1, elapsed: 1, outcome: 'ok', visits: [] },
    ],
  };
  const rows = [
    retried,
    sample('shop', 'failed'),
    sample('shop', 'ok'),
    sample('shop', 'drop'),
  ];
  const result = evaluateEntryGate({ entry: 'shop', minSuccessPpm: 500_000 }, rows);
  assert.deepEqual(
    { planned: result.planned, ok: result.ok, successPpm: result.successPpm, covered: result.covered, passed: result.passed },
    { planned: 4, ok: 2, successPpm: 500_000, covered: true, passed: true },
  );
});

test('an entry without planned traffic is uncovered and cannot pass on zero denominator', () => {
  const result = evaluateEntryGate({ entry: 'shop', minSuccessPpm: 1 }, [sample('other', 'ok')]);
  assert.equal(result.covered, false);
  assert.equal(result.planned, 0);
  assert.equal(result.successPpm, 0);
  assert.equal(result.passed, false);
});

test('blocking gates are only the entries below threshold or lacking coverage', () => {
  const rows = [
    ...Array.from({ length: 4 }, () => sample('shop', 'ok')),
    sample('shop', 'failed'),
    sample('other', 'failed'),
  ];
  const results = evaluateEntryGates([
    { entry: 'shop', minSuccessPpm: 500_000 },
    { entry: 'other', minSuccessPpm: 1_000_000 },
    { entry: 'missing', minSuccessPpm: 1_000_000 },
  ], block(rows));
  const blocked = blockingEntryGates(results);
  assert.deepEqual(blocked.map(row => row.entry), ['other', 'missing']);
  const shop = results.find(row => row.entry === 'shop');
  assert.equal(shop.planned, 5);
  assert.equal(shop.ok, 4);
  assert.equal(shop.passed, true);
  assert.match(describeEntryGates(blocked), /other recovery success 0ppm/);
  assert.match(describeEntryGates(blocked), /missing has no planned recovery traffic/);
});

test('gate requirements must reference entries that exist in the graph', () => {
  assert.doesNotThrow(() => assertEntryGateRequirements(topology, [{ entry: 'shop', minSuccessPpm: 1 }]));
  assert.throws(() => assertEntryGateRequirements(topology, [{ entry: 'unknown', minSuccessPpm: 1 }]), /entry does not exist/);
  assert.throws(
    () => assertEntryGateRequirements(topology, [{ entry: 'shop', minSuccessPpm: 1 }, { entry: 'shop', minSuccessPpm: 2 }]),
    /duplicate entry gate/,
  );
});
