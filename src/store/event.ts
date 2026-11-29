import type { GraphRevision } from '../topology/model.js';
import type { LoadPlan, StagePlan } from '../load/model.js';
import type { DrillPhase, DrillPlan } from '../drill/model.js';
import type { ProbePlan } from '../probe/model.js';
import type { RateBoundary } from '../probe/boundary.js';
import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import type { BlockRef } from './blocks.js';
import type { Envelope } from '../capacity/envelope.js';
import type { EvidenceBundle, RecoveryProof } from '../evidence/model.js';

export type Event =
  | { kind: 'graph.published'; graph: GraphRevision }
  | { kind: 'load.created'; plan: LoadPlan; graphHash: string }
  | { kind: 'probe.created'; plan: ProbePlan; graphHash: string }
  | { kind: 'probe.boundary'; run: string; boundary: RateBoundary; insufficient: number[] }
  | { kind: 'drill.created'; plan: DrillPlan; graphHash: string; envelope: Envelope; degraded: Envelope }
  | { kind: 'drill.phase'; run: string; phase: DrillPhase; detail: string | null }
  | { kind: 'drill.abort'; run: string }
  | { kind: 'drill.intent'; intent: ActionIntent }
  | { kind: 'drill.receipt'; receipt: ActionReceipt }
  | { kind: 'drill.readback'; run: string; states: WorkerState[] }
  | { kind: 'stage.started'; plan: StagePlan; envelope: Envelope }
  | { kind: 'stage.sealed'; ref: BlockRef; evidence: EvidenceBundle }
  | { kind: 'drill.proof'; run: string; proof: RecoveryProof };
