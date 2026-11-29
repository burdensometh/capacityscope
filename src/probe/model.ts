import { ensure, fields, identifier, integer, list, object, unique } from '../inputs.js';
import { shares } from '../topology/model.js';
import type { EntryShare } from '../topology/model.js';
import { requestsIn } from '../load/model.js';

/**
 * A feedback capacity probe declares every shared limit up front:
 * the fixed entry mix, the rate ladder, the per-rung duration, the
 * in-flight concurrency ceiling, the attempt timeout and the retry cap.
 * Every stage and every retry draws from this single declaration.
 */
export interface ProbeBudget {
  shares: EntryShare[];
  /** Distinct, ascending rate rungs offered to the same entry mix. */
  rates: number[];
  durationMs: number;
  concurrency: number;
  timeoutMs: number;
  maxAttempts: number;
  /** Minimum successful request fraction (ppm) for a stage to count as passing. */
  passPpm: number;
  /** Minimum scheduled requests a stage must cover before it may move a boundary. */
  minRequests: number;
}

export interface ProbePlan extends ProbeBudget {
  id: string;
  graph: string;
  revision: number;
}

export function probePlan(input: unknown): ProbePlan {
  const row = object(input, 'capacity probe');
  fields(row, [
    'id', 'graph', 'revision', 'shares', 'rates', 'durationMs',
    'concurrency', 'timeoutMs', 'maxAttempts', 'passPpm', 'minRequests',
  ]);
  const rates = list(row.rates, 'probe rate ladder', 24, 2).map(raw =>
    integer(raw, 'probe rate', 1, 200));
  unique(rates, value => String(value), 'probe rate');
  rates.sort((a, b) => a - b);
  const durationMs = integer(row.durationMs ?? 1_000, 'probe stage duration', 100, 20_000);
  const maxAttempts = integer(row.maxAttempts ?? 1, 'max attempts', 1, 3);
  const rungs = rates.map(rate => ({ rate, requests: requestsIn({ rate, durationMs }) }));
  const totalRequests = rungs.reduce((sum, rung) => sum + rung.requests, 0);
  const totalDuration = rates.length * durationMs;
  // The shared, pre-declared budget: request count, elapsed time and attempt ceiling.
  ensure(totalDuration <= 30_000 && totalRequests * maxAttempts <= 2_000,
    'probe exceeds the shared request or time budget');
  const minRequests = integer(row.minRequests ?? 2, 'minimum stage coverage', 1, 200);
  ensure(rungs.every(rung => rung.requests >= 1), 'probe rung schedules no requests');
  // The shared declaration must give every rung enough traffic to be eligible.
  // A rung that structurally cannot reach minRequests would be permanently
  // insufficient, so reject the plan up front instead of sealing a dead rung.
  ensure(rungs.every(rung => rung.requests >= minRequests),
    'probe duration is too short for the declared minimum stage coverage');
  return {
    id: identifier(row.id, 'probe id'),
    graph: identifier(row.graph, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    shares: shares(row.shares),
    rates,
    durationMs,
    concurrency: integer(row.concurrency ?? 8, 'in-flight limit', 1, 32),
    timeoutMs: integer(row.timeoutMs ?? 900, 'per-attempt timeout', 20, 4_000),
    maxAttempts,
    passPpm: integer(row.passPpm ?? 1_000_000, 'pass threshold', 1, 1_000_000),
    minRequests,
  };
}
