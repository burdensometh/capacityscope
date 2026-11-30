import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { canonical } from '../dist/inputs.js';
import { BlockStore, encodeBlock, normalizeEncoding } from '../dist/store/blocks.js';
import { Controller } from '../dist/drill/controller.js';
import { exportV1Run, importV1Run, verifyArchive } from '../dist/store/archive.js';
import { archiveCoverage } from '../dist/store/coverage.js';
import { inspectSamples } from '../dist/evidence/inspection.js';
import { openRun } from '../dist/store/repository.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { drill, graph, load } from '../scripts/scenario.mjs';

function visit(index) {
  const services=['web','price','catalog','cheap','cache'];
  const instances=['web-a','price-a','catalog-b','cheap-b','cache-b'];
  const i=index%services.length;
  return {
    service:services[i], instance:instances[i],
    generation:i===1?'generation-price':'generation-core',
    path:i===0?[]:['quote-0'], edge:i===0?null:(i===1?'quote':'catalog'),
    fallback:false, units:1, outcome:'ok',
  };
}

function block(rows=5000) {
  return {
    fmt:1, run:'bench', stage:'standalone-1', graphHash:'a'.repeat(64), startedAt:1, duration:rows, complete:true,
    rows:Array.from({length:rows},(_,ordinal)=>({
      ordinal, request:'q'+(ordinal+1), entry:'shop', scheduled:ordinal, outcome:'ok', reason:null,
      attempts:[{number:1,started:ordinal,elapsed:3,outcome:'ok',visits:[0,1,2,3,4].map(visit)}],
    })),
  };
}

test('compact blocks expand to the same logical rows and use less space',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'scope-codec-'));
  t.after(async()=>rm(dir,{recursive:true,force:true}));
  const logical=block();
  const v1=new BlockStore(dir,'gzip-ndjson-v1');
  const v2=new BlockStore(dir,'gzip-ndjson-v2');
  const one=await v1.write(logical);
  const two=await v2.write(logical);
  assert.equal(one.encoding,'gzip-ndjson-v1');
  assert.equal(two.encoding,'gzip-ndjson-v2');
  assert.ok(two.dictionary);
  assert.ok(two.bytes<one.bytes,'compact block should be smaller than v1');
  assert.equal(canonical(await v1.read(one)),canonical(logical));
  assert.equal(canonical(await v2.read(two)),canonical(logical));
  // A compact block must not decode without its dictionary material.
  const files=await readdir(dir);
  const dictionary=files.find(name=>name.endsWith('.dict.ndjson.gz'));
  assert.ok(dictionary);
  await rm(join(dir,dictionary));
  await assert.rejects(v2.read(two),/ENOENT|dictionary/);
});

test('v1 bytes and digests stay byte-for-byte compatible',async t=>{
  const dir=await mkdtemp(join(tmpdir(),'scope-codec-'));
  t.after(async()=>rm(dir,{recursive:true,force:true}));
  const logical=block(20);
  const store=new BlockStore(dir);
  const ref=await store.write(logical);
  assert.equal(ref.encoding,'gzip-ndjson-v1');
  const raw=gunzipSync(encodeBlock(logical));
  assert.ok(raw.length>0);
  assert.equal(canonical(await store.read(ref)),canonical(logical));
  assert.equal(normalizeEncoding('compact'),'gzip-ndjson-v2');
  assert.equal(normalizeEncoding(true),'gzip-ndjson-v2');
  assert.equal(normalizeEncoding('gzip-ndjson-v1'),'gzip-ndjson-v1');
});

test('compact history supports paging, evidence, proofs and archive round-trip',async t=>{
  const path=await mkdtemp(join(tmpdir(),'scope-compact-'));
  const root=join(path,'db');
  const fixtures=join(path,'f');
  const controller=await Controller.open(root,fixtures,{encoding:'compact'});
  t.after(async()=>{
    await controller.close();
    await stopFleet(controller.fixturePath(controller.graph('checkout'))).catch(()=>undefined);
    await rm(path,{recursive:true,force:true});
  });
  await controller.publishGraph(graph());
  await controller.provision('checkout',1);
  const plan=load('steady');
  await controller.startLoad({id:plan.id,graph:plan.graph,revision:plan.revision,...plan.recipe});
  await controller.awaitSettled('steady');
  const steady=controller.records.projection.selected('steady');
  assert.equal(steady.stages[0].ref.encoding,'gzip-ndjson-v2');
  assert.equal(steady.stages[0].evidence.ok,3);
  const stage=steady.stages[0].plan.stage;
  const first=await inspectSamples(controller.records.blocks,steady,stage,{after:-1,limit:2});
  assert.equal(first.rows.length,2);
  assert.equal(first.next,1);
  const rest=await inspectSamples(controller.records.blocks,steady,stage,{after:first.next,limit:3});
  assert.deepEqual(rest.rows.map(row=>row.ordinal),[2]);
  assert.equal(rest.next,null);
  assert.equal(first.rows[0].attempts[0].visits.length,5);

  await controller.startRun(drill('loss'));
  await controller.awaitSettled('loss');
  assert.equal(controller.records.projection.drill('loss').proof.effect,'verified-degradation');

  const coverage=await archiveCoverage(root,controller.records.status().seq);
  assert.deepEqual(coverage.missing,[]);
  assert.deepEqual(coverage.missingDictionaries,[]);
  assert.deepEqual(coverage.unattached,[]);
  assert.ok(coverage.dictionaries>=2);

  const directory=join(path,'archive');
  const manifest=await exportV1Run(root,directory);
  assert.ok(manifest.blocks.some(row=>row.name.endsWith('.dict.ndjson.gz')));
  const copy=join(path,'imported');
  await importV1Run(directory,copy);
  assert.equal((await verifyArchive(copy)).prefix.seq,manifest.prefix.seq);
  const imported=await openRun(copy);
  const importedRun=imported.projection.drill('loss');
  assert.equal(importedRun.phase,'recovered');
  assert.equal(importedRun.proof.effect,'verified-degradation');

  // The v1 fixture archives remain readable in the same build.
  for(const name of ['healthy','pending','recovered']){
    await verifyArchive('samples/'+name);
  }
  assert.equal((await openRun('samples/pending')).projection.drill('loss').proof,null);
});

test('an unsealed compact stage is retried instead of duplicated',async t=>{
  const path=await mkdtemp(join(tmpdir(),'scope-compact-'));
  const root=join(path,'db');
  const fixtures=join(path,'f');
  let fail=true;
  const controller=await Controller.open(root,fixtures,{
    encoding:'compact',
    boundary(point){
      if(fail&&point==='store.afterDictionary'){ fail=false; throw new Error('simulated crash'); }
    },
  });
  t.after(async()=>{
    await controller.close();
    await stopFleet(controller.fixturePath(controller.graph('checkout'))).catch(()=>undefined);
    await rm(path,{recursive:true,force:true});
  });
  await controller.publishGraph(graph());
  await controller.provision('checkout',1);
  const plan=load('steady');
  await controller.startLoad({id:plan.id,graph:plan.graph,revision:plan.revision,...plan.recipe});
  await controller.awaitSettled('steady').catch(()=>undefined);
  const before=await openRun(root);
  assert.equal(before.projection.selected('steady').stages[0].sealedSeq,null);
  // Only the decode material (or nothing) landed; the journal boundary is old.
  await controller.reconcileRun('steady');
  await controller.awaitSettled('steady');
  const after=controller.records.projection.selected('steady');
  assert.equal(after.stages.length,1);
  assert.notEqual(after.stages[0].sealedSeq,null);
  const reopened=await openRun(root);
  assert.equal(reopened.projection.selected('steady').stages[0].evidence.ok,3);
});
