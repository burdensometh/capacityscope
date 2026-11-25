import { Controller } from '../dist/drill/controller.js';
import { drill } from '../scripts/scenario.mjs';

const [root, fixtures, when, id] = process.argv.slice(2);
const controller=await Controller.open(root,fixtures,{boundary(point) {
  if (point === when) process.kill(process.pid,'SIGKILL');
}});
try {
  await controller.startRun(drill(id));
  await controller.awaitSettled(id);
  throw new Error('requested boundary was not reached');
} finally {
  await controller.close();
}
