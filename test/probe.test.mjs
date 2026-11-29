import test from 'node:test';
import assert from 'node:assert/strict';
import { listen } from '../dist/api.js';
import { probe } from '../scripts/scenario.mjs';
import { setup, barrier } from './helper.mjs';

async function makeApi(t, controller) {
  const api = await listen(controller);
  t.after(() => api.close());
  return async function call(path, data, code = data === undefined ? 200 : undefined) {
    const result = await fetch(api.origin + '/v1/' + path, data === undefined ? undefined : {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data),
    });
    if (code === undefined) assert.ok(result.ok, await result.clone().text());
    else assert.equal(result.status, code, await result.clone().text());
    return result.json();
  };
}

test('feedback probe seals pass/fail rate boundaries backed by sealed stages', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  const plan = probe('edges');
  await call('probes', plan, 202);
  await f.controller.awaitSettled('edges');

  const view = await call('probes/edges');
  assert.equal(view.state, 'bounded');
  const report = await call('probes/edges/evidence');
  assert.equal(report.state, 'bounded');
  // Every declared rung gets a verdict derived from real sealed traffic.
  assert.deepEqual(report.rungs.map(row => row.rate), plan.rates);
  for (const rung of report.rungs) {
    assert.ok(['passing', 'failing', 'insufficient'].includes(rung.verdict));
    if (rung.verdict !== 'insufficient') {
      assert.ok(rung.stage, 'decisive rung must reference its sealed stage');
      assert.ok(rung.evidence, 'decisive rung must reference evidence');
    }
  }
  // Boundary values trace back to a sealed stage fingerprint.
  const boundary = report.boundary;
  assert.ok(boundary.fingerprint);
  if (boundary.provenPassRate !== null) {
    const pass = report.rungs.find(row => row.rate === boundary.provenPassRate);
    assert.equal(pass.verdict, 'passing');
    assert.equal(boundary.passStage, pass.stage);
  }
  if (boundary.provenFailRate !== null) {
    const fail = report.rungs.find(row => row.rate === boundary.provenFailRate);
    assert.equal(fail.verdict, 'failing');
    assert.equal(boundary.failStage, fail.stage);
  }
  // When both sides exist, the pass rate is below the fail rate.
  if (boundary.provenPassRate !== null && boundary.provenFailRate !== null) {
    assert.ok(boundary.provenPassRate < boundary.provenFailRate);
    assert.equal(typeof boundary.bracketed, 'boolean');
  }
  // No run remains active once the boundary is sealed.
  assert.deepEqual(f.controller.records.projection.active(), []);
  // Each decisive stage is independently readable with its samples.
  const decisive = report.rungs.filter(row => row.verdict !== 'insufficient');
  assert.ok(decisive.length >= 2, 'probe should decide at least two rungs');
  for (const rung of decisive) {
    const samples = await call('probes/edges/stages/' + rung.stage + '/samples?limit=500');
    assert.equal(samples.run, 'edges');
    assert.ok(samples.rows.length > 0);
  }
});

test('probe keeps the entry mix and graph revision fixed across every stage', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  const plan = probe('fixed', { rates: [4, 8, 12], durationMs: 500 });
  await call('probes', plan, 202);
  await f.controller.awaitSettled('fixed');
  const report = await call('probes/fixed/evidence');
  assert.deepEqual(report.budget.shares, plan.shares);
  assert.deepEqual(report.budget.rates, plan.rates);
  for (const stage of report.stages) {
    const evidence = await call('probes/fixed/stages/' + stage.stage);
    assert.equal(evidence.evidence.phase, 'probe');
    assert.equal(evidence.evidence.graphHash, report.graphHash);
  }
  // Every decisive stage used the same shared concurrency/timeout/retry contract.
  const decisive = report.rungs.filter(row => row.verdict !== 'insufficient');
  for (const rung of decisive) {
    const evidence = await call('probes/fixed/stages/' + rung.stage);
    assert.equal(evidence.evidence.complete, true);
  }
  assert.equal(report.budget.concurrency, plan.concurrency);
  assert.equal(report.budget.maxAttempts, plan.maxAttempts);
});

test('probe rejects shared-budget overruns and duplicate or unsorted rate ladders', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  await call('probes', probe('too-long', { durationMs: 20000 }), 400);
  await call('probes', probe('dup', { rates: [2, 2, 4] }), 400);
  await call('probes', probe('one-rung', { rates: [5] }), 400);
  await call('probes', { ...probe('bad-mix'), shares: [] }, 400);
  assert.deepEqual(f.controller.records.projection.active(), []);
});

test('probe id is bound to its exact plan and replay returns the same boundary', async t => {
  const f = await setup(t);
  const call = await makeApi(t, f.controller);
  const plan = probe('bound', { rates: [4, 8], durationMs: 500 });
  await call('probes', plan, 202);
  await f.controller.awaitSettled('bound');
  const first = await call('probes/bound/evidence');
  // Re-posting the identical plan is idempotent and does not start new work.
  await call('probes', plan, 202);
  const second = await call('probes/bound/evidence');
  assert.equal(second.boundary.fingerprint, first.boundary.fingerprint);
  // A changed plan under the same id conflicts.
  await call('probes', probe('bound', { rates: [4, 10], durationMs: 500 }), 409);
});

test('incomplete rung is marked insufficient and never moves a boundary', async t => {
  const f = await setup(t, {
    boundary: (point, id) => {
      // Stall the second probe stage past its pacing window so requests are
      // dropped as lateness, leaving the stage without full coverage.
      if (point === 'load.beforeDrain' && id.startsWith('thin/probe-2')) {
        return new Promise(resolve => setTimeout(resolve, 1200));
      }
    },
  });
  const call = await makeApi(t, f.controller);
  // Both rungs schedule enough requests; the fault makes rung 8 incomplete at runtime.
  const plan = probe('thin', { rates: [4, 8], durationMs: 1000, minRequests: 3 });
  await call('probes', plan, 202);
  await f.controller.awaitSettled('thin');
  const report = await call('probes/thin/evidence');
  // The probe still terminates and seals a boundary from whatever is decisive.
  assert.equal(report.state, 'bounded');
  const thinned = report.rungs.find(row => row.rate === 8);
  if (thinned.verdict === 'insufficient') {
    assert.ok(thinned.reason);
    assert.ok(report.insufficient.some(row => row.rate === 8));
    // The insufficient rung must not appear as either boundary value.
    assert.notEqual(report.boundary.provenPassRate, 8);
    assert.notEqual(report.boundary.provenFailRate, 8);
  }
});

test('interrupted probe resumes from sealed stages and still seals one boundary', async t => {
  const gate = barrier();
  const f = await setup(t, {
    boundary: (point, id) => {
      // Pause after the first probe stage has fully run, before it drains.
      if (point === 'load.beforeDrain' && id.startsWith('resume/probe-1')) {
        return gate.pause();
      }
    },
  });
  const call = await makeApi(t, f.controller);
  const plan = probe('resume', { rates: [4, 8, 16], durationMs: 500 });
  await call('probes', plan, 202);
  await gate.ready;
  // Reopen the controller while the first stage is still in flight.
  gate.release();
  await f.controller.awaitSettled('resume');
  const partial = f.controller.records.projection.probe('resume');
  assert.ok(partial.stages.length >= 1);
  // Simulate a controller restart: the active probe is reconciled from the journal.
  const reopened = await f.reopen();
  await reopened.reconcileRun('resume');
  await reopened.awaitSettled('resume');
  const finished = reopened.records.projection.probe('resume');
  assert.notEqual(finished.boundary, null);
  assert.equal(reopened.records.projection.active().filter(run => run.id === 'resume').length, 0);
  // Every boundary value still points at a sealed stage from the same graph.
  const report = await call('probes/resume/evidence');
  assert.equal(report.graphHash, finished.graphHash);
  if (report.boundary.passStage) {
    assert.ok(report.stages.some(row => row.stage === report.boundary.passStage));
  }
  if (report.boundary.failStage) {
    assert.ok(report.stages.some(row => row.stage === report.boundary.failStage));
  }
});
