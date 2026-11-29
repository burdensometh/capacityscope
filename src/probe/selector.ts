import type { ProbePlan } from './model.js';
import type { ProbeRungResult } from './boundary.js';

/**
 * Feedback-driven rung selection. Given the verdicts already earned from sealed
 * stages, choose the next rate to test. A rung that already has a sealed stage
 * is settled for the probe: passing and failing verdicts vote on the boundary,
 * while an insufficient rung is permanently ineligible because its scheduled
 * request count is fixed by the declaration, so re-running it cannot help.
 */
export function nextRung(plan: ProbePlan, results: readonly ProbeRungResult[]): number | null {
  const verdictByRate = new Map(results.map(row => [row.rate, row.verdict]));
  // A rung with a sealed stage (offered traffic or a stored stage) is settled.
  const sealed = new Set(results.filter(row => row.offered > 0 || row.stage !== null).map(row => row.rate));
  const open = (rate: number): boolean => !sealed.has(rate);

  const highestPass = plan.rates.filter(rate => verdictByRate.get(rate) === 'passing').at(-1);
  const lowestFail = plan.rates.find(rate => verdictByRate.get(rate) === 'failing');

  // No decisive evidence yet: start at the lowest rung and walk up.
  if (highestPass === undefined && lowestFail === undefined) {
    return plan.rates.find(open) ?? null;
  }
  // The lowest decisive rung fails: only explore still-open lower rungs.
  if (highestPass === undefined) {
    return plan.rates.filter(rate => rate < lowestFail!).find(open) ?? null;
  }
  // Everything decisive so far passes: probe the next open rung above the mark.
  if (lowestFail === undefined) {
    const index = plan.rates.indexOf(highestPass);
    return plan.rates.slice(index + 1).find(open) ?? plan.rates.find(open) ?? null;
  }
  // Bracket the boundary: bisect the still-open rungs between pass and fail.
  const gap = plan.rates.filter(rate => rate > highestPass && rate < lowestFail && open(rate));
  if (gap.length > 0) {
    return gap[Math.floor((gap.length - 1) / 2)]!;
  }
  return plan.rates.find(rate => open(rate) && rate < lowestFail && rate > highestPass) ?? null;
}
