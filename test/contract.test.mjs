import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Controller } from '../dist/drill/controller.js';
import { FixtureFleet } from '../dist/fixture/setup.js';
import { drillDecision, drillContract, actionLifecycle } from '../dist/drill/contract.js';
import { recoveryCheckpoint } from '../dist/store/timeline.js';
import { journalPath, openRun } from '../dist/store/repository.js';
import { recoverWriter } from '../dist/store/journal.js';
import { drill } from '../scripts/scenario.mjs';
import { setup } from './helper.mjs';

const childPath = fileURLToPath(new URL('./child-crash.mjs', import.meta.url));

async function crashed(f, point, id) {
  await f.controller.close();
  const child = spawn(process.execPath, [childPath, f.root, f.fixtures, point, id], { stdio: ['ignore', 'ignore', 'pipe'] });
  let log = '';
  child.stderr.setEncoding('utf8').on('data', part => { log += part; });
  const ended = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(ended, { code: null, signal: 'SIGKILL' }, log);
  assert.equal(await recoverWriter(journalPath(f.root)), true);
}

test('contract exposes exactly one next step for each action lifecycle', () => {
  const intent = { id: 'a', run: 'r', instance: 'w', generation: 'g', expectedRate: 80, newRate: 0, operation: 'pause', deadlineUtc: 9 };
  const applied = { ...intent, effect: 'applied', before: 80, after: 0, ordinal: 1, at: 5 };
  const reverted = { ...intent, effect: 'reverted', before: 0, after: 80, ordinal: 2, at: 6 };
  assert.equal(actionLifecycle({ intent, applied: null, reverted: null }, false), 'intent-only');
  assert.equal(actionLifecycle({ intent, applied: null, reverted: null }, true), 'confirmed-noop');
  assert.equal(actionLifecycle({ intent, applied, reverted: null }, false), 'applied');
  assert.equal(actionLifecycle({ intent, applied, reverted }, true), 'full-revert');
});

function syntheticDrill(overrides = {}) {
  const evidence = phase => ({ phase, fingerprint: 'fp-' + phase, complete: true, ok: 1, offered: 1, graphHash: 'h', run: 'r' });
  const stage = phase => ({
    plan: { phase, stage: phase + '-1' }, envelope: {}, openedSeq: 1, sealedSeq: 2, ref: {}, evidence: evidence(phase),
  });
  const intent = { id: 'a', run: 'r', instance: 'w', generation: 'g', expectedRate: 80, newRate: 0, operation: 'pause', deadlineUtc: 9 };
  return {
    id: 'r', kind: 'drill', graphHash: 'h', plan: { minSuccessPpm: 1_000_000 },
    phase: 'verifying', detail: null, envelope: {}, degraded: {},
    actions: new Map(), readback: [], readbackSeq: null, aborted: false, proof: null,
    stages: [stage('baseline')], ...overrides,
  };
}

test('decision ladder has a single deterministic answer at every rung', () => {
  const intent = { id: 'a', run: 'r', instance: 'w', generation: 'g', expectedRate: 80, newRate: 0, operation: 'pause', deadlineUtc: 9 };
  const applied = { ...intent, effect: 'applied', before: 80, after: 0, ordinal: 1, at: 5 };
  const reverted = { ...intent, effect: 'reverted', before: 0, after: 80, ordinal: 2, at: 6 };

  const noBaseline = syntheticDrill({ stages: [] });
  assert.equal(drillDecision(noBaseline).kind, 'block-before-effect');

  const noActions = syntheticDrill();
  assert.equal(drillDecision(noActions).kind, 'block-before-effect');

  const intentOnly = syntheticDrill({
    phase: 'restoring', actions: new Map([['a', { intent, applied: null, reverted: null }]]),
  });
  assert.deepEqual(drillDecision(intentOnly), {
    kind: 'discover-effect', reason: drillDecision(intentOnly).reason, pending: ['a'],
  });

  const confirmedNoop = syntheticDrill({
    phase: 'restoring',
    actions: new Map([['a', { intent, applied: null, reverted: null }]]),
    readback: [{ instance: 'w', generation: 'g', rate: 80, initialRate: 80, action: null }], readbackSeq: 3,
  });
  assert.equal(drillDecision(confirmedNoop).kind, 'run-probe');

  const active = syntheticDrill({
    phase: 'restoring', actions: new Map([['a', { intent, applied, reverted: null }]]),
  });
  assert.deepEqual(drillDecision(active), {
    kind: 'restore-effects', reason: drillDecision(active).reason, pending: ['a'],
  });

  const probe = syntheticDrill({
    actions: new Map([['a', { intent, applied, reverted }]]),
    readback: [{ instance: 'w', generation: 'g', rate: 80, initialRate: 80, action: null }], readbackSeq: 3,
  });
  assert.equal(drillDecision(probe).kind, 'run-probe');

  const recovery = syntheticDrill({
    stages: [
      { plan: { phase: 'baseline', stage: 'baseline-1' }, envelope: {}, openedSeq: 1, sealedSeq: 2, ref: {}, evidence: { phase: 'baseline' } },
      { plan: { phase: 'probe', stage: 'probe-1' }, envelope: {}, openedSeq: 4, sealedSeq: 5, ref: {}, evidence: { phase: 'probe' } },
    ],
    actions: new Map([['a', { intent, applied, reverted }]]),
    readback: [{ instance: 'w', generation: 'g', rate: 80, initialRate: 80, action: null }], readbackSeq: 3,
  });
  assert.equal(drillDecision(recovery).kind, 'run-recovery');

  const sealed = syntheticDrill({
    stages: [
      { plan: { phase: 'baseline', stage: 'baseline-1' }, envelope: {}, openedSeq: 1, sealedSeq: 2, ref: {}, evidence: { phase: 'baseline' } },
      { plan: { phase: 'probe', stage: 'probe-1' }, envelope: {}, openedSeq: 4, sealedSeq: 5, ref: {}, evidence: { phase: 'probe' } },
      { plan: { phase: 'recovery', stage: 'recovery-1' }, envelope: {}, openedSeq: 6, sealedSeq: 7, ref: {}, evidence: { phase: 'recovery' } },
    ],
    actions: new Map([['a', { intent, applied, reverted }]]),
    readback: [{ instance: 'w', generation: 'g', rate: 80, initialRate: 80, action: null }], readbackSeq: 3,
    proof: { fingerprint: 'proof' }, phase: 'recovered',
  });
  assert.equal(drillDecision(sealed).kind, 'recovered');
});

test('an interrupted, unsealed stage is surfaced rather than silently skipped', () => {
  const intent = { id: 'a', run: 'r', instance: 'w', generation: 'g', expectedRate: 80, newRate: 0, operation: 'pause', deadlineUtc: 9 };
  const applied = { ...intent, effect: 'applied', before: 80, after: 0, ordinal: 1, at: 5 };
  const reverted = { ...intent, effect: 'reverted', before: 0, after: 80, ordinal: 2, at: 6 };
  const restored = [{ instance: 'w', generation: 'g', rate: 80, initialRate: 80, action: null }];
  const run = syntheticDrill({
    actions: new Map([['a', { intent, applied, reverted }]]),
    readback: restored, readbackSeq: 3,
    stages: [
      { plan: { phase: 'baseline', stage: 'baseline-1' }, envelope: {}, openedSeq: 1, sealedSeq: 2, ref: {}, evidence: { phase: 'baseline' } },
      { plan: { phase: 'probe', stage: 'probe-1' }, envelope: {}, openedSeq: 9, sealedSeq: null, ref: null, evidence: null },
    ],
  });
  const contract = drillContract(run);
  assert.deepEqual(contract.interruptedStages, ['probe-1']);
  // No probe evidence means the contract still demands a fresh probe stage.
  assert.equal(contract.decision.kind, 'run-probe');
});

test('checkpoint, journal replay and live execution share the same next step', async t => {
  const f = await setup(t);
  await crashed(f, 'drill.afterIntent', 'shared-contract');
  const replayed = (await openRun(f.root)).projection.drill('shared-contract');
  const actionId = replayed.actions.keys().next().value;
  const checkpoint = recoveryCheckpoint(replayed);
  assert.equal(checkpoint.next, 'discover-effect');
  assert.equal(checkpoint.resume, 'read-fixture-receipts');
  assert.deepEqual(checkpoint.unconfirmedEffects, [actionId]);
  assert.equal(checkpoint.actionLifecycles[0].lifecycle, 'intent-only');

  const controller = await f.reopen();
  await controller.reconcileRun('shared-contract');
  await controller.awaitSettled('shared-contract');
  const done = controller.records.projection.drill('shared-contract');
  assert.equal(done.phase, 'recovered');
  // After recovery the checkpoint and the live decision both report terminal.
  const finalCheckpoint = recoveryCheckpoint(done);
  assert.equal(finalCheckpoint.next, 'recovered');
  assert.equal(finalCheckpoint.resume, 'finished');
  assert.equal(drillDecision(done).kind, 'recovered');
});

test('a recovered drill is never executed again and reconcile is idempotent', async t => {
  const f = await setup(t);
  const controller = f.controller;
  await controller.startRun(drill('once'));
  await controller.awaitSettled('once');
  const prefix = controller.records.status().seq;
  assert.equal(controller.run('once').phase, 'recovered');
  // Repeated reconcile and abort on a sealed proof append no events.
  await controller.reconcileRun('once');
  await controller.abortRun('once');
  await controller.reconcileRun('once');
  assert.equal(controller.records.status().seq, prefix);
  assert.equal(controller.run('once').phase, 'recovered');
});

test('intent-only and lost-ack actions both resolve through the single discovery step', async t => {
  // Intent-only: crash after the durable intent, before any fixture effect.
  const a = await setup(t);
  await crashed(a, 'drill.afterIntent', 'noop-case');
  const c1 = await a.reopen();
  await c1.reconcileRun('noop-case');
  await c1.awaitSettled('noop-case');
  const noop = c1.records.projection.drill('noop-case');
  assert.equal(noop.phase, 'recovered');
  assert.equal(noop.proof.receipts.length, 0);
  assert.equal(drillContract(noop).actions[0].lifecycle, 'confirmed-noop');

  // Lost-ack: crash after the real effect but before the controller receipt.
  const b = await setup(t);
  const topology = b.controller.graph('checkout');
  const fleetPath = b.controller.fixturePath(topology);
  await crashed(b, 'drill.afterEffect', 'ack-case');
  const fixture = await FixtureFleet.open(fleetPath, topology);
  assert.equal((await fixture.state('price-a')).rate, 0);
  const c2 = await b.reopen();
  await c2.reconcileRun('ack-case');
  await c2.awaitSettled('ack-case');
  const ack = c2.records.projection.drill('ack-case');
  assert.equal(ack.phase, 'recovered');
  assert.equal(ack.proof.receipts.length, 1);
  assert.equal(drillContract(ack).actions[0].lifecycle, 'full-revert');
  assert.equal((await fixture.state('price-a')).rate, 80);
});

test('a crash before proof resumes verification with fresh stages and never skips evidence', async t => {
  const f = await setup(t);
  await crashed(f, 'drill.beforeProof', 'verifying-case');
  const before = (await openRun(f.root)).projection.drill('verifying-case');
  assert.equal(before.phase, 'verifying');
  assert.equal(before.proof, null);
  const sealedStages = before.stages.filter(s => s.evidence !== null);
  assert.ok(sealedStages.every(s => s.evidence.offered > 0), 'no sealed stage is an empty sample');

  const controller = await f.reopen();
  await controller.reconcileRun('verifying-case');
  await controller.awaitSettled('verifying-case');

  const after = controller.records.projection.drill('verifying-case');
  assert.equal(after.phase, 'recovered');
  // Each verification phase keeps distinct, ordered stage ids; the interrupted
  // prefix is retained, not overwritten or treated as reusable evidence.
  const ids = after.stages.map(s => s.plan.stage);
  assert.deepEqual(ids, [...ids].sort());
  assert.equal(new Set(ids).size, ids.length);
  for (const phase of ['baseline', 'probe', 'recovery']) {
    const evidence = after.stages.filter(s => s.plan.phase === phase && s.evidence !== null);
    assert.ok(evidence.length >= 1, 'phase ' + phase + ' still has sealed evidence');
    assert.ok(evidence.every(s => s.evidence.offered > 0), phase + ' evidence must carry real samples');
  }
  assert.equal(drillDecision(after).kind, 'recovered');
});
