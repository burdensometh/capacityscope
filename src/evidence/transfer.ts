import type { CoefficientCalibration } from '../capacity/envelope.js';
import { ensure, order } from '../inputs.js';
import type { Topology } from '../topology/graph.js';

export type TransferReason =
  | 'edge-added'
  | 'edge-removed'
  | 'class-changed'
  | 'endpoint-changed'
  | 'contract-changed'
  | 'not-covered';

export interface EdgeAdoption {
  edge: string;
  class: string;
  adopted: boolean;
  coefficientSource: 'measured' | 'declared';
  reason: TransferReason | null;
  calls: number | null;
  parents: number | null;
}

export interface DroppedObservation {
  edge: string;
  class: string;
  calls: number;
  parents: number;
  reason: 'edge-removed';
}

export interface TransferReport {
  source: {
    run: string;
    stage: string;
    graph: string;
    revision: number;
    graphHash: string;
    evidence: string;
    estimate: string;
  };
  target: {
    graph: string;
    revision: number;
    graphHash: string;
  };
  edges: EdgeAdoption[];
  dropped: DroppedObservation[];
}

export interface CalibrationTransfer {
  calibration: CoefficientCalibration;
  report: TransferReport;
}

interface Provenance {
  run: string;
  stage: string;
  estimate: string;
}

function declined(edge: string, kind: string, reason: TransferReason): EdgeAdoption {
  return { edge, class: kind, adopted: false, coefficientSource: 'declared', reason, calls: null, parents: null };
}

export function transferCalibration(
  source: Topology,
  target: Topology,
  measured: CoefficientCalibration,
  provenance: Provenance,
): CalibrationTransfer {
  ensure(measured.graphHash === source.hash, 'calibration belongs to a different graph');
  ensure(source.graph.id === target.graph.id, 'calibration evidence belongs to a different graph');
  ensure(source.hash !== target.hash, 'calibration transfer requires a revised graph');
  const sourceEdges = new Map(source.graph.edges.map(row => [row.id, row]));
  const targetEdges = new Map(target.graph.edges.map(row => [row.id, row]));
  const observations = new Map(measured.observations.map(row => [row.edge, row]));
  for (const row of measured.observations) {
    ensure(sourceEdges.has(row.edge), 'calibration observation lacks a source edge');
  }
  const edges: EdgeAdoption[] = [];
  const carried: CoefficientCalibration['observations'] = [];
  for (const edge of [...target.graph.edges].sort((a, b) => order(a.id, b.id))) {
    const before = sourceEdges.get(edge.id);
    const observed = observations.get(edge.id);
    if (before === undefined) {
      edges.push(declined(edge.id, edge.class, 'edge-added'));
      continue;
    }
    if (before.class !== edge.class) {
      edges.push(declined(edge.id, edge.class, 'class-changed'));
      continue;
    }
    if (before.from !== edge.from || before.to !== edge.to) {
      edges.push(declined(edge.id, edge.class, 'endpoint-changed'));
      continue;
    }
    if (before.coefficient !== edge.coefficient || before.fallback !== edge.fallback) {
      edges.push(declined(edge.id, edge.class, 'contract-changed'));
      continue;
    }
    if (observed === undefined) {
      edges.push(declined(edge.id, edge.class, 'not-covered'));
      continue;
    }
    ensure(observed.class === edge.class, 'calibration observation class differs from its edge');
    carried.push({ edge: observed.edge, class: observed.class, calls: observed.calls, parents: observed.parents });
    edges.push({
      edge: edge.id, class: edge.class, adopted: true, coefficientSource: 'measured',
      reason: null, calls: observed.calls, parents: observed.parents,
    });
  }
  carried.sort((a, b) => order(a.edge, b.edge));
  const dropped: DroppedObservation[] = measured.observations
    .filter(row => !targetEdges.has(row.edge))
    .sort((a, b) => order(a.edge, b.edge))
    .map(row => ({ edge: row.edge, class: row.class, calls: row.calls, parents: row.parents, reason: 'edge-removed' }));
  return {
    calibration: { graphHash: target.hash, observations: carried, evidence: measured.evidence },
    report: {
      source: {
        run: provenance.run,
        stage: provenance.stage,
        graph: source.graph.id,
        revision: source.graph.revision,
        graphHash: source.hash,
        evidence: measured.evidence,
        estimate: provenance.estimate,
      },
      target: { graph: target.graph.id, revision: target.graph.revision, graphHash: target.hash },
      edges,
      dropped,
    },
  };
}
