#!/usr/bin/env node
// migrate-projects.ts — `keel board migrate-projects [--project <id or name>] [--go [--take-over <device id>]]`:
// the one-time move of this board's store and bucket into the per-project
// format (docs/ks-flow-multi-project-spec.md section 4). The steps are in
// lib/project-move.ts; this file reads the arguments and builds the real store,
// bucket and terminal.
//
//   keel board migrate-projects                 report only: what would move
//   keel board migrate-projects --go            report, ask once, move
//   keel board migrate-projects --go --take-over <device id>
//                                            finish a move that device claimed and left
//                                            (it watches the claim for 3 min on this Mac's
//                                            clock and takes it, in one transaction, only
//                                            if no beat landed meanwhile)
//   keel board migrate-projects --count-v1 --json
//                                            how many project rows have no project yet
//                                            (`total`), old-layout bucket objects left
//                                            (`bucketLeft`), objects kept in both
//                                            places (`conflicts`) and old rows kept beside
//                                            a copy that changed too (`rowConflicts`); the doctor of a keel
//                                            before 2.40.0 reads it
//
// Typed by a person in a terminal on one Mac; it has no --yes. Writes go
// straight to the store (never the outbox) while every daemon waits.
// Exit codes: 0 moved / nothing to move / report only, 1 refused, declined or
// failed, 2 usage.
import PocketBase from 'pocketbase';
import { getApps } from 'firebase-admin/app';
import { FieldPath, getFirestore } from 'firebase-admin/firestore';
import { createInterface } from 'node:readline';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { dataDir, loadConfig } from './lib/config.js';
import { deviceIdentity } from './lib/device.js';
import { PB_REQUEST_TIMEOUT_MS } from './lib/db/file-lock.js';
import { directFirestoreDocDb } from './lib/db/providers/firestore.js';
import { copyObject, deleteObject, listObjects, readArchiveSettings, resolveGcsConfig, statObject } from './lib/archive-core.js';
import { defaultKsProjectRunner, isProjectId, loadContexts, readTracked, trackedProjects } from './lib/projects.js';
import { POCKETBASE_DATA } from './lib/paths.js';
import {
  countV1,
  firestoreMoveStore,
  migrateProjects,
  pocketbaseMoveStore,
  type BucketOps,
  type FsLike,
  type FsTx,
  type MoveStore,
  type PbLike,
  type RegistryProject,
} from './lib/project-move.js';

const USAGE = 'usage: keel board migrate-projects [--project <id or name>] [--go [--take-over <device id>]] | --count-v1 --json';

interface Args {
  project: string | null;
  go: boolean;
  takeOver: string | null;
  countV1: boolean;
  json: boolean;
}

function parseArgs(argv: string[]): Args | null {
  const out: Args = { project: null, go: false, takeOver: null, countV1: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--go') out.go = true;
    else if (a === '--count-v1') out.countV1 = true;
    else if (a === '--json') out.json = true;
    else if (a === '--project' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.project = argv[++i];
    else if (a === '--take-over' && argv[i + 1] && !argv[i + 1].startsWith('--')) out.takeOver = argv[++i];
    else return null;
  }
  // --take-over only finishes a move, so only with --go.
  if (out.takeOver && !out.go) return null;
  return out;
}

/** How long one PocketBase request of the move may take. */
const PB_TIMEOUT_MS = PB_REQUEST_TIMEOUT_MS;

/**
 * The move's own PocketBase client: the SDK with a per-request timeout and
 * nothing else. Never the daemon's provider (lib/db/providers/pocketbase.ts),
 * whose writes honour the write gate that keeps every daemon read-only during
 * the move; the move is the one writer then.
 */
function directPocketBase(url: string): PocketBase {
  const pb = new PocketBase(url);
  const send = pb.send.bind(pb) as (path: string, options?: Record<string, unknown>) => Promise<unknown>;
  (pb as unknown as { send: typeof send }).send = (path, options) => {
    const ctl = new AbortController();
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      ctl.abort();
    }, PB_TIMEOUT_MS);
    const theirs = options?.signal as AbortSignal | undefined;
    if (theirs) {
      if (theirs.aborted) ctl.abort();
      else theirs.addEventListener('abort', () => ctl.abort(), { once: true });
    }
    return send(path, { ...options, signal: ctl.signal })
      .catch((e: unknown) => {
        throw timedOut ? new Error(`PocketBase ${path} timed out after ${PB_TIMEOUT_MS / 1000}s`) : e;
      })
      .finally(() => clearTimeout(timer));
  };
  pb.autoCancellation(false);
  return pb;
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      // resolve first: close() fires 'close' at once, and its resolve('') would win
      resolve(a);
      rl.close();
    });
    rl.on('close', () => resolve(''));
  });
}

const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x) : []);

/** This Mac's registry (`keel project list --json`), every entry; [] when keel project is not found. */
function registry(): RegistryProject[] {
  const text = defaultKsProjectRunner()(['list', '--json'], homedir());
  if (!text) return [];
  try {
    const list = JSON.parse(text) as unknown;
    if (!Array.isArray(list)) return [];
    return list
      .filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && isProjectId((e as Record<string, unknown>).id))
      .map((e) => ({ id: e.id as string, name: typeof e.name === 'string' && e.name ? e.name : (e.id as string), remotes: strings(e.remotes), ...(typeof e.unitPrefix === 'string' && e.unitPrefix ? { unitPrefix: e.unitPrefix } : {}) }));
  } catch {
    return [];
  }
}

/** The projects this Mac follows: the registry's (board on, root here), else the daemon's tracked.json. */
function followed(reg: RegistryProject[]): RegistryProject[] {
  try {
    return loadContexts().map((c) => ({ id: c.id, name: c.name, remotes: c.remotes, ...(c.unitPrefix ? { unitPrefix: c.unitPrefix } : {}) }));
  } catch {
    return trackedProjects(readTracked(dataDir())).map((p) => ({ ...p, remotes: reg.find((r) => r.id === p.id)?.remotes ?? [], ...(reg.find((r) => r.id === p.id)?.unitPrefix ? { unitPrefix: reg.find((r) => r.id === p.id)?.unitPrefix } : {}) }));
  }
}

async function buildStore(): Promise<{ store: MoveStore; gcpProject: string | null } | { problem: string }> {
  const cfg = loadConfig();
  if (cfg.dbProvider === 'firestore') {
    if (!cfg.gcpProjectId && cfg.firestoreMode === 'cloud') return { problem: 'Firestore is the store but no project id is set (keel setup store firestore)' };
    const where = cfg.firestoreMode === 'emulator' ? `Firestore emulator (${cfg.gcpProjectId || 'ks-flow-emulator'})` : `Firestore project ${cfg.gcpProjectId}`;
    // directFirestoreDocDb: no outbox, no write gate. It starts firebase-admin's
    // `keel-board` app; the rows' writes use that app's Firestore itself, each batch
    // one transaction that also reads the claim (lib/project-move.ts firestoreMoveStore).
    const docDb = directFirestoreDocDb(cfg);
    const apps = getApps();
    const app = apps.find((a) => a.name === 'keel-board') ?? (apps.length === 1 ? apps[0] : undefined);
    if (!app) return { problem: 'the Firestore client did not start (no firebase-admin app named keel-board)' };
    const raw = getFirestore(app);
    // The rows' writes on firebase-admin's own Firestore: each batch a transaction
    // (Transaction.getAll/create/set/update/delete), each update's key a FieldPath.
    const fs: FsLike = {
      doc: (path) => raw.doc(path),
      collection: (path) => raw.collection(path) as unknown as ReturnType<FsLike['collection']>,
      runTransaction: (fn) => raw.runTransaction((tx) => fn(tx as unknown as FsTx)),
      fieldPath: (key) => new FieldPath(key),
    };
    return { store: firestoreMoveStore(docDb, fs, where), gcpProject: cfg.gcpProjectId ?? null };
  }
  if (cfg.dbProvider === 'pocketbase') {
    const pb = directPocketBase(cfg.pocketbaseUrl);
    try {
      await pb.health.check();
    } catch (e) {
      return { problem: `PocketBase does not answer at ${cfg.pocketbaseUrl} (${(e as Error).message}). It runs with the daemon: run keel board start, then this again` };
    }
    // The lock the board and the daemon take around their meta/settings read-modify-writes.
    return { store: pocketbaseMoveStore(pb as unknown as PbLike, join(dataDir(), 'locks', 'meta-settings.lock')), gcpProject: null };
  }
  return { problem: `this Mac's store is ${cfg.dbProvider}: there is nothing to move` };
}

/** The bucket from the store's shared gcsArchive block, else this Mac's board-settings.json; env GCS_BUCKET wins, as for the backup. */
async function buildBucket(store: MoveStore): Promise<{ bucket: BucketOps | null; problem: string | null }> {
  const shared = (await store.getSettings().catch(() => null))?.gcsArchive as Record<string, unknown> | undefined;
  // One block as a whole (bucket and prefix together): the shared one when it names a bucket.
  const fromShared = typeof shared?.bucket === 'string' && !!shared.bucket;
  const local = readArchiveSettings();
  const name = fromShared ? (shared!.bucket as string) : local.bucket;
  const prefix = fromShared ? (typeof shared!.prefix === 'string' && shared!.prefix ? shared!.prefix : undefined) : local.prefix;
  if (!(process.env.GCS_BUCKET || name)) return { bucket: null, problem: null };
  const { config, missing } = resolveGcsConfig({ enabled: true, bucket: name, prefix });
  if (!config) return { bucket: null, problem: missing.join('; ') };
  const gcs = config;
  return {
    problem: null,
    bucket: {
      gcs: { bucket: gcs.bucket, prefix: gcs.prefix },
      list: async () =>
        (await listObjects(gcs, gcs.prefix ? `${gcs.prefix}/` : '')).map((o) => ({
          name: o.name,
          size: o.size,
          generation: o.generation,
          crc32c: o.crc32c,
          md5: o.md5,
          updated: o.updated,
        })),
      stat: (name) => statObject(gcs, name),
      copy: (src, dest, opts) => copyObject(gcs, src, dest, opts),
      remove: (name, opts) => deleteObject(gcs, name, opts),
    },
  };
}

async function main(args: Args): Promise<number> {
  const built = await buildStore();
  if (args.countV1) {
    if ('problem' in built) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: built.problem })}\n`);
      return 0;
    }
    try {
      const { bucket, problem } = await buildBucket(built.store);
      const c = await countV1(built.store, bucket);
      if (problem && !c.bucketError) c.bucketError = problem;
      if (args.json) process.stdout.write(`${JSON.stringify({ ok: true, store: built.store.describe, ...c })}\n`);
      else {
        console.log(`${c.total} project row(s) without a project (schemaVersion ${c.schemaVersion ?? 'none'}${c.projectMove ? `, move ${c.projectMove}` : ''}): ${Object.entries(c.rows).map(([k, v]) => `${k} ${v}`).join(', ')}${c.rowConflicts ? `; ${c.rowConflicts} old row(s) kept beside a copy that changed too` : ''}`);
        if (c.bucketLeft !== null) console.log(`${c.bucketLeft} bucket object(s) still in the old layout${c.conflicts ? `; ${c.conflicts} kept in both places` : ''}`);
        if (c.bucketError) console.log(`bucket not read: ${c.bucketError}`);
      }
    } catch (e) {
      process.stdout.write(`${JSON.stringify({ ok: false, error: (e as Error).message })}\n`);
    }
    return 0;
  }
  if ('problem' in built) {
    console.log(`${built.problem}. Nothing written.`);
    return 1;
  }
  const { bucket, problem } = await buildBucket(built.store);
  const reg = registry();
  return migrateProjects(
    { project: args.project, go: args.go, takeOver: args.takeOver },
    {
      isTerminal: !!process.stdin.isTTY,
      selfId: deviceIdentity(dataDir()).deviceId,
      now: () => new Date(),
      sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
      out: (line) => console.log(line),
      ask,
      store: built.store,
      bucket,
      bucketProblem: problem,
      followed: followed(reg),
      registry: reg,
      backupHint: { gcpProject: built.gcpProject, pocketbaseDir: POCKETBASE_DATA },
    },
  );
}

const args = parseArgs(process.argv.slice(2));
if (!args || (args.countV1 && args.go)) {
  console.log(USAGE);
  process.exit(2);
}
main(args)
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`[keel-board migrate-projects] ${(e as Error).message}`);
    process.exit(1);
  });
