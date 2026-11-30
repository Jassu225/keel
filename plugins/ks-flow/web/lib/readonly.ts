// lib/readonly.ts — SERVER-only: this board is read-only while its device is
// behind the store's data format (src/lib/versioning.ts; README "Versioning"),
// and while the daemon is still copying this device's data into its own part of
// the store (src/lib/copy-gate.ts: <dataDir>/store-copy.json says `copying`).
// The daemon publishes <dataDir>/version-status.json; every API route that
// writes to the store awaits `readOnlyResponse()` first and answers 409, and
// lib/outbox.ts writeOrQueue refuses as a backstop (a Firestore part with no
// store-copy.json is held until its meta/port is read once: lib/partProbe.ts). Local-only routes (open a
// file, kill a process, pick a folder) are not gated.
//
// Before all of that, the lock of a store move (src/lib/move-lock.ts): while
// <dataDir>/store-move.lock is there, a move runs on this Mac or stopped half
// way, and every write answers 409 with MOVING_SENTENCE, on both store kinds.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { boardDataDir } from './boardConfig';
import type { StoreLeftView, StoreMovingView, StoreRecopyView, StoreSwitchView, VersionStatus } from './types';
import { takingOverSentence } from './peerMerge';

export const VERSION_STATUS_FILE = 'version-status.json';

export function readVersionStatus(dataDir: string = boardDataDir()): VersionStatus | null {
  try {
    return JSON.parse(readFileSync(join(dataDir, VERSION_STATUS_FILE), 'utf8')) as VersionStatus;
  } catch {
    return null;
  }
}

export const STORE_COPY_FILE = 'store-copy.json';

/** A store move's lock (src/lib/move-lock.ts twin). */
export const MOVE_LOCK_FILE = 'store-move.lock';

/** What every write answers while the lock is there (src/lib/move-lock.ts MOVING_SENTENCE). */
export const MOVING_SENTENCE = 'A store move is running, or stopped half way, on this Mac. If no move is running, run: ks-flow store-switch --back';

/** The lock of a store move is there: a move runs, or stopped half way. */
export function moveLocked(dataDir: string = boardDataDir()): boolean {
  return existsSync(join(dataDir, MOVE_LOCK_FILE));
}

/** What the lock says, for Settings → Store (no pid, no path), or null when there is none. */
export function readStoreMoving(dataDir: string = boardDataDir()): StoreMovingView | null {
  if (!moveLocked(dataDir)) return null;
  const place = (v: unknown): { kind: 'pocketbase' | 'firestore'; project?: string } | null => {
    const p = v as { kind?: unknown; project?: unknown } | undefined;
    if (!p || (p.kind !== 'pocketbase' && p.kind !== 'firestore')) return null;
    return p.kind === 'firestore' && typeof p.project === 'string' ? { kind: 'firestore', project: p.project } : { kind: p.kind };
  };
  try {
    const j = JSON.parse(readFileSync(join(dataDir, MOVE_LOCK_FILE), 'utf8')) as { at?: unknown; from?: unknown; to?: unknown } | null;
    return { at: typeof j?.at === 'string' ? j.at : null, from: place(j?.from), to: place(j?.to), sentence: MOVING_SENTENCE };
  } catch {
    return { at: null, from: null, to: null, sentence: MOVING_SENTENCE };
  }
}

/** What the board answers while the daemon copies this device's data (src/lib/copy-gate.ts COPY_BLOCK). */
export const COPY_BLOCK = "ks-flow is copying its data into this Mac's own part of the store. Try again in a minute. If this stays, start ks-flow (ks-flow start).";

/** What store-copy.json says (none: no file, or one that is not whole). */
export function copyFileState(dataDir: string = boardDataDir()): 'copying' | 'done' | 'none' {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_COPY_FILE), 'utf8')) as { state?: unknown } | null;
    return j?.state === 'copying' ? 'copying' : j?.state === 'done' ? 'done' : 'none';
  } catch {
    return 'none';
  }
}

/** The daemon says it is copying this device's data into its part of the store (no file: it is not). */
export function copying(dataDir: string = boardDataDir()): boolean {
  return copyFileState(dataDir) === 'copying';
}

/**
 * What a held write answers: the file's own sentence when it has one (a daemon
 * held on a store this Mac left, src/lib/copy-gate.ts `sentence`), else COPY_BLOCK.
 */
export function copySentence(dataDir: string = boardDataDir()): string {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_COPY_FILE), 'utf8')) as { sentence?: unknown } | null;
    return typeof j?.sentence === 'string' && j.sentence ? j.sentence : COPY_BLOCK;
  } catch {
    return COPY_BLOCK;
  }
}

/** This Mac's daemon started on a store it left (store-copy.json `left`): when, and for which store; else null. */
export function readStoreLeft(dataDir: string = boardDataDir()): StoreLeftView | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_COPY_FILE), 'utf8')) as { state?: unknown; left?: { at?: unknown; to?: unknown }; sentence?: unknown } | null;
    if (j?.state !== 'copying' || !j.left || typeof j.left.at !== 'string' || typeof j.left.to !== 'string') return null;
    const on = heldOn(dataDir, 'left');
    return { at: j.left.at, to: j.left.to, sentence: typeof j.sentence === 'string' ? j.sentence : '', ...(on ? { on } : {}) };
  } catch {
    return null;
  }
}

/** The store device.json says the daemon started on and holds on (`store.held`), or null. */
function heldOn(dataDir: string, held: 'left' | 'recopy'): { kind: 'pocketbase' | 'firestore'; project: string | null } | null {
  try {
    const s = (JSON.parse(readFileSync(join(dataDir, 'device.json'), 'utf8')) as { store?: { kind?: unknown; project?: unknown; held?: unknown } } | null)?.store;
    if (!s || s.held !== held || (s.kind !== 'pocketbase' && s.kind !== 'firestore')) return null;
    return { kind: s.kind, project: typeof s.project === 'string' ? s.project : null };
  } catch {
    return null;
  }
}

/** This Mac's daemon is held because this Mac ran ks-flow 0.9 after its first-start copy (store-copy.json `recopy`), or null. */
export function readStoreRecopy(dataDir: string = boardDataDir()): StoreRecopyView | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_COPY_FILE), 'utf8')) as { state?: unknown; recopy?: { copiedAt?: unknown; lastSeenAt?: unknown }; sentence?: unknown } | null;
    if (j?.state !== 'copying' || !j.recopy || typeof j.recopy.copiedAt !== 'string' || typeof j.recopy.lastSeenAt !== 'string') return null;
    return { copiedAt: j.recopy.copiedAt, lastSeenAt: j.recopy.lastSeenAt, sentence: typeof j.sentence === 'string' ? j.sentence : '' };
  } catch {
    return null;
  }
}

/** Per data folder: the part's `meta/port` was read (for the life of this process), or when it was found missing. */
const portSeen = new Map<string, boolean>();
const portMissAt = new Map<string, number>();
/** A part found without `meta/port` is looked at again after this long, not at every write. */
const PORT_RECHECK_MS = 10_000;

/** Forget what was read of `meta/port` (tests). */
export function forgetPartReads(): void {
  portSeen.clear();
  portMissAt.clear();
}

/**
 * The copy gate for a Firestore part, the daemon's twin (src/lib/copy-gate.ts
 * `copyHold`): `done` in store-copy.json opens it, `copying` holds it, and with
 * NO FILE the part's `meta/port` is read once per process (`probe`): there →
 * open for the life of the process, missing or unreadable → held. A store that is
 * not a Firestore part (PocketBase: no file = open) is never asked.
 */
export async function copyHoldFor(o: { dataDir: string; firestore: boolean; probe: () => Promise<boolean>; now?: () => number }): Promise<string | null> {
  const state = copyFileState(o.dataDir);
  if (state === 'copying') return copySentence(o.dataDir);
  if (state === 'done' || !o.firestore) return null;
  if (portSeen.get(o.dataDir)) return null;
  const now = (o.now ?? Date.now)();
  const miss = portMissAt.get(o.dataDir);
  if (miss !== undefined && now - miss < PORT_RECHECK_MS) return COPY_BLOCK;
  try {
    if (await o.probe()) {
      portSeen.set(o.dataDir, true);
      portMissAt.delete(o.dataDir);
      return null;
    }
  } catch {
    /* unreadable: held, like missing */
  }
  portMissAt.set(o.dataDir, now);
  return COPY_BLOCK;
}

// ── becoming the master device (src/lib/master-takeover.ts) ──────────────────
// While this device takes the notes, reminders and Briefing over from the old
// master, <dataDir>/master-takeover.json says `taking`: the person-level pages
// show one line, and the person-level writes answer 409 with it.

export const TAKEOVER_FILE = 'master-takeover.json';

export { takingOverSentence };

/** The take-over as the board shows it (no counts, no paths). */
export interface TakeoverView {
  master: string;
  state: 'taking' | 'done' | 'none';
  from: string | null;
  fromName: string | null;
  /** While taking: why it waits. */
  error: string | null;
  /** The old master could not be reached: this Mac started with what it had. */
  note: string | null;
}

export function readTakeoverView(dataDir: string = boardDataDir()): TakeoverView | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, TAKEOVER_FILE), 'utf8')) as Record<string, unknown> | null;
    if (!j || typeof j.master !== 'string' || (j.state !== 'taking' && j.state !== 'done' && j.state !== 'none')) return null;
    const str = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
    return { master: j.master, state: j.state, from: str(j.from), fromName: str(j.fromName), error: str(j.error), note: str(j.note) };
  } catch {
    return null;
  }
}

/** The sentence person-level writes answer with while this device (`self`) takes over; else null. */
export function takeoverBlock(self: string, dataDir: string = boardDataDir()): string | null {
  const t = readTakeoverView(dataDir);
  if (!t || t.state !== 'taking' || t.master !== self) return null;
  return takingOverSentence(t.fromName || t.from || 'the old master device');
}

// ── the store move (src/lib/store-switch.ts) ─────────────────────────────────

export const STORE_SWITCH_FILE = 'store-switch.json';

/** This Mac's last store move as the board shows it: no bundle folder, no store identity. */
export function readStoreSwitchView(dataDir: string = boardDataDir()): StoreSwitchView | null {
  const place = (v: unknown): { kind: 'pocketbase' | 'firestore'; project?: string } | null => {
    const p = v as { kind?: unknown; project?: unknown } | undefined;
    if (!p || (p.kind !== 'pocketbase' && p.kind !== 'firestore')) return null;
    return p.kind === 'firestore' && typeof p.project === 'string' ? { kind: 'firestore', project: p.project } : { kind: p.kind };
  };
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_SWITCH_FILE), 'utf8')) as Record<string, unknown> | null;
    const from = place(j?.from);
    const to = place(j?.to);
    if (!j || (j.state !== 'moving' && j.state !== 'done' && j.state !== 'failed' && j.state !== 'undone') || !from || !to) return null;
    return {
      state: j.state,
      from,
      to,
      at: typeof j.at === 'string' ? j.at : '',
      doneAt: typeof j.doneAt === 'string' && j.doneAt ? j.doneAt : null,
      error: typeof j.error === 'string' && j.error ? j.error : null,
    };
  } catch {
    return null;
  }
}

/** Why this board may not write the store now, or null. */
export function readOnlyReason(dataDir: string = boardDataDir()): string | null {
  // A store move's lock holds every write, before anything else.
  if (moveLocked(dataDir)) return MOVING_SENTENCE;
  const s = readVersionStatus(dataDir);
  if (s?.readOnly) {
    return `This board is read-only: ks-flow on this device is behind on the data format (schema ${s.schemaVersion} < ${s.storeSchemaVersion}). Nothing is written until it updates (ks-flow update).`;
  }
  return copying(dataDir) ? copySentence(dataDir) : null;
}

/**
 * Why this board may not write the store now, the full answer: the file's
 * (`readOnlyReason`), and on Firestore with no store-copy.json the part's
 * `meta/port`, read once (lib/partProbe.ts).
 */
export async function readOnlyReasonNow(dataDir: string = boardDataDir()): Promise<string | null> {
  const why = readOnlyReason(dataDir);
  if (why || copyFileState(dataDir) !== 'none') return why;
  const { partCopyHold } = await import('./partProbe');
  return partCopyHold(dataDir);
}

/** A 409 for a store-writing route while read-only or copying, else null (go on). */
export async function readOnlyResponse(): Promise<NextResponse | null> {
  const why = await readOnlyReasonNow();
  if (!why) return null;
  return NextResponse.json({ error: why, readOnly: true, ...(why === COPY_BLOCK ? { copying: true } : {}), ...(why === MOVING_SENTENCE ? { moving: true } : {}) }, { status: 409 });
}

export class ReadOnlyError extends Error {
  readonly status = 409;
  constructor(message: string) {
    super(message);
    this.name = 'ReadOnlyError';
  }
}
