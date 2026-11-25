import { canonical, ensure, order } from '../inputs.js';
import type { LoadRecipe, StagePlan } from '../load/model.js';
import type { Run } from '../store/projection.js';
import { stageOf } from '../store/projection.js';
import { compareEvidence, successPpm } from './report.js';

function contract(plan: StagePlan): LoadRecipe {
  const { shares, pace, timeoutMs, maxAttempts, concurrency } = plan;
  return { shares, pace, timeoutMs, maxAttempts, concurrency };
}

function differences(a: StagePlan, b: StagePlan): string[] {
  const before = contract(a);
  const after = contract(b);
  const reasons: string[] = [];
  for (const name of Object.keys(before) as (keyof LoadRecipe)[]) {
    if (canonical(before[name]) !== canonical(after[name])) {
      reasons.push(name);
    }
  }
  return reasons.sort(order);
}

export function compareStages(run: Run, before: string, after: string) {
  const a = stageOf(run, before);
  const b = stageOf(run, after);
  ensure(a.openedSeq < b.openedSeq && a.evidence && b.evidence, 'comparison requires two sealed stages in time order');
  const unequal = differences(a.plan, b.plan);
  const comparison = {
    run: run.id,
    before: a.plan.stage,
    after: b.plan.stage,
    stages: [a.evidence.fingerprint, b.evidence.fingerprint],
    offered: [a.evidence.offered, b.evidence.offered],
    successPpm: [successPpm(a.evidence), successPpm(b.evidence)],
  };
  if (unequal.length || !a.evidence.complete || !b.evidence.complete) {
    return {
      ...comparison, comparable: false,
      reasons: [...unequal, ...(!a.evidence.complete || !b.evidence.complete ? ['incomplete-traffic'] : [])],
      differences: [],
    };
  }
  return {
    ...comparison, comparable: true, reasons: [], differences: compareEvidence(a.evidence, b.evidence).dependencies,
  };
}
