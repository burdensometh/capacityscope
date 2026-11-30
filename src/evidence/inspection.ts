import { absent, ensure, fingerprint, order } from '../inputs.js';
import type { Sample } from '../load/model.js';
import { compareEvidence, successPpm } from './report.js';
import { latestEvidence, runView, stageOf } from '../store/projection.js';
import type { Drill, Run } from '../store/projection.js';
import type { BlockStore } from '../store/blocks.js';
import type { EvidenceBundle } from './model.js';

export interface SampleSelection {
  after: number;
  limit: number;
  service?: string;
  outcome?: Sample['outcome'];
}

export async function inspectSamples(store: BlockStore, run: Run, key: string, selection: SampleSelection) {
  const stage = stageOf(run, key);
  const ref = stage.ref;
  if (!ref) {
    absent('stage samples are not sealed');
  }
  const block = await store.read(ref);
  const rows: Sample[] = [];
  let next: number | null = null;
  for (let i = Math.max(0, selection.after + 1); i < block.rows.length; i += 1) {
    const row = block.rows[i]!;
    if (selection.outcome !== undefined && row.outcome !== selection.outcome) {
      continue;
    }
    if (selection.service !== undefined &&
      !row.attempts.some(attempt => attempt.visits.some(visit => visit.service === selection.service))) {
      continue;
    }
    if (rows.length === selection.limit) {
      next = rows.at(-1)!.ordinal;
      break;
    }
    rows.push(row);
  }
  return { run: run.id, stage: stage.plan.stage, seal: ref.digest, rows, next };
}

export function stageEvidence(run: Run, key: string): EvidenceBundle {
  const row = stageOf(run, key);
  if (!row.evidence) {
    absent('stage is not sealed');
  }
  return row.evidence;
}

export function actionTimeline(run: Drill) {
  const applied = Array.from(run.actions.values()).filter(row => row.applied !== null).length;
  const reverted = Array.from(run.actions.values()).filter(row => row.reverted !== null).length;
  return {
    run: run.id, phase: run.phase, requested: run.actions.size, applied, reverted,
    uncertain: Array.from(run.actions.values()).filter(row => row.applied === null).map(row => row.intent.id),
    actions: Array.from(run.actions.values()),
    readback: run.readback,
    reconcile: run.readbackCounts,
  };
}

export function runEvidence(run: Run) {
  const stages = run.stages.flatMap(row => row.evidence ? [row.evidence] : []);
  const base = latestEvidence(run, 'baseline');
  const degraded = latestEvidence(run, 'degraded');
  const recovered = latestEvidence(run, 'recovery');
  const comparisons = [];
  for (const row of [degraded, recovered]) {
    if (row && base) {
      comparisons.push(compareEvidence(base, row));
    }
  }
  return { run: runView(run), stages, comparisons };
}

export type FailureClass = 'sender-saturation' | 'capacity-rejects' | 'paused-workers' | 'dependency' | 'insufficient-evidence';

export interface Attribution {
  root: FailureClass;
  blocked: number;
  detail: string;
  dependencies: {service: string; count: number}[];
}

export function attribute(row: EvidenceBundle): Attribution[] {
  const result: Attribution[] = [];
  if (!row.complete || row.aborted > 0 || row.timeout > 0) {
    result.push({
      root: 'insufficient-evidence', blocked: row.aborted + row.timeout, detail: 'stage ended or requests lacked terminal fixture data',
      dependencies: [],
    });
  }
  if (row.drop > 0) {
    result.push({ root: 'sender-saturation', blocked: row.drop, detail: 'planned work was not sent', dependencies: [] });
  }
  const reasons: {name: FailureClass; detail: string; field: 'overloaded'|'paused'|'failures'}[] = [
    { name: 'capacity-rejects', detail: 'workers rejected work units over their current capacity', field: 'overloaded' },
    { name: 'paused-workers', detail: 'fixture actions prevented work at these instances', field: 'paused' },
    { name: 'dependency', detail: 'dependency path did not return successful work', field: 'failures' },
  ];
  for (const reason of reasons) {
    const rows = row.dependencies.flatMap(dependency => {
      const count = reason.field === 'failures'
        ? dependency.failures - dependency.paused - dependency.overloaded : dependency[reason.field];
      return count > 0 ? [{ service: dependency.service, count }] : [];
    });
    rows.sort((a, b) => b.count - a.count || order(a.service, b.service));
    if (rows.length > 0) {
      result.push({ root: reason.name, detail: reason.detail,
        blocked: rows.reduce((sum, dependency) => sum + dependency.count, 0), dependencies: rows });
    }
  }
  return result;
}

export function evidenceCheck(before: EvidenceBundle, after: EvidenceBundle) {
  ensure(before.planFingerprint !== after.planFingerprint, 'comparison requires two distinct stages');
  ensure(before.graphHash === after.graphHash, 'comparison graph revision differs');
  const row = {
    before: before.fingerprint,
    after: after.fingerprint,
    deltaSuccessPpm: successPpm(after) - successPpm(before),
    observed: before.complete && after.complete,
    causes: { before: attribute(before), after: attribute(after) },
  };
  return { ...row, fingerprint: fingerprint('capacityscope/evidence-comparison/v1', row) };
}
