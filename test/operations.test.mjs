import test from 'node:test';
import assert from 'node:assert/strict';
import { listen } from '../dist/api.js';
import { drill, graph, load, options } from '../scripts/scenario.mjs';
import { barrier, setup } from './helper.mjs';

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

test('actual HTTP service executes failure-domain fallback and produces new recovery proof', async t => {
  const f = await setup(t);
  const call = await makeApi(t,f.controller);
  assert.equal((await call('drills',drill(),202)).kind,'drill');
  await f.controller.awaitSettled('loss');
  const proof = await call('drills/loss/proof');
  assert.equal(proof.effect,'verified-degradation');
  const receipts = await call('drills/loss/actions');
  assert.deepEqual([receipts.requested,receipts.applied,receipts.reverted],[1,1,1]);
  assert.equal(receipts.actions[0].applied.after,0);
  assert.equal(receipts.actions[0].reverted.after,80);
  const e=await call('drills/loss/evidence');
  assert.deepEqual(e.stages.map(x=>x.phase),['baseline','degraded','probe','recovery']);
  const before=e.stages.find(x=>x.phase==='baseline');
  const during=e.stages.find(x=>x.phase==='degraded');
  assert.equal(before.dependencies.find(x=>x.service==='cache').calls,6);
  assert.equal(during.dependencies.find(x=>x.service==='cheap').fallback,3);
  assert.equal(during.dependencies.find(x=>x.service==='price').paused,3);
  const samples=await call('drills/loss/stages/'+during.stage+'/samples?limit=1&service=cheap');
  assert.ok(samples.rows[0].attempts[0].visits.some(x=>x.service==='cheap' && x.fallback));
  assert.equal(samples.next,0);
  const workers=await call('drills/loss/stages/'+during.stage+'/workers');
  assert.equal(workers.rows.find(row=>row.instance==='cheap-b').units,3);
  assert.equal(workers.rows.find(row=>row.instance==='price-a').paused,3);
  assert.equal((await call('fixtures/checkout')).allReady,true);
  assert.equal((await call('archive-coverage')).missing.length,0);
  const timeline=await call('timeline/loss?limit=1');
  assert.equal(timeline.entries[0].kind,'drill.created');
  assert.equal(timeline.next,timeline.entries[0].seq);
  const compare=await call('drills/loss/compare?before='+before.stage+'&after='+during.stage);
  assert.equal(compare.observed,true);
  assert.ok(compare.causes.after.some(row=>row.root==='paused-workers'));
  assert.equal((await call('drills',drill(),202)).proof,proof.fingerprint);
  await call('drills',drill('loss',{minRate:8}),409);
});

test('rejects unprovisioned fixture IDs, invalid host input and below-minimum damaged capacity', async t=>{
  const f=await setup(t,{},false);
  const call=await makeApi(t,f.controller);
  const missing=await call('load-runs',load(),404);
  assert.match(missing.message,/not been provisioned/);
  await call('load-runs',{...load(),url:'http://127.0.0.1:9'},400);
  await f.provision();
  const refused=await call('drills',drill('denied',{domains:['core']}),400);
  assert.match(refused.message,/protected rate/);
  assert.deepEqual(f.controller.records.projection.active(),[]);
});

test('drain barrier prevents action during baseline and abort cannot leave a half-stage effect', async t=>{
  const gate=barrier();
  const f=await setup(t,{boundary:(point,id)=>point==='load.beforeDrain'&&id.startsWith('locked/baseline')?gate.pause():undefined});
  const call=await makeApi(t,f.controller);
  await call('drills',drill('locked'),202);
  await gate.ready;
  try {
    assert.equal((await call('drills/locked')).phase,'baseline');
    const timeline=await call('drills/locked/actions');
    assert.equal(timeline.requested,0);
    await call('load-runs',load('concurrent'),409);
    await call('drills/locked/abort',{},202);
  } finally {
    gate.release();
  }
  await f.controller.awaitSettled('locked');
  assert.equal((await call('drills/locked')).phase,'blocked');
  assert.equal((await call('drills/locked/actions')).applied,0);
});

test('completed stage calibrates coefficients only for its original graph and entry',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('observed'),202);
  await f.controller.awaitSettled('observed');
  const after=await call('load-runs/observed/evidence');
  const stage=after.stages[0];
  const query={graph:'checkout',revision:1,shares:options().shares,offered:6,calibration:{run:'observed',stage:stage.stage}};
  const result=await call('estimates',query);
  assert.equal(result.calibration,stage.fingerprint);
  await call('graphs',{...graph(),revision:2});
  await call('estimates',{...query,revision:2},400);
});

test('blocked degraded evidence does not replace a successful recovery proof',async t=>{
  const f=await setup(t,{boundary(point,id){
    if(point==='load.beforeDrain'&&id.startsWith('expires/degraded')) return new Promise(resolve=>setTimeout(resolve,1250));
  }});
  const call=await makeApi(t,f.controller);
  await call('drills',drill('expires',{ttlMs:900}),202);
  await f.controller.awaitSettled('expires');
  const e=await call('drills/expires/evidence');
  const proof=await call('drills/expires/proof');
  assert.equal(proof.effect,'degradation-inconclusive');
  assert.equal(e.stages.find(x=>x.phase==='degraded').complete,false);
  assert.equal(proof.receipts[0].readBack.rate,80);
});

test('stage bounds report exact work when every response returns, and prove deltas', async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('steady'),202);
  await f.controller.awaitSettled('steady');
  const evidence=await call('load-runs/steady/evidence');
  const stage=evidence.stages[0];
  const bounds=await call('load-runs/steady/stages/'+stage.stage+'/bounds');
  assert.equal(bounds.exact,true);
  assert.equal(bounds.aligned,true);
  assert.equal(bounds.upper,bounds.lower);
  const cache=bounds.dependencies.find(row=>row.service==='cache');
  assert.equal(cache.lower,6);
  assert.equal(cache.upper,6);
  // Workers endpoint still reports a clean audit.
  const workers=await call('load-runs/steady/stages/'+stage.stage+'/workers');
  assert.equal(workers.audit.discrepancies.length,0);
});

test('two-stage comparison carries interval bounds alongside the exact trace delta',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('drills',drill(),202);
  await f.controller.awaitSettled('loss');
  const e=await call('drills/loss/evidence');
  const before=e.stages.find(x=>x.phase==='baseline');
  const during=e.stages.find(x=>x.phase==='degraded');
  const compare=await call('drills/loss/compare?before='+before.stage+'&after='+during.stage);
  assert.ok(compare.bounds);
  assert.equal(compare.bounds.aligned,true);
  const cheap=compare.bounds.dependencies.find(row=>row.service==='cheap');
  // The degraded stage adds fallback work at cheap: bounded growth is provable.
  assert.ok(cheap.lower>0);
  assert.equal(cheap.direction,'increase');
  assert.ok(cheap.units<=cheap.upper);
});

test('a lost response raises the upper bound while counters reconcile the low side',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('lossy',{recipe:options({timeoutMs:20})}),202);
  await f.controller.awaitSettled('lossy');
  const evidence=await call('load-runs/lossy/evidence');
  const stage=evidence.stages[0];
  const bounds=await call('load-runs/lossy/stages/'+stage.stage+'/bounds');
  // Whatever the timer produced, every interval must be well-formed.
  assert.ok(bounds.upper>=bounds.lower);
  for (const row of bounds.dependencies) {
    assert.ok(row.upper>=row.lower);
    assert.ok(row.lower>=row.traced);
    assert.equal(row.unknown,row.upper-row.lower);
  }
  if (bounds.unresolvedAttempts>0) {
    assert.equal(bounds.exact,false);
    assert.ok(bounds.upper>bounds.lower);
  }
});

test('idle rotation changes the real worker generation and preserves the sealed archive',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('old-boot'),202);
  await f.controller.awaitSettled('old-boot');
  const original=(await call('load-runs/old-boot/evidence')).stages[0];
  const change=await call('admin/fixture-rotate',{graph:'checkout',revision:1,domain:'risk'});
  assert.notEqual(change.before,change.after);
  assert.equal((await call('fixtures/checkout')).allReady,true);
  await call('load-runs/old-boot/stages/'+original.stage+'/workers',undefined,400);
  assert.equal((await call('load-runs/old-boot/evidence')).stages[0].fingerprint,original.fingerprint);
  await call('load-runs',load('new-boot'),202);
  await f.controller.awaitSettled('new-boot');
  const result=(await call('load-runs/new-boot/evidence')).stages[0];
  assert.equal(result.dependencies.find(row=>row.service==='price').annotated[0].generation,change.after);
});
