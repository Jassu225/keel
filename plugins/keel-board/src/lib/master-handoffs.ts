// lib/master-handoffs.ts — master handoffs travel with the master through the store.
//
// A project's master writes its handoffs to <dataDir>/master/<projectId>/handoffs/
// on one Mac, so a master moved to another Mac started without them. Each daemon
// now keeps the newest ten per project in `masterHandoffs/{<projectId>__<file>}`
// (Firestore only: PocketBase is one Mac) and the project's master device's
// daemon writes the ones it lacks back into its own folder.
//
// planHandoffSync is the pure part: from what is on disk, what the store holds
// and whether this device is the project's master device, it says what to
// upload, download and delete. The rules:
//   - the newest TEN per project are kept, chosen from the local files and the
//     stored docs together (by modified time; a stored doc counts at its
//     stored time): only a file in those ten is uploaded and only a doc
//     outside them is deleted, so a Mac with more than ten files does not
//     upload, delete and upload again on every pass;
//   - a file over 512 KB is skipped (and reported), so is one modified within
//     the last 30 s (it may still be written; a stored copy is never refreshed);
//   - a doc this run already put or deleted but the listener does not show yet (offline,
//     a queued write) is `inFlight`: counted as stored (or gone), so it is not planned
//     again on every pass;
//   - on the master device each stored doc (among the ten) with no local file of
//     that name is written back, with the stored mtime; a local file is never
//     overwritten or deleted.
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { MasterHandoffDoc } from './db/types.js';

/** Handoffs kept in the store per project. */
export const HANDOFFS_KEPT = 10;
/** A file bigger than this is never uploaded. */
export const HANDOFF_MAX_BYTES = 512 * 1024;
/** A file modified within this long is left for the next pass (still being written). */
export const HANDOFF_SETTLE_MS = 30_000;

export interface LocalHandoff {
  name: string;
  mtimeMs: number;
  size: number;
}

/** The part of a stored doc the plan reads. */
export type StoredHandoff = Pick<MasterHandoffDoc, 'projectId' | 'name' | 'createdAt' | 'size'>;

export interface HandoffSkip {
  name: string;
  reason: 'too-large' | 'still-written';
}

export interface HandoffPlan<S extends StoredHandoff = StoredHandoff> {
  /** Local files to put in the store. */
  upload: LocalHandoff[];
  /** Stored docs to write into the local folder (only when this device is the master device). */
  download: S[];
  /** Stored docs to delete (outside the newest ten). */
  prune: S[];
  /** Files left out this pass, with why (the caller logs each once). */
  skipped: HandoffSkip[];
}

/**
 * The doc id for a handoff file: `<projectId>__<file name>`, with every
 * character outside letters, digits, `.`, `_` and `-` written as `~` and its
 * two hex digits (the escape itself is escaped, so two names never share an
 * id; a Firestore id may not hold `/` and may not be `.` or `..`).
 */
export function handoffDocId(projectId: string, name: string): string {
  const esc = (s: string) =>
    Array.from(Buffer.from(s, 'utf8'))
      .map((b) => (/[A-Za-z0-9._-]/.test(String.fromCharCode(b)) ? String.fromCharCode(b) : `~${b.toString(16).padStart(2, '0')}`))
      .join('');
  return `${esc(projectId)}__${esc(name)}`;
}

const storedMs = (d: StoredHandoff): number => {
  const t = Date.parse(d.createdAt);
  return Number.isFinite(t) ? t : 0;
};

/** Writes made but not yet seen in the store's snapshot (the daemon keeps them until the listener shows the change). */
export interface InFlightHandoffs {
  /** Uploaded: counted as stored. */
  put: StoredHandoff[];
  /** Deleted: counted as gone. */
  deleted: string[];
}

/** A write this run made and has not seen in a snapshot yet (kept by uid). */
export interface InFlightEntry extends StoredHandoff {
  uid: string;
  kind: 'put' | 'delete';
  /** When it was written (ms). */
  at: number;
}

/** A write the snapshot still does not show after this long is planned again (a dropped write must not block the file for good). */
export const INFLIGHT_TTL_MS = 10 * 60_000;

/**
 * Forget the writes the snapshot now shows (a put whose doc is there, a delete whose doc is
 * gone) and those older than the TTL (their write was lost). `stored`: the snapshot's uids.
 */
export function settleInFlight(entries: Map<string, InFlightEntry>, stored: Iterable<string>, now: number, ttlMs = INFLIGHT_TTL_MS): void {
  const have = new Set(stored);
  for (const [uid, e] of [...entries]) {
    if ((e.kind === 'put' && have.has(uid)) || (e.kind === 'delete' && !have.has(uid)) || now - e.at > ttlMs) entries.delete(uid);
  }
}

/** One project's in-flight writes, as the planner takes them. */
export function inFlightOf(entries: Iterable<InFlightEntry>, projectId: string): InFlightHandoffs {
  const mine = [...entries].filter((e) => e.projectId === projectId);
  return { put: mine.filter((e) => e.kind === 'put'), deleted: mine.filter((e) => e.kind === 'delete').map((e) => e.name) };
}

export function planHandoffSync<S extends StoredHandoff>(input: {
  local: LocalHandoff[];
  stored: S[];
  projectId: string;
  isMasterHere: boolean;
  now: number;
  inFlight?: InFlightHandoffs;
}): HandoffPlan<S> {
  const { projectId, isMasterHere, now } = input;
  const gone = new Set(input.inFlight?.deleted ?? []);
  // What the snapshot shows (the only docs that can be downloaded or deleted), less what is already being deleted.
  const real = new Map<string, S>();
  for (const d of input.stored) if (d.projectId === projectId && !gone.has(d.name)) real.set(d.name, d);
  // Plus what is on its way in.
  const stored = new Map<string, StoredHandoff>(real);
  for (const d of input.inFlight?.put ?? []) if (d.projectId === projectId && !stored.has(d.name)) stored.set(d.name, d);
  const local = new Map<string, LocalHandoff>();
  for (const f of input.local) local.set(f.name, f);

  const skipped: HandoffSkip[] = [];
  // Candidates for the newest ten: every stored doc, and every local file the store lacks that could be uploaded
  // (an oversized file never reaches the store, so it must not hold a place). A stored doc ranks by its stored time.
  const ranked: Array<{ name: string; ms: number }> = [];
  for (const [name, d] of stored) ranked.push({ name, ms: storedMs(d) });
  for (const [name, f] of local) {
    if (stored.has(name)) continue;
    if (f.size > HANDOFF_MAX_BYTES) {
      skipped.push({ name, reason: 'too-large' });
      continue;
    }
    ranked.push({ name, ms: f.mtimeMs });
  }
  ranked.sort((a, b) => b.ms - a.ms || (a.name < b.name ? 1 : a.name > b.name ? -1 : 0));
  const keep = new Set(ranked.slice(0, HANDOFFS_KEPT).map((r) => r.name));

  const upload: LocalHandoff[] = [];
  for (const [name, f] of local) {
    if (stored.has(name) || !keep.has(name)) continue;
    if (now - f.mtimeMs < HANDOFF_SETTLE_MS) {
      skipped.push({ name, reason: 'still-written' });
      continue;
    }
    upload.push(f);
  }
  upload.sort((a, b) => a.mtimeMs - b.mtimeMs);

  const prune = [...real.values()].filter((d) => !keep.has(d.name));
  const download = isMasterHere ? [...real.values()].filter((d) => keep.has(d.name) && !local.has(d.name)) : [];
  return { upload, download, prune, skipped };
}

/** The `*.md` files of a handoffs folder (none when it is missing). */
export function scanHandoffDir(dir: string): LocalHandoff[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  const out: LocalHandoff[] = [];
  for (const name of names) {
    if (!name.endsWith('.md')) continue;
    try {
      const st = statSync(join(dir, name));
      if (st.isFile()) out.push({ name, mtimeMs: st.mtimeMs, size: st.size });
    } catch {
      // gone between readdir and stat
    }
  }
  return out;
}

/** The store doc for a local file (its content read now); null when it can't be read or grew past the limit. */
export function readHandoffDoc(dir: string, f: LocalHandoff, projectId: string, deviceId: string): MasterHandoffDoc | null {
  try {
    const content = readFileSync(join(dir, f.name), 'utf8');
    const size = Buffer.byteLength(content, 'utf8');
    if (size > HANDOFF_MAX_BYTES) return null;
    return { uid: handoffDocId(projectId, f.name), projectId, name: f.name, content, deviceId, createdAt: new Date(f.mtimeMs).toISOString(), size };
  } catch {
    return null;
  }
}

/**
 * Write a stored handoff into the folder with its stored mtime. Never replaces
 * a file: false when one of that name exists (or the name is not a plain file name).
 */
export function writeHandoffFile(dir: string, doc: Pick<MasterHandoffDoc, 'name' | 'content' | 'createdAt'>): boolean {
  if (!doc.name.endsWith('.md') || doc.name.includes('/') || doc.name.includes('\\') || doc.name.startsWith('.')) return false;
  const path = join(dir, doc.name);
  mkdirSync(dir, { recursive: true });
  if (existsSync(path)) return false;
  try {
    writeFileSync(path, doc.content, { encoding: 'utf8', flag: 'wx' });
  } catch {
    return false;
  }
  const t = Date.parse(doc.createdAt);
  if (Number.isFinite(t)) utimesSync(path, new Date(t), new Date(t));
  return true;
}
