import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readdir, rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { Controller } from '../dist/drill/controller.js';
import { listen } from '../dist/api.js';
import { exportV1Run, verifyArchive } from '../dist/store/archive.js';
import { openRun } from '../dist/store/repository.js';
import { readJournal } from '../dist/store/journal.js';
import { drill, graph, load } from './scenario.mjs';

const sampleMode = process.argv[2] === '--write-sample';
const scratch = await mkdtemp(join(tmpdir(), 'scope-demo-'));
const root = join(scratch, 'journal');
const fixtures = join(scratch, 'f');
const controller = await Controller.open(root, fixtures);
const server = await listen(controller);
let provisioned = false;

async function http(path, body) {
  const response = await fetch(server.origin + '/v1/' + path, body === undefined ? undefined : {
    method:'POST', headers:{'content-type':'application/json'}, body:JSON.stringify(body),
  });
  const json = await response.json();
  assert.ok(response.ok, JSON.stringify(json));
  return json;
}

try {
  await http('graphs', graph());
  await http('admin/fixture-up', {graph:'checkout',revision:1});
  provisioned = true;
  const estimate = await http('estimate-compare', {
    before:{graph:'checkout',shares:[{entry:'shop',weight:1}],offered:6},
    after:{graph:'checkout',shares:[{entry:'shop',weight:1}],offered:6,failedDomains:['risk']},
  });
  assert.deepEqual(estimate.base.limiting,['cache','price']);
  assert.deepEqual(estimate.affected.limiting,['cache']);
  await http('load-runs', load());
  await controller.awaitSettled('steady');
  const steady = await http('load-runs/steady/evidence');
  assert.equal(steady.stages[0].ok, 3);
  assert.equal(steady.stages[0].dependencies.find(x => x.service === 'cache').calls, 6);
  const healthyThrough = controller.records.status().seq;
  await http('drills', drill());
  await controller.awaitSettled('loss');
  const final = await http('drills/loss');
  assert.equal(final.phase, 'recovered', JSON.stringify(final));
  const proof = await http('drills/loss/proof');
  const evidence = await http('drills/loss/evidence');
  assert.equal(proof.effect, 'verified-degradation');
  assert.equal(proof.receipts[0].readBack.rate, 80);
  assert.equal(proof.receipts[0].applied.after, 0);
  assert.equal(evidence.stages.find(x => x.phase === 'degraded').dependencies.find(x => x.service === 'cheap').fallback, 3);
  let pendingAt;
  await readJournal(join(root,'history.v1.jsonl'), frame => {
    if (frame.event.kind === 'drill.receipt' && frame.event.receipt.effect === 'applied') {
      pendingAt ??= frame.seq;
    }
  });
  assert.ok(pendingAt);
  const snapshot = await openRun(root, pendingAt);
  assert.equal(snapshot.projection.drill('loss').phase, 'applying');
  assert.equal(snapshot.projection.drill('loss').proof, null);
  if (sampleMode) {
    const output = resolve('samples');
    await mkdir(output, {recursive:true});
    for (const [label,through] of [['healthy',healthyThrough],['pending',pendingAt],['recovered',controller.records.status().seq]]) {
      const dest = join(output,label);
      await exportV1Run(root,dest,through);
      const manifest = await verifyArchive(dest);
      console.log(JSON.stringify({name:label,seq:manifest.prefix.seq,files:(await readdir(join(dest,'samples'))).length,hash:manifest.fingerprint}));
    }
  } else {
    console.log(JSON.stringify({
      healthyBottlenecks:estimate.base.limiting, degradedBottlenecks:estimate.affected.limiting,
      healthyRequests:steady.stages[0].ok, final:final.phase, proof:proof.effect,
      unitsBefore:proof.receipts[0].applied.before, unitsDuring:proof.receipts[0].applied.after,
      unitsRestored:proof.receipts[0].readBack.rate, recoverySuccess:proof.recoverySuccessPpm,
      phases:evidence.stages.map(row=>[row.phase,row.offered,row.ok]),
      historicalPhase:snapshot.projection.drill('loss').phase,
    },null,2));
  }
} finally {
  await server.close();
  if (provisioned) {
    const { stopFleet } = await import('../dist/fixture/setup.js');
    await stopFleet(controller.fixturePath(controller.graph('checkout')));
  }
  await controller.close();
  await rm(scratch,{recursive:true,force:true});
}
