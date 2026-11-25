import { fingerprint, key, order } from '../inputs.js';
import type { Visit, WorkRequest } from './protocol.js';

export interface WorkCounts {
  run: string;
  stage: string;
  instance: string;
  generation: string;
  ingress: number;
  active: number;
  peak: number;
  completed: number;
  successful: number;
  paused: number;
  overloaded: number;
  failedDependency: number;
  units: number;
}

interface StageCounters {
  rows: Map<string, WorkCounts>;
  touched: number;
}

function initialize(run: WorkRequest, visit: Visit): WorkCounts {
  return {
    run: run.run, stage: run.stage, instance: visit.instance, generation: visit.generation,
    ingress: 0, active: 0, peak: 0, completed: 0,
    successful: 0, paused: 0, overloaded: 0, failedDependency: 0, units: 0,
  };
}

function complete(row: WorkCounts, receipt: Visit): void {
  row.active -= 1;
  row.completed += 1;
  row.successful += Number(receipt.outcome === 'ok');
  row.paused += Number(receipt.outcome === 'paused');
  row.overloaded += Number(receipt.outcome === 'overload');
  row.failedDependency += Number(receipt.outcome === 'dependency');
  row.units += receipt.units;
}

export class FixtureCounters {
  private readonly stages = new Map<string, StageCounters>();
  private tick = 0;

  constructor(private readonly retained = 96) {}

  enter(run: WorkRequest, event: Visit): (outcome: Visit) => void {
    const identity = key(run.run, run.stage);
    const current = this.stages.get(identity) ?? this.newStage(identity);
    current.touched = ++this.tick;
    const slot = current.rows.get(event.instance) ?? initialize(run, event);
    current.rows.set(event.instance, slot);
    slot.ingress += 1;
    slot.active += 1;
    slot.peak = Math.max(slot.peak, slot.active);
    let finished = false;
    return final => {
      if (!finished) {
        complete(slot, final);
        finished = true;
      }
    };
  }

  view(run: string, stage: string): WorkCounts[] {
    const entry = this.stages.get(key(run, stage));
    if (!entry) {
      return [];
    }
    return Array.from(entry.rows.values(), row => ({ ...row }))
      .sort((a, b) => order(a.instance, b.instance));
  }

  private newStage(id: string): StageCounters {
    if (this.stages.size >= this.retained) {
      let removable: [string, StageCounters] | undefined;
      for (const row of this.stages) {
        if (Array.from(row[1].rows.values()).some(counter => counter.active > 0)) {
          continue;
        }
        if (removable === undefined || row[1].touched < removable[1].touched) {
          removable = row;
        }
      }
      if (removable) {
        this.stages.delete(removable[0]);
      }
    }
    const entry: StageCounters = { rows: new Map(), touched: 0 };
    this.stages.set(id, entry);
    return entry;
  }
}

export function counterEvidence(run: string, stage: string, received: WorkCounts[][], managers: string[]) {
  const rows = received.flat().sort((a, b) => order(a.instance, b.instance));
  const evidence = {
    run, stage, source: 'live-fixture' as const, managers,
    rows, total: rows.reduce((tally, row) => ({
      ingress: tally.ingress + row.ingress,
      units: tally.units + row.units,
      active: tally.active + row.active,
    }), { ingress: 0, units: 0, active: 0 }),
  };
  return { ...evidence, fingerprint: fingerprint('capacityscope/live-counters/v1', evidence) };
}
