import type { IncomingMessage, ServerResponse } from 'node:http';
import { compareEnvelope } from './capacity/envelope.js';
import { sweep, sweepInput } from './capacity/sweep.js';
import { drillPlan } from './drill/model.js';
import type { Controller } from './drill/controller.js';
import { actionTimeline, attribute, evidenceCheck, inspectSamples, runEvidence, stageEvidence } from './evidence/inspection.js';
import { compareStages } from './evidence/comparison.js';
import { probeReport } from './probe/report.js';
import { probePlan } from './probe/model.js';
import { archiveCoverage } from './store/coverage.js';
import { close, json, listener, onLoopback, requestBody } from './http-io.js';
import { absent, ensure, fields, identifier, integer, object, oneOf, InputError } from './inputs.js';
import { loadPlan } from './load/model.js';
import { runView } from './store/projection.js';
import { recoveryCheckpoint, timeline } from './store/timeline.js';
import { readEvidenceAt } from './store/repository.js';
import { estimateInput, graphRevision } from './topology/model.js';

interface Address {
  path: string[];
  filters: URLSearchParams;
}

function address(value: string): Address {
  ensure(value.startsWith('/v1/') && !value.includes('#') && value.length < 4_000, 'expected a v1 request path');
  const [path, query, ...rest] = value.split('?');
  ensure(rest.length === 0 && path && !path.includes('%') && !path.includes('\\'), 'invalid route path');
  const segments = path.split('/').slice(2);
  ensure(segments.every(part => /^[A-Za-z0-9_-]+$/.test(part)), 'invalid route segment');
  const filters = new URLSearchParams(query ?? '');
  return { path: segments, filters };
}

function allowed(filters: URLSearchParams, names: string[]): void {
  const seen = new Set<string>();
  for (const [key] of filters) {
    ensure(names.includes(key) && !seen.has(key), 'unknown or repeated query field ' + key);
    seen.add(key);
  }
}

function numeric(filters: URLSearchParams, field: string, minimum: number, maximum: number): number | undefined {
  const value = filters.get(field);
  if (value === null) {
    return undefined;
  }
  ensure(/^\d{1,16}$/.test(value), 'query field must be an integer: ' + field);
  return integer(Number(value), field, minimum, maximum);
}

function requireMethod(method: string | undefined, expected: string): void {
  if (method !== expected) {
    throw new InputError('expected method ' + expected, 405, 'method');
  }
}

function fixtureIdentity(value: unknown): {graph: string; revision: number} {
  const data = object(value, 'fixture request');
  fields(data, ['graph', 'revision']);
  return { graph: identifier(data.graph, 'graph'), revision: integer(data.revision, 'revision', 1, Number.MAX_SAFE_INTEGER) };
}

function calibrationSelection(value: unknown) {
  if (value === undefined) {
    return undefined;
  }
  const row = object(value, 'calibration selection');
  fields(row, ['run', 'stage']);
  return { run: identifier(row.run, 'run'), stage: identifier(row.stage, 'stage') };
}

class Api {
  constructor(private readonly controller: Controller) {}

  async request(request: IncomingMessage, response: ServerResponse): Promise<void> {
    const { path, filters } = address(request.url ?? '');
    const method = request.method;
    if (path.length === 1) {
      allowed(filters, []);
      const created = ['drills', 'load-runs', 'probes'].includes(path[0]!);
      const result = await this.collection(method, path[0]!, () => requestBody(request));
      json(response, result, method === 'POST' && created ? 202 : 200);
      return;
    }
    if (path.length === 2 && path[0] === 'timeline') {
      requireMethod(method, 'GET');
      allowed(filters, ['after', 'through', 'limit']);
      const head = this.controller.records.status().seq;
      const through = numeric(filters, 'through', 1, Number.MAX_SAFE_INTEGER) ?? head;
      ensure(through <= head, 'requested prefix is not committed');
      json(response, await timeline(this.controller.root, {
        run: identifier(path[1], 'run'), through,
        after: numeric(filters, 'after', 0, Number.MAX_SAFE_INTEGER) ?? 0,
        limit: numeric(filters, 'limit', 1, 500) ?? 100,
      }));
      return;
    }
    if (path.length === 2 && path[0] === 'admin') {
      allowed(filters, []);
      requireMethod(method, 'POST');
      json(response, await this.admin(path[1]!, await requestBody(request)));
      return;
    }
    if (path.length === 2 && path[0] === 'fixtures') {
      requireMethod(method, 'GET');
      allowed(filters, ['revision']);
      json(response, await this.controller.inspectFixture(path[1]!, numeric(filters, 'revision', 1, Number.MAX_SAFE_INTEGER)));
      return;
    }
    if (path.length === 2 && path[0] === 'graphs') {
      requireMethod(method, 'GET');
      allowed(filters, ['revision']);
      const topology = this.controller.graph(path[1]!, numeric(filters, 'revision', 1, Number.MAX_SAFE_INTEGER));
      json(response, { graph: topology.graph, hash: topology.hash });
      return;
    }
    if (path[0] !== 'drills' && path[0] !== 'load-runs' && path[0] !== 'probes') {
      absent('unknown resource');
    }
    const [kind, id, ...sub] = path;
    const run = this.controller.records.projection.selected(identifier(id, 'run'));
    const expectedKind = kind === 'drills' ? 'drill' : kind === 'probes' ? 'probe' : 'load';
    if (run.kind !== expectedKind) {
      absent('run type does not match the resource');
    }
    if (sub.length === 1 && sub[0] === 'abort' && run.kind === 'drill') {
      requireMethod(method, 'POST');
      allowed(filters, []);
      const body = object(await requestBody(request), 'abort request');
      fields(body, []);
      json(response, await this.controller.abortRun(run.id), 202);
      return;
    }
    requireMethod(method, 'GET');
    json(response, await this.read(run.id, sub, filters));
  }

  private async collection(method: string | undefined, resource: string, body: () => Promise<unknown>): Promise<unknown> {
    switch (resource) {
      case 'status':
        requireMethod(method, 'GET');
        return this.controller.status();
      case 'archive-coverage':
        requireMethod(method, 'GET');
        return archiveCoverage(this.controller.root, this.controller.records.status().seq);
      case 'graphs':
        if (method === 'GET') {
          return { graphs: this.controller.records.projection.graphs.list().map(row => ({
            id: row.graph.id, revision: row.graph.revision, hash: row.hash,
          })) };
        }
        requireMethod(method, 'POST');
        return this.controller.publishGraph(graphRevision(await body()));
      case 'estimates': {
        requireMethod(method, 'POST');
        const fields = object(await body(), 'estimate');
        const { calibration, ...input } = fields;
        return this.controller.estimate(estimateInput(input), calibrationSelection(calibration));
      }
      case 'estimate-sweep': {
        requireMethod(method, 'POST');
        const input = sweepInput(await body());
        return sweep(this.controller.graph(input.base.graph, input.base.revision), input);
      }
      case 'estimate-compare': {
        requireMethod(method, 'POST');
        const data = object(await body(), 'estimate comparison');
        fields(data, ['before', 'after']);
        const [base, affected] = await Promise.all([
          this.controller.estimate(estimateInput(data.before)),
          this.controller.estimate(estimateInput(data.after)),
        ]);
        return { base, affected, comparison: compareEnvelope(base, affected) };
      }
      case 'load-runs':
        requireMethod(method, 'POST');
        return this.controller.startLoad(loadPlan(await body()));
      case 'probes':
        requireMethod(method, 'POST');
        return this.controller.startProbe(probePlan(await body()));
      case 'drills':
        requireMethod(method, 'POST');
        return this.controller.startRun(drillPlan(await body()));
      default:
        absent('unknown resource');
    }
  }

  private async admin(path: string, value: unknown): Promise<unknown> {
    switch (path) {
      case 'fixture-up': {
        const request = fixtureIdentity(value);
        return this.controller.provision(request.graph, request.revision);
      }
      case 'fixture-rotate': {
        const body = object(value, 'rotate fixture');
        fields(body, ['graph', 'revision', 'domain']);
        const { domain, ...identity } = body;
        const request = fixtureIdentity(identity);
        return this.controller.rotateFixture(request.graph, request.revision, identifier(domain, 'domain'));
      }
      case 'fixture-down': {
        const request = fixtureIdentity(value);
        return this.controller.stopFixture(request.graph, request.revision);
      }
      case 'reconcile': {
        const body = object(value, 'reconcile request');
        fields(body, ['id']);
        return this.controller.reconcileRun(body.id === undefined ? undefined : identifier(body.id, 'run'));
      }
      default:
        absent('unknown administration resource');
    }
  }

  private async read(id: string, parts: string[], filters: URLSearchParams): Promise<unknown> {
    const live = this.controller.records.projection.selected(id);
    if (parts.length === 0) {
      allowed(filters, ['through']);
      const through = numeric(filters, 'through', 1, Number.MAX_SAFE_INTEGER);
      if (through === undefined) {
        return this.controller.run(id);
      }
      ensure(through <= this.controller.records.status().seq, 'requested prefix is not committed');
      const history = await readEvidenceAt(this.controller.root, id, through);
      return { prefix: history.prefix, ...runView(history.run) };
    }
    const [resource, key, action] = parts;
    if (parts.length === 1) {
      if (resource === 'evidence') {
        allowed(filters, []);
        return live.kind === 'probe' ? probeReport(live) : runEvidence(live);
      }
      if (resource === 'boundary' && live.kind === 'probe') {
        allowed(filters, []);
        return probeReport(live).boundary;
      }
      if (resource === 'actions' && live.kind === 'drill') {
        allowed(filters, []);
        return actionTimeline(live);
      }
      if (resource === 'checkpoint' && live.kind === 'drill') {
        allowed(filters, []);
        return recoveryCheckpoint(live);
      }
      if (resource === 'proof' && live.kind === 'drill') {
        allowed(filters, []);
        if (!live.proof) {
          absent('recovery proof is not sealed');
        }
        return live.proof;
      }
      if (resource === 'compare') {
        allowed(filters, ['before', 'after']);
        const before = identifier(filters.get('before'), 'before stage');
        const after = identifier(filters.get('after'), 'after stage');
        return {
          ...evidenceCheck(stageEvidence(live, before), stageEvidence(live, after)),
          alignment: compareStages(live, before, after),
        };
      }
    }
    if (resource === 'stages' && key && parts.length === 2) {
      allowed(filters, []);
      const evidence = stageEvidence(live, key);
      return { evidence, attribution: attribute(evidence) };
    }
    if (resource === 'stages' && key && action === 'workers' && parts.length === 3) {
      allowed(filters, []);
      return this.controller.workerCounters(id, identifier(key, 'stage'));
    }
    if (resource === 'stages' && key && action === 'samples' && parts.length === 3) {
      allowed(filters, ['after', 'limit', 'service', 'outcome']);
      const service = filters.get('service');
      const outcome = filters.get('outcome');
      return inspectSamples(this.controller.records.blocks, live, key, {
        after: numeric(filters, 'after', 0, 1_000_000) ?? -1,
        limit: numeric(filters, 'limit', 1, 500) ?? 100,
        service: service === null ? undefined : identifier(service, 'service'),
        outcome: outcome === null ? undefined : oneOf(outcome, 'sample outcome', ['ok','failed','timeout','aborted','drop'] as const),
      });
    }
    absent('unknown run resource');
  }
}

export async function listen(controller: Controller, port = 0) {
  const api = new Api(controller);
  const server = listener((request, response) => api.request(request, response));
  const actual = await onLoopback(server, port);
  return { origin: 'http://127.0.0.1:' + actual, close: () => close(server) };
}
