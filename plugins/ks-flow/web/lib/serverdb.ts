// lib/serverdb.ts — SERVER-side store writes (Next.js API routes only):
// reminders, briefing items, master events and the Slack names cache.
//
// The board's server is the writer for the `reminders` collection (the daemon
// reads + writes back). Provider is resolved the same way as app/page.tsx /
// src/lib/config.ts. PocketBase: the `pocketbase` SDK over the local REST URL.
// Firestore: firebase-admin (emulator honors FIRESTORE_EMULATOR_HOST; cloud
// uses a service-account, mirroring src/lib/db/providers/firestore.ts), and
// only under this device's own part of the database (`projectPath`,
// lib/fsroot.ts): the flat layout ks-flow 0.9 wrote is never read or written.
//
// Person-level data (reminders and notes, Briefing items) lives on the master
// device only (docs/ks-flow-links-spec.md, rule 2). On that device these
// functions use its own store; on every other device they are calls to the
// master's door (lib/peerCalls.ts): a write that finds the master away waits
// in the away queue and answers `{ queued: true }`, and a read takes the
// master's last copy from the link. Nothing here reads or writes another
// device's rows, meta/settings or masterRequests any more (rule 3).
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import PocketBase from 'pocketbase';
import { isNetworkError, outboxEntries, overlay, withTimeout, writeOrQueue, type OutboxStore, type StoreOp } from './outbox';
import { readScopeCache } from './storeCache';
import { deviceId } from './device';
import { DEFAULT_FIRESTORE_ROOT, devicePart, fsPath } from './fsroot';
import { masterDeviceIdOf } from './peers';
import { droppedFor, mirroredPersonDocs, personGet, personWrite, type CallOutcome } from './peerCalls';
import type { BriefingItemDoc, DeviceDoc, MasterEventDoc, ReminderDoc } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { pocketbaseUrl } from './pbEndpoint';
import { ReadOnlyError, takeoverBlock } from './readonly';
import { applyWrite, emptyPatch, pendingRow, stamp, stampAll, visible, withIdentity, withPending, type DropReason, type PersonRow } from './personRows';
import { liveRows } from './tombstone';

const REMINDERS = 'reminders';
const SLACK_NAMES = 'slack_names';

export interface ServerConfig {
  projectId: string;
  dataDir: string;
  dbProvider: 'pocketbase' | 'firestore';
  pocketbaseUrl: string;
  firestoreMode: 'emulator' | 'cloud';
  gcpProjectId: string;
  /** The root collection of the devices' parts of a Firestore database (`firestore_root`, default ksFlowDevices). */
  firestoreRoot: string;
  clientEmail?: string;
  privateKey?: string;
  credentials?: string;
}

/** The board server's store and keys: <dataDir>/.env first (for the store names a line there wins over the environment, lib/envfile.ts). */
export function serverConfig(): ServerConfig {
  const dataDir =
    process.env.KS_FLOW_DATA ||
    process.env.CLAUDE_PLUGIN_DATA ||
    join(homedir(), '.claude', 'plugins', 'data', 'ks-flow-karmasuite');
  loadDataEnv(join(dataDir, '.env'));
  let projectId = '';
  try {
    projectId = JSON.parse(readFileSync(join(dataDir, 'project.conf'), 'utf8')).projectId ?? '';
  } catch {
    /* not written yet */
  }
  const mode =
    (process.env.CLAUDE_PLUGIN_OPTION_firestore_mode as 'emulator' | 'cloud') ||
    (process.env.FIRESTORE_MODE as 'emulator' | 'cloud') ||
    'emulator';
  const rawGcp =
    process.env.CLAUDE_PLUGIN_OPTION_gcp_project_id || process.env.FIREBASE_PROJECT_ID;
  const explicit = process.env.CLAUDE_PLUGIN_OPTION_db_provider || process.env.DB_PROVIDER;
  const dbProvider: 'pocketbase' | 'firestore' =
    explicit === 'firestore' || explicit === 'pocketbase'
      ? explicit
      : mode === 'cloud' && rawGcp
        ? 'firestore'
        : 'pocketbase';
  return {
    projectId,
    dataDir,
    dbProvider,
    pocketbaseUrl: pocketbaseUrl(),
    firestoreMode: mode === 'cloud' ? 'cloud' : 'emulator',
    gcpProjectId: rawGcp || 'ks-flow-emulator',
    firestoreRoot: process.env.CLAUDE_PLUGIN_OPTION_firestore_root || process.env.FIRESTORE_ROOT || DEFAULT_FIRESTORE_ROOT,
    clientEmail:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_client_email || process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_private_key || process.env.FIREBASE_PRIVATE_KEY,
    credentials:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials || process.env.FIRESTORE_CREDENTIALS,
  };
}

export function getProjectId(): string {
  return serverConfig().projectId;
}

/** Where the person-level data lives: this device, or the master device it reaches through the link. */
export interface PersonTarget {
  self: string;
  master: string;
  remote: boolean;
}

export function personTarget(cfg: ServerConfig = serverConfig()): PersonTarget {
  const self = deviceId(cfg.dataDir);
  const master = masterDeviceIdOf(cfg.dataDir, self);
  return { self, master, remote: master !== self };
}

/**
 * A person-level write on this (the master) device while its daemon still takes
 * the rows over from the old master: refused with the board's line (409).
 */
function holdWhileTakingOver(cfg: ServerConfig, t: PersonTarget): void {
  if (t.remote) return;
  const why = takeoverBlock(t.self, cfg.dataDir);
  if (why) throw new ReadOnlyError(why);
}

/**
 * What a person-level write did: `queued` when it waits for the master device, which is away; `dropped`
 * says why the master did not apply it: every field it carries lost to the stored row's newer one
 * (`older`: it changed nothing). A drop for `future` is queued by the call (another Mac's clock); on the
 * master itself it cannot happen. `hidden`: a patch was stored, but the row is not visible after it
 * (deleted, or not created yet: section 37, item 5).
 */
export type WriteResult = Pick<CallOutcome, 'queued'> & { dropped?: DropReason; hidden?: true };

const DONE: WriteResult = { queued: false };

/**
 * The answer a route gives for a write the master dropped (section 35, E): 409 with a sentence and the
 * reason (`{ error, reason }`, the routes' error shape plus the reason). A master drops nothing for a row
 * that is not there or deleted (section 37, item 5): an edit stored on a hidden row answers `hiddenAnswer`.
 */
export function dropAnswer(reason: DropReason, what: string): { status: number; body: { error: string; reason: DropReason } } {
  const error =
    reason === 'future'
      ? `Not saved: the time of this change is ahead of the master device's clock. Check the clocks.`
      : `Not saved: the master device's copy of this ${what} was changed later in every field this change touches.`;
  return { status: 409, body: { error, reason } };
}

/**
 * The answer an edit route gives when the change was stored but the row is not visible after it (deleted
 * on the master, or never created there): 404, "<what> not found", as before section 37 the drop for a
 * missing or deleted row did. The change is kept (hidden) and counts if the row is made again later.
 */
export function hiddenAnswer(what: string): { status: number; body: { error: string } } {
  return { status: 404, body: { error: `${what} not found` } };
}

/**
 * F: a person-level write on this (the master) device's own store, by the rule its door applies to
 * another Mac's `person.write` (lib/personRows.ts applyWrite, src/lib/peer/ops.ts applyPersonWrite):
 * field by field against the stored row with this device's own pending outbox row (Firestore,
 * offline) merged over it; the resulting row is written whole, and nothing when nothing changed.
 * Called only after the master and take-over checks (upsertReminder, patchReminder, deleteReminder,
 * putBriefingItem); exported for the tests that hold it equal to the door.
 */
export async function applyOnMaster(coll: 'reminders' | 'briefingItems', id: string, w: Record<string, unknown>, cfg: ServerConfig = serverConfig()): Promise<WriteResult> {
  const raw = ((coll === 'reminders' ? await rawReminder(cfg, id) : await rawBriefingItem(cfg, id)) as unknown as PersonRow | null) ?? null;
  const pending = cfg.dbProvider === 'firestore' ? pendingRow(outboxEntries(cfg.dataDir), coll, id, raw) : undefined;
  const nowMs = Date.now();
  const r = applyWrite(coll, withPending(coll, raw, pending, nowMs), { ...w, coll, id }, nowMs);
  if ('dropped' in r) return { queued: false, dropped: r.dropped };
  // A patch stored on a row that is not visible after it (deleted, or not created yet): the edit routes answer 404.
  const hidden: WriteResult = w.op === 'patch' && !visible(r.row) ? { queued: false, hidden: true } : DONE;
  if (!r.changed) return hidden;
  // A reminder with no project or kind gets this device's project, as the door's (section 37, L3): PocketBase keys the row by it.
  if (coll === 'reminders') await writeReminder(cfg, withIdentity(coll, r.row, cfg.projectId) as unknown as ReminderDoc);
  else await writeBriefingItem(cfg, r.row as unknown as BriefingItemDoc);
  return hidden;
}

// ── PocketBase ────────────────────────────────────────────────────────────────
export function pbClient(cfg: ServerConfig): PocketBase {
  const pb = new PocketBase(cfg.pocketbaseUrl);
  pb.autoCancellation(false);
  return pb;
}

async function pbUpsert(cfg: ServerConfig, doc: ReminderDoc): Promise<void> {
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
  const recs = await pb
    .collection(REMINDERS)
    .getFullList({ filter: pb.filter('projectKey={:k}', { k: cfg.projectId }) });
  return recs.map((r) => r.data as ReminderDoc).filter(Boolean);
}

/** One reminder row as stored (a tombstone too), or null when there is none. */
async function pbGet(cfg: ServerConfig, uid: string): Promise<ReminderDoc | null> {
  const pb = pbClient(cfg);
  try {
    const rec = await pb.collection(REMINDERS).getFirstListItem(pb.filter('uid={:u}', { u: uid }));
    return (rec.data as ReminderDoc | undefined) ?? null;
  } catch {
    return null;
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

/** The board server's firebase-admin Firestore (one app, `ks-flow-board`). Used by
 * the writes below and by the live stream (app/api/store/live). */
export async function adminFirestore(cfg: ServerConfig = serverConfig()) {
  const { getApps, initializeApp, cert, applicationDefault } = await import('firebase-admin/app');
  const { getFirestore } = await import('firebase-admin/firestore');
  const APP = 'ks-flow-board';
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

/** This device's collection `<name>` through the board's firebase-admin app: under its own part of the database. */
async function fsProjectCol(cfg: ServerConfig, name: string) {
  return (await adminFirestore(cfg)).collection(projectPath(cfg, name));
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
  }, outboxStore(cfg));
}

/**
 * The store a queued write is for, as the daemon names it (src/lib/db/providers/firestore.ts
 * firestoreOutboxStore): provider, project, mode and this device's part. Never a key.
 */
export function outboxStore(cfg: Pick<ServerConfig, 'firestoreMode' | 'gcpProjectId' | 'firestoreRoot' | 'dataDir'>): OutboxStore {
  return { provider: 'firestore', project: cfg.gcpProjectId, mode: cfg.firestoreMode, root: devicePart(cfg.firestoreRoot, deviceId(cfg.dataDir)) };
}

/**
 * A collection's or document's full path in this device's part of the database,
 * `<firestore_root>/<deviceId>/<name>` (lib/fsroot.ts; docs/ks-flow-links-spec.md
 * section 13): the one place the board builds a Firestore path. Outbox entries
 * carry this full path, as the daemon's do.
 */
export function projectPath(cfg: ServerConfig, name: string): string {
  return fsPath(devicePart(cfg.firestoreRoot, deviceId(cfg.dataDir)), name);
}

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
// under <part>/briefingItems/<uid>.
const BRIEFING_ITEMS = 'briefing_items';
const FS_BRIEFING_ITEMS = 'briefingItems';
/** uids per PocketBase OR filter, so the request URL stays short. */
const PB_UID_CHUNK = 50;

/** The current project's briefing items with these uids (missing ones are
 * left out). One read per 50 uids (PocketBase), one batched read (Firestore). */
export async function getBriefingItems(uids: string[]): Promise<BriefingItemDoc[]> {
  const cfg = serverConfig();
  const unique = [...new Set(uids)];
  if (unique.length === 0) return [];
  const t = personTarget(cfg);
  if (t.remote) {
    // The master device's own copy, one `person.get` each (its last copy while it is away).
    const got = await Promise.all(unique.map((u) => personGet<BriefingItemDoc & Record<string, unknown>>(cfg.dataDir, t.self, t.master, 'briefingItems', u)));
    return got.filter((d): d is BriefingItemDoc & Record<string, unknown> => !!d);
  }
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const out: BriefingItemDoc[] = [];
    for (let i = 0; i < unique.length; i += PB_UID_CHUNK) {
      const chunk = unique.slice(i, i + PB_UID_CHUNK);
      const params: Record<string, string> = { k: cfg.projectId };
      chunk.forEach((u, j) => (params[`u${j}`] = u));
      const any = chunk.map((_, j) => `uid={:u${j}}`).join(' || ');
      const recs = await pb
        .collection(BRIEFING_ITEMS)
        .getFullList({ filter: pb.filter(`projectKey={:k} && (${any})`, params) });
      for (const r of recs) if (r.data) out.push(r.data as BriefingItemDoc);
    }
    // A deleted item (a tombstone) is not found.
    return liveRows(out);
  }
  const col = await fsProjectCol(cfg, FS_BRIEFING_ITEMS);
  const got = await fsRead(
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
  return liveRows(got);
}

/** The stored briefing item as it is (a tombstone too), or null: this device's own store, the master device's own. */
async function rawBriefingItem(cfg: ServerConfig, uid: string): Promise<BriefingItemDoc | null> {
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    try {
      const rec = await pb.collection(BRIEFING_ITEMS).getFirstListItem(pb.filter('projectKey={:k} && uid={:u}', { k: cfg.projectId, u: uid }));
      return (rec.data as BriefingItemDoc | undefined) ?? null;
    } catch {
      return null;
    }
  }
  const col = await fsProjectCol(cfg, FS_BRIEFING_ITEMS);
  return fsRead(
    async () => {
      const snap = await col.doc(uid).get();
      return snap.exists ? (snap.data() as BriefingItemDoc) : null;
    },
    () => {
      const snaps = readScopeCache(cfg.dataDir, 'briefing')?.snaps ?? {};
      const cached = [...(snaps.recentItems ?? []), ...(snaps.openItems ?? [])] as BriefingItemDoc[];
      return overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, FS_BRIEFING_ITEMS), (d) => d.uid).find((d) => d.uid === uid) ?? null;
    },
  );
}

/** Write one whole briefing item row to this device's store (created when the store has none: a person's patch of an item not created there yet is stored, hidden, section 37). */
async function writeBriefingItem(cfg: ServerConfig, doc: BriefingItemDoc): Promise<void> {
  if (cfg.dbProvider === 'pocketbase') {
    const pb = pbClient(cfg);
    const body = {
      uid: doc.uid,
      projectKey: cfg.projectId,
      key: doc.key ?? '',
      groupKey: doc.groupKey ?? '',
      status: doc.status ?? '',
      dueAt: doc.dueAt ?? '',
      archivedAt: doc.archivedAt ?? '',
      data: doc,
    };
    let id: string | null = null;
    try {
      id = (await pb.collection(BRIEFING_ITEMS).getFirstListItem(pb.filter('projectKey={:k} && uid={:u}', { k: cfg.projectId, u: doc.uid }))).id;
    } catch {
      id = null;
    }
    if (id) await pb.collection(BRIEFING_ITEMS).update(id, body);
    else await pb.collection(BRIEFING_ITEMS).create(body);
    return;
  }
  await fsWrite(cfg, [{ op: 'set', path: `${projectPath(cfg, FS_BRIEFING_ITEMS)}/${doc.uid}`, data: plainData(doc) }]);
}

/**
 * A person's change to a briefing item (the archive, a pushed due time): `patch` = only the fields it
 * changed, with their times (lib/briefingActions.ts itemPatch). On the master device it is applied
 * onto the stored row field by field (applyOnMaster), on another device it is a `person.write` patch to
 * the master (queued while it is away), which applies it the same way: a Briefing run's text and
 * evidence keep their own times. An empty patch changes nothing and is not sent. The item must exist.
 */
export async function putBriefingItem(uid: string, patch: Record<string, unknown>): Promise<WriteResult> {
  const cfg = serverConfig();
  const t = personTarget(cfg);
  holdWhileTakingOver(cfg, t);
  if (emptyPatch(patch)) return DONE;
  const doc = plainData(patch);
  if (t.remote) {
    const r = await personWrite(cfg.dataDir, t.self, t.master, { coll: 'briefingItems', op: 'patch', id: uid, doc });
    return { queued: r.queued, ...droppedOf(r) };
  }
  return applyOnMaster('briefingItems', uid, { op: 'patch', doc }, cfg);
}

/** The reason the master gave when it did not apply a write (`older`), or `hidden` when it stored a patch on a row not visible after it; nothing else. */
function droppedOf(r: CallOutcome): { dropped?: DropReason; hidden?: true } {
  const reason = droppedFor(r.result);
  if (reason === 'older') return { dropped: reason };
  const res = r.result as { applied?: unknown; hidden?: unknown } | null | undefined;
  return res && typeof res === 'object' && res.applied === true && res.hidden === true ? { hidden: true } : {};
}

// ── master_events: the board's own requests to the master (Activity Log) ────
// Same record shape as src/lib/db/providers/pocketbase.ts (uid, projectKey,
// mirrored `at`, data) / Firestore <part>/masterEvents/<uid>.
const MASTER_EVENTS = 'master_events';
const FS_MASTER_EVENTS = 'masterEvents';

/** Record one master event. Firestore refuses undefined fields, so unset optional ones are dropped. */
export async function addMasterEvent(doc: MasterEventDoc): Promise<void> {
  const cfg = serverConfig();
  // Stamped with this device (the Activity Log's Device column).
  const clean = plain({ ...doc, deviceId: doc.deviceId ?? deviceId(cfg.dataDir) });
  if (cfg.dbProvider === 'pocketbase') {
    await pbClient(cfg)
      .collection(MASTER_EVENTS)
      .create({ uid: clean.uid, projectKey: cfg.projectId, at: clean.at, data: clean });
    return;
  }
  await fsWrite(cfg, [
    { op: 'set', path: `${projectPath(cfg, FS_MASTER_EVENTS)}/${clean.uid}`, data: plainData(clean) },
  ]);
}

// ── public API ────────────────────────────────────────────────────────────────
/** One reminder row as this (the master) device's store holds it, a tombstone too; null for none. */
async function rawReminder(cfg: ServerConfig, uid: string): Promise<ReminderDoc | null> {
  if (cfg.dbProvider === 'pocketbase') return pbGet(cfg, uid);
  const col = await fsCol(cfg);
  return fsRead(
    async () => {
      const snap = await col.doc(uid).get();
      return snap.exists ? (snap.data() as ReminderDoc) : null;
    },
    () => cachedReminders(cfg).find((r) => r.uid === uid) ?? null,
  );
}

/** Write one whole reminder row to this device's store. */
async function writeReminder(cfg: ServerConfig, doc: ReminderDoc): Promise<void> {
  if (cfg.dbProvider === 'pocketbase') {
    await pbUpsert(cfg, doc);
    return;
  }
  // Whole-doc set, as PocketBase replaces `data`: a merge would keep a cleared `dueAt`.
  await fsWrite(cfg, [{ op: 'set', path: `${projectPath(cfg, REMINDERS)}/${doc.uid}`, data: plainData(doc) }]);
}

/**
 * Create a reminder (or note, or pause flag): every field at its `updatedAt` (a create), unless it
 * carries its field times already. On the master device it is applied as the door applies a set
 * (applyOnMaster); elsewhere it is a `person.write` set to the master (queued while it is away).
 */
export async function upsertReminder(doc: ReminderDoc): Promise<WriteResult> {
  const cfg = serverConfig();
  const t = personTarget(cfg);
  holdWhileTakingOver(cfg, t);
  const stamped = doc.fieldAt ? doc : stampAll(doc, doc.updatedAt ?? stamp());
  if (t.remote) {
    const r = await personWrite(cfg.dataDir, t.self, t.master, { coll: 'reminders', op: 'set', id: doc.uid, doc: plainData(stamped) });
    return { queued: r.queued, ...droppedOf(r) };
  }
  return applyOnMaster('reminders', doc.uid, { op: 'set', doc: plainData(stamped) }, cfg);
}

/**
 * Change some fields of a reminder or note: only those fields, each at now, as a patch
 * (docs/ks-flow-links-spec.md section 35). On the master device the patch is applied field by field
 * (applyOnMaster; a `null` `dueAt` removes the field); elsewhere it is a `person.write` patch to the master
 * (queued while it is away), which applies it the same way, so a change of one field here and of
 * another on a second Mac both land. No field: nothing is sent and no time moves. `dropped` says why
 * the master did not apply it.
 */
export async function patchReminder(uid: string, fields: Record<string, unknown>): Promise<WriteResult> {
  const cfg = serverConfig();
  const t = personTarget(cfg);
  holdWhileTakingOver(cfg, t);
  if (emptyPatch(fields)) return DONE;
  // This process's stamping clock: two edits in one millisecond keep their order (section 37, item 6).
  const at = stamp();
  const times: Record<string, string> = {};
  for (const k of Object.keys(fields)) if (fields[k] !== undefined) times[k] = at;
  const patch = plainData({ ...fields, fieldAt: times, updatedAt: at });
  if (t.remote) {
    const r = await personWrite(cfg.dataDir, t.self, t.master, { coll: 'reminders', op: 'patch', id: uid, doc: patch });
    return { queued: r.queued, ...droppedOf(r) };
  }
  return applyOnMaster('reminders', uid, { op: 'patch', doc: patch }, cfg);
}

/**
 * Delete a reminder (a note, a reminder, a pause row): the field `deletedAt` at now, never a removal
 * (lib/personRows.ts; docs/ks-flow-links-spec.md sections 33 and 37). On the master device it is
 * applied as the door applies a delete (the row hidden unless a set is later; a row the store does
 * not hold gets this device's project, L3); elsewhere a delete call to the master carries the time.
 */
export async function deleteReminder(uid: string): Promise<WriteResult> {
  const cfg = serverConfig();
  const t = personTarget(cfg);
  holdWhileTakingOver(cfg, t);
  const at = stamp();
  if (t.remote) {
    const r = await personWrite(cfg.dataDir, t.self, t.master, { coll: 'reminders', op: 'delete', id: uid, updatedAt: at });
    return { queued: r.queued, ...droppedOf(r) };
  }
  return applyOnMaster('reminders', uid, { op: 'delete', updatedAt: at }, cfg);
}

/** The live stream's last copy of the reminders with the queued writes laid over it (Firestore offline). */
function cachedReminders(cfg: ServerConfig): ReminderDoc[] {
  const cached = (readScopeCache(cfg.dataDir, 'board')?.snaps.reminders ?? []) as ReminderDoc[];
  return overlay(cached, outboxEntries(cfg.dataDir), projectPath(cfg, REMINDERS), (d) => d.uid);
}

/** Every reminder row of this (the master) device's Firestore part, tombstones included. */
async function allReminders(cfg: ServerConfig): Promise<ReminderDoc[]> {
  const col = await fsCol(cfg);
  return fsRead(
    async () => (await col.get()).docs.map((d) => d.data() as ReminderDoc),
    () => cachedReminders(cfg),
  );
}

/** All reminder docs but the deleted ones (the Notes page filters to kind:'note'): this store on the master device, else the master's last copy from the link. */
export async function listReminders(): Promise<ReminderDoc[]> {
  const cfg = serverConfig();
  const t = personTarget(cfg);
  if (t.remote) return liveRows(mirroredPersonDocs<ReminderDoc & Record<string, unknown>>(cfg.dataDir, t.master, 'reminders'));
  if (cfg.dbProvider === 'pocketbase') return liveRows(await pbList(cfg));
  return liveRows(await allReminders(cfg));
}

// ── slack_names cache (workspace-global id→name: users U…, channels C…) ───────
async function fsSlackCol(cfg: ServerConfig) {
  return fsProjectCol(cfg, SLACK_NAMES);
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
    entries.map(([uid, name]) => ({ op: 'set' as const, path: `${projectPath(cfg, SLACK_NAMES)}/${uid}`, data: { uid, name } })),
  );
}

// ── devices: this device's own record ────────────────────────────────────────
// Same paths as src/lib/db/devicestore.ts (Firestore `<part>/devices/<id>`) and the
// PocketBase `devices` rows keyed by `key` with the doc in `data`
// (pb_migrations/1700000007_devices.js). The board writes only this device's
// own record (its name and label); another device's is changed by a call to
// it (lib/devicesdb.ts).
const FS_DEVICES = 'devices';
const PB_DEVICES = 'devices';

/** The board-settings.json blocks every device shares (src/lib/device-backfill.ts SHARED_BLOCKS). */
export const SHARED_SETTINGS_BLOCKS = ['briefing', 'notes', 'reminders', 'gcsArchive', 'transcriptBackup'] as const;

async function pbRow(cfg: ServerConfig, col: string, key: string): Promise<{ id: string; data: Record<string, unknown> } | null> {
  const pb = pbClient(cfg);
  try {
    const r = await pb.collection(col).getFirstListItem(pb.filter('key={:k}', { k: key }));
    return { id: r.id, data: (r.data ?? {}) as Record<string, unknown> };
  } catch (e) {
    if ((e as { status?: number }).status === 404) return null;
    throw e;
  }
}

/** This device's own record (null when its daemon has not written one yet); offline, the board's last snapshot. */
export async function getOwnDeviceDoc(cfg: ServerConfig = serverConfig()): Promise<DeviceDoc | null> {
  const self = deviceId(cfg.dataDir);
  if (cfg.dbProvider === 'pocketbase') {
    const r = await pbRow(cfg, PB_DEVICES, self).catch(() => null);
    return r ? ({ ...(r.data as unknown as DeviceDoc), deviceId: self }) : null;
  }
  const fs = await adminFirestore(cfg);
  return fsRead<DeviceDoc | null>(
    async () => {
      const snap = await fs.doc(projectPath(cfg, `${FS_DEVICES}/${self}`)).get();
      return snap.exists ? ({ ...(snap.data() as DeviceDoc), deviceId: self }) : null;
    },
    () => {
      const cached = readScopeCache(cfg.dataDir, 'board')?.snaps.devices;
      const d = (Array.isArray(cached) ? (cached as DeviceDoc[]) : []).find((x) => x?.deviceId === self);
      return d ?? null;
    },
  );
}

/** Merge into this device's own record (its name, its label). Firestore: queued in the outbox when offline. */
export async function mergeOwnDeviceDoc(patch: Record<string, unknown>, cfg: ServerConfig = serverConfig()): Promise<void> {
  const self = deviceId(cfg.dataDir);
  if (cfg.dbProvider === 'pocketbase') {
    const cur = await pbRow(cfg, PB_DEVICES, self);
    if (!cur) throw new Error('This device has no record yet: start its ks-flow daemon first.');
    await pbClient(cfg).collection(PB_DEVICES).update(cur.id, { data: { ...cur.data, ...plainData(patch) } });
    return;
  }
  await fsWrite(cfg, [{ op: 'merge', path: projectPath(cfg, `${FS_DEVICES}/${self}`), data: plainData(patch) }]);
}
