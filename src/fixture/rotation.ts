import { access, readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { systemClock } from '../clock.js';
import { localRpc } from '../http-io.js';
import { conflict, ensure, identifier } from '../inputs.js';
import { atomicWrite } from '../store/atomic.js';
import type { Topology } from '../topology/graph.js';
import type { WorkerState } from './protocol.js';
import { bundlePath, controlPath, FixtureFleet, loadFleet, startWorker, waitForManager } from './setup.js';
import type { FixtureSpec } from './setup.js';

async function waitForExit(path: string): Promise<void> {
  const began = performance.now();
  while (performance.now() - began < 5_000) {
    const present = await access(path).then(
      () => true,
      (error: NodeJS.ErrnoException) => {
        if (error.code === 'ENOENT') {
          return false;
        }
        throw error;
      },
    );
    if (!present) {
      return;
    }
    await systemClock.wait(25);
  }
  conflict('fixture process has not released its control socket');
}

export async function rotateDomain(root: string, topology: Topology, label: string) {
  const domain = identifier(label, 'domain');
  const oldFleet = await FixtureFleet.open(root, topology);
  await oldFleet.verifyRegistry();
  const prior = await loadFleet(root);
  const index = prior.managers.findIndex(row => row.domain === domain);
  const previous = prior.managers[index];
  ensure(previous !== undefined && index >= 0, 'domain is outside this fixture');
  const socket = controlPath(root, domain);
  const states = await localRpc<WorkerState[]>(socket, '/workers', prior.token);
  if (states.some(row => row.action !== null)) {
    conflict('active effect must be restored before rotating its fixture generation');
  }
  await localRpc(socket, '/shutdown', prior.token, {});
  await waitForExit(socket);

  const spec: FixtureSpec = {
    v: 1, root, domain, generation: randomUUID(), token: prior.token,
    graph: topology.graph, graphHash: topology.hash,
  };
  await startWorker(spec);
  const manager = await waitForManager(root, domain, prior.token);
  ensure(manager.generation === spec.generation && manager.graphHash === topology.hash,
    'new fixture process did not bind the rotated generation');
  const key = bundlePath(root, 'fleet.json');
  const found = JSON.parse(await readFile(key, 'utf8')) as typeof prior;
  ensure(found.managers[index]?.generation === previous.generation, 'fixture registry changed during rotation');
  const updated = { ...prior, managers: prior.managers.map((row, position) => position === index ? manager : row) };
  await atomicWrite(key, JSON.stringify(updated) + '\n');
  await Promise.all(updated.managers.map(row =>
    localRpc(controlPath(root, row.domain), '/refresh', updated.token, {})));
  const result = await FixtureFleet.open(root, topology);
  return {
    domain, before: previous.generation, after: manager.generation,
    graphHash: topology.hash, workers: await result.states(),
  };
}
