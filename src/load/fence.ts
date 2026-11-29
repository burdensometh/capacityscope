import type { Clock } from '../clock.js';
import { maxRate } from './model.js';
import type { LoadRecipe } from './model.js';
import type { Scheduled } from './schedule.js';

export type Permit = 'send' | 'aborted' | 'lateness';

/** Refuse overdue work instead of sending a burst to catch up after a stalled clock. */
export class PaceFence {
  private readonly gap: number;
  private readonly deadline: number;
  private readonly start: number;
  private permittedAt = -Infinity;

  constructor(
    private readonly clock: Clock,
    recipe: LoadRecipe,
  ) {
    this.start = this.clock.monotonic();
    this.gap = Math.floor(1_000 / maxRate(recipe));
    this.deadline = this.start + recipe.pace.reduce((acc, rung) => acc + rung.durationMs, 0) +
      Math.min(150, Math.max(50, this.gap));
  }

  async permit(scheduled: Scheduled, signal: AbortSignal): Promise<Permit> {
    if (signal.aborted) {
      return 'aborted';
    }
    const desired = Math.max(this.start + scheduled.scheduled, this.permittedAt + this.gap);
    if (desired > this.deadline || this.clock.monotonic() > this.deadline) {
      return 'lateness';
    }
    try {
      await this.clock.wait(desired - this.clock.monotonic(), signal);
    } catch (error) {
      if (signal.aborted) {
        return 'aborted';
      }
      throw error;
    }
    if (signal.aborted) {
      return 'aborted';
    }
    return this.clock.monotonic() <= this.deadline ? 'send' : 'lateness';
  }

  dispatched(): void {
    this.permittedAt = this.clock.monotonic();
  }

  /** True once the wall-clock budget for the planned schedule has elapsed. */
  expired(): boolean {
    return this.clock.monotonic() > this.deadline;
  }

  elapsed(): number {
    return Math.max(0, Math.round(this.clock.monotonic() - this.start));
  }
}
