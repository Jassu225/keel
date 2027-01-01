// lib/serverdb.ts — SERVER-side store writes (Next.js API routes only):
// reminders, briefing items, master events, the Slack names cache, and the
// device side: meta/settings (the shared settings), devices/{id}, masterRequests.
//
// The board's server is the writer for the `reminders` collection (the daemon
// reads + writes back). The store is Firestore, through firebase-admin: in the
// cloud (a service account) or this Mac's own, which the daemon runs
// (lib/storeMode.ts; mirrors src/lib/db/providers/firestore.ts).
import { readFileSync } from 'node:fs';
import { isNetworkError, outboxEntries, overlay, withTimeout, writeOrQueue, type StoreOp } from './outbox';
import { readOnlyReason, readOnlyResponse, settingsUnread } from './readonly';
import type { NextResponse } from 'next/server';
import { readScopeCache } from './storeCache';
import { refsInCard } from './desk';
import { deviceId } from './device';
import { storeOf, type StoreMode } from './storeMode';
import type { BriefingItemDoc, DeviceCommandDoc, DeviceDoc, MasterEventDoc, MasterRequestDoc, ProjectDoc, ReminderDoc, SettingsDoc } from './types';
import { loadDataEnv } from '@/lib/envfile';
import { boardDataDir } from '@/lib/tryMode';
import { readStamps } from './serverTime';
import { newestVersions, type ProfileVersion } from './profileModel';
import { boardFiles } from './keel-home.mjs';

const REMINDERS = 'reminders';
const SLACK_NAMES = 'slack_names';

export interface ServerConfig {
  dataDir: string;
  storeMode: StoreMode;
  storePort: number;
  gcpProjectId: string;
  clientEmail?: string;
  privateKey?: string;
  credentials?: string;
}

export function serverConfig(): ServerConfig {
  const dataDir = boardDataDir();
  loadDataEnv(boardFiles(dataDir).env);
  return {
    dataDir,
    ...storeOf(),
    clientEmail:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_client_email || process.env.FIREBASE_CLIENT_EMAIL,
    privateKey:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_private_key || process.env.FIREBASE_PRIVATE_KEY,
    credentials:
      process.env.CLAUDE_PLUGIN_OPTION_firestore_credentials || process.env.FIRESTORE_CREDENTIALS,
  };
}

/**
 * The 409 for a route whose store writes ALL go through writeOrQueue (the
 * outbox), else null (go on). While this device's daemon has not
 * read meta/settings yet (`settings-unread`), it is null: the writes wait in
 * the outbox and are sent once the daemon has read it (review round 26 M6).
 * Behind on the data format or waiting for the project move, it is readOnlyResponse()'s 409.
 */
export function queuedWriteRefusal(cfg: Pick<ServerConfig, 'dataDir'> = serverConfig()): NextResponse | null {
  if (settingsUnread(cfg.dataDir)) return null;
  return readOnlyResponse(cfg.dataDir);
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
    if (cfg.storeMode === 'local') {
      // The daemon makes the id at its first start; until then the store counts as not reachable (code 14), and nothing is kept.
      if (!cfg.gcpProjectId) throw Object.assign(new Error("this Mac's store has not been started yet: keel board start"), { code: 14 });
      app = initializeApp({ projectId: cfg.gcpProjectId }, APP);
      // firebase-admin takes a local address from the environment only, and only while the client is made:
      // what the board starts must not get it. No Google credentials are looked for.
      process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${cfg.storePort}`;
      process.env.METADATA_SERVER_DETECTION = 'none';
      try {
        return getFirestore(app);
      } finally {
        delete process.env.FIRESTORE_EMULATOR_HOST;
      }
    } else {
      delete process.env.FIRESTORE_EMULATOR_HOST; // one set by hand is not this store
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
// The doc itself, under briefingItems/<uid>.
const FS_BRIEFING_ITEMS = 'briefingItems';

/** The briefing items with these uids (Briefing is about the person, not a project) (missing ones are
 * left out). One batched read. */
export async function getBriefingItems(uids: string[]): Promise<BriefingItemDoc[]> {
  const cfg = serverConfig();
  const unique = [...new Set(uids)];
  if (unique.length === 0) return [];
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
 * only items the board makes; the master's come through the CLI). Same doc
 * as the daemon's write (src/lib/db/providers/firestore.ts upsertBriefingItem).
 * The project is `projectId` in the doc's data. The caller checked the uid is free.
 */
export async function createBriefingItem(doc: BriefingItemDoc): Promise<void> {
  const cfg = serverConfig();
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
// The doc itself, under masterEvents/<uid>.
const FS_MASTER_EVENTS = 'masterEvents';

/** Record one master event. Firestore refuses undefined fields, so unset optional ones are dropped. */
export async function addMasterEvent(doc: MasterEventDoc): Promise<void> {
  const cfg = serverConfig();
  // Stamped with this device (the Activity Log's Device column).
  const clean = plain({ ...doc, deviceId: doc.deviceId ?? deviceId(cfg.dataDir) });
  await fsWrite(cfg, [
    { op: 'set', path: `${projectPath(cfg, FS_MASTER_EVENTS)}/${clean.uid}`, data: plainData(clean) },
  ]);
}

// ── public API ────────────────────────────────────────────────────────────────
export async function upsertReminder(doc: ReminderDoc): Promise<void> {
  const cfg = serverConfig();
  // Whole-doc set: a merge would keep a cleared `dueAt`.
  await fsWrite(cfg, [{ op: 'set', path: `${projectPath(cfg, REMINDERS)}/${doc.uid}`, data: plainData(doc) }]);
}

export async function deleteReminder(uid: string): Promise<void> {
  const cfg = serverConfig();
  await fsWrite(cfg, [{ op: 'delete', path: `${projectPath(cfg, REMINDERS)}/${uid}` }]);
}

/** Every reminder doc (the Notes page keeps kind:'note'; a note's projectId says whose, none = the master project's). */
export async function listReminders(): Promise<ReminderDoc[]> {
  const cfg = serverConfig();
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
  await fsWrite(
    cfg,
    entries.map(([uid, name]) => ({ op: 'set' as const, path: `${SLACK_NAMES}/${uid}`, data: { uid, name } })),
  );
}

// ── devices: meta/settings, devices/{id}, masterRequests ─────────────────────
// Same paths as src/lib/db/devicestore.ts.
export const SETTINGS_PATH = 'meta/settings';
const FS_DEVICES = 'devices';
const FS_MASTER_REQUESTS = 'masterRequests';

/** The board-settings.json blocks every device shares (src/lib/device-backfill.ts SHARED_BLOCKS). */
export const SHARED_SETTINGS_BLOCKS = ['briefing', 'notes', 'reminders', 'gcsArchive', 'transcriptBackup'] as const;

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
  await fsWrite(cfg, [{ op: 'merge', path: SETTINGS_PATH, data: plainData(patch) }]);
}

/** One device's doc (null when unknown); offline, from the board's last snapshot. */
export async function getDeviceDoc(deviceId: string): Promise<DeviceDoc | null> {
  const cfg = serverConfig();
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
  await fsWrite(cfg, [{ op: 'set', path: `${FS_MASTER_REQUESTS}/${doc.uid}`, data: plainData(doc) }]);
}

/** The part of a card the AUTO switch needs: where its live state.yaml is, and which device owns it. */
export interface CardRef {
  stateYamlPath: string | null;
  deviceId: string | null;
}

/**
 * A card by project and unit (`workUnits/<projectId>~<unit>`):
 * null when there is none; offline, from the board's last snapshot.
 */
export async function getCardRef(projectId: string, unit: string): Promise<CardRef | null> {
  const cfg = serverConfig();
  const uid = `${projectId}~${unit}`;
  const ref = (d: Record<string, unknown> | null | undefined): CardRef | null =>
    d ? { stateYamlPath: typeof d.stateYamlPath === 'string' && d.stateYamlPath ? d.stateYamlPath : null, deviceId: typeof d.deviceId === 'string' && d.deviceId ? d.deviceId : null } : null;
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
  await fsWrite(cfg, [{ op: 'set', path: `deviceCommands/${doc.uid}`, data: plainData(doc) }]);
}

// ── projects/{id}: the shared row of a project (name, colour) ────────────────
const FS_PROJECTS = 'projects';

/** A project's row, null when there is none; offline, from the board's last snapshot. */
export async function getProjectDoc(id: string): Promise<ProjectDoc | null> {
  const cfg = serverConfig();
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
 * done now (offline, held, writes queued, no row): the master device's
 * deskRefs job gives them then.
 */
export async function claimDeskRefs(uid: string, projectId: string, prefix: string): Promise<{ ref: string; groupRef: string } | null> {
  const cfg = serverConfig();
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
  await fsWrite(cfg, [{ op: 'merge', path: `${FS_PROJECTS}/${id}`, data: plainData(patch) }]);
}

// ── profileVersions: the earlier profiles of a project (docs/project-layers-contract.md, section 6) ──
// The flat collection `profileVersions`, doc id `<projectId>-<ms>`. Read only: the daemon is the one that keeps them.
const FS_PROFILE_VERSIONS = 'profileVersions';

/** A project's saved profile versions, newest first, at most `limit` (the daemon keeps ten). Throws when the store can't be read. */
export async function listProfileVersions(projectId: string, limit = 10): Promise<ProfileVersion[]> {
  const cfg = serverConfig();
  const fs = await adminFirestore(cfg);
  // One equality filter only (no composite index); at most ten rows are kept per project, sorted here.
  const snap = await withTimeout(fs.collection(FS_PROFILE_VERSIONS).where('projectId', '==', projectId).get());
  const rows = snap.docs.map((d) => ({ ...readStamps(d.data() as Record<string, unknown>), uid: d.id }));
  return newestVersions(rows, limit);
}

/** One saved version of a project's profile; null when there is none by that uid for that project. */
export async function getProfileVersion(projectId: string, uid: string): Promise<ProfileVersion | null> {
  return (await listProfileVersions(projectId, 100)).find((v) => v.uid === uid) ?? null;
}
