import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ensure, order } from '../inputs.js';
import type { BlockRef } from './blocks.js';
import { dictionaryOf } from './blocks.js';
import { readJournal } from './journal.js';
import { journalPath } from './repository.js';

interface CoverageRecord {
  name: string;
  bytes: number;
}

export interface ArchiveCoverage {
  prefix: number;
  referenced: number;
  dictionaries: number;
  activeBytes: number;
  unattached: CoverageRecord[];
  missing: string[];
  missingDictionaries: string[];
  incomplete: {run: string; stage: string}[];
}

const blockName = /^([a-f0-9]{64})\.ndjson\.gz$/;
const dictionaryName = /^([a-f0-9]{64})\.dict\.ndjson\.gz$/;

export async function archiveCoverage(root: string, through: number): Promise<ArchiveCoverage> {
  ensure(Number.isSafeInteger(through) && through >= 0, 'invalid committed prefix');
  const referenced = new Map<string, BlockRef>();
  const dictionaries = new Map<string, number>();
  const openStages = new Map<string, {run: string; stage: string}>();
  if (through !== 0) {
    const prefix = await readJournal(journalPath(root), frame => {
      const event = frame.event;
      if (event.kind === 'stage.started') {
        const { run, stage } = event.plan;
        openStages.set(run + '/' + stage, { run, stage });
      } else if (event.kind === 'stage.sealed') {
        referenced.set(event.ref.digest, event.ref);
        const dictionary = dictionaryOf(event.ref);
        if (dictionary) {
          dictionaries.set(dictionary.digest, dictionary.bytes);
        }
        openStages.delete(event.ref.run + '/' + event.ref.stage);
      }
    }, through);
    ensure(prefix.seq === through, 'archive coverage requires a durable prefix');
  }

  const folder = join(root, 'samples');
  const items = await readdir(folder, { withFileTypes: true }).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') {
      return [];
    }
    throw error;
  });
  const files = items.filter(row => row.isFile());
  const blockIds = new Set<string>();
  const dictionaryIds = new Set<string>();
  for (const row of files) {
    const block = blockName.exec(row.name);
    if (block) {
      blockIds.add(block[1]!);
      continue;
    }
    const dictionary = dictionaryName.exec(row.name);
    if (dictionary) {
      dictionaryIds.add(dictionary[1]!);
    }
  }
  const missingBlocks = Array.from(referenced.keys()).filter(id => !blockIds.has(id));
  const missingDictionaries = Array.from(dictionaries.keys()).filter(id => !dictionaryIds.has(id));
  const missing = [...missingBlocks, ...missingDictionaries].sort(order);
  const unattached = await Promise.all(files.flatMap(row => {
    const block = blockName.exec(row.name);
    if (block) {
      return referenced.has(block[1]!) ? [] : [stat(join(folder, row.name)).then(details => ({ name: row.name, bytes: details.size }))];
    }
    const dictionary = dictionaryName.exec(row.name);
    if (dictionary) {
      return dictionaries.has(dictionary[1]!) ? [] : [stat(join(folder, row.name)).then(details => ({ name: row.name, bytes: details.size }))];
    }
    return [];
  }));
  return {
    prefix: through, referenced: referenced.size, dictionaries: dictionaries.size,
    activeBytes: Array.from(referenced.values()).reduce((sum, row) => sum + row.bytes, 0) +
      Array.from(dictionaries.values()).reduce((sum, bytes) => sum + bytes, 0),
    unattached: unattached.sort((a, b) => order(a.name, b.name)), missing, missingDictionaries,
    incomplete: Array.from(openStages.values()),
  };
}
