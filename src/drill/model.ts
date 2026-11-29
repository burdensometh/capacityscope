import type { Exact } from '../capacity/rational.js';
import { ensure, fields, identifier, integer, list, object, unique } from '../inputs.js';
import { recipe } from '../load/model.js';
import type { LoadRecipe } from '../load/model.js';

/** One ordered reduction option. `minRate` is the protected aggregate entry rate. */
export interface DrillTier {
  reductionPpm: number;
  minRate: number;
}

/** A concrete worker change derived from one tier and one observation set. */
export interface ChangeTarget {
  instance: string;
  expectedRate: number;
  newRate: number;
  generation: string;
}

export type TierReject =
  | 'no-affected-workers'
  | 'baseline-below-offered-load'
  | 'degraded-below-protected-rate';

/** Compact, reproducible outcome for one declared tier under one observation set. */
export interface TierOutcome {
  index: number;
  reductionPpm: number;
  minRate: number;
  eligible: boolean;
  reason: TierReject | null;
  targets: ChangeTarget[];
  degradedFingerprint: string;
  maxEntryRate: Exact | null;
  limiting: string[];
}

/** The result of evaluating every declared tier against one capacity observation set. */
export interface DrillPreflight {
  tiers: TierOutcome[];
  selected: number | null;
}

export interface DrillPlan {
  id: string;
  graph: string;
  revision: number;
  domains: string[];
  tiers: DrillTier[];
  minSuccessPpm: number;
  ttlMs: number;
  recipe: LoadRecipe;
}

export const phases = [
  'planned', 'baseline', 'applying', 'degraded', 'restoring', 'verifying', 'recovered', 'blocked',
] as const;

export type DrillPhase = typeof phases[number];

interface PhaseRoute {
  from: DrillPhase;
  to: DrillPhase[];
}

const routes: PhaseRoute[] = [
  { from: 'planned', to: ['baseline', 'blocked'] },
  { from: 'baseline', to: ['applying', 'blocked'] },
  { from: 'applying', to: ['degraded', 'restoring', 'blocked'] },
  { from: 'degraded', to: ['restoring', 'blocked'] },
  { from: 'restoring', to: ['verifying', 'blocked'] },
  { from: 'verifying', to: ['recovered', 'blocked'] },
  { from: 'recovered', to: [] },
  { from: 'blocked', to: ['restoring', 'verifying'] },
];

export function validatePhase(from: DrillPhase, to: DrillPhase): void {
  ensure(routes.find(row => row.from === from)?.to.includes(to), 'invalid drill phase transition ' + from + '/' + to);
}

function tier(value: unknown, position: number): DrillTier {
  const row = object(value, 'reduction tier ' + (position + 1));
  fields(row, ['reductionPpm', 'minRate']);
  return {
    reductionPpm: integer(row.reductionPpm, 'tier reduction', 1, 1_000_000),
    minRate: integer(row.minRate, 'tier protected rate', 1, 200),
  };
}

/** Normalize a plan that was persisted before ordered tiers existed. */
export function normalizePlan(plan: DrillPlan): DrillPlan {
  const raw = plan as DrillPlan & {reductionPpm?: number; minRate?: number};
  if (raw.tiers !== undefined) {
    return plan;
  }
  return {
    id: raw.id,
    graph: raw.graph,
    revision: raw.revision,
    domains: raw.domains,
    tiers: [{
      reductionPpm: raw.reductionPpm ?? 1_000_000,
      minRate: raw.minRate ?? 1,
    }],
    minSuccessPpm: raw.minSuccessPpm,
    ttlMs: raw.ttlMs,
    recipe: raw.recipe,
  };
}

/**
 * Parse a drill plan. New callers declare ordered `tiers`. A single legacy
 * `reductionPpm`/`minRate` pair is normalized into a one-entry tier list so old
 * journals remain readable.
 */
export function drillPlan(input: unknown): DrillPlan {
  const row = object(input, 'drill');
  fields(row, ['id', 'graph', 'revision', 'domains', 'tiers', 'reductionPpm', 'minRate', 'minSuccessPpm', 'ttlMs', 'recipe']);
  const domains = list(row.domains, 'target failure domains', 8, 1).map(value => identifier(value, 'domain'));
  unique(domains, value => value, 'target domain');
  let tiers: DrillTier[];
  if (row.tiers !== undefined) {
    ensure(row.reductionPpm === undefined && row.minRate === undefined,
      'declare ordered tiers or a single reduction, not both');
    tiers = list(row.tiers, 'reduction tiers', 8, 1).map(tier);
  } else {
    tiers = [{
      reductionPpm: integer(row.reductionPpm ?? 1_000_000, 'reduction', 1, 1_000_000),
      minRate: integer(row.minRate ?? 1, 'minimum protected throughput', 1, 200),
    }];
  }
  const result = {
    id: identifier(row.id, 'drill id'),
    graph: identifier(row.graph, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    domains,
    tiers,
    minSuccessPpm: integer(row.minSuccessPpm ?? 1_000_000, 'minimum successful coverage', 1, 1_000_000),
    ttlMs: integer(row.ttlMs ?? 20_000, 'effect time limit', 250, 120_000),
    recipe: recipe(row.recipe),
  };
  return result;
}
