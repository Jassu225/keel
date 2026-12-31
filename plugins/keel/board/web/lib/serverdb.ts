// lib/serverdb.ts — SERVER-side store writes (Next.js API routes only):
// reminders, briefing items, master events, the Slack names cache, and the
// device side: meta/settings (the shared settings), devices/{id}, masterRequests.
//
// The board's server is the writer for the `reminders` collection (the daemon
// reads + writes back). Provider is resolved the same way as app/page.tsx /
// src/lib/config.ts. PocketBase: the `pocketbase` SDK over the local REST URL.
// Firestore: firebase-admin (emulator honors FIRESTORE_EMULATOR_HOST; cloud
// uses a service-account, mirroring src/lib/db/providers/firestore.ts).
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import PocketBase from 'pocketbase';
import { isNetworkError, outboxEntries, overlay, withTimeout, writeOrQueue, type StoreOp } from './outbox';
import { ReadOnlyError, readOnlyReason, readOnlyResponse, settingsUnread } from './readonly';
import { assertStillMine, PB_LOCK_OPTIONS, PB_MERGE_BUDGET_MS, PB_REQUEST_TIMEOUT_MS, withFileLock, type HeldLock } from './fileLock';
import type { NextResponse } from 'next/server';
import { readScopeCache } from './storeCache';
import { refsInCard } from './desk';
import { deviceId } from './device';
import { pocketbaseUrl } from './pbEndpoint';
import type { BriefingItemDoc, DeviceCommandDoc, DeviceDoc, MasterEventDoc, MasterRequestDoc, ProjectDoc, ReminderDoc, SettingsDoc } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { boardDataDir, isTry } from '@/lib/tryMode';
import { readStamps } from './serverTime';
import { newestVersions, type ProfileVersion } from './profileModel';
import { boardFiles } from './keel-home.mjs';

const REMINDERS = 'reminders';
const SLACK_NAMES = 'slack_names';

export interface ServerConfig {
  dataDir: string;
  dbProvider: 'pocketbase' | 'firestore';
  pocketbaseUrl: string;
  firestoreMode: 'emulator' | 'cloud';
  gcpProjectId: string;
  clientEmail?: string;
  privateKey?: string;
  credentials?: string;
}

export function serverConfig(): ServerConfig {
  const dataDir = boardDataDir();
  loadDataEnv(boardFiles(dataDir).env);
  const mode =
    (process.env.CLAUDE_PLUGIN_OPTION_firestore_mode as 'emulator' | 'cloud') ||
    (process.env.FIRESTORE_MODE as 'emulator' | 'cloud') ||
    'emulator';
  const rawGcp =
    process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id || process.env.FIREBASE_PROJECT_ID;
  const explicit = process.env.CLAUDE_PLUGIN_OPTION_db_provider || process.env.DB_PROVIDER;
  // Try mode (KEEL_TRY=1) is PocketBase only: this board must never open the shared Firestore.
  const dbProvider: 'pocketbase' | 'firestore' = isTry()
    ? 'pocketbase'
    : explicit === 'firestore' || explicit === 'pocketbase'
      ? explicit
      : mode === 'cloud' && rawGcp
        ? 'firestore'
        : 'pocketbase';
  return {
    dataDir,
    dbProvider,
    pocketbaseUrl: pocketbaseUrl(),
    firestoreMode: mode === 'cloud' ? 'cloud' : 'emulator',
    gcpProjectId: rawGcp || 'ks-flow-emulator',
    clientEmail:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_client_email || process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_private_key || process.env.FIREBASE_PRIVATE_KEY,
    credentials:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials || process.env.FIRESTORE_CREDENTIALS,
  };
}

// ── PocketBase ────────────────────────────────────────────────────────────────
/** What a PocketBase request that ran out of time throws (as the daemon's client: src/lib/db/providers/pocketbase.ts). */
export class PocketbaseTimeout extends Error {
  constructor(path: string, ms: number) {
    super(`PocketBase did not answer ${path} within ${ms} ms`);
    this.name = 'PocketbaseTimeout';
  }
}

/**
 * Every request the SDK makes (`send`, which each collection call goes through) is aborted after `ms` and throws a
 * PocketbaseTimeout; a signal the caller passed still aborts it too. A request that hangs (a stopped PocketBase, a
 * Mac waking from sleep) must not hold a caller, or a lock, for ever (review round 27).
 */
export function withRequestTimeout(pb: PocketBase, ms: number): PocketBase {
  const send = pb.send.bind(pb) as (path: string, options?: Record<string, unknown>) => Promise<unknown>;
  (pb as unknown as { send: typeof send }).send = (path, options) => {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, ms);
    const theirs = options?.signal as AbortSignal | undefined;
    if (theirs) {
      if (theirs.aborted) ctl.abort();
      else theirs.addEventListener('abort', () => ctl.abort(), { once: true });
    }
    return send(path, { ...options, signal: ctl.signal })
      .catch((e: unknown) => {
        throw timedOut ? new PocketbaseTimeout(path, ms) : e;
      })
      .finally(() => clearTimeout(timer));
  };
  return pb;
}

export function pbClient(cfg: ServerConfig): PocketBase {
  const pb = new PocketBase(cfg.pocketbaseUrl);
  withRequestTimeout(pb, PB_REQUEST_TIMEOUT_MS);
  pb.autoCancellation(false);
  return pb;
}

/**
 * The write gate for every PocketBase write here (review round 25 L1), as the
 * Firestore path has it in writeOrQueue: while this device is read-only
 * (lib/readonly.ts: behind on the data format, waiting for the project move,
 * or its daemon starting) nothing is written; the routes answer 409 first.
 */
export function pbWriteGate(cfg: Pick<ServerConfig, 'dataDir'>): void {
  const why = readOnlyReason(cfg.dataDir);
  if (why) throw new ReadOnlyError(why);
}

/**
 * The 409 for a route whose store writes ALL go through writeOrQueue (the
 * outbox), else null (go on). On Firestore, while this device's daemon has not
 * read meta/settings yet (`settings-unread`), it is null: the writes wait in
 * the outbox and are sent once the daemon has read it (review round 26 M6).
 * Behind on the data format or waiting for the project move, and on PocketBase
 * (no outbox), it is readOnlyResponse()'s 409.
 */
export function queuedWriteRefusal(cfg: Pick<ServerConfig, 'dataDir' | 'dbProvider'> = serverConfig()): NextResponse | null {
  if (cfg.dbProvider === 'firestore' && settingsUnread(cfg.dataDir)) return null;
  return readOnlyResponse(cfg.dataDir);
}

/**
 * The lock files around PocketBase read-modify-writes, shared with the daemon,
 * the CLIs and the project move (src/lib/db/providers/pocketbase.ts): every
 * merge into meta/settings (review round 26 M5), and a project row's (its unit
 * counter's lock: `nextUnit` is never put back from an older read).
 */
export const settingsLockPath = (dataDir: string): string => join(dataDir, 'locks', 'meta-settings.lock');
export const nextUnitLockPath = (dataDir: string): string => join(dataDir, 'locks', 'next-unit.lock');
/**
 * pbMergeData under the lock file `lock` (PocketBase is one Mac's store: the lock serializes every writer on it).
 * The options are the daemon's and the move's (fileLock.ts PB_LOCK_OPTIONS): a lock is left over only when its
 * holder is dead, and the merge asks the lock is still its own right before it writes.
 */
export function pbMergeLocked(lock: string, pb: PbRows, col: string, key: string, patch: Record<string, unknown>): Promise<void> {
  return withFileLock(lock, (held) => pbMergeData(pb, col, key, patch, { held }), PB_LOCK_OPTIONS);
}

const isMap = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** `patch` laid over `base` deep, as Firestore's `set(…, {merge: true})` does: only the fields asked change. */
export function mergeDeep(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) out[k] = isMap(v) && isMap(out[k]) ? mergeDeep(out[k] as Record<string, unknown>, v) : v;
  return out;
}

/** The slice of the PocketBase client pbMergeData uses (tests pass a fake). */
export interface PbRows {
  collection(name: string): {
    getFirstListItem(filter: string): Promise<{ id: string; updated?: string; data?: unknown }>;
    update(id: string, body: Record<string, unknown>): Promise<unknown>;
  };
  filter(expr: string, params: Record<string, unknown>): string;
}

/**
 * Merge `patch` into the `data` of the row keyed `key`: only the fields asked
 * (deep), laid over the row as read just before the write, and read again to
 * check nothing changed it meanwhile (a few tries), so a field this write was
 * not about (meta/settings' `projectMove`, `schemaVersion`; a project's
 * `nextUnit`) is never put back from an older read. PocketBase has no partial
 * update of a JSON field and no conditional write: this narrows the window to
 * the update itself.
 */
export async function pbMergeData(
  pb: PbRows,
  col: string,
  key: string,
  patch: Record<string, unknown>,
  opts: { held?: HeldLock; budgetMs?: number; now?: () => number } = {},
): Promise<void> {
  const filter = pb.filter('key={:k}', { k: key });
  const now = opts.now ?? Date.now;
  const budgetMs = opts.budgetMs ?? PB_MERGE_BUDGET_MS;
  const started = now();
  // The reads and the retries together stay within the budget: a read this late is never written (round 27).
  const outOfTime = (): void => {
    if (now() - started > budgetMs) throw new Error(`${col}/${key}: the merge took longer than ${Math.round(budgetMs / 1000)} s; nothing written`);
  };
  for (let attempt = 0; ; attempt++) {
    const rec = await pb.collection(col).getFirstListItem(filter);
    const next = mergeDeep(isMap(rec.data) ? rec.data : {}, patch);
    const again = await pb.collection(col).getFirstListItem(filter);
    outOfTime();
    if (attempt < 4 && (again.updated !== rec.updated || JSON.stringify(again.data ?? null) !== JSON.stringify(rec.data ?? null))) continue;
    assertStillMine(opts.held, `${col}/${key}`); // the lock was taken over meanwhile: this read is stale
    await pb.collection(col).update(rec.id, { data: next });
    return;
  }
}

async function pbUpsert(cfg: ServerConfig, doc: ReminderDoc): Promise<void> {
  pbWriteGate(cfg);
  const pb = pbClient(cfg);
  const body = { uid: doc.uid, projectKey: doc.projectId, unitKey: doc.unitId ?? '', data: doc };
  try {
    const rec = await pb.collection(REMINDERS).getFirstListItem(pb.filter('uid={:u}', { u: doc.uid }));
    await pb.collection(REMINDERS).update(rec.id, body);
  } catch {
    await pb.collection(REMINDERS).create(body);
  }
}

async function pbList(cfg: ServerConfig): Promise<ReminderDoc[]> {
  const pb = pbClient(cfg);
  // Every project's reminders (the Notes page keeps kind:'note'; it shows the selected project's).
  const recs = await pb.collection(REMINDERS).getFullList();
  return recs.map((r) => r.data as ReminderDoc).filter(Boolean);
}

async function pbDelete(cfg: ServerConfig, uid: string): Promise<void> {
  pbWriteGate(cfg);
  const pb = pbClient(cfg);
  try {
    const rec = await pb.collection(REMINDERS).getFirstListItem(pb.filter('uid={:u}', { u: uid }));
    await pb.collection(REMINDERS).delete(rec.id);
  } catch {
    // already gone
  }
}

// ── Firestore (firebase-admin) ──────────────────────────────────────────────
/** Firestore refuses `undefined` fields (optional ones left out); a JSON round-trip drops them. */
function plain<T>(doc: T): T {
  return JSON.parse(JSON.stringify(doc)) as T;
}

/** `plain` as an outbox entry's data. */
export function plainData(doc: object): Record<string, unknown> {
  return plain(doc) as Record<string, unknown>;
}

/** The board server's firebase-admin Firestore (one app, `keel-board-web`). Used by
 * the writes below and by the live stream (app/api/store/live). */
export async function adminFirestore(cfg: ServerConfig = serverConfig()) {
  const { getApps, initializeApp, cert, applicationDefault } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const APP = 'keel-board-web';
  let app = getApps().find((a) => a.name === APP);
  if (!app) {
    if (cfg.firestoreMode === 'emulator') {
      if (!process.env.FIRESTORE_EMULATOR_HOST) process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
      app = initializeApp({ projectId: cfg.gcpProjectId }, APP);
    } else {
      const credential =
        cfg.clientEmail && cfg.privateKey
          ? cert({
              projectId: cfg.gcpProjectId,
              clientEmail: cfg.clientEmail,
              privateKey: cfg.privateKey.replace(/\\n/g, '\n'),
            })
          : cfg.credentials
            ? cert(JSON.parse(readFileSync(cfg.credentials, 'utf8')))
            : applicationDefault();
      app = initializeApp({ credential, projectId: cfg.gcpProjectId }, APP);
    }
  }
  return getFirestore(app);
}

async function fsCol(cfg: ServerConfig) {
  return fsProjectCol(cfg, REMINDERS);
}

/** Top-level collection `<name>` through the board's firebase-admin app. The
 * store is flat (one board per GCP project; see src/lib/db/providers/firestore.ts). */
async function fsProjectCol(cfg: ServerConfig, name: string) {
  return (await adminFirestore(cfg)).collection(name);
}

/** Offline mode (lib/outbox.ts): write through firebase-admin, or queue for
 * the daemon to sync. */
export async function fsWrite(cfg: ServerConfig, ops: StoreOp[]): Promise<void> {
  const fs = await adminFirestore(cfg);
  await writeOrQueue(cfg.dataDir, ops, async (list) => {
    if (list.length === 1) {
      const o = list[0];
      const ref = fs.doc(o.path);
      if (o.op === 'delete') await ref.delete();
      else if (o.op === 'merge') await ref.set(o.data ?? {}, { merge: true });
      else await ref.set(o.data ?? {});
      return;
    }
    const b = fs.batch();
    for (const o of list) {
      const ref = fs.doc(o.path);
      if (o.op === 'delete') b.delete(ref);
      else if (o.op === 'merge') b.set(ref, o.data ?? {}, { merge: true });
      else b.set(ref, o.data ?? {});
    }
    await b.commit();
  });
}

/** A collection's path: flat, at the database root (see src/lib/db/providers/firestore.ts). */
const projectPath = (_cfg: ServerConfig, name: string): string => name;

/** A Firestore read with the write timeout; on a network failure, `fallback()`
 * (the live stream's last snapshot plus the queued writes). */
export async function fsRead<T>(read: () => Promise<T>, fallback: () => T): Promise<T> {
  try {
    return await withTimeout(read());
  } catch (e) {
    if (!isNetworkError(e)) throw e;
    return fallback();
  }
}

// ── briefing_items (docs/briefing.md): the board's due changes and archives ──
// PocketBase rows mirror key/groupKey/status/dueAt/archivedAt out of `data`
// (as src/lib/db/providers/pocketbase.ts); Firestore stores the doc itself
// under briefingItems/<uid>.
const BRIEFING_ITEMS = 'briefing_items';
const FS_BRIEFING_ITEMS = 'briefingItems';
/** uids per PocketBase OR filter, so the request URL stays short. */
const PB_UID_CHUNK = 50;

/** The briefing items with these uids (Briefing is about the person, not a project) (missing ones are
 * left out). One read per 50 uids (PocketBase), one batched read (Firestore). */
export async function getBriefingItems(uids: string[]): Promise<BriefingItemDoc[]> {
  const cfg = serverConfig();
  const unique = [...new Set(uids)];
  if (unique.length === 0) return [];
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const out: BriefingItemDoc[] = [];
    for (let i = 0; i < unique.length; i += PB_UID_CHUNK) {
      const chunk = unique.slice(i, i + PB_UID_CHUNK);
      const params: Record<string, string> = {};
      chunk.forEach((u, j) => (params[`u${j}`] = u));
      const any = chunk.map((_, j) => `uid={:u${j}}`).join(' || ');
      const recs = await pb
        .collection(BRIEFING_ITEMS)
        .getFullList({ filter: pb.filter(any, params) });
      for (const r of recs) if (r.data) out.push(r.data as BriefingItemDoc);
    }
    return out;
  }
  const col = await fsProjectCol(cfg, FS_BRIEFING_ITEMS);
  return fsRead(
    async () => {
      const snaps = await col.firestore.getAll(...unique.map((u) => col.doc(u)));
      return snaps.filter((s) => s.exists).map((s) => s.data() as BriefingItemDoc);
    },
    () => {
      const snaps = readScopeCache(cfg.dataDir, 'briefing')?.snaps ?? {};
      const cached = [...(snaps.recentItems ?? []), ...(snaps.openItems ?? [])] as BriefingItemDoc[];
      const all = overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, FS_BRIEFING_ITEMS), (d) => d.uid);
      const want = new Set(unique);
      return all.filter((d) => want.has(d.uid));
    },
  );
}

/** Write one briefing item back (it must exist; createBriefingItem makes new ones). */
export async function putBriefingItem(doc: BriefingItemDoc): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    const pb = pbClient(cfg);
    const rec = await pb
      .collection(BRIEFING_ITEMS)
      .getFirstListItem(pb.filter('uid={:u}', { u: doc.uid }));
    // The row keeps its own projectKey: Briefing is not about a project.
    await pb.collection(BRIEFING_ITEMS).update(rec.id, {
      uid: doc.uid,
      key: doc.key,
      groupKey: doc.groupKey,
      status: doc.status,
      dueAt: doc.dueAt,
      archivedAt: doc.archivedAt ?? '',
      data: doc,
    });
    return;
  }
  await fsWrite(cfg, [{ op: 'set', path: `${projectPath(cfg, FS_BRIEFING_ITEMS)}/${doc.uid}`, data: plainData(doc) }]);
}

export class BriefingItemExistsError extends Error {
  constructor(uid: string) {
    super(`briefing item ${uid} already exists`);
    this.name = 'BriefingItemExistsError';
  }
}

/** One briefing item by uid (null when none). */
export async function getBriefingItem(uid: string): Promise<BriefingItemDoc | null> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const recs = await pb.collection(BRIEFING_ITEMS).getFullList({ filter: pb.filter('uid={:u}', { u: uid }) });
    return (recs[0]?.data as BriefingItemDoc | undefined) ?? null;
  }
  const fs = await adminFirestore(cfg);
  return fsRead(
    async () => {
      const snap = await fs.doc(`${projectPath(cfg, FS_BRIEFING_ITEMS)}/${uid}`).get();
      return snap.exists ? (snap.data() as BriefingItemDoc) : null;
    },
    () => {
      const snaps = readScopeCache(cfg.dataDir, 'briefing')?.snaps ?? {};
      const cached = [...(snaps.recentItems ?? []), ...(snaps.openItems ?? [])] as BriefingItemDoc[];
      return overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, FS_BRIEFING_ITEMS), (d) => d.uid).find((d) => d.uid === uid) ?? null;
    },
  );
}

/**
 * Create one briefing item (a typed one, or a Slack link the person pasted: the
 * only items the board makes; the master's come through the CLI). Same store
 * shape as the daemon's write (src/lib/db/providers/pocketbase.ts
 * upsertBriefingItem for ANY_PROJECT: `projectKey` '' and the mirrored
 * key/groupKey/status/dueAt/archivedAt fields; Firestore briefingItems/<uid>).
 * The project is `projectId` in the doc's data. The caller checked the uid is free.
 */
export async function createBriefingItem(doc: BriefingItemDoc): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    const pb = pbClient(cfg);
    // Create-only: a row with this uid fails it (a race can't overwrite).
    if ((await pb.collection(BRIEFING_ITEMS).getFullList({ filter: pb.filter('uid={:u}', { u: doc.uid }) })).length > 0) {
      throw new BriefingItemExistsError(doc.uid);
    }
    await pb.collection(BRIEFING_ITEMS).create({
      uid: doc.uid,
      projectKey: '',
      key: doc.key,
      groupKey: doc.groupKey,
      status: doc.status,
      dueAt: doc.dueAt,
      archivedAt: doc.archivedAt ?? '',
      data: doc,
    });
    return;
  }
  const path = `${projectPath(cfg, FS_BRIEFING_ITEMS)}/${doc.uid}`;
  // Online and not held: a create-only write (ALREADY_EXISTS fails it). Offline, held or
  // behind a queue: the outbox's set (the caller read the uid free just before).
  if (!settingsUnread(cfg.dataDir) && !readOnlyReason(cfg.dataDir) && outboxEntries(cfg.dataDir).length === 0) {
    try {
      await withTimeout((await adminFirestore(cfg)).doc(path).create(plainData(doc)));
      return;
    } catch (e) {
      if ((e as { code?: number | string })?.code === 6 || (e as { code?: string })?.code === 'already-exists') {
        throw new BriefingItemExistsError(doc.uid);
      }
      if (!isNetworkError(e)) throw e;
    }
  }
  await fsWrite(cfg, [{ op: 'set', path, data: plainData(doc) }]);
}

/** Every briefing item (open or archived) of this thread: `groupKey` (the project is the caller's filter). */
export async function getBriefingItemsByGroup(groupKey: string): Promise<BriefingItemDoc[]> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const recs = await pb.collection(BRIEFING_ITEMS).getFullList({ filter: pb.filter('groupKey={:g}', { g: groupKey }) });
    return recs.map((r) => r.data as BriefingItemDoc).filter(Boolean);
  }
  const col = await fsProjectCol(cfg, FS_BRIEFING_ITEMS);
  return fsRead(
    async () => (await col.where('groupKey', '==', groupKey).get()).docs.map((d) => d.data() as BriefingItemDoc),
    () => {
      const snaps = readScopeCache(cfg.dataDir, 'briefing')?.snaps ?? {};
      const cached = [...(snaps.recentItems ?? []), ...(snaps.openItems ?? [])] as BriefingItemDoc[];
      return overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, FS_BRIEFING_ITEMS), (d) => d.uid).filter(
        (d) => d.groupKey === groupKey,
      );
    },
  );
}

// ── master_events: the board's own requests to the master (Activity Log) ────
// Same record shape as src/lib/db/providers/pocketbase.ts (uid, projectKey,
// mirrored `at`, data) / Firestore masterEvents/<uid>.
const MASTER_EVENTS = 'master_events';
const FS_MASTER_EVENTS = 'masterEvents';

/** Record one master event. Firestore refuses undefined fields, so unset optional ones are dropped. */
export async function addMasterEvent(doc: MasterEventDoc): Promise<void> {
  const cfg = serverConfig();
  // Stamped with this device (the Activity Log's Device column).
  const clean = plain({ ...doc, deviceId: doc.deviceId ?? deviceId(cfg.dataDir) });
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    await pbClient(cfg)
      .collection(MASTER_EVENTS)
      .create({ uid: clean.uid, projectKey: '', at: clean.at, data: clean });
    return;
  }
  await fsWrite(cfg, [
    { op: 'set', path: `${projectPath(cfg, FS_MASTER_EVENTS)}/${clean.uid}`, data: plainData(clean) },
  ]);
}

// ── public API ────────────────────────────────────────────────────────────────
export async function upsertReminder(doc: ReminderDoc): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') return pbUpsert(cfg, doc);
  // Whole-doc set, as PocketBase replaces `data`: a merge would keep a cleared `dueAt`.
  await fsWrite(cfg, [{ op: 'set', path: `${projectPath(cfg, REMINDERS)}/${doc.uid}`, data: plainData(doc) }]);
}

export async function deleteReminder(uid: string): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') return pbDelete(cfg, uid);
  await fsWrite(cfg, [{ op: 'delete', path: `${projectPath(cfg, REMINDERS)}/${uid}` }]);
}

/** Every reminder doc (the Notes page keeps kind:'note'; a note's projectId says whose, none = the master project's). */
export async function listReminders(): Promise<ReminderDoc[]> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') return pbList(cfg);
  const col = await fsCol(cfg);
  return fsRead(
    async () => (await col.get()).docs.map((d) => d.data() as ReminderDoc),
    () => {
      const cached = (readScopeCache(cfg.dataDir, 'board')?.snaps.reminders ?? []) as ReminderDoc[];
      return overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, REMINDERS), (d) => d.uid);
    },
  );
}

// ── slack_names cache (workspace-global id→name: users U…, channels C…) ───────
async function fsSlackCol(cfg: ServerConfig) {
  return (await adminFirestore(cfg)).collection(SLACK_NAMES);
}

/** The full Slack id→name cache (users + channels). */
export async function getSlackNames(): Promise<Record<string, string>> {
  const cfg = serverConfig();
  const out: Record<string, string> = {};
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const recs = await pb.collection(SLACK_NAMES).getFullList();
    for (const r of recs) if (r.uid && r.name) out[r.uid as string] = r.name as string;
    return out;
  }
  const col = await fsSlackCol(cfg);
  // Offline: no names (they are only a display cache; raw ids still render).
  const docs = await fsRead(async () => (await col.get()).docs, () => []);
  for (const d of docs) {
    const v = d.data() as { uid?: string; name?: string };
    if (v.uid && v.name) out[v.uid] = v.name;
  }
  return out;
}

/** Upsert resolved Slack names into the cache. */
export async function putSlackNames(map: Record<string, string>): Promise<void> {
  const cfg = serverConfig();
  const entries = Object.entries(map).filter(([id, name]) => id && name);
  if (entries.length === 0) return;
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    const pb = pbClient(cfg);
    for (const [uid, name] of entries) {
      try {
        const rec = await pb
          .collection(SLACK_NAMES)
          .getFirstListItem(pb.filter('uid={:u}', { u: uid }));
        await pb.collection(SLACK_NAMES).update(rec.id, { uid, name });
      } catch {
        await pb.collection(SLACK_NAMES).create({ uid, name });
      }
    }
    return;
  }
  await fsWrite(
    cfg,
    entries.map(([uid, name]) => ({ op: 'set' as const, path: `${SLACK_NAMES}/${uid}`, data: { uid, name } })),
  );
}

// ── devices: meta/settings, devices/{id}, masterRequests ─────────────────────
// Same paths as src/lib/db/devicestore.ts (Firestore) and the PocketBase rows of
// pb_migrations/1700000007_devices.js (`meta` / `devices` keyed by `key`, the
// doc in `data`; `master_requests` by `uid`).
export const SETTINGS_PATH = 'meta/settings';
const FS_DEVICES = 'devices';
const FS_MASTER_REQUESTS = 'masterRequests';
const PB_META = 'meta';
const PB_DEVICES = 'devices';

/** The board-settings.json blocks every device shares (src/lib/device-backfill.ts SHARED_BLOCKS). */
export const SHARED_SETTINGS_BLOCKS = ['briefing', 'notes', 'reminders', 'gcsArchive', 'transcriptBackup'] as const;

async function pbRow(cfg: ServerConfig, col: string, key: string): Promise<Record<string, unknown> | null> {
  const pb = pbClient(cfg);
  try {
    const r = await pb.collection(col).getFirstListItem(pb.filter('key={:k}', { k: key }));
    return (r.data ?? null) as Record<string, unknown> | null;
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

/** The board's last live snapshot of one board-scope key (the offline fallback). */
function cachedBoard(cfg: ServerConfig, key: string): Record<string, unknown>[] | null {
  const snaps = readScopeCache(cfg.dataDir, 'board')?.snaps;
  const v = snaps?.[key];
  return Array.isArray(v) ? (v as Record<string, unknown>[]) : null;
}

/**
 * meta/settings: the doc, null when there is none (before the device
 * backfill), undefined when it can't be told (offline with no snapshot).
 */
export async function getSettingsDoc(): Promise<SettingsDoc | null | undefined> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    try {
      return (await pbRow(cfg, PB_META, 'settings')) as SettingsDoc | null;
    } catch {
      return undefined;
    }
  }
  const fs = await adminFirestore(cfg);
  return fsRead<SettingsDoc | null | undefined>(
    async () => {
      const snap = await fs.doc(SETTINGS_PATH).get();
      return snap.exists ? (snap.data() as SettingsDoc) : null;
    },
    () => {
      const cached = cachedBoard(cfg, 'settings');
      if (!cached) return undefined;
      return (cached[0] as unknown as SettingsDoc | undefined) ?? null;
    },
  ).catch(() => undefined);
}

/** Merge into meta/settings, only the fields asked (Firestore: queued in the outbox when offline). */
export async function mergeSettingsDoc(patch: Partial<SettingsDoc>): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    await pbMergeLocked(settingsLockPath(cfg.dataDir), pbClient(cfg) as unknown as PbRows, PB_META, 'settings', plainData(patch));
    return;
  }
  await fsWrite(cfg, [{ op: 'merge', path: SETTINGS_PATH, data: plainData(patch) }]);
}

/** One device's doc (null when unknown); offline, from the board's last snapshot. */
export async function getDeviceDoc(deviceId: string): Promise<DeviceDoc | null> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    const d = await pbRow(cfg, PB_DEVICES, deviceId).catch(() => null);
    return d ? ({ ...(d as unknown as DeviceDoc), deviceId }) : null;
  }
  const fs = await adminFirestore(cfg);
  return fsRead<DeviceDoc | null>(
    async () => {
      const snap = await fs.doc(`${FS_DEVICES}/${deviceId}`).get();
      return snap.exists ? ({ ...(snap.data() as DeviceDoc), deviceId }) : null;
    },
    () => {
      const d = cachedBoard(cfg, 'devices')?.find((x) => x.deviceId === deviceId);
      return d ? (d as unknown as DeviceDoc) : null;
    },
  );
}

/** Ask the master device's daemon for a start / run / restart (Firestore; queued when offline). */
export async function addMasterRequestDoc(doc: MasterRequestDoc): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') throw new Error('masterRequests are not used on PocketBase (one device)');
  await fsWrite(cfg, [{ op: 'set', path: `${FS_MASTER_REQUESTS}/${doc.uid}`, data: plainData(doc) }]);
}

/** The part of a card the AUTO switch needs: where its live state.yaml is, and which device owns it. */
export interface CardRef {
  stateYamlPath: string | null;
  deviceId: string | null;
}

/**
 * A card by project and unit (`workUnits/<projectId>~<unit>`; PocketBase: its `work_units` row):
 * null when there is none; offline, from the board's last snapshot.
 */
export async function getCardRef(projectId: string, unit: string): Promise<CardRef | null> {
  const cfg = serverConfig();
  const uid = `${projectId}~${unit}`;
  const ref = (d: Record<string, unknown> | null | undefined): CardRef | null =>
    d ? { stateYamlPath: typeof d.stateYamlPath === 'string' && d.stateYamlPath ? d.stateYamlPath : null, deviceId: typeof d.deviceId === 'string' && d.deviceId ? d.deviceId : null } : null;
  if (cfg.dbProvider === 'pocketbase') return ref(await pbRow(cfg, 'work_units', uid));
  const fs = await adminFirestore(cfg);
  return fsRead<CardRef | null>(
    async () => {
      const snap = await fs.doc(`workUnits/${uid}`).get();
      return snap.exists ? ref(snap.data() as Record<string, unknown>) : null;
    },
    () => ref(cachedBoard(cfg, 'workUnits')?.find((x) => x.uid === uid)),
  );
}

/** Post a command on the message board (deviceCommands/{uid}; Firestore only, queued when offline). */
export async function addDeviceCommandDoc(doc: DeviceCommandDoc): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') throw new Error('the message board needs the Firestore store (PocketBase is one device)');
  await fsWrite(cfg, [{ op: 'set', path: `deviceCommands/${doc.uid}`, data: plainData(doc) }]);
}

// ── projects/{id}: the shared row of a project (name, colour) ────────────────
// Firestore: `projects/<id>`; PocketBase: a `projects` row keyed by `key`, the
// doc in `data` (src/lib/db/providers/pocketbase.ts getProjects).
const FS_PROJECTS = 'projects';
const PB_PROJECTS = 'projects';

/** A project's row, null when there is none; offline, from the board's last snapshot. */
export async function getProjectDoc(id: string): Promise<ProjectDoc | null> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    const d = await pbRow(cfg, PB_PROJECTS, id).catch(() => null);
    return d && typeof d.name === 'string' ? ({ ...(d as unknown as ProjectDoc), uid: id }) : null;
  }
  const fs = await adminFirestore(cfg);
  return fsRead<ProjectDoc | null>(
    async () => {
      const snap = await fs.doc(`${FS_PROJECTS}/${id}`).get();
      return snap.exists ? ({ ...readStamps(snap.data() as unknown as Record<string, unknown>), uid: id } as unknown as ProjectDoc) : null;
    },
    () => (cachedBoard(cfg, 'projects')?.find((x) => x.uid === id) as unknown as ProjectDoc | undefined) ?? null,
  );
}

/**
 * Give an item just created its Desk references, in one transaction that reads its
 * whole card (twin of src/lib/db/providers/firestore.ts claimDeskRefs), so two
 * writers adding to one card at once never get the same one. Null when it can't be
 * done now (PocketBase, offline, held, writes queued, no row): the master device's
 * deskRefs job gives them then.
 */
export async function claimDeskRefs(uid: string, projectId: string, prefix: string): Promise<{ ref: string; groupRef: string } | null> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') return null;
  if (settingsUnread(cfg.dataDir) || readOnlyReason(cfg.dataDir) || outboxEntries(cfg.dataDir).length > 0) return null;
  try {
    const fs = await adminFirestore(cfg);
    const items = fs.collection(projectPath(cfg, FS_BRIEFING_ITEMS));
    const doc = items.doc(uid);
    const row = fs.doc(`${FS_PROJECTS}/${projectId}`);
    return await withTimeout(
      fs.runTransaction(async (tx) => {
        const item = (await tx.get(doc)).data() as BriefingItemDoc | undefined;
        if (!item || item.ref) return null;
        const [group, proj] = await Promise.all([tx.get(items.where('groupKey', '==', item.groupKey)), tx.get(row)]);
        if (!proj.exists) return null;
        const members = group.docs.map((d) => d.data() as BriefingItemDoc).filter((m) => m.projectId === projectId);
        let next: number | null = null;
        const refs = refsInCard(members, () => {
          const c = (proj.data() as { nextDesk?: unknown }).nextDesk;
          next = typeof c === 'number' && Number.isFinite(c) ? Math.max(Math.floor(c), 1) : 1;
          return `${prefix.toUpperCase()}-D${next}`;
        });
        if (next !== null) tx.update(row, { nextDesk: next + 1 });
        tx.update(doc, refs);
        return refs;
      }),
    );
  } catch {
    return null;
  }
}

/** Merge a project's name and/or colour into its shared row (the row must exist: the daemon creates it). */
export async function mergeProjectDoc(id: string, patch: Partial<Pick<ProjectDoc, 'name' | 'colour'>>): Promise<void> {
  const cfg = serverConfig();
  if (cfg.dbProvider === 'pocketbase') {
    pbWriteGate(cfg);
    await pbMergeLocked(nextUnitLockPath(cfg.dataDir), pbClient(cfg) as unknown as PbRows, PB_PROJECTS, id, plainData(patch));
    return;
  }
  await fsWrite(cfg, [{ op: 'merge', path: `${FS_PROJECTS}/${id}`, data: plainData(patch) }]);
}

// ── profileVersions: the earlier profiles of a project (docs/project-layers-contract.md, section 6) ──
// Firestore: the flat collection `profileVersions`, doc id `<projectId>-<ms>`; PocketBase:
// `profile_versions` rows (uid, projectKey, updatedAt, data = the doc), as the daemon's own client
// (src/lib/db/providers/pocketbase.ts). Read only: the daemon is the one that keeps them.
const FS_PROFILE_VERSIONS = 'profileVersions';
const PB_PROFILE_VERSIONS = 'profile_versions';

/** A project's saved profile versions, newest first, at most `limit` (the daemon keeps ten). Throws when the store can't be read. */
export async function listProfileVersions(projectId: string, limit = 10): Promise<ProfileVersion[]> {
  const cfg = serverConfig();
  let rows: unknown[];
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const recs = await pb.collection(PB_PROFILE_VERSIONS).getFullList({ filter: pb.filter('projectKey={:k}', { k: projectId }) });
    rows = recs.map((r) => ({ ...(r.data as Record<string, unknown>), uid: String(r.uid) }));
  } else {
    const fs = await adminFirestore(cfg);
    // One equality filter only (no composite index); at most ten rows are kept per project, sorted here.
    const snap = await withTimeout(fs.collection(FS_PROFILE_VERSIONS).where('projectId', '==', projectId).get());
    rows = snap.docs.map((d) => ({ ...readStamps(d.data() as Record<string, unknown>), uid: d.id }));
  }
  return newestVersions(rows, limit);
}

/** One saved version of a project's profile; null when there is none by that uid for that project. */
export async function getProfileVersion(projectId: string, uid: string): Promise<ProfileVersion | null> {
  return (await listProfileVersions(projectId, 100)).find((v) => v.uid === uid) ?? null;
}
