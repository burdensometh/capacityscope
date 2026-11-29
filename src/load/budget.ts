import { ensure } from '../inputs.js';

interface Waiter {
  signal: AbortSignal;
  resolve: (acquired: boolean) => void;
  abort: () => void;
}

/**
 * A single send-concurrency allowance shared by every stage that is running at
 * once. Each dispatched request holds one unit until its worker exchange
 * settles, so parallel fixtures draw from the same explicit ceiling instead of
 * each reserving a private budget.
 */
export class SendBudget {
  private used = 0;
  private high = 0;
  private readonly waiters: Waiter[] = [];

  constructor(readonly limit: number) {
    ensure(Number.isSafeInteger(limit) && limit >= 1 && limit <= 64,
      'send concurrency limit must be an integer from 1 to 64');
  }

  get inUse(): number {
    return this.used;
  }

  get peak(): number {
    return this.high;
  }

  tryAcquire(): boolean {
    if (this.used >= this.limit) {
      return false;
    }
    this.take();
    return true;
  }

  /** Wait for a free unit, or give up when the run is aborted. */
  acquire(signal: AbortSignal): Promise<boolean> {
    if (signal.aborted) {
      return Promise.resolve(false);
    }
    if (this.used < this.limit) {
      this.take();
      return Promise.resolve(true);
    }
    return new Promise<boolean>(resolve => {
      const waiter: Waiter = { signal, resolve, abort: () => undefined };
      waiter.abort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        resolve(false);
      };
      signal.addEventListener('abort', waiter.abort, { once: true });
      this.waiters.push(waiter);
    });
  }

  release(): void {
    const next = this.waiters.shift();
    if (!next) {
      this.used = Math.max(0, this.used - 1);
      return;
    }
    next.signal.removeEventListener('abort', next.abort);
    if (next.signal.aborted) {
      // The waiting run went away; keep this unit free for whoever is next.
      this.used = Math.max(0, this.used - 1);
      next.resolve(false);
      return;
    }
    next.resolve(true);
  }

  private take(): void {
    this.used += 1;
    this.high = Math.max(this.high, this.used);
  }
}
