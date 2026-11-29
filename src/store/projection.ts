import { estimate } from '../capacity/envelope.js';
import type { Envelope } from '../capacity/envelope.js';
import { confirmReadback, verifyReceipt, verifyRecovery } from '../evidence/recovery.js';
import type { ActionHistory } from '../evidence/recovery.js';
import { publishEvidence, verifyEvidence } from '../evidence/report.js';
import type { EvidenceBundle, RecoveryProof } from '../evidence/model.js';
import type { ActionIntent, ActionReceipt, WorkerState } from '../fixture/protocol.js';
import { maxRate } from '../load/model.js';
import type { LoadPlan, SampleBlock, StagePlan } from '../load/model.js';
import { validatePhase } from '../drill/model.js';
import { verifyInitialPair, verifyObservationSet } from '../drill/planning.js';
import type { DrillPhase, DrillPlan } from '../drill/model.js';
import { absent, canonical, ensure } from '../inputs.js';
import { GraphRegistry } from '../topology/graph.js';
import type { Topology } from '../topology/graph.js';
import { graphRevision } from '../topology/model.js';
import { BlockStore } from './blocks.js';
import type { BlockRef } from './blocks.js';
import type { Frame } from './journal.js';
import type { EntryGateResult } from '../evidence/gates.js';
import { canonicalEntryGates, evaluateEntryGates } from '../evidence/gates.js';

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
  entryGates: EntryGateResult[];
  envelope: Envelope;
  degraded: Envelope;
  actions: Map<string, ActionHistory>;
  readback: WorkerState[];
  readbackSeq: number | null;
  aborted: boolean;
  proof: RecoveryProof | null;
  recoveryBlock: SampleBlock | null;
  recoveryBlockStage: string | null;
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
        const run: Drill = {
          id: event.plan.id, kind: 'drill', plan: event.plan, graphHash: event.graphHash,
          phase: 'planned', detail: null, entryGates: [], actions: new Map(), readback: [], readbackSeq: null,
          aborted: false, proof: null, recoveryBlock: null, recoveryBlockStage: null,
          envelope: event.envelope, degraded: event.degraded, stages: [],
        };
        verifyInitialPair(this.topology(run), run.plan, event.envelope, event.degraded);
        this.register(run);
        break;
      }
      case 'drill.phase': {
        const run = this.drill(event.run);
        validatePhase(run.phase, event.phase);
        ensure(event.phase !== 'recovered', 'recovered stage requires an atomic proof publication');
        run.phase = event.phase;
        run.detail = event.detail;
        run.entryGates = event.phase === 'blocked' ? canonicalEntryGates(event.entryGates ?? []) : [];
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

  private addIntent(intent: ActionIntent): void {
    const run = this.drill(intent.run);
    ensure(run.phase === 'applying' && !run.actions.has(intent.id), 'action intent is not eligible');
    const topology = this.topology(run);
    const instance = topology.instances.get(intent.instance);
    ensure(instance && run.plan.domains.includes(instance.domain) &&
      !Array.from(run.actions.values()).some(row => row.intent.instance === instance.id),
    'action does not target a unique worker in the protected scope');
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

  /**
   * Loads the sealed recovery sample block into the in-memory run so the proof
   * construction path stays synchronous. The block content is independently
   * checksum-verified by the block store before it is returned. Plans without
   * entry gates never need the raw samples, so no block is loaded for them.
   */
  async cacheRecoveryBlock(run: Drill): Promise<SampleBlock | null> {
    const requirements = run.plan.entryGates ?? [];
    if (requirements.length === 0) {
      return null;
    }
    const recovery = latestEvidence(run, 'recovery');
    ensure(run.phase === 'verifying' && recovery !== null && run.readbackSeq !== null,
      'recovery proof requires readback, health and recovery traffic');
    const recoveryStage = stageOf(run, recovery.stage);
    ensure(recoveryStage.ref !== null, 'recovery stage has no sealed sample block');
    if (run.recoveryBlock !== null && run.recoveryBlockStage === recovery.stage) {
      return run.recoveryBlock;
    }
    // A reconcile retry seals a fresh recovery stage; discard the previous attempt's block.
    const block = await this.blocks.read(recoveryStage.ref);
    run.recoveryBlock = block;
    run.recoveryBlockStage = recovery.stage;
    return block;
  }

  constructProof(run: Drill, at: number): RecoveryProof {
    const baseline = latestEvidence(run, 'baseline');
    const probe = latestEvidence(run, 'probe');
    const recovery = latestEvidence(run, 'recovery');
    ensure(run.phase === 'verifying' && baseline && probe && recovery && run.readbackSeq !== null,
      'recovery proof requires readback, health and recovery traffic');
    const probeStage = stageOf(run, probe.stage);
    const recoveryStage = stageOf(run, recovery.stage);
    ensure(probeStage.openedSeq > run.readbackSeq &&
      recoveryStage.openedSeq > (probeStage.sealedSeq ?? Infinity),
    'recovery stages precede their verification boundary');
    const requirements = run.plan.entryGates ?? [];
    if (requirements.length > 0 &&
      (run.recoveryBlock === null || run.recoveryBlockStage !== recovery.stage)) {
      // Live runs pre-cache the block before reaching proof construction; this
      // branch only serves synchronous journal replay, which cannot await I/O.
      ensure(recoveryStage.ref !== null, 'recovery stage has no sealed sample block');
      run.recoveryBlock = this.blocks.readSync(recoveryStage.ref);
      run.recoveryBlockStage = recovery.stage;
    }
    const entryGates = evaluateEntryGates(requirements, run.recoveryBlock);
    return verifyRecovery({
      run: run.id, graphHash: run.graphHash, baseline, probe, recovery,
      degraded: latestEvidence(run, 'degraded'), actions: Array.from(run.actions.values()),
      states: run.readback, aborted: run.aborted, minSuccessPpm: run.plan.minSuccessPpm,
      entryGates, verifiedAt: at,
    });
  }

  private finish(run: Drill, proof: RecoveryProof): void {
    validatePhase(run.phase, 'recovered');
    ensure(canonical(proof) === canonical(this.constructProof(run, proof.verifiedAt)), 'stored recovery proof differs');
    run.proof = proof;
    run.phase = 'recovered';
    run.detail = null;
    run.entryGates = [];
    run.recoveryBlock = null;
    run.recoveryBlockStage = null;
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
    aborted: run.aborted, entryGates: run.phase === 'blocked' ? run.entryGates : [],
    evidence, proof: run.proof?.fingerprint ?? null,
  };
}
