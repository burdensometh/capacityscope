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

test('completed stage calibrates its original graph and an identical later revision',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('observed'),202);
  await f.controller.awaitSettled('observed');
  const after=await call('load-runs/observed/evidence');
  const stage=after.stages[0];
  const query={graph:'checkout',revision:1,shares:options().shares,offered:6,calibration:{run:'observed',stage:stage.stage}};
  const result=await call('estimates',query);
  assert.equal(result.calibration,stage.fingerprint);
  assert.equal(result.transfer,undefined);
  await call('graphs',{...graph(),revision:2});
  const carried=await call('estimates',{...query,revision:2});
  assert.equal(carried.calibration,stage.fingerprint);
  assert.equal(carried.transfer.source.run,'observed');
  assert.equal(carried.transfer.source.stage,stage.stage);
  assert.equal(carried.transfer.source.revision,1);
  assert.equal(carried.transfer.source.graphHash,result.graphHash);
  assert.equal(carried.transfer.source.evidence,stage.fingerprint);
  assert.equal(carried.transfer.source.estimate,stage.estimate);
  assert.equal(carried.transfer.target.revision,2);
  assert.equal(carried.transfer.target.graphHash,carried.graphHash);
  assert.ok(carried.transfer.edges.every(row=>row.adopted&&row.coefficientSource==='measured'));
  assert.deepEqual(carried.transfer.dropped,[]);
  assert.deepEqual(carried.rows,result.rows);
});

test('verified load evidence calibrates only comparable edges of a revised graph',async t=>{
  const f=await setup(t);
  const call=await makeApi(t,f.controller);
  await call('load-runs',load('observed'),202);
  await f.controller.awaitSettled('observed');
  const stage=(await call('load-runs/observed/evidence')).stages[0];
  const calibration={run:'observed',stage:stage.stage};
  const shares=options().shares;

  const capacity={...graph(),revision:2};
  capacity.instances=capacity.instances.map(row=>row.id==='cache-b'?{...row,rate:100}:row);
  await call('graphs',capacity);
  const rerated=await call('estimates',{graph:'checkout',revision:2,shares,offered:6,calibration});
  assert.ok(rerated.transfer.edges.every(row=>row.adopted));
  assert.deepEqual(rerated.rows.find(row=>row.service==='cache').effective,{numerator:'100',denominator:'1'});

  const contract={...graph(),revision:3};
  contract.edges=contract.edges.map(row=>row.id==='quote'?{...row,coefficient:'0.5'}:row);
  await call('graphs',contract);
  const changed=await call('estimates',{graph:'checkout',revision:3,shares,offered:6,calibration});
  const quote=changed.transfer.edges.find(row=>row.edge==='quote');
  assert.equal(quote.adopted,false);
  assert.equal(quote.coefficientSource,'declared');
  assert.equal(quote.reason,'contract-changed');
  assert.equal(changed.transfer.edges.filter(row=>row.adopted).length,3);
  assert.deepEqual(changed.rows.find(row=>row.service==='price').required,{numerator:'3',denominator:'1'});

  const reshaped={...graph(),revision:4};
  reshaped.edges=reshaped.edges
    .filter(row=>row.id!=='catalog-cache')
    .map(row=>row.id==='catalog'?{...row,to:'cheap'}:row)
    .map(row=>row.id==='price-cache'?{...row,class:'batch'}:row);
  await call('graphs',reshaped);
  const moved=await call('estimates',{graph:'checkout',revision:4,shares,offered:6,calibration});
  const byEdge=Object.fromEntries(moved.transfer.edges.map(row=>[row.edge,row]));
  assert.equal(byEdge['quote'].adopted,true);
  assert.equal(byEdge['catalog'].reason,'endpoint-changed');
  assert.equal(byEdge['price-cache'].reason,'class-changed');
  assert.deepEqual(moved.transfer.dropped,[{edge:'catalog-cache',class:'interactive',calls:3,parents:3,reason:'edge-removed'}]);

  await call('graphs',{...graph(),id:'orders',revision:1});
  const foreign=await call('estimates',{graph:'orders',revision:1,shares,offered:6,calibration},400);
  assert.match(foreign.message,/different graph/);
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
