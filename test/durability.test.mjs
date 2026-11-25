import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { appendFile, readdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Controller } from '../dist/drill/controller.js';
import { FixtureFleet } from '../dist/fixture/setup.js';
import { journalPath, openRun } from '../dist/store/repository.js';
import { recoverWriter } from '../dist/store/journal.js';
import { exportV1Run, importV1Run, verifyArchive } from '../dist/store/archive.js';
import { drill, load } from '../scripts/scenario.mjs';
import { setup } from './helper.mjs';

const childPath=fileURLToPath(new URL('./child-crash.mjs',import.meta.url));

async function crashed(f,point,id) {
  await f.controller.close();
  const child=spawn(process.execPath,[childPath,f.root,f.fixtures,point,id],{stdio:['ignore','ignore','pipe']});
  let log='';
  child.stderr.setEncoding('utf8').on('data',part=>{log+=part;});
  const ended=await new Promise((resolve,reject)=>{
    child.once('error',reject);
    child.once('close',(code,signal)=>resolve({code,signal}));
  });
  assert.deepEqual(ended,{code:null,signal:'SIGKILL'},log);
  assert.equal(await recoverWriter(journalPath(f.root)),true);
}

test('recover after durable intent without effect',async t=>{
  const f=await setup(t);
  const topology=f.controller.graph('checkout');
  await crashed(f,'drill.afterIntent','intent-only');
  const latest=(await openRun(f.root)).projection.drill('intent-only');
  assert.equal(latest.actions.size,1);
  const worker=await FixtureFleet.open(f.fixturePath,topology);
  assert.equal((await worker.state('price-a')).rate,80);
  const restarted=await f.reopen();
  await restarted.reconcileRun('intent-only');
  await restarted.awaitSettled('intent-only');
  assert.equal(restarted.run('intent-only').phase,'recovered');
  assert.equal(restarted.records.projection.drill('intent-only').proof.receipts.length,0);
});

test('recover controller after actual fixture effect and before controller receipt',async t=>{
  const f=await setup(t);
  const topology=f.controller.graph('checkout');
  await crashed(f,'drill.afterEffect','lost-ack');
  const pending=(await openRun(f.root)).projection.drill('lost-ack');
  const fixture=await FixtureFleet.open(f.fixturePath,topology);
  assert.equal((await fixture.state('price-a')).rate,0);
  const action=[...pending.actions.values()][0];
  assert.equal(action.applied,null);
  assert.equal((await fixture.readBack(action.intent)).applied.after,0);
  const restarted=await f.reopen();
  await restarted.reconcileRun('lost-ack');
  await restarted.awaitSettled('lost-ack');
  const proof=restarted.records.projection.drill('lost-ack').proof;
  assert.equal(proof.effect,'degradation-inconclusive');
  assert.equal(proof.receipts[0].reverted.after,80);
  assert.equal((await fixture.state('price-a')).rate,80);
  const prefix=restarted.records.status().seq;
  await restarted.reconcileRun('lost-ack');
  assert.equal(restarted.records.status().seq,prefix);
});

test('recovery proof publication survives process exit before seal',async t=>{
  const f=await setup(t);
  await crashed(f,'drill.beforeProof','unsealed-proof');
  const prior=(await openRun(f.root)).projection.drill('unsealed-proof');
  assert.equal(prior.phase,'verifying');
  assert.equal(prior.proof,null);
  assert.equal(prior.stages.filter(x=>x.plan.phase==='recovery'&&x.evidence).length,1);
  const restarted=await f.reopen();
  await restarted.reconcileRun('unsealed-proof');
  await restarted.awaitSettled('unsealed-proof');
  const current=restarted.records.projection.drill('unsealed-proof');
  assert.equal(current.phase,'recovered');
  assert.equal(current.proof.receipts.length,1);
  assert.equal(current.actions.size,1);
});

test('writer lock excludes writers and unframed tail is skipped on restart',async t=>{
  const f=await setup(t,{},false);
  await assert.rejects(Controller.open(f.root,f.fixtures),/writer/);
  await assert.rejects(recoverWriter(journalPath(f.root)),/alive/);
  await f.controller.close();
  const prior=await readFile(journalPath(f.root));
  await appendFile(journalPath(f.root),'{"v":1,');
  const reopened=await f.reopen();
  assert.equal(reopened.records.status().seq,1);
  assert.deepEqual(await readFile(journalPath(f.root)),prior);
  await reopened.close();
  await appendFile(journalPath(f.root),'{"v":1}\n');
  await assert.rejects(f.reopen(),/journal frame 2/);
});

test('original v1 healthy, recovered and pending samples are readable',async ()=>{
  const healthy=await verifyArchive('samples/healthy');
  const recovered=await verifyArchive('samples/recovered');
  const pending=await verifyArchive('samples/pending');
  assert.ok(healthy.prefix.seq<pending.prefix.seq&&pending.prefix.seq<recovered.prefix.seq);
  const restored=await openRun('samples/recovered');
  assert.equal(restored.projection.drill('loss').phase,'recovered');
  assert.equal((await openRun('samples/pending')).projection.drill('loss').proof,null);
});

test('v1 copies committed gzip blocks and refuses modified archive',async t=>{
  const f=await setup(t);
  const plan=load('archive');
  await f.controller.startLoad({
    id:plan.id,graph:plan.graph,revision:plan.revision,...plan.recipe,
  });
  await f.controller.awaitSettled('archive');
  const dir=join(f.path,'v1');
  const created=await exportV1Run(f.root,dir);
  const copy=join(f.path,'imported');
  assert.deepEqual(await importV1Run(dir,copy),created);
  assert.equal((await openRun(copy)).projection.selected('archive').stages[0].evidence.ok,3);
  const [block]=await readdir(join(dir,'samples'));
  await writeFile(join(dir,'samples',block),'wrong');
  await assert.rejects(verifyArchive(dir),/block content/);
});
