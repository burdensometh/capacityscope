import { canonical, ensure } from '../inputs.js';
import type { EvidenceBundle } from '../evidence/model.js';
import type { ProbePlan } from './model.js';

/**
 * Verdict for one declared rate rung.
 * - passing: a complete, like-for-like stage met the success threshold.
 * - failing: a complete, like-for-like stage fell below the success threshold.
 * - insufficient: the stage was missing, incomplete, or not comparable to the
 *   shared declaration, so it must never move a boundary.
 */
export type RungVerdict = 'passing' | 'failing' | 'insufficient';

export interface StageShape {
  stage: string;
  shares: unknown;
  concurrency: number;
  timeoutMs: number;
  maxAttempts: number;
  pace: { rate: number; durationMs: number }[];
  evidence: EvidenceBundle | null;
}

export interface ProbeRungResult {
  rate: number;
  verdict: RungVerdict;
  /** Sealed stage that backs the verdict, or null when evidence is insufficient. */
  stage: string | null;
  evidence: string | null;
  offered: number;
  ok: number;
  successPpm: number;
  /** Why the rung cannot move a boundary; null for passing/failing verdicts. */
  reason: string | null;
}

export interface RateBoundary {
  /** Highest rate proven to pass; null when no passing rung was established. */
  provenPassRate: number | null;
  /** Lowest rate proven to fail; null when no failing rung was established. */
  provenFailRate: number | null;
  /** True when the two proven rates are adjacent on the declared ladder. */
  bracketed: boolean;
  passStage: string | null;
  failStage: string | null;
}

/** The conditions every probe stage must share besides its target rate. */
function sharedContract(plan: ProbePlan): unknown {
  return {
    shares: plan.shares,
    concurrency: plan.concurrency,
    timeoutMs: plan.timeoutMs,
    maxAttempts: plan.maxAttempts,
  };
}

/**
 * Decide every rung from sealed evidence. A rung is comparable only when its
 * stage completed, covered the declared request count, and reused the exact
 * shared contract. Anything weaker is flagged insufficient and never votes.
 */
export function classifyRungs(plan: ProbePlan, stages: StageShape[]): ProbeRungResult[] {
  const contract = canonical(sharedContract(plan));
  const byRate = new Map<number, ProbeRungResult>();
  for (const rate of plan.rates) {
    byRate.set(rate, {
      rate, verdict: 'insufficient', stage: null, evidence: null,
      offered: 0, ok: 0, successPpm: 0, reason: 'no sealed stage for this rate',
    });
  }
  for (const record of stages) {
    const bundle = record.evidence;
    if (!bundle || bundle.phase !== 'probe') {
      continue;
    }
    const rung = record.pace.length === 1 ? record.pace[0]! : undefined;
    if (!rung) {
      continue;
    }
    const slot = byRate.get(rung.rate);
    if (!slot) {
      continue;
    }
    const sameContract = canonical({
      shares: record.shares, concurrency: record.concurrency,
      timeoutMs: record.timeoutMs, maxAttempts: record.maxAttempts,
    }) === contract;
    const sameDuration = rung.durationMs === plan.durationMs;
    const ppm = bundle.offered === 0 ? 0 : Math.floor(bundle.ok * 1_000_000 / bundle.offered);
    const covered = bundle.complete && bundle.offered >= plan.minRequests &&
      bundle.aborted === 0 && bundle.drop === 0;
    let verdict: RungVerdict = 'insufficient';
    let reason: string | null = null;
    if (!sameContract || !sameDuration) {
      reason = 'stage conditions differ from the shared probe declaration';
    } else if (!covered) {
      reason = bundle.complete
        ? 'stage covers fewer than the declared minimum request count'
        : 'stage did not complete its scheduled traffic';
    } else {
      verdict = ppm >= plan.passPpm ? 'passing' : 'failing';
    }
    // The latest sealed stage for a rate is the operative one.
    byRate.set(rung.rate, {
      rate: rung.rate, verdict,
      stage: verdict === 'insufficient' ? null : record.stage,
      evidence: verdict === 'insufficient' ? null : bundle.fingerprint,
      offered: bundle.offered, ok: bundle.ok, successPpm: ppm, reason,
    });
  }
  return plan.rates.map(rate => byRate.get(rate)!).sort((a, b) => a.rate - b.rate);
}

/**
 * Reduce the classified ladder to proven rate boundaries. Only passing and
 * failing verdicts vote; insufficient rungs are ignored entirely. Each boundary
 * value carries the sealed stage it came from so the number can be traced back.
 */
export function deriveBoundary(plan: ProbePlan, results: ProbeRungResult[]): RateBoundary {
  const passing = results.filter(row => row.verdict === 'passing').sort((a, b) => b.rate - a.rate);
  const failing = results.filter(row => row.verdict === 'failing').sort((a, b) => a.rate - b.rate);
  const topPass = passing[0] ?? null;
  const bottomFail = failing[0] ?? null;
  if (topPass && bottomFail) {
    ensure(topPass.rate < bottomFail.rate, 'observed passing rate is not below the failing rate');
  }
  const ladder = plan.rates;
  const bracketed = topPass !== null && bottomFail !== null &&
    ladder.indexOf(bottomFail.rate) === ladder.indexOf(topPass.rate) + 1;
  return {
    provenPassRate: topPass?.rate ?? null,
    provenFailRate: bottomFail?.rate ?? null,
    bracketed,
    passStage: topPass?.stage ?? null,
    failStage: bottomFail?.stage ?? null,
  };
}
