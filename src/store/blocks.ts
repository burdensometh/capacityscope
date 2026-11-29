import { createReadStream, readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip, gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';
import { digest, ensure, fingerprint, integer, object } from '../inputs.js';
import { atomicWrite } from './atomic.js';
import type { Sample, SampleBlock } from '../load/model.js';
import { sampleRow } from '../load/sample-codec.js';

const maxCompressed = 24 * 1024 * 1024;
const maxDecoded = 256 * 1024 * 1024;
const rowMaximum = 1_000_000;

export interface BlockRef {
  digest: string;
  rows: number;
  bytes: number;
  stage: string;
  run: string;
  graphHash: string;
  encoding: 'gzip-ndjson-v1';
}

interface Header extends Omit<SampleBlock, 'rows'> {
  kind: 'sample-block';
}

export function encodeBlock(block: SampleBlock): Buffer {
  const { rows, ...rest } = block;
  const header: Header = { kind: 'sample-block', ...rest };
  const lines = [JSON.stringify(header), ...rows.map(row => JSON.stringify(row))];
  return gzipSync(lines.join('\n') + '\n');
}

export class BlockStore {
  constructor(readonly dir: string) {}

  path(hash: string): string {
    ensure(/^[a-f0-9]{64}$/.test(hash), 'invalid block digest');
    return join(this.dir, hash + '.ndjson.gz');
  }

  async write(block: SampleBlock): Promise<BlockRef> {
    const bytes = encodeBlock(block);
    ensure(bytes.length <= maxCompressed, 'sample block exceeds size limit');
    const hash = digest(bytes);
    const path = this.path(hash);
    const present = await readFile(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (present === null) {
      await atomicWrite(path, bytes);
    } else {
      ensure(digest(present) === hash, 'existing sample block digest does not match');
    }
    return {
      digest: hash, rows: block.rows.length, bytes: bytes.length, stage: block.stage, run: block.run,
      graphHash: block.graphHash, encoding: 'gzip-ndjson-v1',
    };
  }

  async read(ref: BlockRef): Promise<SampleBlock> {
    ensure(ref.encoding === 'gzip-ndjson-v1', 'unsupported sample block encoding');
    ensure(Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxCompressed, 'invalid compressed block size');
    const path = this.path(ref.digest);
    const stream = createReadStream(path);
    const gunzip = createGunzip();
    let observed = 0;
    const sha = createHash('sha256');
    stream.on('data', value => {
      const chunk = value as Buffer;
      sha.update(chunk);
      observed += chunk.length;
      if (observed > ref.bytes) {
        stream.destroy(new Error('compressed block is larger than its seal'));
      }
    });
    stream.on('error', error => gunzip.destroy(error));
    stream.pipe(gunzip);
    const result = await unpack(gunzip).finally(() => stream.destroy());
    ensure(observed === ref.bytes && sha.digest('hex') === ref.digest, 'sample block checksum does not match');
    ensure(result.stage === ref.stage && result.run === ref.run && result.rows.length === ref.rows &&
      result.graphHash === ref.graphHash, 'sample block does not match its seal');
    return result;
  }

  /**
   * Synchronous counterpart of {@link read} for journal replay, which must stay
   * a single synchronous pass. The same compressed-size and row-count bounds
   * apply, so a block still cannot grow past the local limits.
   */
  readSync(ref: BlockRef): SampleBlock {
    ensure(ref.encoding === 'gzip-ndjson-v1', 'unsupported sample block encoding');
    ensure(Number.isSafeInteger(ref.bytes) && ref.bytes > 0 && ref.bytes <= maxCompressed, 'invalid compressed block size');
    const bytes = readFileSync(this.path(ref.digest));
    ensure(digest(bytes) === ref.digest, 'sample block checksum does not match');
    const decoded = gunzipSync(bytes);
    ensure(decoded.length <= maxDecoded, 'sample block expands beyond local limit');
    const result = unpackSync(decoded);
    ensure(result.stage === ref.stage && result.run === ref.run && result.rows.length === ref.rows &&
      result.graphHash === ref.graphHash, 'sample block does not match its seal');
    return result;
  }
}

function consumeBlockLine(line: unknown, state: {header?: Header; rows: Sample[]}): void {
  if (!state.header) {
    state.header = object(line, 'block header') as unknown as Header;
    ensure(state.header.kind === 'sample-block' && state.header.fmt === 1 &&
      typeof state.header.complete === 'boolean', 'invalid sample block header');
    integer(state.header.startedAt, 'sample block start', 0, Number.MAX_SAFE_INTEGER);
    integer(state.header.duration, 'sample block duration', 0, Number.MAX_SAFE_INTEGER);
  } else {
    ensure(state.rows.length < rowMaximum, 'sample block contains too many rows');
    const row = sampleRow(line);
    ensure(row.ordinal === state.rows.length && Array.isArray(row.attempts), 'sample block rows not contiguous');
    state.rows.push(row);
  }
}

async function unpack(input: AsyncIterable<unknown>): Promise<SampleBlock> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let tail = '';
  let size = 0;
  const state: {header?: Header; rows: Sample[]} = { rows: [] };
  for await (const chunk of input) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    ensure(size <= maxDecoded, 'sample block expands beyond local limit');
    tail += decoder.decode(buffer, { stream: true });
    let next = tail.indexOf('\n');
    while (next >= 0) {
      consumeBlockLine(JSON.parse(tail.slice(0, next)) as unknown, state);
      tail = tail.slice(next + 1);
      next = tail.indexOf('\n');
    }
    ensure(tail.length <= 1_048_576, 'sample row exceeds line limit');
  }
  ensure(decoder.decode() === '' && tail === '' && state.header, 'sample block contains an incomplete line');
  const { kind: _, ...block } = state.header;
  return { ...block, rows: state.rows };
}

function unpackSync(bytes: Uint8Array): SampleBlock {
  const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  ensure(text.endsWith('\n') && text.length <= maxDecoded, 'sample block contains an incomplete line');
  const state: {header?: Header; rows: Sample[]} = { rows: [] };
  for (const line of text.split('\n').slice(0, -1)) {
    ensure(Buffer.byteLength(line) <= 1_048_576, 'sample row exceeds line limit');
    consumeBlockLine(JSON.parse(line) as unknown, state);
  }
  ensure(state.header !== undefined, 'sample block has no header');
  const { kind: _, ...block } = state.header;
  return { ...block, rows: state.rows };
}

export function sealId(ref: BlockRef): string {
  return fingerprint('capacityscope/block-seal/v1', ref);
}
