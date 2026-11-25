import { readdir, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { ensure, order } from '../inputs.js';
import type { BlockRef } from './blocks.js';
import { readJournal } from './journal.js';
import { journalPath } from './repository.js';

interface CoverageRecord {
  name: string;
  bytes: number;
}

export interface ArchiveCoverage {
  prefix: number;
  referenced: number;
  activeBytes: number;
  unattached: CoverageRecord[];
  missing: string[];
  incomplete: {run: string; stage: string}[];
}

export async function archiveCoverage(root: string, through: number): Promise<ArchiveCoverage> {
  ensure(Number.isSafeInteger(through) && through >= 0, 'invalid committed prefix');
  const referenced = new Map<string, BlockRef>();
  const openStages = new Map<string, {run: string; stage: string}>();
  if (through !== 0) {
    const prefix = await readJournal(journalPath(root), frame => {
      const event = frame.event;
      if (event.kind === 'stage.started') {
        const { run, stage } = event.plan;
        openStages.set(run + '/' + stage, { run, stage });
      } else if (event.kind === 'stage.sealed') {
        referenced.set(event.ref.digest, event.ref);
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
  const files = items.filter(row => row.isFile() && /^[a-f0-9]{64}\.ndjson\.gz$/.test(row.name));
  const names = new Set(files.map(row => row.name.slice(0, 64)));
  const missing = Array.from(referenced.keys()).filter(id => !names.has(id)).sort(order);
  const unattached = await Promise.all(files.flatMap(row => referenced.has(row.name.slice(0, 64)) ? [] : [
    stat(join(folder, row.name)).then(details => ({ name: row.name, bytes: details.size })),
  ]));
  return {
    prefix: through, referenced: referenced.size,
    activeBytes: Array.from(referenced.values()).reduce((sum, row) => sum + row.bytes, 0),
    unattached: unattached.sort((a, b) => order(a.name, b.name)), missing,
    incomplete: Array.from(openStages.values()),
  };
}
