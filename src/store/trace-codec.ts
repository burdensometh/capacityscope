import { ensure, fields, identifier, integer, list, object, text } from '../inputs.js';
import type { Sample, SampleBlock } from '../load/model.js';
import { sampleRow } from '../load/sample-codec.js';

/**
 * Compact trace encoding (block format 2).
 *
 * Repeated service names, instance generations, edges, entries and call paths
 * are written once into a shared trace dictionary.  Each sample row then stores
 * small integer references instead of repeating the strings for every visit.
 * A block always needs its dictionary: the dictionary is the "decode material"
 * published alongside the compressed block.
 */

export const compactBlockFmt = 2;
export const compactDictionaryFmt = 1;

export const tableNames = [
  'services', 'instances', 'generations', 'paths', 'edges', 'entries', 'outcomes', 'visitOutcomes', 'reasons',
] as const;

export type TableName = typeof tableNames[number];

export interface TraceTables {
  services: string[];
  instances: string[];
  generations: string[];
  paths: string[][];
  edges: string[];
  entries: string[];
  outcomes: string[];
  visitOutcomes: string[];
  reasons: string[];
}

export interface DictionaryRef {
  digest: string;
  bytes: number;
}

export interface CompactParts {
  /** NDJSON lines of the dictionary (without trailing newlines). */
  dictionary: string[];
  /** NDJSON lines of the row portion of the block (without trailing newlines). */
  rows: string[];
  meta: Omit<SampleBlock, 'rows'>;
}

interface InternTable {
  readonly values: (string | string[])[];
  readonly ids: Map<string, number>;
}

class Builder {
  private readonly tables = new Map<TableName, InternTable>();

  constructor() {
    for (const name of tableNames) {
      this.tables.set(name, { values: [], ids: new Map() });
    }
  }

  intern(name: TableName, value: string | string[]): number {
    const table = this.tables.get(name)!;
    const key = typeof value === 'string' ? value : JSON.stringify(value);
    const known = table.ids.get(key);
    if (known !== undefined) {
      return known;
    }
    const id = table.values.length;
    ensure(id < 1_000_000, 'trace dictionary exceeds local entry limit');
    table.values.push(value);
    table.ids.set(key, id);
    return id;
  }

  read(name: TableName): (string | string[])[] {
    return this.tables.get(name)!.values;
  }
}

function encodeAttempt(attempt: Sample['attempts'][number], table: Builder): unknown {
  return [
    attempt.number,
    attempt.started,
    attempt.elapsed,
    table.intern('outcomes', attempt.outcome),
    attempt.visits.map(visit => [
      table.intern('services', visit.service),
      table.intern('instances', visit.instance),
      table.intern('generations', visit.generation),
      table.intern('paths', visit.path),
      visit.edge === null ? -1 : table.intern('edges', visit.edge),
      visit.fallback ? 1 : 0,
      visit.units,
      table.intern('visitOutcomes', visit.outcome),
    ]),
  ];
}

function encodeSample(sample: Sample, table: Builder): unknown {
  return [
    sample.ordinal,
    sample.request,
    table.intern('entries', sample.entry),
    sample.scheduled,
    table.intern('outcomes', sample.outcome),
    sample.reason === null ? -1 : table.intern('reasons', sample.reason),
    sample.attempts.map(attempt => encodeAttempt(attempt, table)),
  ];
}

/** Split a logical block into dictionary lines, compact row lines and its metadata. */
export function encodeCompact(block: SampleBlock): CompactParts {
  const { rows, ...meta } = block;
  const table = new Builder();
  const encoded = rows.map(row => encodeSample(row, table));
  const dictionary = [JSON.stringify({ kind: 'sample-dictionary', fmt: compactDictionaryFmt })];
  for (let code = 0; code < tableNames.length; code += 1) {
    const name = tableNames[code]!;
    const values = table.read(name);
    // Chunk wide tables so no single NDJSON line can grow past the row limit.
    for (let start = 0; start < values.length; start += 512) {
      dictionary.push(JSON.stringify([code, values.slice(start, start + 512)]));
    }
  }
  return { dictionary, rows: encoded.map(row => JSON.stringify(row)), meta };
}

/** Header line for a compact block, pointing at its dictionary. */
export function compactHeader(meta: Omit<SampleBlock, 'rows'>, dictionary: DictionaryRef): string {
  return JSON.stringify({
    kind: 'sample-block',
    fmt: compactBlockFmt,
    run: meta.run,
    stage: meta.stage,
    graphHash: meta.graphHash,
    startedAt: meta.startedAt,
    duration: meta.duration,
    complete: meta.complete,
    dictionary: { digest: dictionary.digest, bytes: dictionary.bytes },
  });
}

function emptyTables(): TraceTables {
  return {
    services: [], instances: [], generations: [], paths: [], edges: [],
    entries: [], outcomes: [], visitOutcomes: [], reasons: [],
  };
}

const maximumTableEntries = 1_000_000;

/**
 * Read a dictionary from decoded NDJSON values.  The first value is the
 * dictionary header; every later value appends one string table, or one path
 * table, to the matching dictionary table.
 */
export function decodeDictionary(values: Iterable<unknown>): TraceTables {
  const tables = emptyTables();
  const seen = new Map<TableName, Set<string>>();
  for (const name of tableNames) {
    seen.set(name, new Set());
  }
  let header = false;
  for (const value of values) {
    if (!header) {
      const row = object(value, 'trace dictionary header');
      fields(row, ['kind', 'fmt']);
      ensure(row.kind === 'sample-dictionary' && row.fmt === compactDictionaryFmt, 'invalid trace dictionary header');
      header = true;
      continue;
    }
    ensure(Array.isArray(value) && value.length === 2, 'invalid trace dictionary entry');
    const code = integer(value[0], 'trace dictionary table', 0, tableNames.length - 1);
    const name = tableNames[code]!;
    const target = tables[name] as unknown[];
    const raw = value[1];
    if (name === 'paths') {
      ensure(Array.isArray(raw), 'invalid trace dictionary path table');
      for (const entry of raw) {
        ensure(target.length < maximumTableEntries, 'trace dictionary contains too many entries');
        const decoded = list(entry, 'trace dictionary path', 32).map(item => text(item, 'trace dictionary path component', 180));
        const known = seen.get(name)!;
        const key = JSON.stringify(decoded);
        ensure(!known.has(key), 'trace dictionary contains a duplicate entry');
        known.add(key);
        target.push(decoded);
      }
    } else {
      ensure(Array.isArray(raw), 'invalid trace dictionary value table');
      for (const entry of raw) {
        ensure(target.length < maximumTableEntries, 'trace dictionary contains too many entries');
        const decoded = text(entry, 'trace dictionary value', 180);
        const known = seen.get(name)!;
        ensure(!known.has(decoded), 'trace dictionary contains a duplicate entry');
        known.add(decoded);
        target.push(decoded);
      }
    }
  }
  ensure(header, 'trace dictionary is empty');
  return tables;
}

function pick<T>(table: readonly T[], value: unknown, label: string): T {
  ensure(table.length > 0, 'compact block references an empty ' + label + ' table');
  const index = integer(value, label + ' index', 0, table.length - 1);
  return table[index]!;
}

function optionalPick<T>(table: readonly T[], value: unknown, label: string): T | null {
  if (table.length === 0) {
    ensure(integer(value, label + ' index', -1, -1) === -1, 'compact block references an empty ' + label + ' table');
    return null;
  }
  const index = integer(value, label + ' index', -1, table.length - 1);
  return index === -1 ? null : table[index]!;
}

function decodeVisit(value: unknown, tables: TraceTables): Sample['attempts'][number]['visits'][number] {
  ensure(Array.isArray(value) && value.length === 8, 'compact visit must have eight fields');
  const [service, instance, generation, path, edge, fallback, units, outcome] = value;
  const flags = integer(fallback, 'compact visit fallback', 0, 1);
  return {
    service: pick(tables.services, service, 'visit service'),
    instance: pick(tables.instances, instance, 'visit instance'),
    generation: pick(tables.generations, generation, 'visit generation'),
    path: pick(tables.paths, path, 'visit path').slice(),
    edge: optionalPick(tables.edges, edge, 'visit edge'),
    fallback: flags === 1,
    units: integer(units, 'visit work units', 0, 100),
    outcome: pick(tables.visitOutcomes, outcome, 'visit outcome') as Sample['attempts'][number]['visits'][number]['outcome'],
  };
}

function decodeAttempt(value: unknown, tables: TraceTables): Sample['attempts'][number] {
  ensure(Array.isArray(value) && value.length === 5, 'compact attempt must have five fields');
  const [number, started, elapsed, outcome, visits] = value;
  return {
    number: integer(number, 'attempt number', 1, 3),
    started: integer(started, 'attempt start offset', 0, Number.MAX_SAFE_INTEGER),
    elapsed: integer(elapsed, 'attempt duration', 0, Number.MAX_SAFE_INTEGER),
    outcome: pick(tables.outcomes, outcome, 'attempt outcome') as Sample['attempts'][number]['outcome'],
    visits: list(visits, 'visits', 300).map(visit => decodeVisit(visit, tables)),
  };
}

/** Decode one compact row (a JSON array) back into its logical sample. */
export function decodeCompactRow(value: unknown, tables: TraceTables): Sample {
  ensure(Array.isArray(value) && value.length === 7, 'compact sample row must have seven fields');
  const [ordinal, request, entry, scheduled, outcome, reason, attempts] = value;
  const decoded = {
    ordinal: integer(ordinal, 'sample ordinal', 0, 1_000_000),
    request: identifier(request, 'logical request'),
    entry: pick(tables.entries, entry, 'entry'),
    scheduled: integer(scheduled, 'scheduled offset', 0, Number.MAX_SAFE_INTEGER),
    outcome: pick(tables.outcomes, outcome, 'sample outcome'),
    reason: optionalPick(tables.reasons, reason, 'drop reason'),
    attempts: list(attempts, 'attempts', 3).map(attempt => decodeAttempt(attempt, tables)),
  };
  // sampleRow re-applies the full v1 logical validation rules.
  return sampleRow(decoded);
}

/** Parse a compact block header (the first NDJSON line). */
export interface CompactHeader {
  fmt: 2;
  run: string;
  stage: string;
  graphHash: string;
  startedAt: number;
  duration: number;
  complete: boolean;
  dictionary: DictionaryRef;
}

export function decodeCompactHeader(value: unknown): CompactHeader {
  const row = object(value, 'block header');
  fields(row, ['kind', 'fmt', 'run', 'stage', 'graphHash', 'startedAt', 'duration', 'complete', 'dictionary']);
  ensure(row.kind === 'sample-block' && row.fmt === compactBlockFmt && typeof row.complete === 'boolean',
    'invalid compact sample block header');
  const dictionary = object(row.dictionary, 'block dictionary reference');
  fields(dictionary, ['digest', 'bytes']);
  ensure(typeof dictionary.digest === 'string' && /^[a-f0-9]{64}$/.test(dictionary.digest),
    'invalid block dictionary digest');
  return {
    fmt: compactBlockFmt,
    run: identifier(row.run, 'block run'),
    stage: identifier(row.stage, 'block stage'),
    graphHash: identifier(row.graphHash, 'block graph hash'),
    startedAt: integer(row.startedAt, 'sample block start', 0, Number.MAX_SAFE_INTEGER),
    duration: integer(row.duration, 'sample block duration', 0, Number.MAX_SAFE_INTEGER),
    complete: row.complete,
    dictionary: {
      digest: dictionary.digest,
      bytes: integer(dictionary.bytes, 'block dictionary size', 1, 24 * 1024 * 1024),
    },
  };
}
