import type { Drill } from './projection.js';
import { ensure, message } from '../inputs.js';
import { readJournal } from './journal.js';
import type { Frame } from './journal.js';
import { journalPath } from './repository.js';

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
    case 'probe.created':
    case 'drill.created':
      return withRefs(event.plan.id, null, null, event.graphHash);
    case 'probe.boundary':
      return withRefs(event.run, null, 'bounded', JSON.stringify(event.boundary));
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
  failure: string | null;
}

export function recoveryCheckpoint(run: Drill, error?: unknown): RecoveryCheckpoint {
  const actions = Array.from(run.actions.values());
  const unconfirmedEffects = actions.flatMap(row => row.applied === null ? [row.intent.id] : []);
  const pendingEffects = actions.flatMap(row => row.applied !== null && row.reverted === null ? [row.intent.id] : []);
  const incompleteStages = run.stages.filter(row => row.sealedSeq === null).map(row => row.plan.stage);
  const verifiedWorkers = run.readback.map(row => row.instance);
  const resume = run.proof !== null ? 'finished' :
    pendingEffects.length || unconfirmedEffects.length ? 'read-fixture-receipts' :
      actions.length ? 'run-new-probe' : 'blocked-before-effect';
  return {
    pendingEffects, unconfirmedEffects, verifiedWorkers, incompleteStages,
    visibleProof: run.proof?.fingerprint ?? null, resume,
    failure: error === undefined ? run.detail : message(error),
  };
}
