// lib/person-lock.ts — one writer of person-level rows at a time inside the
// daemon (docs/ks-flow-links-spec.md section 36, M2). The door's person.write,
// a pull's or take-over's merge import, and the daemon's own person-level
// writes (the auto-unpause) each run their read → decide → write under it, so
// none of them writes a row from a copy another one changed in between. Other
// processes (the board on the master, `ks-flow briefing`) are not covered:
// their window is the milliseconds between their own read and write.

let tail: Promise<unknown> = Promise.resolve();

/** Run `fn` when every earlier holder is done; the next waits for it. A throw releases the lock and is passed on. */
export function withPersonLock<T>(fn: () => Promise<T> | T): Promise<T> {
  const run = tail.then(() => fn());
  tail = run.catch(() => undefined);
  return run;
}
