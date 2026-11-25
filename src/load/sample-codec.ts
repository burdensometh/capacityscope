import { ensure, fields, identifier, integer, list, object, oneOf, text } from '../inputs.js';
import type { Visit } from '../fixture/protocol.js';
import type { Attempt, Sample } from './model.js';

const terminalOutcomes = ['ok', 'failed', 'timeout', 'aborted'] as const;
const visitOutcomes = ['ok', 'paused', 'overload', 'dependency', 'unavailable'] as const;

function bool(value: unknown, label: string): boolean {
  ensure(typeof value === 'boolean', label + ' must be boolean');
  return value;
}

function visit(value: unknown): Visit {
  const row = object(value, 'visit');
  fields(row, ['service', 'instance', 'generation', 'path', 'edge', 'fallback', 'units', 'outcome']);
  const path = list(row.path, 'visit path', 32).map(item => text(item, 'visit path component', 180));
  const edge = row.edge === null ? null : identifier(row.edge, 'visit edge');
  const fallback = bool(row.fallback, 'visit fallback');
  ensure(path.length === 0 ? edge === null && !fallback : edge !== null, 'visit path and incoming edge disagree');
  return {
    path, edge, fallback,
    service: identifier(row.service, 'visit service'),
    instance: identifier(row.instance, 'visit instance'),
    generation: identifier(row.generation, 'visit instance generation'),
    units: integer(row.units, 'visit work units', 0, 100),
    outcome: oneOf(row.outcome, 'visit outcome', visitOutcomes),
  };
}

function attempt(value: unknown): Attempt {
  const row = object(value, 'attempt');
  fields(row, ['number', 'started', 'elapsed', 'outcome', 'visits']);
  return {
    number: integer(row.number, 'attempt number', 1, 3),
    started: integer(row.started, 'attempt start offset', 0, Number.MAX_SAFE_INTEGER),
    elapsed: integer(row.elapsed, 'attempt duration', 0, Number.MAX_SAFE_INTEGER),
    outcome: oneOf(row.outcome, 'attempt outcome', terminalOutcomes),
    visits: list(row.visits, 'visits', 300).map(visit),
  };
}

export function sampleRow(value: unknown): Sample {
  const row = object(value, 'sample row');
  fields(row, ['ordinal', 'request', 'entry', 'scheduled', 'outcome', 'reason', 'attempts']);
  const outcome = oneOf(row.outcome, 'sample outcome', [...terminalOutcomes, 'drop'] as const);
  const reason = row.reason === null ? null : oneOf(row.reason, 'drop reason', ['concurrency', 'aborted', 'lateness'] as const);
  const attempts = list(row.attempts, 'attempts', 3).map(attempt);
  ensure(outcome === 'drop' ? reason !== null && attempts.length === 0 : reason === null,
    'sample reason does not match terminal state');
  for (let index = 0; index < attempts.length; index += 1) {
    const value = attempts[index]!;
    ensure(value.number === index + 1, 'attempt numbers must be contiguous');
    const previous = attempts[index - 1];
    ensure(!previous || (previous.outcome !== 'ok' && previous.outcome !== 'aborted' &&
      previous.started <= value.started), 'attempt history continues through a terminal attempt');
  }
  if (outcome !== 'drop' && outcome !== 'aborted') {
    ensure(attempts.at(-1)?.outcome === outcome, 'request result differs from its final attempt');
  }
  return {
    ordinal: integer(row.ordinal, 'sample ordinal', 0, 1_000_000),
    request: identifier(row.request, 'logical request'),
    entry: identifier(row.entry, 'entry'),
    scheduled: integer(row.scheduled, 'scheduled offset', 0, Number.MAX_SAFE_INTEGER),
    outcome, reason, attempts,
  };
}
