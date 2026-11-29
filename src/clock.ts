import { readFile } from 'node:fs/promises';
import { setTimeout } from 'node:timers/promises';

export interface Timer {
  monotonic(): number;
  now(): number;
  wait(ms: number, signal?: AbortSignal): Promise<void>;
}

export interface Clock extends Timer {
  bootGeneration(): string;
}

async function kernelBootGeneration(): Promise<string> {
  const raw = await readFile('/proc/sys/kernel/random/boot_id', 'utf8');
  const boot = raw.trim();
  if (!/^[0-9a-fA-F-]{8,}$/.test(boot)) {
    throw new Error('kernel boot id is not available');
  }
  return boot;
}

/**
 * Wall/monotonic timing without a bound boot generation. It backs internal
 * scheduling waits that never need to compare persisted monotonic anchors.
 * Controllers that journal effect budgets use {@link loadSystemClock} instead.
 */
export const systemClock: Timer = {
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

/**
 * Build the production clock bound to this operating-system boot generation.
 * The monotonic reading resets on every boot, so the boot id scopes which
 * persisted monotonic anchors remain comparable after a controller restart.
 */
export async function loadSystemClock(): Promise<Clock> {
  const bootGeneration = await kernelBootGeneration();
  return {
    ...systemClock,
    bootGeneration: () => bootGeneration,
  };
}

export const faultPoints = [
  'store.beforeAppend',
  'store.afterBlock',
  'drill.afterBudget',
  'drill.afterIntent',
  'drill.afterEffect',
  'drill.beforeProof',
  'load.beforeDrain',
] as const;

export type FaultPoint = typeof faultPoints[number];

export type Boundary = (point: FaultPoint, id: string) => void | Promise<void>;

export const noFaults: Boundary = () => undefined;
