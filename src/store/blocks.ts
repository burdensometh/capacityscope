import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip, gzipSync, gunzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { digest, ensure, fingerprint, integer, object } from '../inputs.js';
import { atomicWrite } from './atomic.js';
import type { Sample, SampleBlock } from '../load/model.js';
import { sampleRow } from '../load/sample-codec.js';
import {
  compactHeader, decodeCompactHeader, decodeCompactRow, decodeDictionary, encodeCompact,
} from './trace-codec.js';
import type { DictionaryRef, TraceTables } from './trace-codec.js';
import type { Boundary } from '../clock.js';
import { noFaults } from '../clock.js';

const maxCompressed = 24 * 1024 * 1024;
const maxDecoded = 256 * 1024 * 1024;
const rowMaximum = 1_000_000;

export const v1Encoding = 'gzip-ndjson-v1' as const;
export const v2Encoding = 'gzip-ndjson-v2' as const;
export const compactEncoding = v2Encoding;
export const blockEncodings = [v1Encoding, v2Encoding] as const;
export type BlockEncoding = typeof v1Encoding | typeof v2Encoding;

export function isCompactEncoding(value: unknown): boolean {
  return value === v2Encoding || (typeof value === 'string' && compactAliases.has(value));
}

const compactAliases = new Set([
  'gzip-ndjson-v2', 'compact', 'compact-v1', 'v2', 'compact-ndjson-v1', 'compact-ndjson-v2',
  'gzip-ndjson-v2-dict', 'gzip-ndjson-v2-dictionary',
]);

export interface BlockRef {
  digest: string;
  rows: number;
  bytes: number;
  stage: string;
  run: string;
  graphHash: string;
  encoding: BlockEncoding;
  /** Present for compact blocks: the content-addressed decode material. */
  dictionary?: DictionaryRef | string;
  /** Flat aliases for the dictionary reference, accepted on read. */
  dictionaryDigest?: string;
  dictionaryBytes?: number;
}

/** Resolve the decode material referenced by a block seal, in any accepted form. */
export function dictionaryOf(ref: BlockRef): DictionaryRef | null {
  if (typeof ref.dictionary === 'string') {
    ensure(Number.isSafeInteger(ref.dictionaryBytes) && (ref.dictionaryBytes as number) > 0,
      'compact sample block is missing its dictionary size');
    return { digest: ref.dictionary, bytes: ref.dictionaryBytes as number };
  }
  if (ref.dictionary !== undefined) {
    return ref.dictionary;
  }
  if (ref.dictionaryDigest !== undefined) {
    ensure(Number.isSafeInteger(ref.dictionaryBytes) && (ref.dictionaryBytes as number) > 0,
      'compact sample block is missing its dictionary size');
    return { digest: ref.dictionaryDigest, bytes: ref.dictionaryBytes as number };
  }
  return null;
}

interface Header extends Omit<SampleBlock, 'rows'> {
  kind: 'sample-block';
}

export function normalizeEncoding(value: unknown): BlockEncoding {
  if (value === undefined || value === null || value === v1Encoding || value === 'v1') {
    return v1Encoding;
  }
  if (typeof value === 'string' && compactAliases.has(value)) {
    return v2Encoding;
  }
  if (typeof value === 'boolean') {
    return value ? v2Encoding : v1Encoding;
  }
  ensure(false, 'unsupported sample block encoding');
  return v1Encoding;
}

export interface BlockStoreOptions {
  encoding?: BlockEncoding | string | boolean;
  compact?: boolean;
  boundary?: Boundary;
}

interface WriteOptions {
  encoding?: BlockEncoding | string | boolean;
  compact?: boolean;
}

function writeEncoding(options: BlockEncoding | string | boolean | WriteOptions | undefined): BlockEncoding | undefined {
  if (options === undefined) {
    return undefined;
  }
  if (typeof options === 'object' && options !== null) {
    if (options.compact !== undefined) {
      return normalizeEncoding(options.compact);
    }
    return options.encoding === undefined ? undefined : normalizeEncoding(options.encoding);
  }
  return normalizeEncoding(options);
}

export function encodeBlock(block: SampleBlock): Buffer {
  const { rows, ...rest } = block;
  const header: Header = { kind: 'sample-block', ...rest };
  const lines = [JSON.stringify(header), ...rows.map(row => JSON.stringify(row))];
  return gzipSync(lines.join('\n') + '\n');
}

/** Encode a logical block into its compact row file and its dictionary file. */
export function encodeCompactParts(block: SampleBlock): { block: Buffer; dictionary: Buffer } {
  const parts = encodeCompact(block);
  const dictionary = gzipSync(parts.dictionary.join('\n') + '\n');
  const rows = gzipSync([compactHeader(parts.meta, { digest: digest(dictionary), bytes: dictionary.length }), ...parts.rows].join('\n') + '\n');
  return { block: rows, dictionary };
}

/** Alias for callers that name the compact encoder directly. */
export const encodeCompactBlock = encodeCompactParts;

/** Decode a compact block given both its row file and dictionary file. */
export function decodeCompactBlock(block: Buffer, dictionary: Buffer): SampleBlock {
  const values = lines(gunzipSync(dictionary), 'trace dictionary');
  const tables = decodeDictionary(values);
  const rows = lines(gunzipSync(block), 'compact sample block');
  ensure(rows.length > 0, 'sample block contains an incomplete line');
  const header = decodeCompactHeader(rows[0]);
  const samples: Sample[] = [];
  for (let index = 1; index < rows.length; index += 1) {
    ensure(samples.length < rowMaximum, 'sample block contains too many rows');
    const row = decodeCompactRow(rows[index], tables);
    ensure(row.ordinal === samples.length && Array.isArray(row.attempts), 'sample block rows not contiguous');
    samples.push(row);
  }
  const { fmt: _, dictionary: __, ...meta } = header;
  return { ...meta, fmt: 1, rows: samples };
}

export class BlockStore {
  readonly encoding: BlockEncoding;
  private readonly boundary: Boundary;

  constructor(readonly dir: string, options: BlockStoreOptions | BlockEncoding | string | boolean = {}) {
    if (typeof options === 'object' && options !== null) {
      this.encoding = options.compact === undefined ? normalizeEncoding(options.encoding) : normalizeEncoding(options.compact);
      this.boundary = options.boundary ?? noFaults;
    } else {
      this.encoding = normalizeEncoding(options);
      this.boundary = noFaults;
    }
  }

  path(hash: string): string {
    ensure(/^[a-f0-9]{64}$/.test(hash), 'invalid block digest');
    return join(this.dir, hash + '.ndjson.gz');
  }

  dictionaryPath(hash: string): string {
    ensure(/^[a-f0-9]{64}$/.test(hash), 'invalid block dictionary digest');
    return join(this.dir, hash + '.dict.ndjson.gz');
  }

  async write(block: SampleBlock, options?: BlockEncoding | string | boolean | WriteOptions): Promise<BlockRef> {
    const selected = writeEncoding(options) ?? this.encoding;
    return selected === v2Encoding ? this.writeCompact(block) : this.writeV1(block);
  }

  private async writeV1(block: SampleBlock): Promise<BlockRef> {
    const bytes = encodeBlock(block);
    ensure(bytes.length <= maxCompressed, 'sample block exceeds size limit');
    const hash = digest(bytes);
    await this.put(this.path(hash), bytes, hash, 'existing sample block digest does not match');
    return {
      digest: hash, rows: block.rows.length, bytes: bytes.length, stage: block.stage, run: block.run,
      graphHash: block.graphHash, encoding: v1Encoding,
    };
  }

  private async writeCompact(block: SampleBlock): Promise<BlockRef> {
    const { block: encodedBlock, dictionary } = encodeCompactParts(block);
    ensure(encodedBlock.length <= maxCompressed && dictionary.length <= maxCompressed,
      'sample block exceeds size limit');
    const dictionaryDigest = digest(dictionary);
    await this.put(this.dictionaryPath(dictionaryDigest), dictionary, dictionaryDigest,
      'existing sample dictionary digest does not match');
    await this.boundary('store.afterDictionary', block.run + '/' + block.stage);
    const hash = digest(encodedBlock);
    await this.put(this.path(hash), encodedBlock, hash, 'existing sample block digest does not match');
    return {
      digest: hash, rows: block.rows.length, bytes: encodedBlock.length, stage: block.stage, run: block.run,
      graphHash: block.graphHash, encoding: v2Encoding,
      dictionary: { digest: dictionaryDigest, bytes: dictionary.length },
    };
  }

  private async put(path: string, bytes: Buffer, hash: string, mismatch: string): Promise<void> {
    const present = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (present === null) {
      await atomicWrite(path, bytes);
    } else {
      ensure(digest(present) === hash, mismatch);
    }
  }

  async read(ref: BlockRef): Promise<SampleBlock> {
    if (isCompactEncoding(ref.encoding)) {
      return this.readCompact(ref);
    }
    ensure(ref.encoding === v1Encoding, 'unsupported sample block encoding');
    ensure(Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxCompressed, 'invalid compressed block size');
    const result = await unpackV1(this.stream(this.path(ref.digest), ref.digest, ref.bytes, 'sample block'));
    ensure(result.stage === ref.stage && result.run === ref.run && result.rows.length === ref.rows &&
      result.graphHash === ref.graphHash, 'sample block does not match its seal');
    return result;
  }

  private async readCompact(ref: BlockRef): Promise<SampleBlock> {
    ensure(Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxCompressed, 'invalid compressed block size');
    const dictionary = dictionaryOf(ref);
    ensure(dictionary && typeof dictionary.digest === 'string' && /^[a-f0-9]{64}$/.test(dictionary.digest) &&
      Number.isSafeInteger(dictionary.bytes) && dictionary.bytes > 0 && dictionary.bytes <= maxCompressed,
    'compact sample block is missing its dictionary');
    const decodedDictionary = this.stream(this.dictionaryPath(dictionary.digest), dictionary.digest,
      dictionary.bytes, 'trace dictionary');
    const tables = decodeDictionary(await collect(decodedDictionary));
    const decodedBlock = this.stream(this.path(ref.digest), ref.digest, ref.bytes, 'sample block');
    const result = await unpackCompact(decodedBlock, tables, dictionary);
    ensure(result.stage === ref.stage && result.run === ref.run && result.rows.length === ref.rows &&
      result.graphHash === ref.graphHash, 'sample block does not match its seal');
    return result;
  }

  /**
   * Open a content-addressed gzip file.  Compressed bytes are checked against
   * both the sealed digest and byte count; decoded chunks are yielded under the
   * global decoded-size limit.
   */
  private async *stream(path: string, hash: string, bytes: number, label: string): AsyncGenerator<Buffer> {
    const source = createReadStream(path);
    const gunzip = createGunzip();
    let observed = 0;
    let decoded = 0;
    const sha = createHash('sha256');
    source.on('data', value => {
      const chunk = value as Buffer;
      sha.update(chunk);
      observed += chunk.length;
      if (observed > bytes) {
        source.destroy(new Error(label + ' is larger than its seal'));
      }
    });
    source.on('error', error => gunzip.destroy(error));
    source.pipe(gunzip);
    try {
      for await (const value of gunzip) {
        decoded += (value as Buffer).length;
        ensure(decoded <= maxDecoded, label + ' expands beyond local limit');
        yield value as Buffer;
      }
      ensure(observed === bytes && sha.digest('hex') === hash, label + ' checksum does not match');
    } finally {
      source.destroy();
      gunzip.destroy();
    }
  }
}

async function collect(input: AsyncIterable<Buffer>): Promise<unknown[]> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let tail = '';
  const values: unknown[] = [];
  for await (const chunk of input) {
    tail += decoder.decode(chunk, { stream: true });
    let next = tail.indexOf('\n');
    while (next >= 0) {
      ensure(next <= 1_048_576, 'sample row exceeds line limit');
      values.push(JSON.parse(tail.slice(0, next)) as unknown);
      tail = tail.slice(next + 1);
      next = tail.indexOf('\n');
    }
    ensure(tail.length <= 1_048_576, 'sample row exceeds line limit');
  }
  ensure(decoder.decode() === '' && tail === '', 'sample block contains an incomplete line');
  return values;
}

async function unpackV1(input: AsyncIterable<Buffer>): Promise<SampleBlock> {
  const values = await collect(input);
  ensure(values.length > 0, 'sample block contains an incomplete line');
  const header = object(values[0], 'block header') as unknown as Header;
  ensure(header.kind === 'sample-block' && header.fmt === 1 && typeof header.complete === 'boolean',
    'invalid sample block header');
  integer(header.startedAt, 'sample block start', 0, Number.MAX_SAFE_INTEGER);
  integer(header.duration, 'sample block duration', 0, Number.MAX_SAFE_INTEGER);
  const rows: Sample[] = [];
  for (let index = 1; index < values.length; index += 1) {
    ensure(rows.length < rowMaximum, 'sample block contains too many rows');
    const row = sampleRow(values[index]);
    ensure(row.ordinal === rows.length && Array.isArray(row.attempts), 'sample block rows not contiguous');
    rows.push(row);
  }
  const { kind: _, ...block } = header;
  return { ...block, rows };
}

export async function unpackCompact(input: AsyncIterable<Buffer>, tables: TraceTables, expected?: DictionaryRef): Promise<SampleBlock> {
  const values = await collect(input);
  ensure(values.length > 0, 'sample block contains an incomplete line');
  const header = decodeCompactHeader(values[0]);
  if (expected) {
    ensure(header.dictionary.digest === expected.digest && header.dictionary.bytes === expected.bytes,
      'compact sample block refers to a different dictionary');
  }
  const rows: Sample[] = [];
  for (let index = 1; index < values.length; index += 1) {
    ensure(rows.length < rowMaximum, 'sample block contains too many rows');
    const row = decodeCompactRow(values[index], tables);
    ensure(row.ordinal === rows.length && Array.isArray(row.attempts), 'sample block rows not contiguous');
    rows.push(row);
  }
  const { fmt: _, dictionary: __, ...block } = header;
  return { ...block, fmt: 1, rows };
}

function lines(bytes: Buffer, label: string): unknown[] {
  ensure(bytes.length <= maxDecoded, label + ' expands beyond local limit');
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  ensure(text.endsWith('\n'), label + ' contains an incomplete line');
  const values: unknown[] = [];
  let start = 0;
  while (start < text.length) {
    const end = text.indexOf('\n', start);
    ensure(end >= 0, label + ' contains an incomplete line');
    ensure(end - start <= 1_048_576, 'sample row exceeds line limit');
    values.push(JSON.parse(text.slice(start, end)) as unknown);
    start = end + 1;
  }
  return values;
}

export function sealId(ref: BlockRef): string {
  return fingerprint('capacityscope/block-seal/v1', ref);
}
