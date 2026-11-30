import { ensure, fields, identifier, integer, list, object, oneOf, unique } from '../inputs.js';
import { recipe, traceEncodings } from '../load/model.js';
import type { LoadRecipe } from '../load/model.js';

export interface DrillPlan {
  id: string;
  graph: string;
  revision: number;
  domains: string[];
  reductionPpm: number;
  minRate: number;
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

export function drillPlan(input: unknown): DrillPlan {
  const row = object(input, 'drill');
  fields(row, ['id', 'graph', 'revision', 'domains', 'reductionPpm', 'minRate', 'minSuccessPpm', 'ttlMs', 'recipe', 'encoding']);
  const domains = list(row.domains, 'target failure domains', 8, 1).map(value => identifier(value, 'domain'));
  unique(domains, value => value, 'target domain');
  const base = recipe(row.recipe);
  const encoding = row.encoding === undefined ? base.encoding : oneOf(row.encoding, 'trace encoding', traceEncodings);
  const result = {
    id: identifier(row.id, 'drill id'),
    graph: identifier(row.graph, 'graph id'),
    revision: integer(row.revision, 'graph revision', 1, Number.MAX_SAFE_INTEGER),
    domains,
    reductionPpm: integer(row.reductionPpm ?? 1_000_000, 'reduction', 1, 1_000_000),
    minRate: integer(row.minRate ?? 1, 'minimum protected throughput', 1, 200),
    minSuccessPpm: integer(row.minSuccessPpm ?? 1_000_000, 'minimum successful coverage', 1, 1_000_000),
    ttlMs: integer(row.ttlMs ?? 20_000, 'effect time limit', 250, 120_000),
    recipe: encoding === undefined ? base : { ...base, encoding },
  };
  return result;
}
