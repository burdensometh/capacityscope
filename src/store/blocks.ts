import { createReadStream } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { createGunzip, gzipSync } from 'node:zlib';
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
}

async function unpack(input: AsyncIterable<unknown>): Promise<SampleBlock> {
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let tail = '';
  let size = 0;
  let header: Header | undefined;
  const rows: Sample[] = [];
  for await (const chunk of input) {
    const buffer = chunk as Buffer;
    size += buffer.length;
    ensure(size <= maxDecoded, 'sample block expands beyond local limit');
    tail += decoder.decode(buffer, { stream: true });
    let next = tail.indexOf('\n');
    while (next >= 0) {
      const line = JSON.parse(tail.slice(0, next)) as unknown;
      if (!header) {
        header = object(line, 'block header') as unknown as Header;
        ensure(header.kind === 'sample-block' && header.fmt === 1 && typeof header.complete === 'boolean',
          'invalid sample block header');
        integer(header.startedAt, 'sample block start', 0, Number.MAX_SAFE_INTEGER);
        integer(header.duration, 'sample block duration', 0, Number.MAX_SAFE_INTEGER);
      } else {
        ensure(rows.length < rowMaximum, 'sample block contains too many rows');
        const row = sampleRow(line);
        ensure(row.ordinal === rows.length && Array.isArray(row.attempts), 'sample block rows not contiguous');
        rows.push(row);
      }
      tail = tail.slice(next + 1);
      next = tail.indexOf('\n');
    }
    ensure(tail.length <= 1_048_576, 'sample row exceeds line limit');
  }
  ensure(decoder.decode() === '' && tail === '' && header, 'sample block contains an incomplete line');
  const { kind: _, ...block } = header;
  return { ...block, rows };
}

export function sealId(ref: BlockRef): string {
  return fingerprint('capacityscope/block-seal/v1', ref);
}
