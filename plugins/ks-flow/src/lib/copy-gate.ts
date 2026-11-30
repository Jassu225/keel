// lib/copy-gate.ts — nothing writes into this device's part of the store before
// the first-start copy is done (docs/ks-flow-links-spec.md section 18, the
// designer's answer 3).
//
// On Firestore a device's part is filled from the flat layout by its daemon's
// first start (lib/first-copy.ts). A write that reached the part first (a
// manual backup, a Briefing command, a board action) would be overwritten or
// duplicated by the copy, and a backup would upload everything again. The
// daemon is the one process that knows how far the copy is, so it keeps one
// small file in the data folder:
//
//   <dataDir>/store-copy.json   { v: 1, state: 'copying' | 'done', reason?, sentence?, left?, recopy?, updatedAt }
//
// and the store's write gate (lib/db/providers/firestore.ts, beside
// storeWriteBlock) refuses writes into the part while it says `copying`, in
// every process of this device but the daemon (`allowCopyWrites`: the copy and
// the mark are the daemon's own writes). The board's server reads the same file
// (web/lib/readonly.ts) and answers 409 with `COPY_BLOCK`. No file means
// nothing is known to be copying on PocketBase (a Mac that never switched has
// no file), while on Firestore a part with no file is held until its `meta/port`
// is read once (`copyHold`): the daemon has not reached the copy yet, or never
// ran. A daemon that starts on a store this Mac left (its `meta/left`) holds
// the file at `copying` too, with a sentence of its own (`sentence`, `left`):
// every held write answers
// with that sentence instead of COPY_BLOCK. A daemon that finds this Mac ran
// ks-flow 0.9 after its first-start copy holds it the same way (`sentence`,
// `recopy`; lib/recopy.ts). Each of those two start checks opens the file again
// (`done`) when it finds nothing to hold for and the file still carries its own
// mark, whichever daemon run wrote it (`openCheckHold`); a `copying` of a
// first-start copy is never opened by them. The flat layout is never gated this
// way. A held write is never dropped: it throws, in every process but the
// daemon (the daemon's own writes are not held by this file).
//
// Before all of that, the lock of a store move (lib/move-lock.ts): while
// <dataDir>/store-move.lock is there, every write of every process but the move
// itself is refused with its sentence, the daemon's too, on both store kinds
// (`moveBlock`, asked first by `copyBlock` and `copyHold`). A store move no
// longer writes store-copy.json; a `copying` an older build's move left there
// (reason "moving to …") is opened by the daemon once no lock is there
// (`openStaleMoveHold`).
import { readFileSync, statSync } from 'node:fs';
import type { DbProvider } from './db/types.js';
import { join } from 'node:path';
import { moveBlock } from './move-lock.js';
import { writeJsonAtomic } from './peer/layout.js';

export const STORE_COPY_FILE = 'store-copy.json';

/** The document that says this device's part of a Firestore store holds the first copy (lib/first-copy.ts). */
export const PORT_DOC = 'meta/port';

/** What a person is told, by the CLIs' "not written (…)" and by the board's 409. */
export const COPY_BLOCK = "ks-flow is copying its data into this Mac's own part of the store. Try again in a minute. If this stays, start ks-flow (ks-flow start).";

/** This Mac's store carries `meta/left`: when and for which store it was left (lib/store-switch.ts). */
export interface CopyLeft {
  at: string;
  /** The store it was left for, in words. */
  to: string;
}

export interface CopyState {
  v: 1;
  state: 'copying' | 'done';
  /** Why the copy waits (the store does not answer, …), for the log and the doctor. */
  reason?: string | null;
  /** While held: what a held write answers instead of COPY_BLOCK (a daemon on a store it left). */
  sentence?: string | null;
  /** The daemon found `meta/left` in the store it started on: it writes nothing there. */
  left?: CopyLeft | null;
  /** The daemon found that this Mac ran ks-flow 0.9 after its first-start copy (lib/recopy.ts): it writes nothing. */
  recopy?: CopyRecopy | null;
  updatedAt: string;
}

/** This Mac ran ks-flow 0.9 after its copy: when the part was copied (or copied again), and 0.9's last heartbeat. */
export interface CopyRecopy {
  copiedAt: string;
  lastSeenAt: string;
}

/** The start checks that hold the gate with a mark of their own. */
export type CheckHold = 'left' | 'recopy';

/**
 * A start check found nothing to hold for: should store-copy.json be opened?
 * Yes when it still says `copying` with that check's own mark (`left` or
 * `recopy`), whoever wrote it (this daemon run, or one before the person put
 * things right and restarted). A `copying` without the mark belongs to a
 * first-start copy (or an older build's move, `staleMoveHold`): never this
 * check's to open. Pure.
 */
export function staleCheckHold(file: CopyState | null, which: CheckHold): boolean {
  return file?.state === 'copying' && !!file[which];
}

/**
 * A `copying` an older build's store move left in the file (its reason says
 * "moving to …", with no mark of a start check): a move of this build never
 * writes the file, and no lock is there, so that move ended. Pure.
 */
export function staleMoveHold(file: CopyState | null): boolean {
  return file?.state === 'copying' && !file.left && !file.recopy && typeof file.reason === 'string' && file.reason.startsWith('moving to ');
}

/** `staleMoveHold` on the file, and `done` written when it says so (the daemon, once no lock is there). True when opened. */
export function openStaleMoveHold(dataDir: string, now: Date = new Date()): boolean {
  if (!staleMoveHold(readCopyState(dataDir))) return false;
  writeCopyState(dataDir, 'done', null, now);
  return true;
}

/** `staleCheckHold` on the file, and `done` written when it says so. True when the file was opened. */
export function openCheckHold(dataDir: string, which: CheckHold, now: Date = new Date()): boolean {
  if (!staleCheckHold(readCopyState(dataDir), which)) return false;
  writeCopyState(dataDir, 'done', null, now);
  return true;
}

export function readCopyState(dataDir: string): CopyState | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, STORE_COPY_FILE), 'utf8')) as Partial<CopyState> | null;
    if (!j || (j.state !== 'copying' && j.state !== 'done')) return null;
    const left = j.left && typeof j.left === 'object' && typeof j.left.at === 'string' && typeof j.left.to === 'string' ? { at: j.left.at, to: j.left.to } : null;
    const recopy = j.recopy && typeof j.recopy === 'object' && typeof j.recopy.copiedAt === 'string' && typeof j.recopy.lastSeenAt === 'string' ? { copiedAt: j.recopy.copiedAt, lastSeenAt: j.recopy.lastSeenAt } : null;
    return {
      v: 1,
      state: j.state,
      reason: typeof j.reason === 'string' ? j.reason : null,
      sentence: typeof j.sentence === 'string' && j.sentence ? j.sentence : null,
      left,
      ...(recopy ? { recopy } : {}),
      updatedAt: typeof j.updatedAt === 'string' ? j.updatedAt : '',
    };
  } catch {
    return null;
  }
}

/**
 * The daemon (or a store move) says how the copy stands. Cached readers see it
 * at once (the file's mtime changes). `o.sentence` and `o.left`: a daemon held on
 * a store it left (only with `copying`).
 */
export function writeCopyState(dataDir: string, state: CopyState['state'], reason: string | null = null, now: Date = new Date(), o: { sentence?: string; left?: CopyLeft; recopy?: CopyRecopy } = {}): void {
  const held = state === 'copying';
  writeJsonAtomic(join(dataDir, STORE_COPY_FILE), {
    v: 1,
    state,
    reason,
    ...(held && o.sentence ? { sentence: o.sentence } : {}),
    ...(held && o.left ? { left: o.left } : {}),
    ...(held && o.recopy ? { recopy: o.recopy } : {}),
    updatedAt: now.toISOString(),
  } satisfies CopyState);
  cache.delete(dataDir);
}

let bypass = false;

/** The daemon's own writes (the copy, the mark) are not held by the gate: it calls this once, at start. */
export function allowCopyWrites(on = true): void {
  bypass = on;
}

type FileState = 'copying' | 'done' | 'none';

const cache = new Map<string, { mtimeMs: number; state: FileState; sentence: string }>();

/** What the file says, cached on its mtime so a writer may ask on every write. */
function fileRead(dataDir: string): { state: FileState; sentence: string } {
  const path = join(dataDir, STORE_COPY_FILE);
  let mtimeMs: number;
  try {
    mtimeMs = statSync(path).mtimeMs;
  } catch {
    cache.delete(dataDir);
    return { state: 'none', sentence: COPY_BLOCK };
  }
  const hit = cache.get(dataDir);
  if (hit && hit.mtimeMs === mtimeMs) return hit;
  // A file that is not whole says nothing.
  const s = readCopyState(dataDir);
  const read = { mtimeMs, state: (s?.state ?? 'none') as FileState, sentence: s?.sentence || COPY_BLOCK };
  cache.set(dataDir, read);
  return read;
}

/**
 * Why a write into this device's part is held now by the file alone, or null:
 * `copying` holds (with the file's own sentence when it has one), `done` and no
 * file do not (PocketBase: no file = open; a Firestore part with no file needs
 * `copyHold`).
 */
export function copyBlock(dataDir: string): string | null {
  // A store move holds every process but itself, the daemon included (lib/move-lock.ts).
  const moving = moveBlock(dataDir);
  if (moving) return moving;
  if (bypass) return null;
  const f = fileRead(dataDir);
  return f.state === 'copying' ? f.sentence : null;
}

/** Reads this part's `meta/port`: true when it is there. A failure to read throws. */
export type PortProbe = () => Promise<boolean>;

/** Per data folder and part: `meta/port` was seen (for the life of this process), or when it was found missing. */
const portSeen = new Map<string, boolean>();
const portMissAt = new Map<string, number>();
/** A part found without `meta/port` is looked at again after this long, not at every write. */
const PORT_RECHECK_MS = 10_000;

/** Forget what was read of `meta/port` (tests). */
export function forgetPortReads(): void {
  portSeen.clear();
  portMissAt.clear();
}

/**
 * The copy gate for a Firestore part (`prefix` is not empty): why a write into
 * it is held now, or null. `done` in the file opens it, `copying` holds it, and
 * with NO FILE this reads the part's `meta/port` once: there → open for the life
 * of the process, missing or unreadable → held (the daemon has not copied yet).
 * The flat layout (no prefix) and the daemon's own writes are never held.
 */
export async function copyHold(dataDir: string, o: { prefix: string; probe: PortProbe; now?: () => number }): Promise<string | null> {
  // A store move holds every process but itself, on every path, the daemon included (lib/move-lock.ts).
  const moving = moveBlock(dataDir);
  if (moving) return moving;
  if (bypass || !o.prefix) return null;
  const f = fileRead(dataDir);
  const state = f.state;
  if (state === 'copying') return f.sentence;
  if (state === 'done') return null;
  const key = `${dataDir}\0${o.prefix}`;
  if (portSeen.get(key)) return null;
  const now = (o.now ?? Date.now)();
  const miss = portMissAt.get(key);
  if (miss !== undefined && now - miss < PORT_RECHECK_MS) return COPY_BLOCK;
  try {
    if (await o.probe()) {
      portSeen.set(key, true);
      portMissAt.delete(key);
      return null;
    }
  } catch {
    /* unreadable: held, like missing */
  }
  portMissAt.set(key, now);
  return COPY_BLOCK;
}

/**
 * Why this process may not write the store now because of the copy, or null:
 * the question a CLI asks BEFORE it does anything, so it never uploads or does
 * half its work and then fails at its first store write. Firestore asks its
 * outbox's gate (`done` opens, `copying` holds, no file reads `meta/port` once),
 * PocketBase the file alone.
 */
export async function providerCopyHold(p: DbProvider, dataDir: string): Promise<string | null> {
  const ob = p.outbox?.();
  return ob ? ob.copyHold() : copyBlock(dataDir);
}

/** The refusal a CLI prints and exits with (the same wording as a write that was held). */
export function notWritten(why: string): string {
  return `not written (${why})`;
}

/** A store method that writes (anything but a read, a subscription or `close`). */
function writes(name: string): boolean {
  return !/^(get|subscribe|close)/.test(name);
}

/**
 * A provider whose writes are refused while `block()` names a reason (each
 * throws "not written (<reason>)"); reads go through. The daemon's own writes
 * pass while `allowCopyWrites` is on, as with Firestore's gate.
 */
export function gatedProvider(p: DbProvider, block: () => string | null): DbProvider {
  const wrap = <T extends object>(store: T): T =>
    new Proxy(store, {
      get(target, prop, receiver) {
        const v = Reflect.get(target, prop, receiver) as unknown;
        if (typeof v !== 'function' || typeof prop !== 'string') return v;
        // A read runs on the store itself: a helper it calls (`this.first(…)`) must not meet the gate.
        if (!writes(prop)) return (v as (...a: unknown[]) => unknown).bind(target);
        return (...args: unknown[]) => {
          const why = block();
          if (why) return Promise.reject(new Error(`not written (${why})`));
          return (v as (...a: unknown[]) => unknown).apply(target, args);
        };
      },
    });
  const cache = new Map<string, object>();
  const one = <T extends object>(name: string, make: () => T): T => {
    if (!cache.has(name)) cache.set(name, wrap(make()));
    return cache.get(name) as T;
  };
  return {
    ...p,
    writer: () => one('writer', p.writer),
    source: () => one('source', p.source),
    backups: () => one('backups', p.backups),
    briefing: () => one('briefing', p.briefing),
    devices: () => one('devices', p.devices),
    slackNames: () => one('slackNames', p.slackNames),
  };
}
