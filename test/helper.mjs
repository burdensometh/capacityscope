import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Controller } from '../dist/drill/controller.js';
import { stopFleet } from '../dist/fixture/setup.js';
import { graph } from '../scripts/scenario.mjs';

/**
 * Controllable controller clock. `monotonic()` and `now()` return scripted values
 * so tests can roll the wall clock back or change the boot generation, while
 * `wait()` still sleeps in real time to keep stage drain polling alive.
 */
export class FakeClock {
  constructor({ monotonic = 100_000, now = 1_700_000_000_000, boot = 'boot-alpha' } = {}) {
    this.mono = monotonic;
    this.wall = now;
    this.boot = boot;
  }

  monotonic() {
    return this.mono;
  }

  now() {
    return this.wall;
  }

  bootGeneration() {
    return this.boot;
  }

  async wait(ms, signal) {
    if (ms > 0) {
      await delay(ms, undefined, { signal });
    } else {
      signal?.throwIfAborted();
    }
  }

  advance(ms) {
    this.mono += ms;
    this.wall += ms;
  }

  rollbackWall(ms) {
    this.wall -= ms;
  }

  reboot(boot) {
    this.boot = boot;
  }
}

export async function setup(t, options = {}, live = true) {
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
  await controller.publishGraph(graph());
  if (live) {
    await controller.provision('checkout',1);
    fixturePath = controller.fixturePath(controller.graph('checkout'));
  }
  return {
    path,root,fixtures,fixturePath,
    get controller(){ return controller; },
    async provision() {
      await controller.provision('checkout',1);
      fixturePath = controller.fixturePath(controller.graph('checkout'));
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
