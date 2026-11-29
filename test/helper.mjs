import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../dist/drill/controller.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { graph } from '../scripts/scenario.mjs';

export async function setup(t, options = {}, live = true, initial = graph()) {
  const path = await mkdtemp(join(tmpdir(), 'scope-test-'));
  const root = join(path,'db');
  const fixtures = join(path,'f');
  let controller = await Controller.open(root,fixtures,options);
  let fixturePath;
  t.after(async () => {
    await controller.close();
    if (fixturePath) await stopFleet(fixturePath);
    await rm(path,{recursive:true,force:true});
  });
  await controller.publishGraph(initial);
  if (live) {
    await controller.provision(initial.id,initial.revision);
    fixturePath = controller.fixturePath(controller.graph(initial.id,initial.revision));
  }
  return {
    path,root,fixtures,fixturePath,
    get controller(){ return controller; },
    async provision(id = initial.id, revision = initial.revision) {
      await controller.provision(id,revision);
      fixturePath = controller.fixturePath(controller.graph(id,revision));
    },
    async reopen(next = {}) {
      await controller.close();
      controller = await Controller.open(root,fixtures,next);
      return controller;
    },
  };
}

export function barrier() {
  let release, arrived;
  const wait=new Promise(resolve=>{ release=resolve; });
  const ready=new Promise(resolve=>{ arrived=resolve; });
  return {release,ready,async pause(){arrived();await wait;}};
}
