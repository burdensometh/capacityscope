import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import { ensure, fingerprint, order } from '../inputs.js';
import type { EvidenceBundle, ProofReceipts, RecoveryProof } from './model.js';
import { successPpm } from './report.js';

export interface ActionHistory {
  intent: ActionIntent;
  applied: ActionReceipt | null;
  reverted: ActionReceipt | null;
}

export function verifyReceipt(intent: ActionIntent, receipt: ActionReceipt, effect: ActionReceipt['effect']): void {
  ensure(receipt.id === intent.id && receipt.run === intent.run && receipt.instance === intent.instance &&
    receipt.generation === intent.generation && receipt.effect === effect &&
    Number.isSafeInteger(receipt.ordinal) && receipt.ordinal > 0 &&
    Number.isSafeInteger(receipt.at) && receipt.at >= 0,
  'action receipt does not identify the exact intent');
  const before = effect === 'applied' ? intent.expectedRate : intent.newRate;
  const after = effect === 'applied' ? intent.newRate : intent.expectedRate;
  ensure(receipt.before === before && receipt.after === after, 'action receipt has inconsistent capacity');
}

export function confirmReadback(action: ActionHistory, state: WorkerState): ProofReceipts | null {
  const intent = action.intent;
  ensure(state.instance === intent.instance && state.generation === intent.generation &&
    state.rate === intent.expectedRate && state.action === null,
  'restoration has not been confirmed for ' + intent.instance);
  if (action.applied === null) {
    ensure(action.reverted === null, 'revert receipt precedes application proof');
    return null;
  }
  const applied = action.applied;
  const reverted = action.reverted;
  ensure(reverted, 'applied action has no revert receipt');
  verifyReceipt(intent, applied, 'applied');
  verifyReceipt(intent, reverted, 'reverted');
  ensure(reverted.ordinal > applied.ordinal, 'revert was not committed after apply');
  return { applied, reverted, readBack: state };
}

export interface RecoverEvidence {
  run: string;
  graphHash: string;
  baseline: EvidenceBundle;
  degraded: EvidenceBundle | null;
  probe: EvidenceBundle;
  recovery: EvidenceBundle;
  actions: ActionHistory[];
  states: WorkerState[];
  aborted: boolean;
  minSuccessPpm: number;
  verifiedAt: number;
}

export function verifyRecovery(input: RecoverEvidence): RecoveryProof {
  const { baseline, degraded, probe, recovery } = input;
  const stages = degraded === null ? [baseline, probe, recovery] : [baseline, degraded, probe, recovery];
  ensure(stages.every(row => row.graphHash === input.graphHash && row.run === input.run),
    'recovery proof mixes runs or graph revisions');
  ensure(baseline.phase === 'baseline' && probe.phase === 'probe' && recovery.phase === 'recovery' &&
    (degraded === null || degraded.phase === 'degraded'), 'invalid recovery evidence phase');
  ensure(probe.complete && recovery.complete && probe.ok > 0 && probe.ok === probe.offered &&
    successPpm(recovery) >= input.minSuccessPpm, 'new recovery traffic has insufficient coverage');
  ensure(probe.startedAt <= recovery.startedAt, 'recovery preceded its health probe');
  const states = new Map(input.states.map(row => [row.instance, row]));
  const receipts: ProofReceipts[] = [];
  for (const action of input.actions) {
    const state = states.get(action.intent.instance);
    ensure(state, 'missing worker read-back');
    const receipt = confirmReadback(action, state);
    if (receipt !== null) {
      receipts.push(receipt);
    }
  }
  receipts.sort((a, b) => order(a.applied.instance, b.applied.instance));
  const effect = input.aborted ? 'restored-after-abort'
    : degraded?.complete && receipts.length > 0 && successPpm(degraded) >= input.minSuccessPpm
      ? 'verified-degradation' : 'degradation-inconclusive';
  const data: Omit<RecoveryProof, 'fingerprint'> = {
    v: 1, run: input.run, graphHash: input.graphHash, baseline: baseline.fingerprint,
    degraded: degraded?.fingerprint ?? null, probe: probe.fingerprint, recovered: recovery.fingerprint,
    effect, recoverySuccessPpm: successPpm(recovery), receipts, verifiedAt: input.verifiedAt,
  };
  return { ...data, fingerprint: fingerprint('capacityscope/recovery/v1', data) };
}
