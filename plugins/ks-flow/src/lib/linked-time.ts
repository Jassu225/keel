// lib/linked-time.ts — a time that came from another Mac, read as a time, and
// the two Macs' clocks (docs/ks-flow-links-spec.md section 26, "The designer's
// decisions on part 2b", Clocks).
//
// The shared settings carry three times a linked Mac sets with its own clock:
// `sharedUpdatedAt`, `masterAt` and the store choice's `at`. The newer one
// wins, so each is parsed as a time: a value that is not an ISO time with a
// zone is not taken. This Mac's own file is read the same way (a bad local
// value counts as none).
//
// Whose clock is wrong cannot be told from a time alone. So the clocks are
// compared once per connection instead: the door's `hello` carries its time
// (`now`), and the follower that made the hello compares it with its own
// clock. More than five minutes apart, either way, opens the problem
// `clock:<deviceId>` on the follower's side, with a sentence that blames
// nobody, and while it is open no time-stamped choice from that Mac is taken
// (the store, the master device, the shared blocks). A later hello within the
// limit closes it. A door that sends no time (an older ks-flow) opens nothing.

/** How far apart two Macs' clocks may be. */
export const CLOCK_LIMIT_MS = 5 * 60_000;

/** An ISO 8601 time with a date, hours and minutes, and a zone (Z or ±hh:mm). */
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,9})?)?(Z|[+-]\d{2}:\d{2})$/;

export type TimeRead =
  /** No value (absent, null or empty): nothing to take, nothing wrong. */
  | { state: 'none' }
  | { state: 'ok'; ms: number }
  /** Not a time this Mac can read. */
  | { state: 'unreadable'; value: string };

export function readTime(v: unknown): TimeRead {
  if (v === undefined || v === null || v === '') return { state: 'none' };
  if (typeof v !== 'string' || !ISO.test(v)) return { state: 'unreadable', value: String(v) };
  const ms = Date.parse(v);
  if (!Number.isFinite(ms)) return { state: 'unreadable', value: v };
  return { state: 'ok', ms };
}

/** The time in ms when it can be taken, else null (none, unreadable). */
export function usableTime(v: unknown): number | null {
  const r = readTime(v);
  return r.state === 'ok' ? r.ms : null;
}

/** A value that is there but cannot be taken. */
export function badTime(r: TimeRead): r is Extract<TimeRead, { state: 'unreadable' }> {
  return r.state === 'unreadable';
}

/** Two clocks `skewMs` apart (theirs minus ours) are too far apart. */
export function clockOff(skewMs: number): boolean {
  return Math.abs(skewMs) > CLOCK_LIMIT_MS;
}

/** The problem entry `clock:<deviceId>` on this Mac while its clock and another Mac's are too far apart. Blames nobody. */
export function clockProblemText(name: string): string {
  return `This Mac's clock and ${name}'s differ by more than five minutes. Check the date and time on both.`;
}

/**
 * The linked Macs whose clocks are too far from this one, kept from hello to
 * hello: `seen` records one hello's skew and says whether the problem entry
 * opens (`raise`), closes (`solve`) or stays as it is.
 */
export class ClockWatch {
  private off = new Set<string>();

  seen(deviceId: string, skewMs: number): 'raise' | 'solve' | null {
    const bad = clockOff(skewMs);
    const was = this.off.has(deviceId);
    if (bad) this.off.add(deviceId);
    else this.off.delete(deviceId);
    return bad && !was ? 'raise' : !bad && was ? 'solve' : null;
  }

  /** The device is gone (unlinked, forgotten): its entry closes. */
  forget(deviceId: string): boolean {
    return this.off.delete(deviceId);
  }

  /** The Macs whose times are not taken now. */
  skewed(): ReadonlySet<string> {
    return this.off;
  }
}
