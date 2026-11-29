import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { join } from 'node:path';
import { judgeBudget, openBudget } from '../dist/drill/budget.js';
import { journalPath, openRun } from '../dist/store/repository.js';
import { readJournal } from '../dist/store/journal.js';
import { recoverWriter } from '../dist/store/journal.js';
import { exportV1Run, verifyArchive } from '../dist/store/archive.js';
import { listen } from '../dist/api.js';
import { drill } from '../scripts/scenario.mjs';
import { FakeClock, setup } from './helper.mjs';

const childPath = fileURLToPath(new URL('./child-crash.mjs', import.meta.url));

async function crashedAt(f, point, id, clock) {
  await f.controller.close();
  const child = spawn(process.execPath, [childPath, f.root, f.fixtures, point, id], {
    stdio: ['ignore', 'ignore', 'pipe'],
    env: {
      ...process.env,
      SCOPE_FAKE_CLOCK: '1',
      SCOPE_MONOTONIC: String(clock.mono),
      SCOPE_NOW: String(clock.wall),
      SCOPE_BOOT: clock.boot,
      SCOPE_TTL: '10000',
    },
  });
  let log = '';
  child.stderr.setEncoding('utf8').on('data', part => { log += part; });
  const ended = await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('close', (code, signal) => resolve({ code, signal }));
  });
  assert.deepEqual(ended, { code: null, signal: 'SIGKILL' }, log);
  assert.equal(await recoverWriter(journalPath(f.root)), true);
}

function fakeClock(overrides = {}) {
  return new FakeClock({ monotonic: 500_000, now: 1_700_000_000_000, boot: 'boot-alpha', ...overrides });
}

test('budget anchors tie the v1 UTC cutoff and the monotonic deadline to one boot generation', () => {
  const clock = fakeClock();
  const budget = openBudget('loss', 10_000, clock);
  assert.equal(budget.bootGeneration, 'boot-alpha');
  assert.equal(budget.deadlineUtc - budget.wallAnchorUtc, 10_000);
  assert.equal(budget.monotonicDeadline - budget.monotonicAnchor, 10_000);
  assert.equal(budget.deadlineUtc, 1_700_000_010_000);

  // Same boot, monotonic time still inside the window: budget stays active even
  // when the wall clock is rolled backwards.
  clock.rollbackWall(60_000);
  clock.advance(1_000);
  let decision = judgeBudget(budget, clock);
  assert.equal(decision.reason, 'active');
  assert.equal(decision.expired, false);

  // Same boot, monotonic deadline reached: normal expiry.
  clock.advance(9_001);
  decision = judgeBudget(budget, clock);
  assert.equal(decision.reason, 'deadline-elapsed');
  assert.equal(decision.expired, true);
  assert.match(decision.detail, /boot-alpha/);
});

test('a new boot generation revokes the budget immediately and is distinguished from normal expiry', () => {
  const clock = fakeClock();
  const budget = openBudget('loss', 10_000, clock);
  clock.advance(1_000);
  clock.reboot('boot-beta');
  // Even though only 10% of the budget elapsed and the wall clock still reads
  // before the UTC cutoff, the remaining time cannot be proven across boots.
  assert.ok(clock.now() < budget.deadlineUtc);
  const decision = judgeBudget(budget, clock);
  assert.equal(decision.reason, 'boot-generation-changed');
  assert.equal(decision.expired, true);
  assert.match(decision.detail, /cannot be proven across boot generations/);
  assert.match(decision.detail, /boot-beta/);
});

test('legacy journals without clock-generation evidence fall back to the v1 wall-clock cutoff', () => {
  const clock = fakeClock();
  const deadlineUtc = clock.now() + 10_000;
  let decision = judgeBudget(null, clock, deadlineUtc);
  assert.equal(decision.reason, 'legacy-pending');
  assert.equal(decision.expired, false);
  assert.equal(decision.legacyDeadlineUtc, deadlineUtc);

  clock.wall = deadlineUtc + 1;
  decision = judgeBudget(null, clock, deadlineUtc);
  assert.equal(decision.reason, 'legacy-wall-deadline-elapsed');
  assert.equal(decision.expired, true);
  assert.match(decision.detail, /v1 wall-clock cutoff/);
});

test('a live drill persists clock-generation budget evidence beside the original v1 UTC cutoff', async t => {
  const clock = fakeClock();
  const f = await setup(t, { clock });
  await f.controller.startRun(drill('budgeted', { ttlMs: 10_000 }));
  await f.controller.awaitSettled('budgeted');

  const run = f.controller.records.projection.drill('budgeted');
  assert.equal(run.budget.bootGeneration, 'boot-alpha');
  assert.equal(run.budget.ttlMs, 10_000);
  const intent = run.actions.values().next().value.intent;
  assert.equal(intent.deadlineUtc, run.budget.deadlineUtc);

  const frames = await eventKinds(f);
  assert.ok(frames.includes('drill.budget'), 'drill.budget event was not journaled');
  const seqOf = kind => frames.indexOf(kind);
  assert.ok(seqOf('drill.budget') < seqOf('drill.intent'), 'budget must be anchored before any effect');

  const view = f.controller.run('budgeted');
  assert.equal(view.budget.bootGeneration, 'boot-alpha');
  assert.equal(view.budget.deadlineUtc, intent.deadlineUtc);

  const checkpoint = await fetchCheckpoint(f, 'budgeted');
  assert.equal(checkpoint.budget.reason, 'active');
  assert.equal(checkpoint.budget.anchoredBootGeneration, 'boot-alpha');
  assert.equal(checkpoint.budget.deadlineUtc, intent.deadlineUtc);
});

test('wall clock rollback inside one boot generation does not extend the fault budget', async t => {
  const clock = fakeClock();
  const f = await setup(t, { clock });
  await crashedAt(f, 'drill.afterBudget', 'rolled', clock);

  // The budget is durable but no effect exists yet.
  const crashed = (await openRun(f.root)).projection.drill('rolled');
  assert.equal(crashed.budget.bootGeneration, 'boot-alpha');
  assert.equal(crashed.actions.size, 0);

  // Restart in the SAME boot generation after the monotonic deadline, but with
  // the wall clock rolled back well before the original UTC cutoff.
  clock.advance(10_001);
  clock.rollbackWall(120_000);
  const restarted = await f.reopen({ clock });
  const decision = judgeBudget(restarted.records.projection.drill('rolled').budget, clock);
  assert.equal(decision.reason, 'deadline-elapsed');
  assert.ok(clock.now() < decision.budget.deadlineUtc, 'wall clock now reads before the v1 cutoff');

  await restarted.reconcileRun('rolled');
  await restarted.awaitSettled('rolled');
  const restored = restarted.records.projection.drill('rolled');
  assert.equal(restored.phase, 'blocked');
  const phases = await phaseDetails(f, 'rolled');
  const blocked = phases.findLast(row => row.phase === 'blocked');
  assert.match(blocked.detail, /before any effect/);
  const frames = await eventKinds(f);
  assert.equal(frames.filter(kind => kind === 'drill.budget').length, 1, 'budget evidence is never rewritten');
});

test('a changed boot generation revokes remaining fault time with a distinct restore reason', async t => {
  const clock = fakeClock();
  const f = await setup(t, { clock });
  // Crash after a real effect so reconcile has an action to restore.
  await crashedAt(f, 'drill.afterEffect', 'rebooted', clock);
  const crashed = (await openRun(f.root)).projection.drill('rebooted');
  assert.ok(crashed.actions.size > 0, 'an effect was recorded before the crash');

  // Reboot before the budget is exhausted: wall and monotonic readings both
  // remain inside the original window.
  clock.advance(1_000);
  clock.reboot('boot-beta');
  const restarted = await f.reopen({ clock });
  const decision = judgeBudget(restarted.records.projection.drill('rebooted').budget, clock);
  assert.equal(decision.reason, 'boot-generation-changed');

  await restarted.reconcileRun('rebooted');
  await restarted.awaitSettled('rebooted');
  const run = restarted.records.projection.drill('rebooted');
  assert.equal(run.phase, 'recovered');
  assert.ok(run.readback.length > 0, 'the cross-boot effect was checked and reverted immediately');
  const checkpoint = await fetchCheckpoint(f, 'rebooted', restarted);
  assert.equal(checkpoint.budget.reason, 'boot-generation-changed');

  const phases = await phaseDetails(f, 'rebooted');
  const restoring = phases.find(row => row.phase === 'restoring');
  assert.match(restoring.detail, /effect revoked/);
  assert.match(restoring.detail, /cannot be proven across boot generations/);
  // A normal expiry must carry a different, checkable reason.
  assert.doesNotMatch(restoring.detail, /monotonic effect deadline elapsed/);
});

test('normal monotonic expiry inside one boot uses a reason distinct from cross-boot revocation', async t => {
  const clock = fakeClock();
  const f = await setup(t, { clock });
  await crashedAt(f, 'drill.afterEffect', 'expired', clock);

  // Same boot, let the monotonic deadline pass while keeping the wall clock early.
  clock.advance(10_001);
  clock.rollbackWall(120_000);
  const restarted = await f.reopen({ clock });
  await restarted.reconcileRun('expired');
  await restarted.awaitSettled('expired');
  assert.equal(restarted.records.projection.drill('expired').phase, 'recovered');
  const phases = await phaseDetails(f, 'expired');
  const restoring = phases.find(row => row.phase === 'restoring');
  assert.match(restoring.detail, /action deadline elapsed/);
  assert.match(restoring.detail, /monotonic effect deadline elapsed/);
  assert.doesNotMatch(restoring.detail, /cannot be proven across boot generations/);
});

test('the original v1 samples still read the UTC cutoff, instance generation and receipts unchanged', async () => {
  const pending = await openRun('samples/pending');
  const run = pending.projection.drill('loss');
  assert.equal(run.budget, null);
  const action = run.actions.values().next().value;
  assert.equal(action.intent.deadlineUtc, 1795622148415);
  assert.ok(/^[0-9a-f-]{36}$/.test(action.intent.generation));
  assert.equal(action.applied.after, 0);
  assert.equal(action.applied.generation, action.intent.generation);
  await verifyArchive('samples/pending');
  await verifyArchive('samples/recovered');
});

test('new v1 exports keep the original journal bytes and remain verifiable', async t => {
  const clock = fakeClock();
  const f = await setup(t, { clock });
  await f.controller.startRun(drill('archived'));
  await f.controller.awaitSettled('archived');
  const source = await readFile(journalPath(f.root), 'utf8');
  const dir = join(f.path, 'export');
  const manifest = await exportV1Run(f.root, dir);
  const exported = await readFile(join(dir, 'history.v1.jsonl'), 'utf8');
  assert.equal(exported, source);
  const verified = await verifyArchive(dir);
  assert.equal(verified.prefix.digest, manifest.prefix.digest);
  const reopened = await openRun(dir);
  const run = reopened.projection.drill('archived');
  assert.equal(run.budget.deadlineUtc, run.actions.values().next().value.intent.deadlineUtc);
});

async function fetchCheckpoint(f, id, controller = f.controller) {
  const api = await listen(controller);
  try {
    const response = await fetch(api.origin + '/v1/drills/' + id + '/checkpoint');
    assert.ok(response.ok, await response.clone().text());
    return response.json();
  } finally {
    await api.close();
  }
}

async function eventKinds(f) {
  const kinds = [];
  await readJournal(journalPath(f.root), frame => kinds.push(frame.event.kind));
  return kinds;
}

async function phaseDetails(f, id) {
  const rows = [];
  await readJournal(journalPath(f.root), frame => {
    if (frame.event.kind === 'drill.phase' && frame.event.run === id) {
      rows.push({ phase: frame.event.phase, detail: frame.event.detail });
    }
  });
  return rows;
}
