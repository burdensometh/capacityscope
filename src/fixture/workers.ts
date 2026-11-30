import { readFile } from 'node:fs/promises';
import { fingerprint, conflict, absent, Serial } from '../inputs.js';
import { atomicWrite } from '../store/atomic.js';
import type { ActionIntent, ActionReceipt, WorkerState } from './protocol.js';
import type { Instance } from '../topology/model.js';

interface OwnedReceipt {
  intent: ActionIntent;
  applied: ActionReceipt;
  reverted: ActionReceipt | null;
}

interface Disk {
  v: 1;
  ordinal: number;
  rows: WorkerState[];
  receipts: OwnedReceipt[];
}

export class WorkerLedger {
  private readonly serial = new Serial();
  private readonly instances: Map<string, WorkerState>;
  private readonly receipts = new Map<string, OwnedReceipt>();
  private ordinal: number;

  private constructor(
    private readonly path: string,
    disk: Disk,
  ) {
    this.instances = new Map(disk.rows.map(row => [row.instance, row]));
    this.ordinal = disk.ordinal;
    for (const row of disk.receipts) {
      this.receipts.set(row.intent.id, row);
    }
  }

  static async open(path: string, managed: Instance[], generation: string): Promise<WorkerLedger> {
    const old = await readFile(path, 'utf8').then(
      s => JSON.parse(s) as Disk,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT' ? undefined : Promise.reject(error),
    );
    if (old && old.v !== 1) {
      throw new Error('unsupported fixture state');
    }
    const workers = new WorkerLedger(path, {
      v: 1,
      ordinal: old?.ordinal ?? 0,
      rows: managed.map(row => ({
        instance: row.id,
        generation,
        rate: row.rate,
        initialRate: row.rate,
        action: null,
      })),
      receipts: old?.receipts ?? [],
    });
    await workers.persist();
    return workers;
  }

  state(id: string): WorkerState {
    const state = this.instances.get(id);
    if (!state) {
      absent('fixture does not manage instance ' + id);
    }
    return state;
  }

  states(): WorkerState[] {
    return Array.from(this.instances.values());
  }

  evidence(id: string, instance: string): OwnedReceipt | null {
    const receipt = this.receipts.get(id);
    return receipt?.intent.instance === instance ? receipt : null;
  }

  evidenceBatch(queries: {id: string; instance: string}[]): {id: string; instance: string; receipt: OwnedReceipt | null}[] {
    const seen = new Set<string>();
    return queries.map(query => {
      const key = query.instance + ':' + query.id;
      if (!seen.has(key)) {
        this.state(query.instance);
        seen.add(key);
      }
      return { id: query.id, instance: query.instance, receipt: this.evidence(query.id, query.instance) };
    });
  }

  apply(intent: ActionIntent): Promise<ActionReceipt> {
    return this.serial.run(async () => {
      const known = this.receipts.get(intent.id);
      if (known) {
        if (fingerprint('intent', known.intent) !== fingerprint('intent', intent)) {
          conflict('action identity already has other intent');
        }
        return known.applied;
      }
      const worker = this.state(intent.instance);
      if (worker.generation !== intent.generation || worker.rate !== intent.expectedRate || worker.action !== null) {
        conflict('fixture state changed before effect');
      }
      const applied: ActionReceipt = {
        id: intent.id,
        run: intent.run,
        instance: intent.instance,
        generation: intent.generation,
        effect: 'applied',
        before: worker.rate,
        after: intent.newRate,
        ordinal: this.ordinal + 1,
        at: Date.now(),
      };
      const changed = { ...worker, action: intent.id, rate: intent.newRate };
      const owned = { intent, applied, reverted: null };
      await this.commit(changed, owned, applied.ordinal);
      return applied;
    });
  }

  revert(id: string, instance: string, generation: string): Promise<{ receipt: ActionReceipt; state: WorkerState }> {
    return this.serial.run(async () => {
      const known = this.evidence(id, instance);
      if (!known || known.intent.generation !== generation) {
        absent('fixture action receipt does not exist in this generation');
      }
      if (known.reverted) {
        return { receipt: known.reverted, state: this.state(instance) };
      }
      const worker = this.state(instance);
      if (worker.generation !== generation || worker.action !== id || worker.rate !== known.applied.after) {
        conflict('fixture no longer owns the action at this generation');
      }
      const reverted: ActionReceipt = {
        ...known.applied,
        effect: 'reverted',
        before: worker.rate,
        after: known.applied.before,
        ordinal: this.ordinal + 1,
        at: Date.now(),
      };
      const restored = { ...worker, action: null, rate: known.applied.before };
      await this.commit(
        restored,
        { ...known, reverted },
        reverted.ordinal,
      );
      return { receipt: reverted, state: restored };
    });
  }

  private persist(): Promise<void> {
    const disk: Disk = { v: 1, ordinal: this.ordinal, rows: this.states(), receipts: Array.from(this.receipts.values()) };
    return atomicWrite(this.path, JSON.stringify(disk) + '\n');
  }

  private async commit(row: WorkerState, receipt: OwnedReceipt, next: number): Promise<void> {
    const rows = this.states().map(value => value.instance === row.instance ? row : value);
    const receipts = Array.from(this.receipts.values()).filter(value => value.intent.id !== receipt.intent.id);
    receipts.push(receipt);
    const disk: Disk = { v: 1, ordinal: next, rows, receipts };
    await atomicWrite(this.path, JSON.stringify(disk) + '\n');
    this.instances.set(row.instance, row);
    this.receipts.set(receipt.intent.id, receipt);
    this.ordinal = next;
  }
}
