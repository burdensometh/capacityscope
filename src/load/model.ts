import { ensure, fields, identifier, integer, list, object, oneOf } from '../inputs.js';
import { shares } from '../topology/model.js';
import type { EntryShare } from '../topology/model.js';
import type { Visit } from '../fixture/protocol.js';

export interface Pace {
  rate: number;
  durationMs: number;
}

export const traceEncodings = ['v1', 'v2', 'compact', 'gzip-ndjson-v1', 'gzip-ndjson-v2'] as const;
export type TraceEncoding = typeof traceEncodings[number];

export interface LoadRecipe {
  shares: EntryShare[];
  pace: Pace[];
  concurrency: number;
  timeoutMs: number;
  maxAttempts: number;
  /** Optional trace encoding override for this workload. */
  encoding?: TraceEncoding;
}

export interface LoadPlan extends LoadRecipe {
  id: string;
  graph: string;
  revision: number;
}

export interface StagePlan extends LoadRecipe {
  run: string;
  stage: string;
  graphHash: string;
  phase: 'standalone' | 'baseline' | 'degraded' | 'probe' | 'recovery';
}

export interface Attempt {
  number: number;
  started: number;
  elapsed: number;
  outcome: 'ok' | 'failed' | 'timeout' | 'aborted';
  visits: Visit[];
}

export interface Sample {
  ordinal: number;
  request: string;
  entry: string;
  scheduled: number;
  outcome: Attempt['outcome'] | 'drop';
  reason: 'concurrency' | 'aborted' | 'lateness' | null;
  attempts: Attempt[];
}

export interface SampleBlock {
  fmt: 1;
  run: string;
  stage: string;
  graphHash: string;
  startedAt: number;
  duration: number;
  complete: boolean;
  rows: Sample[];
}

export function recipe(input: unknown): LoadRecipe {
  const row = object(input, 'load recipe');
  fields(row, ['shares', 'pace', 'concurrency', 'timeoutMs', 'maxAttempts', 'encoding']);
  const pace = list(row.pace, 'pace schedule', 12, 1).map(raw => {
    const step = object(raw, 'pace rung');
    fields(step, ['rate', 'durationMs']);
    return { rate: integer(step.rate, 'rate', 1, 200), durationMs: integer(step.durationMs, 'duration', 50, 20_000) };
  });
  const elapsed = pace.reduce((sum, rung) => sum + rung.durationMs, 0);
  const maximum = pace.reduce((sum, rung) => sum + requestsIn(rung), 0);
  const maxAttempts = integer(row.maxAttempts ?? 1, 'max attempts', 1, 3);
  ensure(elapsed <= 30_000 && maximum * maxAttempts <= 2_000, 'pace exceeds local time or attempt budget');
  const result: LoadRecipe = {
    shares: shares(row.shares),
    pace,
    concurrency: integer(row.concurrency ?? 8, 'in-flight limit', 1, 32),
    timeoutMs: integer(row.timeoutMs ?? 900, 'per-attempt timeout', 20, 4_000),
    maxAttempts,
  };
  if (row.encoding !== undefined) {
    result.encoding = oneOf(row.encoding, 'trace encoding', traceEncodings);
  }
  return result;
}

export function loadPlan(input: unknown): LoadPlan {
  const row = object(input, 'load run');
  fields(row, ['id', 'graph', 'revision', 'recipe', 'encoding']);
  const base = recipe(row.recipe);
  const encoding = row.encoding === undefined ? base.encoding : oneOf(row.encoding, 'trace encoding', traceEncodings);
  return {
    id: identifier(row.id, 'load run id'),
    graph: identifier(row.graph, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    ...base,
    ...(encoding === undefined ? {} : { encoding }),
  };
}

export function requestsIn(pace: Pace): number {
  return Math.ceil(pace.rate * pace.durationMs / 1_000);
}

export function maxRate(recipe: LoadRecipe): number {
  return Math.max(...recipe.pace.map(rung => rung.rate));
}

export function compactProbe(recipe: LoadRecipe): LoadRecipe {
  const rate = Math.min(10, maxRate(recipe));
  const durationMs = Math.floor(recipe.shares.length * 1_000 / rate);
  return {
    shares: recipe.shares.map(row => ({ entry: row.entry, weight: 1 })),
    pace: [{ rate, durationMs }],
    concurrency: 1,
    timeoutMs: recipe.timeoutMs,
    maxAttempts: 1,
    ...(recipe.encoding === undefined ? {} : { encoding: recipe.encoding }),
  };
}
