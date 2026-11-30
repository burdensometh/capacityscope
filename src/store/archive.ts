import { createReadStream, createWriteStream } from 'node:fs';
import { mkdir, readFile, rm, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { createHash } from 'node:crypto';
import { ensure, fingerprint, order } from '../inputs.js';
import { atomicWrite, syncFolder } from './atomic.js';
import { readJournal } from './journal.js';
import type { Frame, Prefix } from './journal.js';
import { journalPath, openRun } from './repository.js';
import { BlockStore, dictionaryOf } from './blocks.js';

interface StoredFile {
  name: string;
  size: number;
  digest: string;
}

interface BlockFile {
  digest: string;
  name: string;
  dictionary: boolean;
}

export interface Manifest {
  format: 'capacityscope.run-archive';
  version: 1;
  prefix: {seq: number; digest: string};
  journal: StoredFile;
  blocks: StoredFile[];
  fingerprint: string;
}

function refs(frames: Frame[]): BlockFile[] {
  const files = new Map<string, BlockFile>();
  for (const { event } of frames) {
    if (event.kind === 'stage.sealed') {
      files.set(event.ref.digest + '.ndjson.gz', {
        digest: event.ref.digest, name: event.ref.digest + '.ndjson.gz', dictionary: false,
      });
      const dictionary = dictionaryOf(event.ref);
      if (dictionary) {
        const name = dictionary.digest + '.dict.ndjson.gz';
        files.set(name, { digest: dictionary.digest, name, dictionary: true });
      }
    }
  }
  return Array.from(files.values()).sort((a, b) => order(a.digest, b.digest) || order(a.name, b.name));
}

async function getFrames(path: string, through?: number): Promise<{prefix: Prefix; frames: Frame[]}> {
  const frames: Frame[] = [];
  const prefix = await readJournal(path, frame => { frames.push(frame); }, through);
  ensure(prefix.torn === 0 && prefix.digest !== null && prefix.seq > 0, 'archive requires a complete nonempty prefix');
  return { prefix, frames };
}

async function hashFile(path: string, name: string): Promise<StoredFile> {
  const hash = createHash('sha256');
  let size = 0;
  for await (const chunk of createReadStream(path)) {
    const bytes = chunk as Buffer;
    hash.update(bytes);
    size += bytes.length;
  }
  return { name, size, digest: hash.digest('hex') };
}

async function copy(source: string, destination: string, length?: number): Promise<void> {
  await pipeline(
    createReadStream(source, length === undefined ? {} : { end: length - 1 }),
    createWriteStream(destination, { flags: 'wx', mode: 0o600 }),
  );
  const { open } = await import('node:fs/promises');
  const fd = await open(destination, 'r');
  try {
    await fd.sync();
  } finally {
    await fd.close();
  }
}

function signature(prefix: Prefix, journal: StoredFile, blocks: StoredFile[]): Manifest {
  ensure(prefix.digest !== null, 'missing archive head');
  const data = {
    format: 'capacityscope.run-archive' as const, version: 1 as const,
    prefix: { seq: prefix.seq, digest: prefix.digest },
    journal, blocks,
  };
  return { ...data, fingerprint: fingerprint('capacityscope/archive/v1', data) };
}

async function reserved<T>(destination: string, produce: (folder: string) => Promise<T>): Promise<T> {
  const absolute = resolve(destination);
  await mkdir(absolute, { mode: 0o700 });
  try {
    const result = await produce(absolute);
    await syncFolder(absolute);
    return result;
  } catch (error) {
    await rm(absolute, { recursive: true, force: true });
    throw error;
  }
}

export async function exportV1Run(root: string, directory: string, through?: number): Promise<Manifest> {
  const source = journalPath(root);
  const selected = await openRun(root, through);
  const { prefix, frames } = await getFrames(source, selected.prefix.seq);
  ensure(selected.prefix.digest === prefix.digest, 'journal replaced while selecting archive prefix');
  return reserved(directory, async destination => {
    await mkdir(join(destination, 'samples'), { mode: 0o700 });
    const journalName = 'history.v1.jsonl';
    const destinationJournal = join(destination, journalName);
    const src = new BlockStore(join(root, 'samples'));
    const dest = new BlockStore(join(destination, 'samples'));
    const blocks: StoredFile[] = [];
    for (const file of refs(frames)) {
      const from = file.dictionary ? src.dictionaryPath(file.digest) : src.path(file.digest);
      const to = file.dictionary ? dest.dictionaryPath(file.digest) : dest.path(file.digest);
      await copy(from, to);
      const record = await hashFile(to, file.name);
      ensure(record.digest === file.digest, 'archived block differs from its seal');
      blocks.push(record);
    }
    // The journal is the readable boundary; publish it only after every block
    // and decode material it references is present in the destination.
    await copy(source, destinationJournal, prefix.bytes);
    const verified = await openRun(destination);
    ensure(verified.prefix.digest === prefix.digest && verified.prefix.seq === prefix.seq,
      'archived journal changed during source copy');
    const manifest = signature(prefix, await hashFile(destinationJournal, journalName), blocks);
    await atomicWrite(join(destination, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return manifest;
  });
}

export async function verifyArchive(root: string): Promise<Manifest> {
  const path = join(root, 'manifest.json');
  ensure((await stat(path)).size <= 8 * 1024 * 1024, 'archive manifest exceeds local size limit');
  const raw = JSON.parse(await readFile(path, 'utf8')) as Manifest;
  ensure(raw.format === 'capacityscope.run-archive' && raw.version === 1, 'unsupported archive format');
  ensure(raw.journal.name === 'history.v1.jsonl' && Array.isArray(raw.blocks), 'invalid manifest naming');
  const { prefix, frames } = await getFrames(journalPath(root));
  const actual = [];
  const store = new BlockStore(join(root, 'samples'));
  for (const file of refs(frames)) {
    const path = file.dictionary ? store.dictionaryPath(file.digest) : store.path(file.digest);
    const row = await hashFile(path, file.name);
    ensure(row.digest === file.digest, 'block content differs from manifest');
    actual.push(row);
  }
  const expected = signature(prefix, await hashFile(journalPath(root), raw.journal.name), actual);
  ensure(fingerprint('manifest', expected) === fingerprint('manifest', raw), 'archive manifest differs from its contents');
  await openRun(root);
  return expected;
}

export async function importV1Run(source: string, destination: string): Promise<Manifest> {
  const manifest = await verifyArchive(source);
  return reserved(destination, async root => {
    const blocks = join(root, 'samples');
    await mkdir(blocks, { mode: 0o700 });
    for (const item of manifest.blocks) {
      await copy(join(source, 'samples', item.name), join(blocks, item.name));
    }
    await syncFolder(blocks);
    const temporary = join(root, '.incoming');
    await mkdir(temporary, { mode: 0o700 });
    await copy(journalPath(source), join(temporary, manifest.journal.name));
    const incoming = await hashFile(join(temporary, manifest.journal.name), manifest.journal.name);
    ensure(incoming.digest === manifest.journal.digest, 'archive source changed during import');
    const { rename } = await import('node:fs/promises');
    await rename(join(temporary, manifest.journal.name), journalPath(root));
    await rm(temporary, { recursive: true });
    await atomicWrite(join(root, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
    return verifyArchive(root);
  });
}
