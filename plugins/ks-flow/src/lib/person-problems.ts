// lib/person-problems.ts — the quiet problems the sender of a person-level
// change and the master's puller raise (docs/ks-flow-links-spec.md section 35,
// items D, E and H). The texts and keys only; the daemon records them in
// errors.json (never a macOS notice: nothing here needs the person at once).
import type { ErrorEntry } from './errors-log.js';

/** A change made on this Mac waits for `future` (its time is ahead of the master's clock). One entry for all of them. */
export const HELD_KEY = 'person:held';
export const HELD_TITLE = 'Changes waiting for the clocks';

/** "A change made on this Mac waits until the clocks of this Mac and <master> agree." */
export function heldText(master: string): string {
  return `A change made on this Mac waits until the clocks of this Mac and ${master} agree.`;
}

/** The same, when this Mac applies its own waiting change (it is the master): only its own clock is behind the change's time. */
export const HELD_OWN_TEXT = "A change made on this Mac waits until this Mac's clock reaches the time of the change.";

/** A change the master did not apply: kept this long, then closed (nothing on the Errors page lets a person close it). */
export const DROPPED_KEEP_MS = 7 * 86_400_000;
const DROPPED_PREFIX = 'person:dropped:';

/** One entry per changed row. */
export function droppedKey(coll: string, id: string): string {
  return `${DROPPED_PREFIX}${coll}:${id}`;
}

export const DROPPED_TITLE = 'A change that was not applied';

/** What a row is called in a sentence: a note, a reminder, a Briefing item. */
export function rowWord(coll: string, kind?: unknown): string {
  if (coll === 'briefingItems') return 'Briefing item';
  return kind === 'note' ? 'note' : 'reminder';
}

/** The reason the master gave, in words (`older`, `future`; anything else as it came: a master drops nothing else, section 37 item 5). */
export function reasonWords(reason: string): string {
  switch (reason) {
    case 'older':
      return "the master's copy was changed later";
    case 'future':
      return "the time of the change is ahead of the master's clock";
    default:
      return `the master said "${reason}"`;
  }
}

/** "A change to <note|reminder|Briefing item> made on this Mac was not applied: <reason in words>". */
export function droppedText(coll: string, kind: unknown, reason: string): string {
  return `A change to ${rowWord(coll, kind)} made on this Mac was not applied: ${reasonWords(reason)}.`;
}

/** The keys of open "not applied" entries older than DROPPED_KEEP_MS (the daemon closes them). */
export function expiredDropped(open: readonly ErrorEntry[], nowMs: number): string[] {
  return open.filter((e) => e.key.startsWith(DROPPED_PREFIX) && !e.resolvedAt && nowMs - Date.parse(e.firstAt) >= DROPPED_KEEP_MS).map((e) => e.key);
}

/** A pull that has kept failing for an hour. */
export function pullStuckKey(deviceId: string): string {
  return `person:pull:${deviceId}`;
}
export const PULL_STUCK_PREFIX = 'person:pull:';
export const PULL_STUCK_TITLE = 'Notes and Briefing from another Mac';

export function pullStuckText(name: string, why: string, since: Date): string {
  return `The notes and Briefing ${name} holds have not been pulled since ${since.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })} (${why}).`;
}
