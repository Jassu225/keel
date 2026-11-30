// lib/person-recount.ts — when a device counts its person-level rows again
// (docs/ks-flow-links-spec.md section 37, M2).
//
// The count (one read of the four collections, then `personRows` and
// `personDigest` into the device's record) is never taken on a timer. It is
// asked for at the moments the rows change: at daemon start, after a
// person-level write this daemon makes to its own store (an import, the
// auto-unpause, the door's `person.write` while it is the master), and after
// an outbox flush that wrote a person-level document. A count that fails is
// tried again after 1 minute, then 2, 4, 8 and 15 minutes (a retry of a
// request that was made, not a schedule), until one succeeds.
//
// Requests are never lost: one that arrives while a count runs makes it run
// once more afterwards (the running read may have been taken before the
// write the request is for), and any number of them in that time make one.

/** The first retry after a failed count, doubling up to RECOUNT_RETRY_MAX_MS. */
export const RECOUNT_RETRY_MIN_MS = 60_000;
export const RECOUNT_RETRY_MAX_MS = 15 * 60_000;

export interface RecounterDeps {
  /** One count: true when the rows were read (and their figures kept), false when it failed (the caller says why). A throw counts as a failure. */
  count: () => Promise<boolean>;
  /** The timer of a retry (default: setTimeout, not holding the process). Tests pass their own. */
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
}

export class Recounter {
  private running: Promise<void> | null = null;
  private again = false;
  private backoffMs = 0;
  private timer: unknown = null;
  private readonly setTimer: (fn: () => void, ms: number) => unknown;
  private readonly clearTimer: (handle: unknown) => void;

  constructor(private readonly d: RecounterDeps) {
    this.setTimer =
      d.setTimer ??
      ((fn, ms) => {
        const t = setTimeout(fn, ms);
        t.unref?.();
        return t;
      });
    this.clearTimer = d.clearTimer ?? ((h) => clearTimeout(h as ReturnType<typeof setTimeout>));
  }

  /** Count now. Resolves when the count that covers this request is done; never rejects. */
  request(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.cancelRetry();
    this.running = this.loop().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  /** The wait before the next retry, in ms (null: none is planned: the last count worked, or none failed yet). */
  retryIn(): number | null {
    return this.timer === null ? null : this.backoffMs;
  }

  /** Forget a planned retry (the daemon stops). */
  stop(): void {
    this.cancelRetry();
  }

  private async loop(): Promise<void> {
    do {
      this.again = false;
      let ok = false;
      try {
        ok = await this.d.count();
      } catch {
        ok = false;
      }
      if (ok) {
        this.backoffMs = 0;
        this.cancelRetry();
      } else if (!this.again) this.planRetry();
    } while (this.again);
  }

  private planRetry(): void {
    this.cancelRetry();
    this.backoffMs = this.backoffMs ? Math.min(this.backoffMs * 2, RECOUNT_RETRY_MAX_MS) : RECOUNT_RETRY_MIN_MS;
    this.timer = this.setTimer(() => {
      this.timer = null;
      void this.request();
    }, this.backoffMs);
  }

  private cancelRetry(): void {
    if (this.timer !== null) this.clearTimer(this.timer);
    this.timer = null;
  }
}
