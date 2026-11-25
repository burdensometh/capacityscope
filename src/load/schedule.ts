import { ensure, key } from '../inputs.js';
import type { EntryShare } from '../topology/model.js';
import { requestsIn } from './model.js';
import type { Pace } from './model.js';

export interface Scheduled {
  ordinal: number;
  request: string;
  entry: string;
  scheduled: number;
}

class WeightedRound {
  private readonly shares: {row: EntryShare; score: number}[];
  private readonly weight: number;

  constructor(rows: readonly EntryShare[]) {
    this.shares = rows.map(row => ({ row, score: 0 }));
    this.weight = rows.reduce((sum, row) => sum + row.weight, 0);
  }

  next(): string {
    const first = this.shares[0];
    ensure(first, 'empty entry mix');
    let winner = first;
    for (const candidate of this.shares) {
      candidate.score += candidate.row.weight;
      if (candidate.score > winner.score) {
        winner = candidate;
      }
    }
    winner.score -= this.weight;
    return winner.row.entry;
  }
}

export function schedule(pace: readonly Pace[], shares: readonly EntryShare[]): Scheduled[] {
  const rows: Scheduled[] = [];
  const demand = new WeightedRound(shares);
  let start = 0;
  for (const rung of pace) {
    const length = requestsIn(rung);
    for (let count = 0; count < length; count += 1) {
      const ordinal = rows.length;
      rows.push({
        ordinal,
        request: 'q' + (ordinal + 1),
        entry: demand.next(),
        scheduled: start + Math.floor(1_000 * count / rung.rate),
      });
    }
    start += rung.durationMs;
  }
  return rows;
}

export function dimensions(row: Scheduled): string {
  return key(row.entry, row.ordinal, row.request);
}
