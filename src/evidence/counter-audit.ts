import { key, order } from '../inputs.js';
import type { WorkCounts } from '../fixture/counters.js';
import type { EvidenceBundle } from './model.js';

interface Delta {
  instance: string;
  generation: string;
  expectedUnits: number;
  measuredUnits: number | null;
  expectedCalls: number;
  receivedCalls: number | null;
  result: 'matched' | 'no-live-counter' | 'observed-more' | 'evidence-more' | 'unaligned';
}

export function compareCounters(report: EvidenceBundle | null, observed: WorkCounts[]) {
  if (report === null) {
    return { sealed: false as const, matches: null, discrepancies: [] };
  }
  const live = new Map(observed.map(row => [key(row.instance, row.generation), row]));
  const liveInstances = new Set(observed.map(row => row.instance));
  const result: Delta[] = [];
  for (const dependency of report.dependencies) {
    for (const row of dependency.annotated) {
      const id = key(row.instance, row.generation);
      const current = live.get(id);
      live.delete(id);
      const delta: Delta = {
        instance: row.instance, generation: row.generation,
        expectedUnits: row.workUnits, measuredUnits: current?.units ?? null,
        expectedCalls: row.calls, receivedCalls: current?.ingress ?? null,
        result: 'matched',
      };
      if (!current) {
        // The instance is only counted under a different boot generation, so
        // the response trace and the live counter cannot be reconciled.
        delta.result = liveInstances.has(row.instance) ? 'unaligned' : 'no-live-counter';
      } else if (current.units < row.workUnits || current.ingress < row.calls) {
        delta.result = 'evidence-more';
      } else if (current.units > row.workUnits || current.ingress > row.calls) {
        delta.result = 'observed-more';
      }
      result.push(delta);
    }
  }
  for (const unmatched of live.values()) {
    result.push({
      instance: unmatched.instance, generation: unmatched.generation,
      expectedUnits: 0, measuredUnits: unmatched.units,
      expectedCalls: 0, receivedCalls: unmatched.ingress,
      result: 'observed-more',
    });
  }
  const discrepancies = result.filter(row => row.result !== 'matched')
    .sort((a, b) => order(key(a.instance, a.generation), key(b.instance, b.generation)));
  return { sealed: true as const, matches: result.length - discrepancies.length, discrepancies };
}
