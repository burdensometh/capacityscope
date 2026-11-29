import { fingerprint } from '../inputs.js';
import { classifyRungs, deriveBoundary } from './boundary.js';
import type { ProbeRungResult, RateBoundary, StageShape } from './boundary.js';
import type { ProbeRun } from '../store/projection.js';

export interface ProbeReport {
  run: string;
  graphHash: string;
  state: 'running' | 'bounded';
  /** The shared, pre-declared budget every stage and retry drew from. */
  budget: {
    shares: ProbeRun['plan']['shares'];
    rates: number[];
    durationMs: number;
    concurrency: number;
    timeoutMs: number;
    maxAttempts: number;
    passPpm: number;
    minRequests: number;
  };
  boundary: (RateBoundary & { fingerprint: string }) | null;
  /** Rungs that could not move a boundary, each with the reason why. */
  insufficient: { rate: number; reason: string }[];
  /** Every rung verdict, including the sealed stage and evidence each value traces to. */
  rungs: ProbeRungResult[];
  stages: { stage: string; rate: number; evidence: string | null }[];
}

function shapes(run: ProbeRun): StageShape[] {
  return run.stages.map(record => ({
    stage: record.plan.stage,
    shares: record.plan.shares,
    concurrency: record.plan.concurrency,
    timeoutMs: record.plan.timeoutMs,
    maxAttempts: record.plan.maxAttempts,
    pace: record.plan.pace,
    evidence: record.evidence,
  }));
}

export function probeReport(run: ProbeRun): ProbeReport {
  const rungs = classifyRungs(run.plan, shapes(run));
  const derived = run.boundary ?? deriveBoundary(run.plan, rungs);
  const insufficient = rungs
    .filter(row => row.verdict === 'insufficient')
    .map(row => ({ rate: row.rate, reason: row.reason ?? 'insufficient evidence' }));
  const boundary = run.boundary
    ? { ...derived, fingerprint: fingerprint('capacityscope/probe-boundary/v1', derived) }
    : null;
  return {
    run: run.id,
    graphHash: run.graphHash,
    state: run.boundary === null ? 'running' : 'bounded',
    budget: {
      shares: run.plan.shares,
      rates: run.plan.rates,
      durationMs: run.plan.durationMs,
      concurrency: run.plan.concurrency,
      timeoutMs: run.plan.timeoutMs,
      maxAttempts: run.plan.maxAttempts,
      passPpm: run.plan.passPpm,
      minRequests: run.plan.minRequests,
    },
    boundary,
    insufficient,
    rungs,
    stages: run.stages.map(record => ({
      stage: record.plan.stage,
      rate: record.plan.pace[0]?.rate ?? 0,
      evidence: record.evidence?.fingerprint ?? null,
    })),
  };
}
