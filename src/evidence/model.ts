import type { Exact } from '../capacity/rational.js';
import type { ActionReceipt, WorkerState } from '../fixture/protocol.js';
import type { StagePlan } from '../load/model.js';
import type { FallbackTrigger } from '../topology/model.js';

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

/**
 * Route usage for one edge that was actually traversed. The primary and the
 * permitted alternate calls are counted separately so a reader can see both
 * paths. `switched` counts logical calls that ended on the alternate; each such
 * call is still one entrance terminal outcome. `triggers` records the final
 * attribution that permitted each switch, so the applied activation condition
 * can be re-verified against the graph revision.
 */
export interface RouteEvidence {
  edge: string;
  from: string;
  to: string;
  fallback: string | null;
  /** Activation condition as applied by this stage; null means the legacy "any failure" default. */
  fallbackOn: FallbackTrigger[] | null;
  primary: number;
  alternate: number;
  switched: number;
  triggers: { trigger: FallbackTrigger; count: number }[];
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
  /** Present only for policy-aware stages so legacy evidence fingerprints are unchanged. */
  routes?: RouteEvidence[];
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
  receipts: ProofReceipts[];
  verifiedAt: number;
  fingerprint: string;
}
