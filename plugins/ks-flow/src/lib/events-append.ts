// lib/events-append.ts — how a command-line tool tells the daemon something
// without a timer: it appends one line to <dataDir>/events.jsonl, the file the
// daemon already tails (the hooks write it, and so does the board's Refresh).
//
//   { kind: 'RefreshCard', unitId, ts }   bring that card up to date now
//   { kind: 'Commands', uid, digest, ts } a command was written into this device's own store: hand it to the daemon
//                                         (its uid is announced with the digest of the command and its arguments,
//                                         lib/device-commands.ts `commandDigest`) and read it now; without a uid or a
//                                         digest it announces nothing
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { isDigest } from './device-commands.js';

export type DaemonEvent = { kind: 'RefreshCard'; unitId: string } | { kind: 'Commands'; uid: string; digest: string };

/** Append the event (with `ts`) to events.jsonl. Throws when the file cannot be written. */
export function appendDaemonEvent(dataDir: string, ev: DaemonEvent, now: Date = new Date()): void {
  mkdirSync(dataDir, { recursive: true });
  appendFileSync(join(dataDir, 'events.jsonl'), `${JSON.stringify({ ...ev, ts: now.toISOString() })}\n`);
}

/**
 * An events.jsonl line as one of the events a tool writes for the daemon, or
 * null (the hooks' lines, a malformed one). The daemon tails the file and acts
 * on these two kinds at once.
 */
export function daemonEventOf(line: unknown): DaemonEvent | null {
  if (!line || typeof line !== 'object') return null;
  const ev = line as Record<string, unknown>;
  // An event without a uid or without a digest announces nothing: it is not one. A line with a uid and no digest
  // is what the previous build of this branch wrote; nothing of that build was released, so it is not honoured.
  if (ev.kind === 'Commands' && typeof ev.uid === 'string' && ev.uid && isDigest(ev.digest)) return { kind: 'Commands', uid: ev.uid, digest: ev.digest };
  if (ev.kind === 'RefreshCard' && typeof ev.unitId === 'string' && ev.unitId) return { kind: 'RefreshCard', unitId: ev.unitId };
  return null;
}
