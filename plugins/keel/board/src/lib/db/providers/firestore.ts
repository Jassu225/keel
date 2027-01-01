// lib/db/providers/firestore.ts — the v1 provider and the ONLY Firestore-aware
// module on the daemon side. Writer = firebase-admin. Source = firebase-admin
// onSnapshot. The browser board never talks to Firestore: its server streams
// the same collections to it (web/app/api/store/live).
//
// Collection tree: flat, at the top of the database, with no per-project
// level: the rows about a project carry `projectId` (and a card's id holds it),
// so the `projectId` arguments are kept for the shared interface and ignored here.
//   meta/project            ← RETIRED by the device backfill (legacy daemons still write it)
//   meta/settings           ← shared settings + masterDeviceId (lib/db/devicestore.ts)
//   devices/{deviceId}      ← one per device (merge writes only)
//   masterRequests/{uid}    ← asks for the master device's daemon
//   masterHandoffs/{id}     ← the newest ten master handoff files per project (id = <projectId>__<file>; lib/master-handoffs.ts)
//   workUnits/{uid}         ← the cards (uid = <projectId>~<unit>; carries projectId)
//   sessions/{sessionId}    ← JSONL-derived activity
//   reminders/{uid}
//   backupUnits/{uid}       ← what the GCS backup holds per unit
//   backupRuns/{uid}        ← one per backup sweep
//   briefingItems/{uid}     ← what the master found in Slack for the person
//   briefingRuns/{uid}      ← one per master pass over Slack
//   dailyLogs/{date}        ← log-in / log-off per local day
//   masterEvents/{uid}      ← master starts/restarts and requests sent to it
//   slack_names/{uid}       ← written by the board server (web/lib/serverdb.ts)
// The same database also holds other apps' collections (ks-works'
// `slack_user_tokens`): never list or delete at the database root.
import {
  applicationDefault,
  cert,
  getApps,
  initializeApp,
  type App,
  type Credential,
} from 'firebase-admin/app';
import {
  FieldPath,
  FieldValue,
  getFirestore,
  type Firestore,
  type CollectionReference,
  type DocumentReference,
  type Query,
  type QueryDocumentSnapshot,
  type Transaction,
  type WriteBatch,
} from 'firebase-admin/firestore';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, type Config } from '../../config.js';
import { localProject } from '../../localstore.js';
import { Outbox, type DocStore, type StoreOp } from '../outbox.js';
import { docDeviceStore, nextNumber, PROJECTS } from '../devicestore.js';
import { storeWriteBlock, storeWriteWaits } from '../../versioning.js';
import { applyMerge } from '../merge.js';
import { planOp } from '../write-plan.js';
import { readStamps, withServerTime } from '../server-time.js';
import { cardRef, refsInCard } from '../../briefing/refs.js';
import type {
  DeskCardClaim,
  BackupRunDoc,
  BackupStore,
  BackupUnitDoc,
  BriefingItemDoc,
  BriefingItemFilter,
  BriefingRunDoc,
  BriefingStore,
  DailyLogDoc,
  DbProvider,
  DeviceStore,
  DocDb,
  MasterEventDoc,
  LegacyProjectDoc,
  ReminderDoc,
  SessionDoc,
  SessionSource,
  SessionWriter,
  Unsubscribe,
  WorkUnitDoc,
} from '../types.js';

const MAX_BATCH = 500;
/** One firebase-admin app per store, so the move from a local store to the cloud one (store-switch.ts) can hold both. */
const appName = (cfg: Config): string => (cfg.storeMode === 'local' ? 'keel-board-local' : 'keel-board');

function getApp(cfg: Config): App {
  const name = appName(cfg);
  const existing = getApps().find((a) => a.name === name);
  if (existing) return existing;
  if (cfg.storeMode === 'local') return initializeApp({ projectId: localProject(join(dataDir(), 'store')) }, name);

  // cloud
  if (!cfg.gcpProjectId) {
    throw new Error('the cloud store needs a project id (keel setup store firestore)');
  }
  return initializeApp(
    { credential: resolveCredential(cfg), projectId: cfg.gcpProjectId },
    name,
  );
}

/**
 * Cloud credential resolution, env-first (no service-account file required):
 *   1. client-email + private-key env  (userConfig → CLAUDE_PLUGIN_OPTION_*,
 *      or raw FIREBASE_* for manual/foreground runs)
 *   2. firestore_credentials JSON file (optional fallback)
 *   3. Application Default Credentials  (honors GOOGLE_APPLICATION_CREDENTIALS)
 */
function resolveCredential(cfg: Config): Credential {
  if (cfg.firestoreClientEmail && cfg.firestorePrivateKey) {
    return cert({
      projectId: cfg.gcpProjectId,
      clientEmail: cfg.firestoreClientEmail,
      // env vars carry the key with literal "\n" escapes — restore real newlines
      privateKey: cfg.firestorePrivateKey.replace(/\\n/g, '\n'),
    });
  }
  if (cfg.firestoreCredentials) {
    return cert(JSON.parse(readFileSync(cfg.firestoreCredentials, 'utf8')));
  }
  return applicationDefault();
}

/**
 * The client of this config's store. firebase-admin takes a local address from
 * the environment, once, when the client is made; it is set only for that
 * moment, so a cloud client made in the same process never goes to it.
 */
function db(cfg: Config): Firestore {
  const fs = clients.get(appName(cfg));
  if (fs) return fs;
  const before = { host: process.env.FIRESTORE_EMULATOR_HOST, meta: process.env.METADATA_SERVER_DETECTION };
  try {
    if (cfg.storeMode === 'local') {
      process.env.FIRESTORE_EMULATOR_HOST = `127.0.0.1:${cfg.storePort}`;
      process.env.METADATA_SERVER_DETECTION = 'none'; // no Google credentials are looked for
    } else delete process.env.FIRESTORE_EMULATOR_HOST;
    const made = getFirestore(getApp(cfg));
    clients.set(appName(cfg), made);
    return made;
  } finally {
    if (before.host === undefined) delete process.env.FIRESTORE_EMULATOR_HOST;
    else process.env.FIRESTORE_EMULATOR_HOST = before.host;
    if (cfg.storeMode !== 'local' && before.meta === undefined) delete process.env.METADATA_SERVER_DETECTION;
  }
}
const clients = new Map<string, Firestore>();

function projectRef(fs: Firestore, _projectId: string) {
  return fs.collection('meta').doc('project');
}
function sessionsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('sessions');
}
function workUnitsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('workUnits');
}
function remindersCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('reminders');
}
function backupUnitsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('backupUnits');
}
function backupRunsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('backupRuns');
}

function briefingItemsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('briefingItems');
}
function briefingRunsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('briefingRuns');
}
function dailyLogsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('dailyLogs');
}
function masterEventsCol(fs: Firestore, _projectId: string): CollectionReference {
  return fs.collection('masterEvents');
}

/** A whole-doc set, without undefined fields. */
function setOp(ref: DocumentReference, doc: object): StoreOp {
  return { op: 'set', path: ref.path, data: plain(doc) as Record<string, unknown> };
}

/** A top-level field holding SERVER_TIME is stamped by Firestore when the write lands (lib/db/server-time.ts). */
const stampedData = (d: Record<string, unknown> | undefined) => withServerTime(d, () => FieldValue.serverTimestamp());

/** One op as writes on a batch or a transaction (lib/db/write-plan.ts). */
function writeOp(fs: Firestore, target: WriteBatch | Transaction, o: StoreOp): void {
  // A batch and a transaction take the same set/delete calls.
  const b = target as unknown as { set(ref: DocumentReference, data: unknown, options?: unknown): unknown; delete(ref: DocumentReference): unknown };
  const ref = fs.doc(o.path);
  for (const w of planOp(o, stampedData(o.data) ?? {}, () => FieldValue.delete())) {
    if (w.kind === 'delete') b.delete(ref);
    else if (w.mergeFields) b.set(ref, w.data, { mergeFields: w.mergeFields.map((p) => new FieldPath(...p)) });
    else if (w.merge) b.set(ref, w.data, { merge: true });
    else b.set(ref, w.data);
  }
}

/** The outbox's way into Firestore: one op directly, several in one batch. A
 * merge is `set(…, {merge: true})` (deep); its `replace` fields go in a second
 * write of the same batch, `mergeFields` naming each, so each is written whole
 * (FieldValue.delete() for one missing from `data`). */
export function firestoreStore(fs: Firestore): DocStore {
  const stamped = stampedData;
  const one = (b: WriteBatch, o: StoreOp): void => writeOp(fs, b, o);
  return {
    async apply(ops) {
      if (ops.length === 1 && !(ops[0].op === 'merge' && ops[0].replace?.length)) {
        const o = ops[0];
        const ref = fs.doc(o.path);
        if (o.op === 'delete') await ref.delete();
        else if (o.op === 'merge') await ref.set(stamped(o.data) ?? {}, { merge: true });
        else await ref.set(stamped(o.data) ?? {});
        return;
      }
      const b = fs.batch();
      for (const o of ops) one(b, o);
      await b.commit();
    },
  };
}

/** Direct writes to this config's Firestore, bypassing the outbox (one-off
 * tools such as the store switch, which want errors to surface). */
export function directFirestoreStore(cfg: Config): DocStore {
  return firestoreStore(db(cfg));
}

/** Reads give up after this long. Offline (or right after the Mac wakes), a
 * firebase-admin read otherwise retries until its own deadline, seen at 15 min,
 * holding up the reminder and briefing jobs that wait on it. A timed-out read
 * throws like any failed read; the caller's next tick tries again. */
export const READ_TIMEOUT_MS = 15_000;

function timed<T>(p: Promise<T>): Promise<T> {
  let t: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, rej) => {
    t = setTimeout(() => rej(new Error(`firestore read timed out after ${READ_TIMEOUT_MS / 1000}s`)), READ_TIMEOUT_MS);
    t.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(t));
}

/** A listener that fails (permissions, network) stops for good; say so. */
function snapshotError(coll: string): (e: Error) => void {
  return (e) => console.error(`[keel-board] firestore ${coll} listener stopped: ${e.message}`);
}

/** Log a stopped listener, then hand the error on (lib/live-mirror.ts re-attaches it). */
function listenerError(coll: string, onError?: (e: Error) => void): (e: Error) => void {
  const log = snapshotError(coll);
  return (e) => {
    log(e);
    onError?.(e);
  };
}

/** Firestore refuses `undefined` fields (optional ones left out); a JSON round-trip drops them. */
function plain<T>(doc: T): T {
  return JSON.parse(JSON.stringify(doc)) as T;
}

/**
 * The backup CLI's store. Whole-doc `set`, not a merge: a unit's `sessions` map
 * loses entries the bucket no longer holds, and a merge would keep them.
 */
class FirestoreBackups implements BackupStore {
  private fs: Firestore;
  constructor(
    cfg: Config,
    private ob: Outbox,
  ) {
    this.fs = db(cfg);
  }

  async getBackupUnits(projectId: string): Promise<BackupUnitDoc[]> {
    const snap = await timed(backupUnitsCol(this.fs, projectId).get());
    return snap.docs.map((d) => d.data() as BackupUnitDoc);
  }

  async upsertBackupUnit(projectId: string, doc: BackupUnitDoc): Promise<void> {
    await this.ob.write([setOp(backupUnitsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }

  async getBackupRuns(projectId: string): Promise<BackupRunDoc[]> {
    const snap = await timed(backupRunsCol(this.fs, projectId).orderBy('startedAt', 'desc').get());
    return snap.docs.map((d) => d.data() as BackupRunDoc);
  }

  async upsertBackupRun(projectId: string, doc: BackupRunDoc): Promise<void> {
    await this.ob.write([setOp(backupRunsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }
}

/** The briefing store. Whole-doc `set`, like backups: a doc is always written
 * as read-modify-write of the full record. */
class FirestoreBriefing implements BriefingStore {
  private fs: Firestore;
  constructor(
    cfg: Config,
    private ob: Outbox,
  ) {
    this.fs = db(cfg);
  }

  async getBriefingItems(projectId: string, filter: BriefingItemFilter = {}): Promise<BriefingItemDoc[]> {
    let q: Query = briefingItemsCol(this.fs, projectId);
    if (filter.status) q = q.where('status', '==', filter.status);
    if (filter.groupKey) q = q.where('groupKey', '==', filter.groupKey);
    const snap = await timed(q.get());
    return snap.docs
      .map((d) => d.data() as BriefingItemDoc)
      .sort((a, b) => a.dueAt.localeCompare(b.dueAt));
  }

  async getBriefingItem(projectId: string, uid: string): Promise<BriefingItemDoc | null> {
    const snap = await timed(briefingItemsCol(this.fs, projectId).doc(uid).get());
    return snap.exists ? (snap.data() as BriefingItemDoc) : null;
  }

  async upsertBriefingItem(projectId: string, doc: BriefingItemDoc): Promise<void> {
    await this.ob.write([setOp(briefingItemsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }

  async claimBriefingItemRefs(projectId: string, uid: string, refs: { ref: string; groupRef: string }): Promise<boolean> {
    // A transaction, never queued: it runs only online (after the outbox flushed, or at start).
    const doc = briefingItemsCol(this.fs, projectId).doc(uid);
    return timed(
      this.fs.runTransaction(async (tx) => {
        const snap = await tx.get(doc);
        if (!snap.exists || (snap.data() as BriefingItemDoc).ref) return false;
        tx.update(doc, { ref: refs.ref, groupRef: refs.groupRef });
        return true;
      }),
    );
  }

  async claimDeskRefs(projectId: string, uid: string, card: DeskCardClaim): Promise<{ ref: string; groupRef: string } | null> {
    const items = briefingItemsCol(this.fs, projectId);
    const doc = items.doc(uid);
    const row = this.fs.collection(PROJECTS).doc(card.counterProject);
    return timed(
      this.fs.runTransaction(async (tx) => {
        const snap = await tx.get(doc);
        const item = snap.data() as BriefingItemDoc | undefined;
        if (!item || item.ref) return null;
        const [group, proj] = await Promise.all([tx.get(items.where('groupKey', '==', item.groupKey)), tx.get(row)]);
        const members = group.docs.map((d) => d.data() as BriefingItemDoc).filter((m) => m.projectId === item.projectId);
        let next: number | null = null;
        const refs = refsInCard(
          members,
          uid,
          () => {
            if (!proj.exists) throw new Error(`no project row ${card.counterProject}`);
            next = nextNumber((proj.data() as { nextDesk?: unknown }).nextDesk, card.atLeast);
            return cardRef(card.prefix, next);
          },
          card.remembered,
        );
        if (next !== null) tx.update(row, { nextDesk: next + 1 });
        tx.update(doc, refs);
        return refs;
      }),
    );
  }

  async getBriefingRuns(projectId: string): Promise<BriefingRunDoc[]> {
    const snap = await timed(briefingRunsCol(this.fs, projectId).orderBy('startedAt', 'desc').get());
    return snap.docs.map((d) => d.data() as BriefingRunDoc);
  }

  async getBriefingRun(projectId: string, uid: string): Promise<BriefingRunDoc | null> {
    const snap = await timed(briefingRunsCol(this.fs, projectId).doc(uid).get());
    return snap.exists ? (snap.data() as BriefingRunDoc) : null;
  }

  async upsertBriefingRun(projectId: string, doc: BriefingRunDoc): Promise<void> {
    await this.ob.write([setOp(briefingRunsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }

  async getDailyLog(projectId: string, date: string): Promise<DailyLogDoc | null> {
    const snap = await timed(dailyLogsCol(this.fs, projectId).doc(date).get());
    return snap.exists ? (snap.data() as DailyLogDoc) : null;
  }

  async getDailyLogs(projectId: string): Promise<DailyLogDoc[]> {
    const snap = await timed(dailyLogsCol(this.fs, projectId).orderBy('date', 'desc').get());
    return snap.docs.map((d) => d.data() as DailyLogDoc);
  }

  async upsertDailyLog(projectId: string, doc: DailyLogDoc): Promise<void> {
    await this.ob.write([setOp(dailyLogsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }

  async getMasterEvents(projectId: string, limit = 200): Promise<MasterEventDoc[]> {
    const snap = await timed(masterEventsCol(this.fs, projectId).orderBy('at', 'desc').limit(limit).get());
    return snap.docs.map((d) => d.data() as MasterEventDoc);
  }

  async upsertMasterEvent(projectId: string, doc: MasterEventDoc): Promise<void> {
    await this.ob.write([setOp(masterEventsCol(this.fs, projectId).doc(doc.uid), doc)]);
  }
}

/**
 * The daemon's writer. Whole-doc `set` like the stores above: a merge
 * would keep fields the new doc no longer has (a cleared `dueAt`, keys dropped
 * from a card's `state`). Only `markArchived` merges, as it writes one field.
 */
class FirestoreWriter implements SessionWriter {
  private fs: Firestore;
  constructor(
    cfg: Config,
    private ob: Outbox,
  ) {
    this.fs = db(cfg);
  }

  async upsertSession(projectId: string, doc: SessionDoc): Promise<void> {
    await this.ob.write([setOp(sessionsCol(this.fs, projectId).doc(doc.sessionId), doc)]);
  }

  async upsertMany(projectId: string, docs: SessionDoc[]): Promise<void> {
    for (let i = 0; i < docs.length; i += MAX_BATCH) {
      await this.ob.write(
        docs.slice(i, i + MAX_BATCH).map((doc) => setOp(sessionsCol(this.fs, projectId).doc(doc.sessionId), doc)),
      );
    }
  }

  async upsertWorkUnit(projectId: string, doc: WorkUnitDoc): Promise<void> {
    // The doc id is the card's uid (`<projectId>~<unit>`, lib/projects.ts cardUid); a doc without one (older code) keeps its bare unit.
    await this.ob.write([setOp(workUnitsCol(this.fs, projectId).doc(doc.uid || doc.unitId), doc)]);
  }

  async upsertProject(doc: LegacyProjectDoc): Promise<void> {
    await this.ob.write([setOp(projectRef(this.fs, doc.projectId), doc)]);
  }

  async markArchived(projectId: string, id: string): Promise<void> {
    await this.ob.write([
      { op: 'merge', path: sessionsCol(this.fs, projectId).doc(id).path, data: { archived: true } },
    ]);
  }

  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const snap = await timed(remindersCol(this.fs, projectId).get());
    return snap.docs.map((d) => d.data() as ReminderDoc);
  }

  async upsertReminder(projectId: string, doc: ReminderDoc): Promise<void> {
    await this.ob.write([setOp(remindersCol(this.fs, projectId).doc(doc.uid), doc)]);
  }

  async deleteReminder(projectId: string, uid: string): Promise<void> {
    await this.ob.write([{ op: 'delete', path: remindersCol(this.fs, projectId).doc(uid).path }]);
  }
}

class FirestoreSource implements SessionSource {
  private fs: Firestore;
  constructor(cfg: Config) {
    this.fs = db(cfg);
  }

  async getProject(projectId: string): Promise<LegacyProjectDoc | null> {
    const snap = await timed(projectRef(this.fs, projectId).get());
    return snap.exists ? (snap.data() as LegacyProjectDoc) : null;
  }

  async getWorkUnits(projectId: string): Promise<WorkUnitDoc[]> {
    const snap = await timed(workUnitsCol(this.fs, projectId).get());
    return snap.docs.map((d) => d.data() as WorkUnitDoc);
  }

  async getSessions(projectId: string): Promise<SessionDoc[]> {
    const snap = await timed(sessionsCol(this.fs, projectId)
      .where('inProject', '==', true)
      .get());
    return snap.docs.map((d) => d.data() as SessionDoc);
  }

  async getReminders(projectId: string): Promise<ReminderDoc[]> {
    const snap = await timed(remindersCol(this.fs, projectId).get());
    return snap.docs.map((d) => d.data() as ReminderDoc);
  }

  subscribeWorkUnits(
    projectId: string,
    onChange: (docs: WorkUnitDoc[]) => void,
  ): Unsubscribe {
    return workUnitsCol(this.fs, projectId).onSnapshot((snap) => {
      onChange(snap.docs.map((d) => d.data() as WorkUnitDoc));
    }, snapshotError('workUnits'));
  }

  subscribeReminders(
    projectId: string,
    onChange: (docs: ReminderDoc[]) => void,
  ): Unsubscribe {
    return remindersCol(this.fs, projectId).onSnapshot((snap) => {
      onChange(snap.docs.map((d) => d.data() as ReminderDoc));
    }, snapshotError('reminders'));
  }

  subscribeSessions(
    projectId: string,
    onChange: (docs: SessionDoc[]) => void,
  ): Unsubscribe {
    return sessionsCol(this.fs, projectId)
      .where('inProject', '==', true)
      .onSnapshot((snap) => {
        onChange(snap.docs.map((d) => d.data() as SessionDoc));
      }, snapshotError('sessions'));
  }
}

/** Firestore by path (lib/db/devicestore.ts, lib/device-backfill.ts). Reads
 * time out like every read here; `create` and the listener go direct; writes
 * go through the outbox. */
export function firestoreDocDb(fs: Firestore, ob: Pick<Outbox, 'write' | 'writeBlock'>): DocDb {
  // The direct writes (create, transact) honour the outbox's write gate too.
  const blocked = (): boolean => !!ob.writeBlock();
  // Every read turns Firestore Timestamps (server-time fields) back into ISO strings.
  const plainDoc = (d: { data(): unknown }): Record<string, unknown> => readStamps(d.data() as Record<string, unknown>);
  const rows = (docs: QueryDocumentSnapshot[]) => docs.map((d) => ({ id: d.id, data: plainDoc(d) }));
  return {
    async get(path) {
      const snap = await timed(fs.doc(path).get());
      return snap.exists ? plainDoc(snap) : null;
    },
    async list(coll, fields, where) {
      let c: Query = fs.collection(coll);
      for (const w of where ?? []) c = c.where(w.field, w.op, w.value);
      const snap = await timed((fields ? c.select(...fields) : c).get());
      return rows(snap.docs);
    },
    async create(path, data) {
      if (blocked()) throw new Error(`not written (${ob.writeBlock()})`);
      try {
        await timed(fs.doc(path).create(data));
        return true;
      } catch (e) {
        if ((e as { code?: unknown }).code === 6) return false; // ALREADY_EXISTS
        throw e;
      }
    },
    async write(ops) {
      await ob.write(ops);
    },
    async transact(path, fn, opts) {
      if (blocked()) return null;
      const ref = fs.doc(path);
      return timed(
        fs.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const cur = snap.exists ? plainDoc(snap) : null;
          // The other docs of the collection, read inside the transaction (all reads before the write).
          const siblings = opts?.siblings
            ? rows((await tx.get(ref.parent)).docs.filter((d) => d.id !== ref.id))
            : [];
          // Other docs read in the transaction (before its one write).
          const read = async (p: string): Promise<Record<string, unknown> | null> => {
            const s = await tx.get(fs.doc(p));
            return s.exists ? plainDoc(s) : null;
          };
          const patch = await fn(cur, siblings, read);
          if (!patch) return null;
          tx.set(ref, patch, { merge: true });
          return applyMerge(cur, { data: patch });
        }),
      );
    },
    async transactOps(path, fn) {
      if (blocked()) return false;
      const ref = fs.doc(path);
      return timed(
        fs.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const ops = await fn(snap.exists ? plainDoc(snap) : null);
          if (!ops || ops.length === 0) return false;
          for (const o of ops) writeOp(fs, tx, o);
          return true;
        }),
      );
    },
    watch(coll, fields, onChange, onError, query) {
      // A live query can't select fields ('select' clauses are not supported
      // for real-time queries): read whole docs, keep only the named fields.
      let q: Query = fs.collection(coll);
      for (const w of query?.where ?? []) q = q.where(w.field, w.op, w.value);
      if (query?.orderBy) q = q.orderBy(query.orderBy, query.desc ? 'desc' : 'asc');
      if (query?.limit) q = q.limit(query.limit);
      const pick = (d: Record<string, unknown>) =>
        fields.length ? Object.fromEntries(fields.filter((f) => f in d).map((f) => [f, d[f]])) : d;
      return q.onSnapshot(
        (snap) => onChange(snap.docs.map((d) => ({ id: d.id, data: pick(plainDoc(d)) }))),
        listenerError(coll, onError),
      );
    },
    watchDoc(path, onChange, onError) {
      return fs
        .doc(path)
        .onSnapshot((snap) => onChange(snap.exists ? plainDoc(snap) : null), listenerError(path, onError));
    },
  };
}

/**
 * Firestore by path with no outbox and no write gate: every write goes straight
 * to Firestore, one batch per call, and a failure throws. For person-run
 * one-offs that must write while this device's daemon is read-only
 * (`keel board migrate-projects`, lib/project-move.ts); never for the daemon.
 */
export function directFirestoreDocDb(cfg: Config): DocDb {
  const fs = db(cfg);
  const store = firestoreStore(fs);
  return firestoreDocDb(fs, { writeBlock: () => null, write: (ops) => store.apply(ops) });
}

export function createFirestoreProvider(cfg: Config): DbProvider {
  let writer: FirestoreWriter | undefined;
  let source: FirestoreSource | undefined;
  let backups: FirestoreBackups | undefined;
  let briefing: FirestoreBriefing | undefined;
  let outbox: Outbox | undefined;
  let docs: DocDb | undefined;
  let devices: DeviceStore | undefined;
  // Offline mode (lib/db/outbox.ts): every write goes through the outbox.
  // The write gate: this device's status file (lib/versioning.ts), so every
  // process of this device drops its writes while it is behind on the data
  // format or waits for the project move, and queues them while its daemon
  // has not read meta/settings yet.
  const ob = (): Outbox =>
    (outbox ??= new Outbox(join(dataDir(), 'outbox'), firestoreStore(db(cfg)), {
      blocked: () => storeWriteBlock(dataDir()),
      // New code before its daemon's first settings read: queued, not dropped (round 26 M6).
      waits: () => storeWriteWaits(dataDir()),
    }));
  const docDb = (): DocDb => (docs ??= firestoreDocDb(db(cfg), ob()));
  return {
    name: 'firestore',
    writer: () => (writer ??= new FirestoreWriter(cfg, ob())),
    source: () => (source ??= new FirestoreSource(cfg)),
    backups: () => (backups ??= new FirestoreBackups(cfg, ob())),
    briefing: () => (briefing ??= new FirestoreBriefing(cfg, ob())),
    devices: () => (devices ??= docDeviceStore(docDb())),
    docDb,
    outbox: () => ob(),
  };
}
