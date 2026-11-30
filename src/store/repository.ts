import { join } from 'node:path';
import { noFaults, systemClock } from '../clock.js';
import type { Boundary, Clock } from '../clock.js';
import type { Event } from './event.js';
import { Journal, readJournal } from './journal.js';
import { BlockStore, normalizeEncoding } from './blocks.js';
import type { BlockEncoding } from './blocks.js';
import { Projection } from './projection.js';
import type { SampleBlock, StagePlan } from '../load/model.js';
import type { Envelope } from '../capacity/envelope.js';
import type { Topology } from '../topology/graph.js';
import { publishEvidence } from '../evidence/report.js';
import { ensure } from '../inputs.js';

export function journalPath(root: string): string {
  return join(root, 'history.v1.jsonl');
}

export interface RepositoryOptions {
  encoding?: BlockEncoding | string | boolean;
  /** Alias accepted for callers that describe the setting as a block encoding. */
  blockEncoding?: BlockEncoding | string | boolean;
  /** Alias accepted for the block format selection. */
  blocks?: BlockEncoding | string | boolean;
  /** Convenience boolean: true selects the compact encoding. */
  compact?: boolean;
}

function selectedEncoding(options: RepositoryOptions): BlockEncoding {
  return normalizeEncoding(options.compact ?? options.blockEncoding ?? options.blocks ?? options.encoding);
}

export class Repository {
  private constructor(
    readonly projection: Projection,
    readonly blocks: BlockStore,
    private readonly journal: Journal,
    private readonly clock: Clock,
    private readonly boundary: Boundary,
  ) {}

  static async open(
    root: string,
    clock: Clock | RepositoryOptions = systemClock,
    boundary: Boundary | RepositoryOptions = noFaults,
    options: RepositoryOptions = {},
  ): Promise<Repository> {
    // Allow callers to pass repository options in place of the optional clock
    // or boundary.
    const clockOptions = typeof (clock as Clock).now === 'function' ? null : clock as RepositoryOptions;
    const boundaryOptions = typeof boundary === 'function' ? null : boundary;
    const settings: RepositoryOptions = { ...options, ...clockOptions, ...boundaryOptions };
    const time = typeof (clock as Clock).now === 'function' ? clock as Clock : systemClock;
    const faults = typeof boundary === 'function' ? boundary : noFaults;
    const encoding = selectedEncoding(settings);
    const blocks = new BlockStore(join(root, 'samples'), { encoding, boundary: faults });
    const projection = new Projection(blocks);
    const journal = await Journal.open(journalPath(root), row => projection.apply(row), faults);
    return new Repository(projection, blocks, journal, time, faults);
  }

  status() {
    return this.journal.prefix();
  }

  append(event: Event) {
    return this.journal.append(event, this.clock.now());
  }

  async seal(
    topology: Topology,
    plan: StagePlan,
    block: SampleBlock,
    envelope: Envelope,
    encoding?: BlockEncoding | string | boolean,
  ) {
    const selected = encoding ?? plan.encoding;
    const ref = selected === undefined
      ? await this.blocks.write(block)
      : await this.blocks.write(block, selected);
    await this.boundary('store.afterBlock', plan.run + '/' + plan.stage);
    const evidence = publishEvidence(topology, plan, ref, block, envelope);
    const prior = this.projection.maybe(plan.run);
    const existing = prior?.stages.find(row => row.plan.stage === plan.stage);
    if (existing?.ref) {
      // A retried publication that already committed the exact same block is
      // benign; every other repeated seal remains a real conflict.
      ensure(existing.ref.digest === ref.digest && existing.evidence !== null &&
        existing.evidence.fingerprint === evidence.fingerprint, 'stage sample already has a different seal');
      return existing.evidence;
    }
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
