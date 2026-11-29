import { join } from 'node:path';
import { noFaults, systemClock } from '../clock.js';
import type { Boundary, Clock } from '../clock.js';
import type { Event } from './event.js';
import { Journal, readJournal } from './journal.js';
import { BlockStore } from './blocks.js';
import { Projection, stageOf } from './projection.js';
import type { SampleBlock, StagePlan } from '../load/model.js';
import type { Envelope } from '../capacity/envelope.js';
import type { Topology } from '../topology/graph.js';
import { publishEvidence } from '../evidence/report.js';
import { stageBounds } from '../evidence/bounds.js';
import { absent, ensure } from '../inputs.js';

export function journalPath(root: string): string {
  return join(root, 'history.v1.jsonl');
}

export class Repository {
  private constructor(
    readonly projection: Projection,
    readonly blocks: BlockStore,
    private readonly journal: Journal,
    private readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {}

  static async open(root: string, clock = systemClock, boundary = noFaults): Promise<Repository> {
    const blocks = new BlockStore(join(root, 'samples'));
    const projection = new Projection(blocks);
    const journal = await Journal.open(journalPath(root), row => projection.apply(row), boundary);
    return new Repository(projection, blocks, journal, clock, boundary);
  }

  status() {
    return this.journal.prefix();
  }

  append(event: Event) {
    return this.journal.append(event, this.clock.now());
  }

  async seal(topology: Topology, plan: StagePlan, block: SampleBlock, envelope: Envelope) {
    const ref = await this.blocks.write(block);
    await this.boundary('store.afterBlock', plan.run + '/' + plan.stage);
    const evidence = publishEvidence(topology, plan, ref, block, envelope);
    await this.append({ kind: 'stage.sealed', ref, evidence });
    return evidence;
  }

  close(): Promise<void> {
    return this.journal.close();
  }
}

export async function openRun(root: string, seq?: number) {
  const blocks = new BlockStore(join(root, 'samples'));
  const projection = new Projection(blocks);
  const prefix = await readJournal(journalPath(root), frame => projection.apply(frame), seq);
  ensure(seq === undefined || seq === prefix.seq, 'historical prefix does not exist');
  return { projection, prefix, blocks };
}

export async function readEvidenceAt(root: string, run: string, seq: number) {
  const { projection, prefix } = await openRun(root, seq);
  return { prefix, run: projection.selected(run) };
}

/**
 * Trace-only stage bounds from a committed prefix, with no live fixture access.
 * Use this offline (imported archives, historical prefixes); the controller
 * version additionally reconciles aligned live counters.
 */
export async function readStageBounds(root: string, run: string, stage: string, seq?: number) {
  const { projection, blocks } = await openRun(root, seq);
  const selected = projection.selected(run);
  const record = stageOf(selected, stage);
  if (!record.ref) {
    absent('stage samples are not sealed');
  }
  const topology = projection.topology(selected);
  const block = await blocks.read(record.ref);
  return stageBounds(topology, record.plan, block);
}
