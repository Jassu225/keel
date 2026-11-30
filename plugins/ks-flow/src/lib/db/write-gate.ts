// lib/db/write-gate.ts — the write gate's drop-and-log, for a store with no
// outbox (PocketBase). The outbox (outbox.ts) does the same for Firestore:
// while `blocked()` names a reason (lib/versioning.ts storeWriteBlock: this
// device is behind on the data format, or waits for the project move), a write
// is dropped, never queued, and the drops are logged at most every 5 minutes.
// PocketBase has nothing to queue in, so it drops under `settings-unread` too
// (its daemon reads its own local store at once); only the meta/settings create
// that ends that wait goes through (`waits`, lib/versioning.ts storeWriteWaits).

/** Log dropped writes at most this often (as the outbox does). */
export const DROP_LOG_MS = 5 * 60_000;

export class WriteGate {
  /** Writes dropped (this process). */
  dropped = 0;
  private unlogged = 0;
  private loggedAt = 0;

  constructor(
    private blocked: () => string | null,
    private log: (...a: unknown[]) => void,
    private now: () => number = Date.now,
    /** The block only waits for the daemon's first meta/settings read (lib/versioning.ts storeWriteWaits). */
    private waits: () => boolean = () => false,
  ) {}

  /** Writes are off only until the daemon's first meta/settings read (a failing check counts as no). */
  waiting(): boolean {
    try {
      return !!this.reason() && this.waits();
    } catch {
      return false;
    }
  }

  /** Why writes are off now, or null (a failing check counts as open, as the outbox's does). */
  reason(): string | null {
    try {
      return this.blocked();
    } catch {
      return null;
    }
  }

  /** True when the write must be dropped (counted and logged); false: write it. */
  drop(n = 1): boolean {
    const why = this.reason();
    if (!why) return false;
    this.dropped += n;
    this.unlogged += n;
    const now = this.now();
    if (!this.loggedAt || now - this.loggedAt >= DROP_LOG_MS) {
      this.log(`dropped ${this.unlogged} write(s): ${why}`);
      this.unlogged = 0;
      this.loggedAt = now;
    }
    return true;
  }
}
