import type { Exact } from '../capacity/rational.js';
import type { ActionReceipt, WorkerState } from '../fixture/protocol.js';
import type { StagePlan } from '../load/model.js';
import type { EntryGateResult } from './gates.js';

export interface DependencyEvidence {
  service: string;
  calls: number;
  workUnits: number;
  healthy: number;
  failures: number;
  paused: number;
  overloaded: number;
  fallback: number;
  predictedVisits: Exact;
  annotated: {
    instance: string;
    generation: string;
    calls: number;
    workUnits: number;
  }[];
}

export interface EvidenceBundle {
  v: 1;
  run: string;
  stage: string;
  phase: StagePlan['phase'];
  graphHash: string;
  blockDigest: string;
  planFingerprint: string;
  estimate: string;
  startedAt: number;
  duration: number;
  complete: boolean;
  offered: number;
  launched: number;
  attempts: number;
  ok: number;
  failed: number;
  timeout: number;
  drop: number;
  aborted: number;
  p50Ms: number | null;
  p95Ms: number | null;
  dependencies: DependencyEvidence[];
  fingerprint: string;
}

export interface ProofReceipts {
  applied: ActionReceipt;
  reverted: ActionReceipt;
  readBack: WorkerState;
}

export interface RecoveryProof {
  v: 1;
  run: string;
  graphHash: string;
  baseline: string;
  degraded: string | null;
  probe: string;
  recovered: string;
  effect: 'verified-degradation' | 'restored-after-abort' | 'degradation-inconclusive';
  recoverySuccessPpm: number;
  entryGates: EntryGateResult[];
  receipts: ProofReceipts[];
  verifiedAt: number;
  fingerprint: string;
}
