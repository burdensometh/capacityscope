import { createReadStream } from 'node:fs';
import { mkdir, open, readFile, unlink } from 'node:fs/promises';
import type { FileHandle } from 'node:fs/promises';
import { dirname } from 'node:path';
import { hostname } from 'node:os';
import { noFaults } from '../clock.js';
import type { Boundary } from '../clock.js';
import { conflict, ensure, fingerprint, integer, message, object, Serial } from '../inputs.js';
import type { Event } from './event.js';
import { syncFolder } from './atomic.js';

export interface Frame {
  v: 1;
  seq: number;
  at: number;
  previous: string | null;
  event: Event;
  digest: string;
}

export interface Prefix {
  seq: number;
  digest: string | null;
  bytes: number;
  torn: number;
}

const limit = 16 * 1024 * 1024;

export function frame(head: Prefix, data: Event, at: number): Frame {
  const row = {
    v: 1 as const,
    seq: head.seq + 1,
    at,
    previous: head.digest,
    event: data,
  };
  return { ...row, digest: fingerprint('capacityscope/run-journal/v1', row) };
}

function decode(bytes: Buffer, head: Prefix): Frame {
  const data = object(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)), 'journal frame');
  const { digest, ...unsigned } = data;
  ensure(data.v === 1 && data.seq === head.seq + 1 && data.previous === head.digest, 'broken journal chain');
  integer(data.at, 'frame receipt time', 0, Number.MAX_SAFE_INTEGER);
  ensure(digest === fingerprint('capacityscope/run-journal/v1', unsigned), 'journal checksum mismatch');
  object(data.event, 'journal event');
  return data as unknown as Frame;
}

type Visit = (frame: Frame) => void | Promise<void>;

export async function readJournal(path: string, consume: Visit, through = Number.MAX_SAFE_INTEGER): Promise<Prefix> {
  const stream = createReadStream(path);
  let head: Prefix = { seq: 0, digest: null, bytes: 0, torn: 0 };
  let bytes = 0;
  let parts: Buffer[] = [];
  try {
    for await (const chunk of stream) {
      const buffer = chunk as Buffer;
      let offset = 0;
      while (offset < buffer.length) {
        const delimiter = buffer.indexOf(10, offset);
        const end = delimiter === -1 ? buffer.length : delimiter;
        const fragment = buffer.subarray(offset, end);
        bytes += fragment.length;
        ensure(bytes <= limit, 'journal frame exceeds maximum size');
        parts.push(fragment);
        if (delimiter === -1) {
          break;
        }
        try {
          const decoded = decode(Buffer.concat(parts, bytes), head);
          await consume(decoded);
          head = { seq: decoded.seq, digest: decoded.digest, bytes: head.bytes + bytes + 1, torn: 0 };
        } catch (error) {
          throw new Error('journal frame ' + (head.seq + 1) + ': ' + message(error));
        }
        if (head.seq === through) {
          return head;
        }
        offset = delimiter + 1;
        bytes = 0;
        parts = [];
      }
    }
  } finally {
    stream.destroy();
  }
  return { ...head, torn: bytes };
}

interface Owner {
  pid: number;
  host: string;
}

async function exclusive(lock: string): Promise<void> {
  const handle = await open(lock, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST') {
      conflict('controller directory already has a writer');
    }
    throw error;
  });
  try {
    const owner: Owner = { pid: process.pid, host: hostname() };
    await handle.writeFile(JSON.stringify(owner));
    await handle.sync();
  } catch (error) {
    await unlink(lock).catch(() => undefined);
    throw error;
  } finally {
    await handle.close();
  }
}

export async function recoverWriter(path: string): Promise<boolean> {
  const lock = path + '.writer';
  const guard = lock + '.recovery';
  await exclusive(guard);
  try {
    const raw = await readFile(lock, 'utf8').catch((error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        return null;
      }
      throw error;
    });
    if (raw === null) {
      return false;
    }
    const owner = JSON.parse(raw) as Owner;
    ensure(owner.host === hostname() && Number.isSafeInteger(owner.pid) && owner.pid > 1,
      'writer owner cannot be determined on this host');
    try {
      process.kill(owner.pid, 0);
      conflict('writer is still alive');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
    if (await readFile(lock, 'utf8') !== raw) {
      conflict('writer lock changed during recovery');
    }
    await unlink(lock);
    return true;
  } finally {
    await unlink(guard);
  }
}

export class Journal {
  private readonly serial = new Serial();
  private failed = false;
  private closing: Promise<void> | undefined;

  private constructor(
    private readonly handle: FileHandle,
    private readonly lock: string,
    private readonly onFrame: Visit,
    private readonly boundary: Boundary,
    private head: Prefix,
  ) {}

  static async open(path: string, consume: Visit, boundary = noFaults): Promise<Journal> {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    const lock = path + '.writer';
    await exclusive(lock);
    let handle: FileHandle | undefined;
    try {
      handle = await open(path, 'a+', 0o600);
      await syncFolder(dirname(path));
      const prefix = await readJournal(path, consume);
      if (prefix.torn > 0) {
        await handle.truncate(prefix.bytes);
        await handle.sync();
      }
      return new Journal(handle, lock, consume, boundary, { ...prefix, torn: 0 });
    } catch (error) {
      await handle?.close().catch(() => undefined);
      await unlink(lock);
      throw error;
    }
  }

  prefix(): Prefix {
    return { ...this.head };
  }

  append(event: Event, at: number): Promise<Frame> {
    if (this.closing) {
      conflict('journal is closing');
    }
    return this.serial.run(async () => {
      if (this.failed) {
        conflict('journal requires recovery before writing');
      }
      const row = frame(this.head, event, at);
      const bytes = Buffer.from(JSON.stringify(row) + '\n');
      ensure(bytes.length - 1 <= limit, 'event exceeds journal limit');
      await this.boundary('store.beforeAppend', event.kind);
      try {
        const written = await this.handle.write(bytes);
        if (written.bytesWritten !== bytes.length) {
          throw new Error('short journal write');
        }
        await this.handle.sync();
        await this.onFrame(row);
        this.head = { seq: row.seq, digest: row.digest, bytes: this.head.bytes + written.bytesWritten, torn: 0 };
        return row;
      } catch (error) {
        this.failed = true;
        throw error;
      }
    });
  }

  close(): Promise<void> {
    this.closing ??= this.serial.run(async () => {
      try {
        await this.handle.close();
      } finally {
        await unlink(this.lock);
      }
    });
    return this.closing;
  }
}
