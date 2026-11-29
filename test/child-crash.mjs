import { Controller } from '../dist/drill/controller.js';
import { drill } from '../scripts/scenario.mjs';
import { FakeClock } from './helper.mjs';

const [root, fixtures, when, id] = process.argv.slice(2);
const clock = process.env.SCOPE_FAKE_CLOCK === '1'
  ? new FakeClock({
      monotonic: Number(process.env.SCOPE_MONOTONIC ?? 500_000),
      now: Number(process.env.SCOPE_NOW ?? 1_700_000_000_000),
      boot: process.env.SCOPE_BOOT ?? 'boot-alpha',
    })
  : undefined;
const controller = await Controller.open(root, fixtures, {
  ...(clock ? { clock } : {}),
  boundary(point) {
    if (point === when) process.kill(process.pid, 'SIGKILL');
  },
});
try {
  await controller.startRun(drill(id, process.env.SCOPE_TTL ? { ttlMs: Number(process.env.SCOPE_TTL) } : {}));
  await controller.awaitSettled(id);
  throw new Error('requested boundary was not reached');
} finally {
  await controller.close();
}
