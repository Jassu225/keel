// lib/db/providers/firestore.ts — the v1 provider and the ONLY Firestore-aware
// module on the daemon side. Writer = firebase-admin. Source = firebase-admin
// onSnapshot. The browser board never talks to Firestore: its server streams
// the same collections to it (web/app/api/store/live).
//
// Each device in its own part of the database (docs/ks-flow-links-spec.md
// section 13): every document this provider reads or writes lies under
// `<firestore_root>/<deviceId>/` (default root `ksFlowDevices`, lib/db/rooted.ts),
// and the collections keep their names there:
//   meta/settings           ← this device's settings row (created when missing)
//   meta/port               ← the first copy from the flat layout is done (lib/first-copy.ts)
//   devices/{deviceId}      ← this device's record (merge writes only)
//   workUnits/{unitId}      ← its cards
//   sessions/{sessionId}    ← JSONL-derived activity
//   reminders/{uid}         ← person-level: written only on the master device
//   backupUnits/{uid}       ← what the GCS backup holds per unit
//   backupRuns/{uid}        ← one per backup sweep
//   briefingItems/{uid}     ← person-level
//   briefingRuns/{uid}      ← person-level
//   dailyLogs/{date}        ← person-level
//   masterEvents/{uid}      ← master starts/restarts and requests sent to it
//   deviceCommands/{uid}    ← what this device's daemon was asked to run
//   slack_names/{uid}       ← the Slack name cache (the board's server writes it)
// The stores themselves are lib/db/docstores.ts over firestoreDocDb, put under
// the device's part by rootedDocDb: that is the one place the prefix is added.
//
// `layout: 'flat'` opens the database root instead: the flat layout 0.9 wrote,
// read by the first copy and `ks-flow port-store export`, written only by the
// mark and `ks-flow port-store unmark`.
//
// The same database also holds other apps' collections (ks-works'
// `slack_user_tokens`): never list or delete at the database root. The
// database's security rules (deny-all for every client) are not touched: the
// Admin SDK does not go through them.
import {
  applicationDefault,
  cert,
  getApps,
  initializeApp,
  type App,
  type Credential,
} from 'firebase-admin/app';
import { getFirestore, type Firestore, type Query, type QueryDocumentSnapshot, type WriteBatch } from 'firebase-admin/firestore';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dataDir, type Config } from '../../config.js';
import { deviceId as deviceIdOf } from '../../device.js';
import { fileMasterId, readBoardSettings } from '../../sharedsettings.js';
import { PORT_DOC, copyHold } from '../../copy-gate.js';
import { lastMoveAt, lockPath, moveBlock } from '../../move-lock.js';
import { storeWriteBlock } from '../../versioning.js';
import { docStores } from '../docstores.js';
import { legacyEntryVerdict, Outbox, WRITE_TIMEOUT_MS, type DocStore, type OutboxStore, type StoreOp } from '../outbox.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix, refusePersonWrites, rootedDocDb } from '../rooted.js';
import type { DbProvider, DocDb } from '../types.js';

const APP_NAME = 'ks-flow';

function getApp(cfg: Config): App {
  // One app per project: a store move (lib/store-switch.ts) reads one project while it writes another.
  const projectId = cfg.firestoreMode === 'emulator' ? cfg.gcpProjectId || 'ks-flow-emulator' : cfg.gcpProjectId;
  const first = getApps().find((a) => a.name === APP_NAME);
  const name = !first || first.options.projectId === projectId ? APP_NAME : `${APP_NAME}:${projectId ?? ''}`;
  const existing = getApps().find((a) => a.name === name);
  if (existing) return existing;

  if (cfg.firestoreMode === 'emulator') {
    // firebase-admin honors FIRESTORE_EMULATOR_HOST automatically; just
    // ensure it is set so we never touch a real project by accident.
    if (!process.env.FIRESTORE_EMULATOR_HOST) {
      process.env.FIRESTORE_EMULATOR_HOST = '127.0.0.1:8080';
    }
    return initializeApp(
      { projectId: cfg.gcpProjectId || 'ks-flow-emulator' },
      name,
    );
  }

  // cloud
  if (!cfg.gcpProjectId) {
    throw new Error('firestore_mode=cloud requires a project id (gcp_project_id / FIREBASE_PROJECT_ID)');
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

function db(cfg: Config): Firestore {
  return getFirestore(getApp(cfg));
}

/** The outbox's way into Firestore: one op directly, several in one batch. */
export function firestoreStore(fs: Firestore): DocStore {
  const one = (b: WriteBatch | null, o: StoreOp): Promise<unknown> | void => {
    const ref = fs.doc(o.path);
    const data = o.data ?? {};
    if (b) {
      if (o.op === 'delete') b.delete(ref);
      else if (o.op === 'merge') b.set(ref, data, { merge: true });
      else b.set(ref, data);
      return;
    }
    if (o.op === 'delete') return ref.delete();
    if (o.op === 'merge') return ref.set(data, { merge: true });
    return ref.set(data);
  };
  return {
    async apply(ops) {
      if (ops.length === 1) {
        await one(null, ops[0]);
        return;
      }
      const b = fs.batch();
      for (const o of ops) one(b, o);
      await b.commit();
    },
  };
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
  return (e) => console.error(`[ks-flow] firestore ${coll} listener stopped: ${e.message}`);
}

/** Log a stopped listener, then hand the error on (lib/live-mirror.ts re-attaches it). */
function listenerError(coll: string, onError?: (e: Error) => void): (e: Error) => void {
  const log = snapshotError(coll);
  return (e) => {
    log(e);
    onError?.(e);
  };
}

/** How a docDb writes: the outbox (every process of a running ks-flow), or straight to the store (a store move). */
export type WriteWay = Pick<Outbox, 'write' | 'copyHold' | 'writeBlock'>;

/**
 * A store move's own way to write (lib/store-switch.ts): straight to the store,
 * never through the outbox. A write that fails, or does not answer in
 * WRITE_TIMEOUT_MS, throws, and the move undoes. Held only by the lock of a
 * move this process did not take (lib/move-lock.ts).
 */
export function directWrites(store: DocStore, dataDir: string, timeoutMs = WRITE_TIMEOUT_MS): WriteWay {
  return {
    async write(ops) {
      if (ops.length === 0) return;
      const why = moveBlock(dataDir);
      if (why) throw new Error(`not written (${why})`);
      let t: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<never>((_, reject) => {
        t = setTimeout(() => reject(new Error(`the write did not answer in ${Math.round(timeoutMs / 1000)} seconds`)), timeoutMs);
      });
      try {
        await Promise.race([store.apply(ops), limit]);
      } finally {
        clearTimeout(t);
      }
    },
    async copyHold() {
      return moveBlock(dataDir);
    },
    writeBlock() {
      return null;
    },
  };
}

/** Firestore by path (lib/db/docstores.ts, lib/db/devicestore.ts). Reads
 * time out like every read here; `create` and the listener go direct; writes
 * go through the outbox (or, for a store move, `directWrites`). */
export function firestoreDocDb(fs: Firestore, ob: WriteWay): DocDb {
  // The direct writes (create, transact) honour the outbox's write gates too:
  // behind on the data format returns nothing, the copy gate throws.
  const held = async (): Promise<void> => {
    const why = await ob.copyHold();
    if (why) throw new Error(`not written (${why})`);
  };
  const rows = (docs: QueryDocumentSnapshot[]) =>
    docs.map((d) => ({ id: d.id, data: d.data() as Record<string, unknown> }));
  return {
    async get(path) {
      const snap = await timed(fs.doc(path).get());
      return snap.exists ? (snap.data() as Record<string, unknown>) : null;
    },
    async list(coll, fields, where, order) {
      let q: Query = fs.collection(coll);
      for (const w of where ?? []) q = q.where(w.field, w.op, w.value);
      if (order) q = q.orderBy(order.orderBy, order.desc ? 'desc' : 'asc');
      if (order?.limit) q = q.limit(order.limit);
      const snap = await timed((fields ? q.select(...fields) : q).get());
      return rows(snap.docs);
    },
    async create(path, data) {
      if (ob.writeBlock()) throw new Error(`not written (${ob.writeBlock()})`);
      await held();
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
    async transact(path, fn) {
      if (ob.writeBlock()) return null;
      await held();
      const ref = fs.doc(path);
      return timed(
        fs.runTransaction(async (tx) => {
          const snap = await tx.get(ref);
          const cur = snap.exists ? (snap.data() as Record<string, unknown>) : null;
          const patch = fn(cur);
          if (!patch) return null;
          tx.set(ref, patch, { merge: true });
          return { ...(cur ?? {}), ...patch };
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
        (snap) => onChange(snap.docs.map((d) => ({ id: d.id, data: pick(d.data() as Record<string, unknown>) }))),
        listenerError(coll, onError),
      );
    },
    watchDoc(path, onChange, onError) {
      return fs
        .doc(path)
        .onSnapshot((snap) => onChange(snap.exists ? (snap.data() as Record<string, unknown>) : null), listenerError(path, onError));
    },
  };
}

export interface FirestoreProviderOptions {
  /** This device's id (default: the id the board and the CLIs resolve, lib/device.ts). */
  deviceId?: string;
  /** 'part' (default): this device's part of the database. 'flat': the database root, 0.9's layout. */
  layout?: 'part' | 'flat';
  /** A store move: every write goes straight to the store and throws when it fails (no outbox; `outbox` is absent). */
  direct?: boolean;
}

/** The store an outbox entry names (lib/port-store.ts storeIdentity's Firestore fields). Never a key. */
export function firestoreOutboxStore(cfg: Pick<Config, 'firestoreMode' | 'gcpProjectId'>, prefix: string): OutboxStore {
  const cloud = cfg.firestoreMode === 'cloud';
  return { provider: 'firestore', project: (cloud ? cfg.gcpProjectId : cfg.gcpProjectId || 'ks-flow-emulator') ?? null, mode: cloud ? 'cloud' : 'emulator', root: prefix };
}

/** True when this device is the master device now, by board-settings.json (none named: this device). */
function masterHereByFile(self: string): boolean {
  const m = fileMasterId(readBoardSettings(dataDir()));
  return !m || m === self;
}

export function createFirestoreProvider(cfg: Config, o: FirestoreProviderOptions = {}): DbProvider {
  const self = o.deviceId ?? deviceIdOf(dataDir());
  const prefix = o.layout === 'flat' ? '' : devicePrefix(cfg.firestoreRoot || DEFAULT_FIRESTORE_ROOT, self);
  let outbox: Outbox | undefined;
  let docs: DocDb | undefined;
  let stores: ReturnType<typeof docStores> | undefined;
  // Offline mode (lib/db/outbox.ts): every write goes through the outbox, with
  // its full path. The write gate: this device's status file (lib/versioning.ts),
  // so every process of this device drops its writes while it is behind on the
  // data format. A person-level write queued for this device's part is refused
  // at flush time when this device is not the master device any more.
  const ob = (): Outbox =>
    (outbox ??= new Outbox(join(dataDir(), 'outbox'), firestoreStore(db(cfg)), {
      // Behind on the data format (a write is dropped), and, for this device's part only, the first-start copy
      // is not done (a write throws): `done` in store-copy.json opens it, `copying` holds it, and with no file
      // the part's meta/port is read once. A store move's lock holds every path (lib/move-lock.ts).
      blocked: () => storeWriteBlock(dataDir()),
      held: () => copyHold(dataDir(), { prefix, probe: async () => (await docDb().get(PORT_DOC)) !== null }),
      refuse: refusePersonWrites(prefix, () => masterHereByFile(self)),
      // Every entry names this store; one of another store is never sent here.
      store: firestoreOutboxStore(cfg, prefix),
      legacy: (entry) => legacyEntryVerdict(entry.at, { lockThere: existsSync(lockPath(dataDir())), lastMoveAt: lastMoveAt(dataDir()) }),
    }));
  const way = (): WriteWay => (o.direct ? directWrites(firestoreStore(db(cfg)), dataDir()) : ob());
  const docDb = (): DocDb => (docs ??= rootedDocDb(firestoreDocDb(db(cfg), way()), prefix));
  const all = (): ReturnType<typeof docStores> => (stores ??= docStores(docDb()));
  return {
    name: 'firestore',
    prefix,
    writer: () => all().writer,
    source: () => all().source,
    backups: () => all().backups,
    briefing: () => all().briefing,
    devices: () => all().devices,
    slackNames: () => all().slackNames,
    docDb,
    ...(o.direct ? {} : { outbox: () => ob() }),
  };
}
