import { createHash } from 'node:crypto';
import { ensure, fields, identifier, integer, list, object, oneOf, text } from '../inputs.js';

export interface WorkerState {
  instance: string;
  generation: string;
  rate: number;
  initialRate: number;
  action: string | null;
}

export interface ActionIntent {
  id: string;
  run: string;
  instance: string;
  generation: string;
  expectedRate: number;
  newRate: number;
  operation: 'throttle' | 'pause';
  deadlineUtc: number;
}

export interface ActionReceipt {
  id: string;
  run: string;
  instance: string;
  generation: string;
  effect: 'applied' | 'reverted';
  before: number;
  after: number;
  ordinal: number;
  at: number;
}

export interface Peer {
  instance: string;
  service: string;
  domain: string;
  port: number;
  generation: string;
}

export interface Endpoint {
  instance: string;
  service: string;
}

export interface WorkRequest {
  run: string;
  stage: string;
  entry: string;
  request: string;
  attempt: number;
  class: string;
  path: string[];
}

export interface Visit {
  service: string;
  instance: string;
  generation: string;
  path: string[];
  edge: string | null;
  fallback: boolean;
  units: number;
  outcome: 'ok' | 'paused' | 'overload' | 'dependency' | 'unavailable';
}

export type FailureOutcome = Exclude<Visit['outcome'], 'ok'>;

/**
 * Rank a primary service's per-instance results into one final attribution.
 * The order matches the policy vocabulary (pause, capacity rejection, then
 * application dependency failure) so a decision can be re-derived from visits.
 */
const attributionOrder: readonly FailureOutcome[] = ['paused', 'overload', 'dependency', 'unavailable'];

export function primaryTrigger(outcomes: readonly Visit['outcome'][]): FailureOutcome {
  for (const candidate of attributionOrder) {
    if (outcomes.includes(candidate)) {
      return candidate;
    }
  }
  return 'unavailable';
}

export interface WorkResult {
  run: string;
  stage: string;
  entry: string;
  request: string;
  attempt: number;
  instance: string;
  generation: string;
  outcome: Visit['outcome'];
  visits: Visit[];
}

export function parseWork(value: unknown): WorkRequest {
  const data = object(value, 'work request');
  fields(data, ['run', 'stage', 'entry', 'request', 'attempt', 'class', 'path']);
  return {
    run: identifier(data.run, 'run'),
    stage: identifier(data.stage, 'stage'),
    entry: identifier(data.entry, 'entry'),
    request: identifier(data.request, 'request'),
    attempt: integer(data.attempt, 'attempt', 1, 4),
    class: identifier(data.class, 'class'),
    path: list(data.path, 'call path', 32).map(part => text(part, 'path segment', 180)),
  };
}

export function parseAction(value: unknown): ActionIntent {
  const data = object(value, 'action');
  fields(data, ['id', 'run', 'instance', 'generation', 'expectedRate', 'newRate', 'operation', 'deadlineUtc']);
  const operation = oneOf(data.operation, 'operation', ['throttle', 'pause']);
  const expectedRate = integer(data.expectedRate, 'expected rate', 1, 1_000_000);
  const newRate = integer(data.newRate, 'new rate', 0, expectedRate - 1);
  ensure(operation === 'pause' ? newRate === 0 : newRate > 0, 'operation and target rate disagree');
  return {
    id: identifier(data.id, 'action id'),
    run: identifier(data.run, 'run id'),
    instance: identifier(data.instance, 'instance'),
    generation: identifier(data.generation, 'generation'),
    expectedRate,
    newRate,
    operation,
    deadlineUtc: integer(data.deadlineUtc, 'deadline', 0, Number.MAX_SAFE_INTEGER),
  };
}

export function entropy(text: string): bigint {
  return createHash('sha256').update(text).digest().readBigUInt64LE();
}

export function callCount(coefficient: string, request: WorkRequest, edge: string): number {
  const [whole, fraction] = coefficient.split('.');
  if (fraction === undefined || Number(fraction) === 0) {
    return Number(whole);
  }
  const n = entropy(JSON.stringify([request.request, request.path, edge])) % 1_000_000n;
  return Number(whole) + (n < BigInt(fraction.padEnd(6, '0')) ? 1 : 0);
}
