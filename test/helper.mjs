import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Controller } from '../dist/drill/controller.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { graph } from '../scripts/scenario.mjs';

export async function setup(t, options = {}, live = true) {
  const path = await mkdtemp(join(tmpdir(), 'scope-test-'));
  const root = join(path,'db');
  const fixtures = join(path,'f');
  let controller = await Controller.open(root,fixtures,options);
  let fixturePath;
  const fleets = new Set();
  t.after(async () => {
    await controller.close();
    for (const fleet of fleets) await stopFleet(fleet).catch(() => undefined);
    await rm(path,{recursive:true,force:true});
  });
  await controller.publishGraph(graph());
  if (live) {
    await controller.provision('checkout',1);
    fixturePath = controller.fixturePath(controller.graph('checkout'));
    fleets.add(fixturePath);
  }
  return {
    path,root,fixtures,fixturePath,fleets,
    get controller(){ return controller; },
    async provision() {
      await controller.provision('checkout',1);
      fixturePath = controller.fixturePath(controller.graph('checkout'));
      fleets.add(fixturePath);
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
