import type { Drill } from './projection.js';
import { ensure, message } from '../inputs.js';
import { readJournal } from './journal.js';
import type { Frame } from './journal.js';
import { journalPath } from './repository.js';
import { drillContract } from '../drill/contract.js';
import type { DrillDecision } from '../drill/contract.js';

export interface FrameSummary {
  seq: number;
  at: number;
  kind: Frame['event']['kind'];
  digest: string;
  id: string | null;
  stage: string | null;
  phase: string | null;
  object: string | null;
}

interface Selection {
  run?: string;
  after: number;
  limit: number;
  through: number;
}

function summary(row: Frame): FrameSummary {
  const { event, seq, at, digest } = row;
  const base = { seq, at, kind: event.kind, digest };
  const withRefs = (id: string | null, stage: string | null, phase: string | null, object: string | null) =>
    ({ ...base, id, stage, phase, object });
  switch (event.kind) {
    case 'graph.published':
      return withRefs(null, null, null, event.graph.id + '/' + event.graph.revision);
    case 'load.created':
    case 'drill.created':
      return withRefs(event.plan.id, null, null, event.graphHash);
    case 'drill.phase':
      return withRefs(event.run, null, event.phase, null);
    case 'drill.abort':
    case 'drill.readback':
      return withRefs(event.run, null, null, null);
    case 'drill.intent':
      return withRefs(event.intent.run, null, event.intent.operation, event.intent.id);
    case 'drill.receipt':
      return withRefs(event.receipt.run, null, event.receipt.effect, event.receipt.id);
    case 'stage.started':
      return withRefs(event.plan.run, event.plan.stage, event.plan.phase, event.envelope.fingerprint);
    case 'stage.sealed':
      return withRefs(event.ref.run, event.ref.stage, event.evidence.phase, event.ref.digest);
    case 'drill.proof':
      return withRefs(event.run, null, 'recovered', event.proof.fingerprint);
  }
}

export async function timeline(root: string, selection: Selection) {
  ensure(selection.after >= 0 && selection.through >= 0 && selection.limit > 0, 'invalid timeline bounds');
  if (selection.through === 0) {
    return { prefix: { seq: 0, digest: null }, entries: [], next: null };
  }
  const entries: FrameSummary[] = [];
  let next: number | null = null;
  const prefix = await readJournal(journalPath(root), row => {
    if (row.seq <= selection.after || next !== null) {
      return;
    }
    const item = summary(row);
    if (selection.run === undefined || item.id === selection.run) {
      if (entries.length === selection.limit) {
        next = entries.at(-1)!.seq;
      } else {
        entries.push(item);
      }
    }
  }, selection.through);
  ensure(prefix.seq === selection.through, 'timeline prefix was replaced or is incomplete');
  return { prefix: { seq: prefix.seq, digest: prefix.digest }, entries, next };
}

export interface RecoveryCheckpoint {
  pendingEffects: string[];
  unconfirmedEffects: string[];
  verifiedWorkers: string[];
  incompleteStages: string[];
  visibleProof: string | null;
  resume: 'finished' | 'read-fixture-receipts' | 'run-new-probe' | 'blocked-before-effect';
  /** The single authoritative next step shared with online execution and replay. */
  next: DrillDecision['kind'];
  /** Per-action receipt lifecycle, so each action exposes exactly one legal step. */
  actionLifecycles: {id: string; instance: string; lifecycle: string}[];
  failure: string | null;
}

// The original v1 checkpoint vocabulary, retained for callers that read it.
const legacyResume: Record<DrillDecision['kind'], RecoveryCheckpoint['resume']> = {
  recovered: 'finished',
  'discover-effect': 'read-fixture-receipts',
  'restore-effects': 'read-fixture-receipts',
  'run-probe': 'run-new-probe',
  'run-recovery': 'run-new-probe',
  'seal-proof': 'run-new-probe',
  'run-baseline': 'blocked-before-effect',
  'block-before-effect': 'blocked-before-effect',
};

export function recoveryCheckpoint(run: Drill, error?: unknown): RecoveryCheckpoint {
  const actions = Array.from(run.actions.values());
  const unconfirmedEffects = actions.flatMap(row => row.applied === null ? [row.intent.id] : []);
  const pendingEffects = actions.flatMap(row => row.applied !== null && row.reverted === null ? [row.intent.id] : []);
  const contract = drillContract(run);
  return {
    pendingEffects,
    unconfirmedEffects,
    verifiedWorkers: run.readback.map(row => row.instance),
    incompleteStages: contract.interruptedStages,
    visibleProof: run.proof?.fingerprint ?? null,
    resume: legacyResume[contract.decision.kind],
    next: contract.decision.kind,
    actionLifecycles: contract.actions.map(row => ({ id: row.id, instance: row.instance, lifecycle: row.lifecycle })),
    failure: error === undefined ? run.detail : message(error),
  };
}
