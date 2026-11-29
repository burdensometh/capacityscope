import test from 'node:test';
import assert from 'node:assert/strict';
import { classifyRungs, deriveBoundary } from '../dist/probe/boundary.js';
import { nextRung } from '../dist/probe/selector.js';

const plan = {
  id: 'unit', graph: 'g', revision: 1,
  shares: [{ entry: 'shop', weight: 1 }],
  rates: [4, 8, 16, 32], durationMs: 1000, concurrency: 8,
  timeoutMs: 900, maxAttempts: 1, passPpm: 1_000_000, minRequests: 2,
};

function evidence({ rate, ok, offered = ok, complete = true, aborted = 0, drop = 0, phase = 'probe', stage = 'probe-' + rate }) {
  return {
    v: 1, run: 'unit', stage, phase, graphHash: 'h', blockDigest: 'b' + rate,
    planFingerprint: 'p', estimate: 'e', startedAt: 0, duration: 1000,
    complete, offered, launched: offered, attempts: offered, ok,
    failed: offered - ok, timeout: 0, drop, aborted,
    p50Ms: 1, p95Ms: 2, dependencies: [], fingerprint: 'ev-' + rate + '-' + ok,
  };
}

function shape(rate, bundle, overrides = {}) {
  return {
    stage: 'probe-' + rate,
    shares: plan.shares, concurrency: plan.concurrency,
    timeoutMs: plan.timeoutMs, maxAttempts: plan.maxAttempts,
    pace: [{ rate, durationMs: plan.durationMs }],
    evidence: bundle,
    ...overrides,
  };
}

test('complete like-for-like stages produce pass and fail boundary values', () => {
  const stages = [
    shape(4, evidence({ rate: 4, ok: 4 })),
    shape(8, evidence({ rate: 8, ok: 8 })),
    shape(16, evidence({ rate: 16, ok: 2, offered: 16 })),
  ];
  const results = classifyRungs(plan, stages);
  assert.deepEqual(results.map(r => r.verdict), ['passing', 'passing', 'failing', 'insufficient']);
  const boundary = deriveBoundary(plan, results);
  assert.equal(boundary.provenPassRate, 8);
  assert.equal(boundary.provenFailRate, 16);
  assert.equal(boundary.bracketed, true);
  assert.equal(boundary.passStage, 'probe-8');
  assert.equal(boundary.failStage, 'probe-16');
});

test('incomplete stage is insufficient and never votes on the boundary', () => {
  const stages = [
    shape(4, evidence({ rate: 4, ok: 4 })),
    shape(8, evidence({ rate: 8, ok: 1, offered: 8, complete: false })),
    shape(16, evidence({ rate: 16, ok: 0, offered: 16, drop: 16 })),
  ];
  const results = classifyRungs(plan, stages);
  assert.equal(results[1].verdict, 'insufficient');
  assert.match(results[1].reason, /complete/);
  assert.equal(results[2].verdict, 'insufficient');
  const boundary = deriveBoundary(plan, results);
  assert.equal(boundary.provenPassRate, 4);
  assert.equal(boundary.provenFailRate, null);
  assert.deepEqual(results.filter(r => r.verdict === 'insufficient').map(r => r.rate), [8, 16, 32]);
});

test('stage whose non-rate conditions differ cannot move a boundary', () => {
  const stages = [
    shape(4, evidence({ rate: 4, ok: 4 })),
    shape(8, evidence({ rate: 8, ok: 8 }), { concurrency: 4 }),
    shape(16, evidence({ rate: 16, ok: 16 }), {
      pace: [{ rate: 16, durationMs: 500 }],
    }),
  ];
  const results = classifyRungs(plan, stages);
  assert.equal(results[1].verdict, 'insufficient');
  assert.match(results[1].reason, /shared probe declaration/);
  assert.equal(results[2].verdict, 'insufficient');
  // Only the like-for-like passing rung contributes.
  const boundary = deriveBoundary(plan, results);
  assert.equal(boundary.provenPassRate, 4);
  assert.equal(boundary.provenFailRate, null);
});

test('coverage below the minimum request count is insufficient even when complete', () => {
  const small = { ...plan, minRequests: 10 };
  const stages = [shape(4, evidence({ rate: 4, ok: 4, offered: 4 }))];
  const results = classifyRungs(small, stages);
  assert.equal(results[0].verdict, 'insufficient');
  assert.match(results[0].reason, /minimum request count/);
  assert.equal(deriveBoundary(small, results).provenPassRate, null);
});

test('selector walks up from passes, bisects a bracket, and terminates', () => {
  const none = classifyRungs(plan, []);
  assert.equal(nextRung(plan, none), 4);
  const afterLow = classifyRungs(plan, [shape(4, evidence({ rate: 4, ok: 4 }))]);
  assert.equal(nextRung(plan, afterLow), 8);
  const bracket = classifyRungs(plan, [
    shape(4, evidence({ rate: 4, ok: 4 })),
    shape(32, evidence({ rate: 32, ok: 1, offered: 32 })),
  ]);
  // Gap is [8, 16]; bisect picks the lower-middle.
  assert.equal(nextRung(plan, bracket), 8);
  const full = classifyRungs(plan, [
    shape(4, evidence({ rate: 4, ok: 4 })),
    shape(8, evidence({ rate: 8, ok: 8 })),
    shape(16, evidence({ rate: 16, ok: 1, offered: 16 })),
    shape(32, evidence({ rate: 32, ok: 1, offered: 32 })),
  ]);
  assert.equal(nextRung(plan, full), null);
});

test('an insufficient sealed rung is settled and does not cause re-runs', () => {
  const stages = [shape(8, evidence({ rate: 8, ok: 1, offered: 8, complete: false }))];
  const results = classifyRungs(plan, stages);
  // Rate 4 was never attempted, so the selector must choose it rather than re-run 8.
  assert.equal(nextRung(plan, results), 4);
});
