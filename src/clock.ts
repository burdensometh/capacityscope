import { setTimeout } from 'node:timers/promises';

export interface Clock {
  monotonic(): number;
  now(): number;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
}

export const systemClock: Clock = {
  monotonic: () => performance.now(),
  now: () => Date.now(),
  async wait(ms, signal) {
    if (ms > 0) {
      await setTimeout(ms, undefined, { signal });
    } else {
      signal?.throwIfAborted();
    }
  },
};

export const faultPoints = [
  'store.beforeAppend',
  'store.afterBlock',
  'store.afterDictionary',
  'drill.afterIntent',
  'drill.afterEffect',
  'drill.beforeProof',
  'load.beforeDrain',
] as const;

export type FaultPoint = typeof faultPoints[number];

export type Boundary = (point: FaultPoint, id: string) => void | Promise<void>;

export const noFaults: Boundary = () => undefined;
