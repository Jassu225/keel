// lib/sharedsettings.ts — the settings every linked device shares, and this
// device's board-settings.json, kept in step over the links
// (docs/ks-flow-links-spec.md section 6, "Shared settings").
//
// <dataDir>/board-settings.json is this device's copy: the daemon and the
// synchronous readers (notify-stop.sh, `ks-flow backup-enabled`,
// archive-core.ts, the board's run-command and masterFiles.ts) read it, the
// board writes it (/api/settings), and the local blocks (removeCommand, …)
// live only there. What every linked device shares in it:
//   - the five blocks (briefing, notes, reminders, gcsArchive,
//     transcriptBackup), with `sharedUpdatedAt`, the time they were last saved;
//   - `masterDeviceId`, with `masterAt`, the time it was last chosen (the board
//     writes it when the person picks the master device in Settings → Devices).
// Each device publishes its copy as its `settings` topic (one doc, `shared`;
// `settingsTopicDoc`), rewritten whenever the file changes, and reconciles its
// file with every linked device's `settings` topic (`reconcileLinks`):
//   - the newest `sharedUpdatedAt` wins for the five blocks (a block the
//     winner lacks is removed);
//   - the newest `masterAt` wins for `masterDeviceId`; a copy without
//     `masterAt` is older than any with one; between copies equally old, the
//     id that sorts first wins, so every device ends on the same one;
//   - a device that knows of no master device at all takes itself (no
//     `masterAt`: any choice a person made wins over it);
//   - `store` (the one store every linked Mac is asked to run on,
//     lib/store-choice.ts): the newest `at` wins; a copy without one takes the
//     one that has it.
// Every one of these times is read as a time (lib/linked-time.ts): a linked
// Mac's value that cannot be read is not taken (`refused` names that Mac, for
// the log), and this Mac's own value that cannot be taken counts as none (it
// stays in the file as it is). A linked Mac whose clock is more than five
// minutes from this one (its door's hello, lib/linked-time.ts ClockWatch; the
// daemon holds the problem `clock:<deviceId>`) has none of its time-stamped
// choices taken (`skewed`): not its store, not its master, not its blocks.
// The store's meta/settings is not part of this any more (rule 3: the store is
// not a channel).
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { SHARED_BLOCKS } from './device-backfill.js';
import type { SettingsDoc } from './db/types.js';
import { badTime, readTime, usableTime } from './linked-time.js';
import { newerChoice, parseChoice, type StoreChoice } from './store-choice.js';

export { SHARED_BLOCKS };

export const BOARD_SETTINGS_FILE = 'board-settings.json';
/** The `settings` topic's one document id. */
export const SETTINGS_DOC_ID = 'shared';

type Json = Record<string, unknown>;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

const stamp = (v: unknown): string => (typeof v === 'string' ? v : '');

/** Deep-equal for JSON values (key order ignored). */
function same(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((x, i) => same(x, b[i]));
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a).filter((k) => a[k] !== undefined);
    const kb = Object.keys(b).filter((k) => b[k] !== undefined);
    return ka.length === kb.length && ka.every((k) => same(a[k], b[k]));
  }
  return false;
}

/** The file's shared blocks, as a patch (blocks that are not objects are left out). */
export function fileShared(file: Json): Partial<SettingsDoc> {
  const out: Json = {};
  for (const k of SHARED_BLOCKS) if (isObject(file[k])) out[k] = file[k];
  return out as Partial<SettingsDoc>;
}

/** A device's `settings` topic document: its copy of what the linked devices share. */
export interface SettingsTopicDoc {
  briefing?: Record<string, unknown>;
  notes?: Record<string, unknown>;
  reminders?: Record<string, unknown>;
  gcsArchive?: Record<string, unknown>;
  transcriptBackup?: Record<string, unknown>;
  sharedUpdatedAt: string | null;
  masterDeviceId: string | null;
  masterAt: string | null;
  /** The store every linked Mac runs on (lib/store-choice.ts); absent while none was chosen. */
  store?: StoreChoice;
}

/** This device's `settings` topic document, from its file. */
export function settingsTopicDoc(file: Json): SettingsTopicDoc {
  return {
    ...(fileShared(file) as Partial<SettingsTopicDoc>),
    sharedUpdatedAt: stamp(file.sharedUpdatedAt) || null,
    masterDeviceId: stamp(file.masterDeviceId) || null,
    masterAt: stamp(file.masterAt) || null,
    ...(parseChoice(file.store) ? { store: parseChoice(file.store) as StoreChoice } : {}),
  };
}

/** The master device as the file names it, or null. */
export function fileMasterId(file: Json): string | null {
  return stamp(file.masterDeviceId) || null;
}

export interface LinkReconcile {
  /** The new file content (local blocks kept), or null when the file stays. */
  file: Json | null;
  /** What changed, for the log ([] when nothing). */
  why: string[];
  /** Linked Macs whose time (sharedUpdatedAt, masterAt, store.at) was not taken: it cannot be read. */
  refused: Array<{ deviceId: string; field: string; value: string; why: 'unreadable' }>;
}

/**
 * What the file becomes, given every linked device's `settings` topic
 * document (pure; see the header). `self` is taken as the master device when
 * neither the file nor any linked device names one.
 */
export function reconcileLinks(
  file: Json,
  peers: ReadonlyArray<{ deviceId: string; doc: Partial<SettingsTopicDoc> | Json }>,
  self: string,
  /** Linked Macs whose clock is too far from this one: none of their time-stamped choices is taken. */
  skewed: ReadonlySet<string> = new Set(),
): LinkReconcile {
  // A Mac whose clock is too far from this one: its times are not taken at all, so it takes part in nothing here.
  peers = peers.filter((p) => !skewed.has(p.deviceId));
  let next: Json | null = null;
  const edit = (): Json => (next ??= { ...file });
  const why: string[] = [];
  const refused: LinkReconcile['refused'] = [];
  /** A linked Mac's time: its ms, null when absent, or 'bad' (refused and said so). */
  const peerTime = (deviceId: string, field: string, v: unknown): number | null | 'bad' => {
    const r = readTime(v);
    if (badTime(r)) {
      refused.push({ deviceId, field, value: r.value, why: r.state });
      return 'bad';
    }
    return r.state === 'ok' ? r.ms : null;
  };
  const fileTime = (v: unknown): number | null => usableTime(v);

  // The five blocks: the newest save among the linked devices, when newer than the file's.
  let best: { deviceId: string; doc: Json; at: string; ms: number } | null = null;
  for (const p of peers) {
    const at = (p.doc as Json).sharedUpdatedAt;
    const ms = peerTime(p.deviceId, 'sharedUpdatedAt', at);
    if (typeof ms !== 'number') continue;
    if (!best || ms > best.ms) best = { deviceId: p.deviceId, doc: p.doc as Json, at: at as string, ms };
  }
  const fileSharedMs = fileTime(file.sharedUpdatedAt);
  if (best && (fileSharedMs === null || best.ms > fileSharedMs)) {
    const n = edit();
    for (const k of SHARED_BLOCKS) {
      const v = best.doc[k];
      if (isObject(v)) {
        if (!same(n[k], v)) n[k] = v;
      } else if (k in n) delete n[k];
    }
    n.sharedUpdatedAt = best.at;
    why.push(`the shared settings saved on ${best.deviceId} at ${best.at} applied`);
  }

  // The master device: the newest choice; equally old, the id that sorts first. A choice without a time is older than any with one.
  type Choice = { id: string; at: string; ms: number | null };
  const better = (a: Choice, b: Choice): boolean => {
    const ta = a.ms ?? -Infinity;
    const tb = b.ms ?? -Infinity;
    return ta > tb || (ta === tb && a.id < b.id);
  };
  let master: Choice | null = fileMasterId(file) ? { id: fileMasterId(file) as string, at: stamp(file.masterAt), ms: fileTime(file.masterAt) } : null;
  for (const p of peers) {
    const id = stamp((p.doc as Json).masterDeviceId);
    if (!id) continue;
    const ms = peerTime(p.deviceId, 'masterAt', (p.doc as Json).masterAt);
    if (ms === 'bad') continue;
    const c = { id, at: stamp((p.doc as Json).masterAt), ms };
    if (!master || better(c, master)) master = c;
  }
  if (!master) {
    edit().masterDeviceId = self;
    why.push('no master device known: this device');
  } else if (master.id !== fileMasterId(file) || master.at !== stamp(file.masterAt)) {
    const n = edit();
    n.masterDeviceId = master.id;
    if (master.at) n.masterAt = master.at;
    else delete n.masterAt;
    why.push(`master device ${master.id}${master.at ? ` (chosen ${master.at})` : ''}`);
  }

  // The store: the newest choice; none against one, the one. A linked Mac's choice whose `at` cannot be taken is left out.
  const mine = parseChoice(file.store);
  let store = mine;
  for (const p of peers) {
    const theirs = parseChoice((p.doc as Json).store);
    if (!theirs || peerTime(p.deviceId, 'store.at', theirs.at) === 'bad') continue;
    store = newerChoice(store, theirs, (c) => fileTime(c.at));
  }
  if (store && !same(store, mine)) {
    edit().store = store;
    why.push(`store ${store.kind}${store.project ? ` (project ${store.project})` : ''}, chosen ${store.at}`);
  }

  if (next && same(next, file)) next = null;
  return { file: next, why: next ? why : [], refused };
}

// ── the file ────────────────────────────────────────────────────────────────

export function boardSettingsPath(dataDir: string): string {
  return join(dataDir, BOARD_SETTINGS_FILE);
}

/** board-settings.json as an object ({} when missing or unreadable). */
export function readBoardSettings(dataDir: string): Json {
  try {
    const s = JSON.parse(readFileSync(boardSettingsPath(dataDir), 'utf8'));
    return isObject(s) ? s : {};
  } catch {
    return {};
  }
}

/** Write board-settings.json whole, via a temp file + rename (a reader never sees half a file). */
export function writeBoardSettings(dataDir: string, content: Json): void {
  mkdirSync(dataDir, { recursive: true });
  const path = boardSettingsPath(dataDir);
  const tmp = join(dataDir, `.${BOARD_SETTINGS_FILE}.${process.pid}.tmp`);
  writeFileSync(tmp, JSON.stringify(content, null, 2));
  renameSync(tmp, path);
}

/**
 * One pass: read the file, reconcile it with the linked devices' `settings`
 * documents, write it when it changed. Returns the file as it now is and what
 * changed. A file that cannot be written is left (the next pass tries again).
 */
export function syncLinkedSettings(opts: {
  dataDir: string;
  self: string;
  peers: ReadonlyArray<{ deviceId: string; doc: Json }>;
  log?: (msg: string) => void;
  /** Linked Macs whose clock is too far from this one (lib/linked-time.ts ClockWatch). */
  skewed?: ReadonlySet<string>;
}): { file: Json; wrote: boolean; why: string[]; refused: LinkReconcile['refused'] } {
  const file = readBoardSettings(opts.dataDir);
  const r = reconcileLinks(file, opts.peers, opts.self, opts.skewed);
  if (!r.file) return { file, wrote: false, why: [], refused: r.refused };
  try {
    writeBoardSettings(opts.dataDir, r.file);
  } catch (e) {
    opts.log?.(`settings: board-settings.json not written (${(e as Error)?.message}); next pass retries`);
    return { file, wrote: false, why: [], refused: r.refused };
  }
  opts.log?.(`settings: ${r.why.join('; ')}`);
  return { file: r.file, wrote: true, why: r.why, refused: r.refused };
}

/**
 * The linked devices' `settings` documents as `reconcileLinks` takes them
 * (from `PeerNet.all('settings')`). A forgotten device's last copy does not
 * count: the person let that device go.
 */
export function linkedSettingsDocs(
  all: ReadonlyArray<{ deviceId: string; id: string; doc: Json }>,
  forgotten: (deviceId: string) => boolean = () => false,
): Array<{ deviceId: string; doc: Json }> {
  return all.filter((x) => x.id === SETTINGS_DOC_ID && !forgotten(x.deviceId)).map((x) => ({ deviceId: x.deviceId, doc: x.doc }));
}
