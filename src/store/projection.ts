import { estimate } from '../capacity/envelope.js';
import type { Envelope } from '../capacity/envelope.js';
import { confirmReadback, verifyReceipt, verifyRecovery } from '../evidence/recovery.js';
import type { ActionHistory } from '../evidence/recovery.js';
import { publishEvidence, verifyEvidence } from '../evidence/report.js';
import type { EvidenceBundle, RecoveryProof } from '../evidence/model.js';
import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import { maxRate } from '../load/model.js';
import type { LoadPlan, StagePlan } from '../load/model.js';
import { validatePhase, normalizePlan } from '../drill/model.js';
import { verifyLegacyPair, verifyObservationSet, verifyStoredPreflight } from '../drill/planning.js';
import type { DrillPhase, DrillPlan, DrillPreflight } from '../drill/model.js';
import { absent, canonical, ensure } from '../inputs.js';
import { GraphRegistry } from '../topology/graph.js';
import type { Topology } from '../topology/graph.js';
import { graphRevision } from '../topology/model.js';
import { BlockStore } from './blocks.js';
import type { BlockRef } from './blocks.js';
import type { Event } from './event.js';
import type { Frame } from './journal.js';

export interface StageRecord {
  plan: StagePlan;
  envelope: Envelope;
  openedSeq: number;
  sealedSeq: number | null;
  ref: BlockRef | null;
  evidence: EvidenceBundle | null;
}

interface RunState {
  id: string;
  graphHash: string;
  stages: StageRecord[];
}

export interface Measurement extends RunState {
  kind: 'load';
  plan: LoadPlan;
}

export interface Drill extends RunState {
  kind: 'drill';
  plan: DrillPlan;
  phase: DrillPhase;
  detail: string | null;
  /** Baseline envelope captured when the drill was created. */
  envelope: Envelope;
  /** Tier selection made from that baseline observation set. */
  preflight: DrillPreflight;
  /** Execution preflight made immediately before any effect, if one ran. */
  execution: {envelope: Envelope; preflight: DrillPreflight} | null;
  actions: Map<string, ActionHistory>;
  readback: WorkerState[];
  readbackSeq: number | null;
  aborted: boolean;
  proof: RecoveryProof | null;
}

export type Run = Measurement | Drill;

export function stageOf(run: Run, id: string): StageRecord {
  const selected = run.stages.find(stage => stage.plan.stage === id);
  if (!selected) {
    absent('stage does not exist: ' + id);
  }
  return selected;
}

export function latestEvidence(run: Run, phase: StagePlan['phase']): EvidenceBundle | null {
  return run.stages.findLast(row => row.plan.phase === phase && row.evidence !== null)?.evidence ?? null;
}

export class Projection {
  readonly graphs = new GraphRegistry();
  private readonly runs = new Map<string, Run>();

  constructor(private readonly blocks: BlockStore) {}

  selected(id: string): Run {
    const run = this.runs.get(id);
    if (!run) {
      absent('run does not exist: ' + id);
    }
    return run;
  }

  maybe(id: string): Run | undefined {
    return this.runs.get(id);
  }

  active(): Run[] {
    return Array.from(this.runs.values()).filter(run => {
      if (run.kind === 'load') {
        return !latestEvidence(run, 'standalone');
      }
      return run.phase !== 'recovered' && (
        run.phase !== 'blocked' || (run.proof === null && run.actions.size > 0)
      );
    });
  }

  drill(id: string): Drill {
    const run = this.selected(id);
    if (run.kind !== 'drill') {
      absent('drill does not exist: ' + id);
    }
    return run;
  }

  topology(run: Run): Topology {
    const topology = this.graphs.get(run.plan.graph, run.plan.revision);
    ensure(topology.hash === run.graphHash, 'run graph identity differs from its revision');
    return topology;
  }

  async apply(frame: Frame): Promise<void> {
    const event = frame.event;
    switch (event.kind) {
      case 'graph.published': {
        const graph = graphRevision(event.graph);
        ensure(canonical(graph) === canonical(event.graph), 'graph frame is not in v1 canonical form');
        ensure(!this.graphs.prepare(graph).existing, 'journal contains duplicate graph publication');
        this.graphs.publishGraph(graph);
        break;
      }
      case 'load.created': {
        const run: Measurement = { id: event.plan.id, kind: 'load', plan: event.plan, graphHash: event.graphHash, stages: [] };
        this.register(run);
        break;
      }
      case 'drill.created': {
        const evidence = this.creation(event);
        const plan = normalizePlan(event.plan);
        ensure(evidence.preflight.selected !== null, 'drill was created without a sustainable reduction tier');
        const run: Drill = {
          id: plan.id, kind: 'drill', plan, graphHash: event.graphHash,
          phase: 'planned', detail: null, actions: new Map(), readback: [], readbackSeq: null,
          aborted: false, proof: null, execution: null, stages: [],
          envelope: evidence.envelope, preflight: evidence.preflight,
        };
        verifyStoredPreflight(this.topology(run), run.plan, run.envelope, run.preflight);
        this.register(run);
        break;
      }
      case 'drill.preflight': {
        const run = this.drill(event.run);
        ensure(run.execution === null && run.phase === 'applying' && run.actions.size === 0,
          'execution preflight is not eligible');
        ensure(event.envelope.graphHash === run.graphHash, 'execution preflight belongs to another graph');
        const replayed = verifyStoredPreflight(this.topology(run), run.plan, event.envelope, event.preflight);
        run.execution = { envelope: event.envelope, preflight: replayed };
        break;
      }
      case 'drill.phase': {
        const run = this.drill(event.run);
        validatePhase(run.phase, event.phase);
        ensure(event.phase !== 'recovered', 'recovered stage requires an atomic proof publication');
        run.phase = event.phase;
        run.detail = event.detail;
        break;
      }
      case 'drill.abort': {
        const run = this.drill(event.run);
        ensure(run.phase !== 'recovered' && !run.aborted, 'invalid repeated or completed abort');
        run.aborted = true;
        break;
      }
      case 'drill.intent':
        this.addIntent(event.intent);
        break;
      case 'drill.receipt':
        this.addReceipt(event.receipt);
        break;
      case 'drill.readback': {
        const run = this.drill(event.run);
        ensure(run.phase === 'restoring', 'read-back occurred outside restoration');
        ensure(event.states.length === run.actions.size, 'read-back does not cover all actions');
        const states = new Map(event.states.map(row => [row.instance, row]));
        for (const action of run.actions.values()) {
          const state = states.get(action.intent.instance);
          ensure(state, 'read-back missing action instance');
          confirmReadback(action, state);
        }
        run.readback = event.states;
        run.readbackSeq = frame.seq;
        break;
      }
      case 'stage.started':
        this.start(event.plan, event.envelope, frame.seq);
        break;
      case 'stage.sealed':
        await this.seal(event.ref, event.evidence, frame.seq);
        break;
      case 'drill.proof':
        this.finish(this.drill(event.run), event.proof);
        break;
      default:
        throw new Error('unsupported journal event');
    }
  }

  private register(run: Run): void {
    ensure(!this.runs.has(run.id), 'run identity already exists');
    this.topology(run);
    this.runs.set(run.id, run);
  }

  /**
   * Read a `drill.created` frame. Current frames carry an ordered tier
   * `preflight`; pre-tier frames carry a single `degraded` envelope that is
   * re-verified and normalized into the one-tier representation.
   */
  private creation(event: Extract<Event, {kind: 'drill.created'}>): Pick<Drill, 'envelope' | 'preflight'> {
    const plan = normalizePlan(event.plan);
    const raw = event as { envelope: Envelope; preflight?: DrillPreflight; degraded?: Envelope };
    if (raw.preflight !== undefined) {
      return { envelope: raw.envelope, preflight: raw.preflight };
    }
    ensure(raw.degraded !== undefined, 'drill creation lacks capacity evidence');
    const topology = this.graphs.get(plan.graph, plan.revision);
    return { envelope: raw.envelope, preflight: verifyLegacyPair(topology, plan, raw.envelope, raw.degraded) };
  }

  /** The tier chosen by the most recent preflight, or null before one succeeded. */
  private selectedTier(run: Drill) {
    const source = run.execution?.preflight ?? run.preflight;
    const index = source.selected;
    return index === null ? null : source.tiers[index]!;
  }

  private addIntent(intent: ActionIntent): void {
    const run = this.drill(intent.run);
    ensure(run.phase === 'applying' && !run.actions.has(intent.id), 'action intent is not eligible');
    const topology = this.topology(run);
    const instance = topology.instances.get(intent.instance);
    ensure(instance && run.plan.domains.includes(instance.domain) &&
      !Array.from(run.actions.values()).some(row => row.intent.instance === instance.id),
    'action does not target a unique worker in the protected scope');
    const tier = this.selectedTier(run);
    ensure(tier !== null, 'action intent lacks a selected reduction tier');
    const target = tier.targets.find(row => row.instance === instance.id);
    ensure(target !== undefined && target.expectedRate === intent.expectedRate &&
      target.newRate === intent.newRate && target.generation === intent.generation,
    'action intent does not match the selected reduction tier');
    run.actions.set(intent.id, { intent, applied: null, reverted: null });
  }

  private addReceipt(receipt: ActionReceipt): void {
    const run = this.drill(receipt.run);
    const row = run.actions.get(receipt.id);
    ensure(row, 'action receipt lacks its durable intent');
    verifyReceipt(row.intent, receipt, receipt.effect);
    if (receipt.effect === 'applied') {
      ensure(row.applied === null && ['applying', 'restoring'].includes(run.phase),
        'duplicate apply or receipt outside action boundary');
      row.applied = receipt;
    } else {
      ensure(run.phase === 'restoring' && row.applied !== null && row.reverted === null &&
        row.applied.ordinal < receipt.ordinal, 'unexpected revert receipt');
      row.reverted = receipt;
    }
  }

  private start(plan: StagePlan, envelope: Envelope, seq: number): void {
    const run = this.selected(plan.run);
    const topology = this.topology(run);
    ensure(!run.stages.some(row => row.plan.stage === plan.stage), 'stage id was used already');
    const wanted = plan.phase === 'probe' || plan.phase === 'recovery' ? 'verifying' : plan.phase;
    ensure(run.kind === 'load' ? wanted === 'standalone' : wanted === run.phase,
      'stage is not allowed in the current run phase');
    ensure(plan.graphHash === topology.hash && plan.graphHash === envelope.graphHash, 'stage graph fingerprint mismatch');
    verifyObservationSet(topology, envelope.instanceEvidence);
    const recomputed = estimate(topology, {
      graph: topology.graph.id, revision: topology.graph.revision, shares: plan.shares,
      offered: maxRate(plan), failedDomains: [], overrides: [],
    }, envelope.instanceEvidence);
    ensure(canonical(envelope) === canonical(recomputed), 'stage envelope is not reproducible');
    run.stages.push({ plan, envelope, openedSeq: seq, sealedSeq: null, ref: null, evidence: null });
  }

  private async seal(ref: BlockRef, evidence: EvidenceBundle, seq: number): Promise<void> {
    const run = this.selected(ref.run);
    const selected = stageOf(run, ref.stage);
    ensure(selected.ref === null && selected.openedSeq < seq, 'stage sample already sealed or has no start');
    const block = await this.blocks.read(ref);
    verifyEvidence(evidence, publishEvidence(this.topology(run), selected.plan, ref, block, selected.envelope));
    selected.ref = ref;
    selected.evidence = evidence;
    selected.sealedSeq = seq;
  }

  constructProof(run: Drill, at: number): RecoveryProof {
    const baseline = latestEvidence(run, 'baseline');
    const probe = latestEvidence(run, 'probe');
    const recovery = latestEvidence(run, 'recovery');
    ensure(run.phase === 'verifying' && baseline && probe && recovery && run.readbackSeq !== null,
      'recovery proof requires readback, health and recovery traffic');
    ensure(stageOf(run, probe.stage).openedSeq > run.readbackSeq &&
      stageOf(run, recovery.stage).openedSeq > (stageOf(run, probe.stage).sealedSeq ?? Infinity),
    'recovery stages precede their verification boundary');
    this.checkTierReceipts(run);
    return verifyRecovery({
      run: run.id, graphHash: run.graphHash, baseline, probe, recovery,
      degraded: latestEvidence(run, 'degraded'), actions: Array.from(run.actions.values()),
      states: run.readback, aborted: run.aborted, minSuccessPpm: run.plan.minSuccessPpm, verifiedAt: at,
    });
  }

  /**
   * Require every applied receipt and the degraded-stage observation to match
   * the tier selected by the execution preflight.
   */
  private checkTierReceipts(run: Drill): void {
    const tier = this.selectedTier(run);
    ensure(tier !== null, 'drill receipts lack a selected reduction tier');
    const targets = new Map(tier.targets.map(row => [row.instance, row]));
    for (const action of run.actions.values()) {
      const target = targets.get(action.intent.instance);
      ensure(target !== undefined, 'applied receipt is outside the selected reduction tier');
      if (action.applied !== null) {
        ensure(action.applied.before === target.expectedRate && action.applied.after === target.newRate,
          'applied receipt does not match the selected reduction tier');
      }
      if (action.reverted !== null) {
        ensure(action.reverted.before === target.newRate && action.reverted.after === target.expectedRate,
          'revert receipt does not match the selected reduction tier');
      }
    }
    const degraded = latestEvidence(run, 'degraded');
    if (degraded === null) {
      return;
    }
    // The degraded stage observes post-effect workers. Compare it to the
    // pre-effect observation set with the selected tier applied: affected
    // workers must show the new rate and every other worker its prior rate.
    const before = (run.execution?.envelope ?? run.envelope).instanceEvidence;
    const expected = new Map(before.map(row => [row.instance, row.rate]));
    for (const target of tier.targets) {
      ensure(target.expectedRate === expected.get(target.instance),
        'selected tier no longer matches its pre-effect observation');
      expected.set(target.instance, target.newRate);
    }
    const stage = run.stages.findLast(row => row.plan.stage === degraded.stage)!;
    const observed = new Map(stage.envelope.instanceEvidence.map(row => [row.instance, row.rate]));
    ensure(expected.size === observed.size &&
      Array.from(expected).every(([instance, rate]) => observed.get(instance) === rate),
    'degraded stage evidence does not match the selected tier');
  }

  private finish(run: Drill, proof: RecoveryProof): void {
    validatePhase(run.phase, 'recovered');
    ensure(canonical(proof) === canonical(this.constructProof(run, proof.verifiedAt)), 'stored recovery proof differs');
    run.proof = proof;
    run.phase = 'recovered';
    run.detail = null;
  }
}

export function runView(run: Run) {
  const evidence = run.stages.map(row => ({
    stage: row.plan.stage, phase: row.plan.phase, startedSeq: row.openedSeq,
    sealedSeq: row.sealedSeq, evidence: row.evidence?.fingerprint ?? null,
  }));
  if (run.kind === 'load') {
    return { kind: run.kind, id: run.id, graphHash: run.graphHash, state: evidence.some(row => row.sealedSeq !== null)
      ? 'sealed' : 'pending', evidence };
  }
  return {
    kind: run.kind, id: run.id, phase: run.phase, graphHash: run.graphHash, detail: run.detail,
    aborted: run.aborted, evidence, proof: run.proof?.fingerprint ?? null,
    tiers: run.plan.tiers.length, selectedTier: run.preflight.selected,
    executedTier: run.execution?.preflight.selected ?? null,
  };
}
