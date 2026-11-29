import { ensure, order } from '../inputs.js';
import type { SampleBlock } from '../load/model.js';
import type { Sample } from '../load/model.js';
import type { Topology } from '../topology/graph.js';

export interface EntryGateRequirement {
  entry: string;
  minSuccessPpm: number;
}

export interface EntryGateResult extends EntryGateRequirement {
  planned: number;
  ok: number;
  successPpm: number;
  covered: boolean;
  passed: boolean;
}

export function entrySuccessPpm(planned: number, ok: number): number {
  return planned === 0 ? 0 : Math.floor(ok * 1_000_000 / planned);
}

export function evaluateEntryGate(requirement: EntryGateRequirement, rows: readonly Sample[]): EntryGateResult {
  let planned = 0;
  let ok = 0;
  for (const row of rows) {
    if (row.entry !== requirement.entry) {
      continue;
    }
    planned += 1;
    if (row.outcome === 'ok') {
      ok += 1;
    }
  }
  const covered = planned > 0;
  const successPpm = entrySuccessPpm(planned, ok);
  const passed = covered && successPpm >= requirement.minSuccessPpm;
  return { ...requirement, planned, ok, successPpm, covered, passed };
}

export function evaluateEntryGates(
  requirements: readonly EntryGateRequirement[] | undefined,
  block: SampleBlock | null,
): EntryGateResult[] {
  const rows = block?.rows ?? [];
  return (requirements ?? []).map(requirement => evaluateEntryGate(requirement, rows));
}

export function blockingEntryGates(results: readonly EntryGateResult[]): EntryGateResult[] {
  return results.filter(row => !row.passed);
}

export function describeEntryGate(row: EntryGateResult): string {
  if (!row.covered) {
    return row.entry + ' has no planned recovery traffic to cover its success gate';
  }
  return row.entry + ' recovery success ' + row.successPpm + 'ppm is below its gate of ' + row.minSuccessPpm + 'ppm';
}

export function describeEntryGates(results: readonly EntryGateResult[]): string {
  return results.map(describeEntryGate).join('; ');
}

export function assertEntryGateRequirements(topology: Topology, requirements: readonly EntryGateRequirement[] | undefined): void {
  const rows = requirements ?? [];
  const seen = new Set<string>();
  for (const requirement of rows) {
    ensure(!seen.has(requirement.entry), 'duplicate entry gate for ' + requirement.entry);
    seen.add(requirement.entry);
    topology.entry(requirement.entry);
    ensure(Number.isSafeInteger(requirement.minSuccessPpm) &&
      requirement.minSuccessPpm >= 1 && requirement.minSuccessPpm <= 1_000_000,
    'entry gate minimum success must be from 1 to 1000000 ppm: ' + requirement.entry);
  }
}

export function canonicalEntryGates(results: readonly EntryGateResult[]): EntryGateResult[] {
  return [...results].sort((a, b) => order(a.entry, b.entry));
}
