// The store move (lib/store-switch.ts; docs/ks-flow-links-spec.md section 23,
// "The designer's decisions on part 2b" and "The guard against A1,
// corrected"): two memory stores stand in for the two kinds (one plain, as
// PocketBase is; one a device's part of a database, as Firestore is), the data
// folder and its .env are temp files, and every outside call (stop, start, the
// stores, .env, the prompts, the clock) is injected and recorded. Nothing here
// stops, starts or restarts anything, or touches a real store, data folder or .env.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { configFromEnv } from './config.js';
import { copyBlock, gatedProvider, readCopyState, staleCheckHold, writeCopyState } from './copy-gate.js';
import { MemoryDocDb } from './db/docdb.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './db/rooted.js';
import type { DbProvider, ReminderDoc, WorkUnitDoc } from './db/types.js';
import { readDeviceFile, writeDeviceFile } from './device.js';
import { loadEnvFile } from './envfile.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { stableJson, type StoreIdentity } from './port-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import * as storeSwitch from './store-switch.js';
import {
  ENV_BEFORE,
  envPlace,
  fileChoice,
  leftCheck,
  parseEnv,
  readSwitch,
  rewriteEnv,
  runBack,
  runGo,
  runningPlace,
  runStoreSwitch,
  storeState,
  SWITCH_FILE,
  writeKeepingMode,
  writeSwitch,
  type MoveDeps,
  type MovePlace,
  type OpenedStore,
  type Outcome,
  type StoreChoice,
} from './store-switch.js';

after(cleanTmp);

const P = 'proj';
const SELF = 'dev-a';
const T = (n: number): string => new Date(Date.UTC(2026, 10, 30, 9, 0, n)).toISOString();

/** A realistic .env: comments, blank lines, quotes, unrelated keys, a CRLF line, the PocketBase admin lines bootstrap adds. */
const ENV_PB = [
  '# ks-flow settings for this Mac',
  '',
  'DB_PROVIDER=pocketbase',
  'GCS_BUCKET="my-bucket"   ',
  "SLACK_TOKEN='xoxb-not-real'",
  '# FIRESTORE_MODE=cloud  (commented out: never touched)',
  'POCKETBASE_ADMIN_EMAIL=ks-flow@example.com',
  'POCKETBASE_ADMIN_PASSWORD=abc123',
  'CLAUDE_PLUGIN_OPTION_board_port=4317\r',
  '',
].join('\n');

const PB: MovePlace = { kind: 'pocketbase', project: null };
const FS: MovePlace = { kind: 'firestore', project: 'ks-flow-test', mode: 'cloud' };
const choose = (place: MovePlace, at = T(1)): StoreChoice => (place.kind === 'firestore' ? { kind: 'firestore', project: place.project!, at } : { kind: 'pocketbase', at });

// ── the pure parts ────────────────────────────────────────────────────────────

test('rewriteEnv: only the store lines change; every other line, comment, quote and blank stays byte for byte', () => {
  const out = rewriteEnv(ENV_PB, { kind: 'firestore', project: 'ks-flow-test', mode: 'cloud' });
  assert.equal(out, `${ENV_PB.replace('DB_PROVIDER=pocketbase', 'DB_PROVIDER=firestore')}FIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=ks-flow-test\n`);
  // And back: DB_PROVIDER only; the Firestore lines stay (an explicit DB_PROVIDER wins over them).
  const back = rewriteEnv(out, { kind: 'pocketbase' });
  assert.equal(back, out.replace('DB_PROVIDER=firestore', 'DB_PROVIDER=pocketbase'));
  assert.deepEqual(envPlace(parseEnv(back)), PB);
  assert.deepEqual(envPlace(parseEnv(out)), FS);
  // A quoted value stays quoted; every line of a key changes; the plugin option's own line changes too.
  const twice = 'DB_PROVIDER="pocketbase"\nX=1\nDB_PROVIDER=pocketbase\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase';
  assert.equal(
    rewriteEnv(twice, { kind: 'firestore', project: 'p-123456' }),
    'DB_PROVIDER="firestore"\nX=1\nDB_PROVIDER=firestore\nCLAUDE_PLUGIN_OPTION_db_provider=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=p-123456\n',
  );
  assert.equal(rewriteEnv(null, { kind: 'pocketbase' }), 'DB_PROVIDER=pocketbase\n');
  assert.equal(rewriteEnv('', { kind: 'pocketbase' }), 'DB_PROVIDER=pocketbase\n');
});

test('writeKeepingMode: a temp file, fsync and a rename, the mode kept; a .env that is a link is refused with a sentence, the file it points to untouched', () => {
  const dir = tmpDir();
  const f = join(dir, '.env');
  writeFileSync(f, 'A=1\n', { mode: 0o640 });
  writeKeepingMode(f, 'A=2\n');
  assert.equal(readFileSync(f, 'utf8'), 'A=2\n');
  assert.equal(statSync(f).mode & 0o777, 0o640);
  writeKeepingMode(join(dir, 'new'), 'x');
  assert.equal(statSync(join(dir, 'new')).mode & 0o777, 0o600);
  const real = join(dir, 'real.env');
  writeFileSync(real, 'DB_PROVIDER=pocketbase\n');
  const link = join(dir, 'link.env');
  symlinkSync(real, link);
  assert.throws(() => writeKeepingMode(link, 'DB_PROVIDER=firestore\n'), /is a link to another file\. ks-flow does not rewrite a link\. Replace the link by a plain file/);
  assert.equal(readFileSync(real, 'utf8'), 'DB_PROVIDER=pocketbase\n');
  assert.equal(storeSwitch.isLink(link), true);
  assert.equal(storeSwitch.isLink(real), false);
});

test('the daemon never moves by itself: the automatic switch is gone from the library and from daemon.ts', () => {
  for (const gone of ['handOver', 'arrive', 'canFollow', 'takeBack', 'SWITCH_RETRY_MS']) assert.equal((storeSwitch as Record<string, unknown>)[gone], undefined, gone);
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  for (const gone of ['arriveSwitch', 'checkStoreChoice', 'handOver(', 'launchStoreRestart', 'scheduleStoreCheck', 'rewriteEnv', 'writeKeepingMode', 'store-switch.js --restart', "'--restart'", 'SWITCH_RETRY_MS']) {
    assert.ok(!daemon.includes(gone), `daemon.ts still has ${gone}`);
  }
  // No .env watcher, no store job: the settings file and the link request are the data folder's only watched files.
  assert.match(daemon, /chokidar\.watch\(\[join\(DATA_DIR, BOARD_SETTINGS_FILE\), join\(DATA_DIR, LINK_REQUEST_FILE\)\]/);
  assert.doesNotMatch(daemon, /\bstore: \{ every:/);
  // What it keeps: the record's state and one quiet entry, decided by a pure function.
  assert.deepEqual(storeState(PB, choose(FS)), { kind: 'pocketbase', project: null, state: 'other', reason: 'the store chosen for all Macs is Firestore (project ks-flow-test)' });
  assert.deepEqual(storeState(PB, choose(PB)), { kind: 'pocketbase', project: null, state: 'on', reason: null });
  assert.deepEqual(storeState(FS, null), { kind: 'firestore', project: 'ks-flow-test', state: 'on', reason: null });
  assert.match(daemon, /problem\('store:choice', 'Store choice', choiceProblemText\(RUNNING, choice\), null, \{ notice: false \}\)/);
  assert.equal(storeSwitch.choiceProblemText(PB, choose(FS)), 'The store chosen for all Macs is Firestore (project ks-flow-test). This Mac is on PocketBase. To move it, run: ks-flow store-switch --go');
});

// ── one Mac, two stores ───────────────────────────────────────────────────────

interface Stores {
  db: MemoryDocDb;
  plainDb: MemoryDocDb;
  /** The plain store (PocketBase's stand-in). */
  plain: DbProvider;
  /** This device's part of a database (Firestore's stand-in). */
  part: DbProvider;
  plainId: StoreIdentity;
  partId: StoreIdentity;
}

function stores(): Stores {
  const db = new MemoryDocDb();
  const plainDb = new MemoryDocDb();
  return {
    db,
    plainDb,
    plain: createMemoryProvider({ db: plainDb }),
    part: createMemoryProvider({ db, prefix: devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF) }),
    plainId: { provider: 'pocketbase', url: 'http://127.0.0.1:8090', dataDir: '/pb', device: SELF, project: P },
    partId: { provider: 'firestore', project: 'ks-flow-test', mode: 'cloud', root: devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF) },
  };
}

/** This device's rows, another device's row (it never moves), and the person-level rows. */
async function seed(p: DbProvider): Promise<void> {
  const w = p.writer();
  await w.upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: SELF, title: 'one', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertWorkUnit(P, { unitId: 'KAR-2', deviceId: SELF, title: 'two', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertWorkUnit(P, { unitId: 'KAR-9', deviceId: 'dev-z', title: 'not mine', updatedAt: T(1) } as unknown as WorkUnitDoc);
  await w.upsertMany(P, [{ sessionId: 'S-1', deviceId: SELF, inProject: true, updatedAt: T(1) } as never]);
  await p.backups().upsertBackupRun(P, { uid: 'R-1', deviceId: SELF, startedAt: T(1), trigger: 'daily', scope: 'x', pid: 1 } as never);
  await p.briefing().upsertMasterEvent(P, { uid: 'E-1', deviceId: SELF, at: T(1), kind: 'start', reason: 'x', by: 'daemon' } as never);
  await p.devices().mergeDevice(SELF, { deviceId: SELF, name: 'Mac A', label: 'A' } as never);
  await w.upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'a note', createdAt: T(1) } as ReminderDoc);
  await p.briefing().upsertBriefingItem(P, { uid: 'i1', key: 'k', groupKey: 'g', status: 'open', dueAt: T(9), updatedAt: T(1) } as never);
  await p.slackNames().putSlackNames({ U1: 'Ana' });
}

async function rows(p: DbProvider): Promise<Record<string, string[]>> {
  const ids = (xs: Array<{ uid?: string; unitId?: string; sessionId?: string }>): string[] => xs.map((x) => String(x.uid ?? x.unitId ?? x.sessionId)).sort();
  return {
    cards: ids(await p.source().getWorkUnits(P, SELF)),
    sessions: ids(await p.source().getSessions(P, SELF)),
    runs: ids(await p.backups().getBackupRuns(P, SELF)),
    events: ids(await p.briefing().getAllMasterEvents(P, SELF)),
    reminders: ids(await p.writer().getReminders(P)),
    items: ids(await p.briefing().getBriefingItems(P)),
    record: (await p.devices().getDevice(SELF)) ? ['record'] : [],
    slack: Object.keys(await p.slackNames().getSlackNames()).sort(),
  };
}

/** A store's bytes, without some documents (by path). */
const bytes = (db: MemoryDocDb, without: string[] = []): string =>
  stableJson(Object.fromEntries([...db.docs.entries()].filter(([k]) => !without.includes(k)).sort(([x], [y]) => (x < y ? -1 : 1))));

/** One Mac: its data folder, its .env, the two stores, recorded calls. */
function mac(o: { running?: MovePlace; choice?: StoreChoice | null; env?: string; s?: Stores } = {}) {
  const dir = tmpDir();
  const s = o.s ?? stores();
  const key = join(dir, 'firestore-key.json');
  writeFileSync(key, '{}');
  const envPath = join(dir, '.env');
  writeFileSync(envPath, o.env ?? `${ENV_PB}FIRESTORE_CREDENTIALS=${key}\n`, { mode: 0o600 });
  writeBoardSettings(dir, { masterDeviceId: SELF, ...(o.choice === null ? {} : { store: o.choice ?? choose(FS) }) });
  const log: string[] = [];
  const said: string[] = [];
  const failures: Partial<Record<'probe' | 'stop' | 'start' | 'writeEnv' | 'open', Array<string | null>>> = {};
  /** The next scripted failure of a call, or null (it works). */
  const next = (what: keyof typeof failures): string | null => failures[what]?.shift() ?? null;
  let opened = 0;
  const open = async (place: MovePlace): Promise<OpenedStore> => {
    log.push(`open ${place.kind}`);
    opened++;
    const why = next('open');
    if (why) throw new Error(why);
    const st = place.kind === 'firestore' ? { provider: s.part, identity: s.partId } : { provider: s.plain, identity: s.plainId };
    return { ...st, close: async () => void log.push(`close ${place.kind}`) };
  };
  const deps: MoveDeps = {
    dataDir: dir,
    self: SELF,
    projectId: P,
    schemaVersion: 2,
    running: o.running ?? PB,
    envPath,
    readEnv: () => (existsSync(envPath) ? readFileSync(envPath, 'utf8') : null),
    writeEnv: (text) => {
      log.push('writeEnv');
      const why = next('writeEnv');
      if (why) throw new Error(why);
      writeKeepingMode(envPath, text);
    },
    envIsLink: () => storeSwitch.isLink(envPath),
    exists: existsSync,
    outboxWaiting: () => 0,
    open,
    stop: async (): Promise<Outcome> => {
      log.push('stop');
      const why = next('stop');
      return why ? { ok: false, why } : { ok: true };
    },
    start: async (): Promise<Outcome> => {
      log.push('start');
      const why = next('start');
      return why ? { ok: false, why } : { ok: true };
    },
    isTTY: true,
    confirm: async () => true,
    ask: async () => 'yes',
    now: () => new Date(T(20)),
    say: (l) => said.push(l),
  };
  return { dir, s, envPath, log, said, failures, deps, opened: () => opened, env: () => readFileSync(envPath, 'utf8') };
}

/** The step headers the person saw, by number. */
const steps = (said: string[]): string[] => said.filter((l) => /^\d\. /.test(l)).map((l) => l.slice(0, 1));

test('--go, PocketBase → Firestore on the master: every step in order; own rows in the new store once; the old store byte for byte as it was apart from meta/left; meta/port; both files end done', async () => {
  const m = mac();
  await seed(m.s.plain);
  const oldBytes = bytes(m.s.plainDb);
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(steps(m.said), ['1', '2', '3', '4', '5', '6', '7']);
  // The injected calls, in order: step 1 reads meta/left of the store it leaves, step 2 probes, step 3 stops,
  // step 4 opens the old store (export) and the new one (the plan), step 5 changes .env, step 7 closes both and starts.
  assert.deepEqual(m.log, ['open pocketbase', 'close pocketbase', 'open firestore', 'close firestore', 'stop', 'open pocketbase', 'open firestore', 'writeEnv', 'close pocketbase', 'close firestore', 'start']);
  // The lock is gone; the journal lists every act, about and done, in order.
  assert.equal(existsSync(join(m.dir, 'store-move.lock')), false);
  const acts = readSwitch(m.dir)!.acts.map((a) => `${a.act}:${a.state}`);
  assert.deepEqual(acts, [
    'lockTaken:done',
    'stopped:about',
    'stopped:done',
    'exported:about',
    'exported:done',
    'envRewritten:about',
    'envRewritten:done',
    'importStarted:about',
    'importStarted:done',
    'importDone:about',
    'importDone:done',
    'targetPortWritten:about',
    'targetPortWritten:done',
    'targetLeftRemoved:about',
    'targetLeftRemoved:done',
    'sourceLeftWritten:about',
    'sourceLeftWritten:done',
    'started:about',
    'started:done',
  ]);
  // The store lines as text, before and after: never the key file.
  const env = readSwitch(m.dir)!.acts.find((a) => a.act === 'envRewritten')!.data;
  assert.deepEqual(env, { before: ['DB_PROVIDER=pocketbase'], after: ['DB_PROVIDER=firestore', 'FIRESTORE_MODE=cloud', 'FIREBASE_PROJECT_ID=ks-flow-test'] });
  assert.ok(!readFileSync(join(m.dir, SWITCH_FILE), 'utf8').includes('firestore-key.json'), 'the journal never names the key file');
  // The move does not write store-copy.json any more.
  assert.equal(readCopyState(m.dir), null);
  assert.deepEqual(await rows(m.s.part), { cards: ['KAR-1', 'KAR-2'], sessions: ['S-1'], runs: ['R-1'], events: ['E-1'], reminders: ['r1'], items: ['i1'], record: ['record'], slack: ['U1'] });
  assert.equal([...m.s.db.docs.keys()].filter((k) => k.endsWith('/workUnits/KAR-1')).length, 1);
  assert.equal(await m.s.part.devices().getWorkUnit('KAR-9'), null, 'another device’s row never moves');
  // The old store: the same bytes apart from meta/left, which names where this Mac went.
  assert.equal(bytes(m.s.plainDb, ['meta/left']), oldBytes);
  const left = await m.s.plain.devices().getMeta('left');
  assert.deepEqual(left, { at: T(20), to: m.s.partId });
  const port = await m.s.part.devices().getMeta('port');
  assert.equal(port?.from, 'switch');
  assert.equal(port?.at, T(20));
  assert.deepEqual(port?.fromStore, m.s.plainId);
  assert.equal(port?.master, true);
  assert.equal(await m.s.part.devices().getMeta('left'), null);
  assert.equal(readSwitch(m.dir)?.state, 'done');
  assert.deepEqual(readSwitch(m.dir)?.to, FS);
  // .env: only its store lines changed; the old one kept.
  assert.deepEqual(envPlace(parseEnv(m.env())), FS);
  assert.equal(readFileSync(join(m.dir, ENV_BEFORE), 'utf8').startsWith(ENV_PB), true);
  assert.equal(statSync(m.envPath).mode & 0o777, 0o600);
  assert.match(r.out.join('\n'), /^Moved: this Mac runs on Firestore \(project ks-flow-test\) now\./);
  // The bundle is private.
  const bundle = readSwitch(m.dir)!.bundle!;
  assert.equal(statSync(bundle).mode & 0o777, 0o700);
});

test('--go: the probe fails → nothing changed, ks-flow never stopped', async () => {
  const m = mac();
  await seed(m.s.plain);
  const before = [bytes(m.s.plainDb), bytes(m.s.db), m.env()];
  m.failures.open = [null, 'PERMISSION_DENIED: the key has no access to project ks-flow-test'];
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.equal(m.log.includes('stop'), false);
  assert.equal(m.log.includes('start'), false);
  assert.deepEqual([bytes(m.s.plainDb), bytes(m.s.db), m.env()], before);
  assert.equal(existsSync(join(m.dir, SWITCH_FILE)), false);
  assert.match(r.err[0], /^Firestore \(project ks-flow-test\) could not be read: PERMISSION_DENIED/);
  assert.match(r.err.join('\n'), /Check the project id chosen on the board \(Settings → Store\) and that the key FIRESTORE_CREDENTIALS names in .*\.env has access to it\./);
  assert.match(r.err.at(-1)!, /^Nothing was changed\. ks-flow was not stopped\.$/);
});

test('--go: ks-flow does not stop → the lock goes, it is started again, nothing changed', async () => {
  const m = mac();
  await seed(m.s.plain);
  const before = [bytes(m.s.plainDb), bytes(m.s.db), m.env()];
  m.failures.stop = ['the launchd agent com.ksflow.ingester is still loaded'];
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.deepEqual(m.log.slice(-2), ['stop', 'start']);
  assert.deepEqual([bytes(m.s.plainDb), bytes(m.s.db), m.env()], before);
  assert.equal(readSwitch(m.dir)?.state, 'failed');
  assert.equal(existsSync(join(m.dir, 'store-move.lock')), false);
  assert.deepEqual(r.err, [
    'The move to Firestore (project ks-flow-test) failed at step 3: ks-flow did not stop: the launchd agent com.ksflow.ingester is still loaded',
    'This Mac runs on PocketBase: its store lines were not changed.',
    'ks-flow was started on PocketBase.',
    'The rows of PocketBase were not changed by the move.',
  ]);
});

/** After a failed step: the store lines name PocketBase again, started on it, no meta/left in it, the gate open, the record says failed. */
async function assertBackOnOld(m: ReturnType<typeof mac>, step: number): Promise<void> {
  assert.deepEqual(envPlace(parseEnv(m.env())), PB, 'the store lines are back');
  assert.equal(m.log.at(-1), 'start');
  assert.equal(await m.s.plain.devices().getMeta('left'), null, 'no meta/left left behind');
  assert.notEqual(readCopyState(m.dir)?.state, 'copying', 'the move never holds store-copy.json');
  const sw = readSwitch(m.dir);
  assert.equal(sw?.state, 'failed');
  assert.equal(existsSync(join(m.dir, 'store-move.lock')), false, 'the lock is gone');
  assert.ok(m.said.some((l) => l.startsWith(`   Step ${step} failed:`)));
}

test('--go: step 5 fails (.env cannot be written) → the store lines are back, started on the old store, the right sentence', async () => {
  const m = mac();
  await seed(m.s.plain);
  const oldBytes = bytes(m.s.plainDb);
  m.failures.writeEnv = ['EACCES: permission denied'];
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  await assertBackOnOld(m, 5);
  assert.equal(bytes(m.s.plainDb), oldBytes);
  assert.equal((await rows(m.s.part)).cards.length, 0, 'nothing was imported');
  assert.match(r.err[0], /^The move to Firestore \(project ks-flow-test\) failed at step 5: EACCES: permission denied$/);
  assert.match(r.err.join('\n'), /This Mac runs on PocketBase again: its store lines are back in .*\.env\./);
  assert.match(r.err.join('\n'), /ks-flow was started on PocketBase\.\nThe rows of PocketBase were not changed by the move\.$/);
  assert.doesNotMatch(r.err.join('\n'), /may now hold/, 'nothing was imported, so nothing is said about it');
});

test('--go: step 6 fails half way through the import → the store lines are back, started on the old store, it says what the new store may hold', async () => {
  const m = mac();
  await seed(m.s.plain);
  const oldBytes = bytes(m.s.plainDb);
  // The new store takes one card, then stops answering.
  let left = 1;
  const flaky: DbProvider = {
    ...m.s.part,
    writer: () => {
      const w = m.s.part.writer();
      return {
        ...w,
        upsertWorkUnit: async (p: string, d: WorkUnitDoc) => {
          if (left-- <= 0) throw new Error('the store does not answer');
          return w.upsertWorkUnit(p, d);
        },
      };
    },
  };
  const s2 = { ...m.s, part: flaky };
  m.deps.open = async (place) => {
    m.log.push(`open ${place.kind}`);
    const st = place.kind === 'firestore' ? { provider: s2.part, identity: s2.partId } : { provider: s2.plain, identity: s2.plainId };
    return { ...st, close: async () => void m.log.push(`close ${place.kind}`) };
  };
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  await assertBackOnOld(m, 6);
  assert.doesNotMatch(r.err.join('\n'), /outbox/, 'the move writes straight to the store: nothing is set aside');
  assert.equal(bytes(m.s.plainDb), oldBytes, 'the old store was never changed');
  assert.match(r.err[0], /failed at step 6: the store does not answer$/);
  assert.match(r.err.join('\n'), /Firestore \(project ks-flow-test\) may now hold some of this Mac's rows; nothing reads them there until this Mac moves there again\./);
  assert.equal(await m.s.part.devices().getMeta('port'), null, 'no meta/port for an import that is not whole');
});

test('--go: step 7 fails (ks-flow does not start on the new store) → the store lines are back, meta/left is taken out of the old store, started on it', async () => {
  const m = mac();
  await seed(m.s.plain);
  const oldBytes = bytes(m.s.plainDb);
  m.failures.start = ['"ks-flow start" ended with 1'];
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  await assertBackOnOld(m, 7);
  assert.equal(bytes(m.s.plainDb), oldBytes, 'meta/left was written, then taken out again');
  assert.deepEqual(m.log.filter((l) => l === 'start').length, 2);
  assert.deepEqual(
    m.log.slice(m.log.indexOf('start')),
    ['start', 'stop', 'open pocketbase', 'open firestore', 'writeEnv', 'close pocketbase', 'close firestore', 'start'],
    'stopped what started, the note out of the old store, meta/port out of the new one, the lines back, started on the old store',
  );
  assert.equal(await m.s.part.devices().getMeta('port'), null, 'the meta/port this move wrote is taken out again');
  assert.match(r.err[0], /failed at step 7: ks-flow did not start on Firestore \(project ks-flow-test\): "ks-flow start" ended with 1$/);
  assert.match(r.err.join('\n'), /ks-flow was started on PocketBase\./);
});

test('--back after a finished move: the other way with the same steps; the shared choice names the old store with a new `at`', async () => {
  const m = mac();
  await seed(m.s.plain);
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  // On Firestore since: a card released, a reminder changed, a card added.
  await m.s.part.devices().deleteWorkUnit('KAR-2');
  await m.s.part.writer().upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'edited on Firestore', createdAt: T(1) } as ReminderDoc);
  await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-3', deviceId: SELF, title: 'three', updatedAt: T(40) } as unknown as WorkUnitDoc);
  m.deps.running = FS;
  m.deps.now = () => new Date(T(50));
  m.log.length = 0;
  m.said.length = 0;
  const r = await runBack(m.deps);
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.deepEqual(steps(m.said), ['1', '2', '3', '4', '5', '6', '7']);
  assert.deepEqual((await rows(m.s.plain)).cards, ['KAR-1', 'KAR-3']);
  assert.equal((await m.s.plain.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'edited on Firestore');
  assert.equal(await m.s.plain.devices().getMeta('left'), null, 'arriving takes the old note out');
  assert.equal(((await m.s.part.devices().getMeta('left')) as { at: string }).at, T(50));
  assert.deepEqual(envPlace(parseEnv(m.env())), PB);
  assert.deepEqual(fileChoice(readBoardSettings(m.dir)), { kind: 'pocketbase', at: T(50) });
  assert.equal(readSwitch(m.dir)?.back, true);
  assert.match(r.out.join('\n'), /The store chosen for all Macs is PocketBase again: each other Mac is asked to move with ks-flow store-switch --go\./);
});

test('--back after a failed move: it was undone already, so there is nothing to take back; an older build\'s record that stopped half way is cleaned up', async () => {
  const m = mac();
  await seed(m.s.plain);
  m.failures.writeEnv = ['EACCES: permission denied'];
  assert.equal((await runGo(m.deps, { carry: false })).code, 1);
  m.log.length = 0;
  const r = await runBack(m.deps);
  assert.equal(r.code, 1);
  assert.deepEqual(m.log, []);
  assert.match(r.err[0], /^The last move, to Firestore \(project ks-flow-test\), failed \(EACCES: permission denied\): this Mac stayed on PocketBase\. There is no move to take back\. Nothing was changed\.$/);
  // An older build's record of a move that stopped half way (the process died after meta/left was written and .env changed).
  const n = mac();
  await seed(n.s.plain);
  writeFileSync(n.envPath, rewriteEnv(n.env(), FS));
  await n.s.plain.devices().setMeta('left', { at: T(30), to: n.s.partId });
  writeFileSync(join(n.dir, SWITCH_FILE), JSON.stringify({ v: 1, from: PB, fromStore: n.s.plainId, to: FS, toStore: n.s.partId, bundle: null, state: 'moving', at: T(29), leftAt: T(30) }));
  writeCopyState(n.dir, 'copying', 'moving to Firestore (project ks-flow-test)', new Date(T(29)));
  // --go cleans it up first, and says to run --go again.
  const go = await runGo(n.deps, { carry: false });
  assert.equal(go.code, 1);
  assert.deepEqual(go.err, ['The earlier move was cleaned up. Run --go again to move.']);
  assert.deepEqual(envPlace(parseEnv(n.env())), PB);
  assert.equal(await n.s.plain.devices().getMeta('left'), null);
  assert.equal(readSwitch(n.dir)?.state, 'undone');
  assert.equal(readCopyState(n.dir)?.state, 'done', 'the older build\'s hold is opened with it');
  // A note from an earlier move (not this one's) stays.
  const o = mac();
  await o.s.plain.devices().setMeta('left', { at: T(5), to: o.s.partId });
  writeFileSync(join(o.dir, SWITCH_FILE), JSON.stringify({ v: 1, from: PB, fromStore: o.s.plainId, to: FS, toStore: o.s.partId, bundle: null, state: 'failed', at: T(29), leftAt: T(30) }));
  assert.equal((await runBack(o.deps)).code, 0);
  assert.equal(((await o.s.plain.devices().getMeta('left')) as { at: string }).at, T(5));
});

test('there and back again: a card released, a reminder changed and a row added on the new store all end right on the old one', async () => {
  const m = mac();
  await seed(m.s.plain);
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  const w = m.s.part.writer();
  await m.s.part.devices().deleteWorkUnit('KAR-2');
  await w.upsertWorkUnit(P, { unitId: 'KAR-3', deviceId: SELF, title: 'three', updatedAt: T(40) } as unknown as WorkUnitDoc);
  await w.upsertReminder(P, { uid: 'r1', projectId: P, kind: 'note', text: 'edited on Firestore', createdAt: T(1) } as ReminderDoc);
  await w.upsertReminder(P, { uid: 'r-new', projectId: P, kind: 'note', text: 'new', createdAt: T(41) } as ReminderDoc);
  // The person chooses PocketBase on the board; this Mac now runs on Firestore.
  writeBoardSettings(m.dir, { ...readBoardSettings(m.dir), store: choose(PB, T(45)) });
  m.deps.running = FS;
  m.deps.now = () => new Date(T(50));
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 0, r.err.join('\n'));
  const got = await rows(m.s.plain);
  assert.deepEqual(got, await rows(m.s.part));
  assert.deepEqual(got.cards, ['KAR-1', 'KAR-3'], 'the released card did not come back');
  assert.deepEqual(got.reminders, ['r-new', 'r1']);
  assert.equal((await m.s.plain.writer().getReminders(P)).find((x) => x.uid === 'r1')?.text, 'edited on Firestore');
  // The rows the exact import removed are kept in a file.
  assert.ok(readdirSync(join(m.dir, 'port')).some((f) => f.startsWith('removed-')));
});

test('A1: moved last week, .env put back, --go again → refused, the new store untouched; the daemon starting on the left store holds the gate, says store:left, writes nothing', async () => {
  const m = mac();
  await seed(m.s.plain);
  m.deps.now = () => new Date('2026-11-23T09:00:00.000Z');
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  // A week of work on Firestore.
  await m.s.part.writer().upsertReminder(P, { uid: 'r-week', projectId: P, kind: 'note', text: 'a week of notes', createdAt: T(60) } as ReminderDoc);
  await m.s.part.devices().deleteWorkUnit('KAR-2');
  // .env goes back (a stale editor buffer): this Mac runs on PocketBase again.
  writeFileSync(m.envPath, readFileSync(join(m.dir, ENV_BEFORE), 'utf8'));
  m.deps.running = PB;
  m.deps.now = () => new Date(T(90));
  const target = bytes(m.s.db);
  const old = bytes(m.s.plainDb);
  m.log.length = 0;
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.deepEqual(m.log, ['open pocketbase', 'close pocketbase'], 'refused at step 1: never stopped, never probed');
  assert.equal(bytes(m.s.db), target, 'the store it left for is untouched');
  assert.equal(bytes(m.s.plainDb), old);
  assert.deepEqual(r.err, [
    'This Mac left this store on 2026-11-23 for Firestore (project ks-flow-test). Its rows here are old.',
    'Nothing was changed.',
    `To work in Firestore (project ks-flow-test) again, put these store lines back in ${m.envPath}, then restart ks-flow (ks-flow restart):`,
    '  DB_PROVIDER=firestore',
    '  FIRESTORE_MODE=cloud',
    '  FIREBASE_PROJECT_ID=ks-flow-test',
    "To carry this store's rows into Firestore (project ks-flow-test) anyway, run: ks-flow store-switch --go --carry-this-store",
  ]);
  // The daemon starts on that store: one look, the gate held with its own sentence, the problem told, nothing written.
  const told: string[] = [];
  const held = await leftCheck({ devices: m.s.plain.devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: (s) => told.push(s) });
  assert.equal(held.state, 'held');
  const sentence = `This Mac started on a store it left on 2026-11-23. Nothing is written. Put the store lines back in ${m.envPath} (they are: DB_PROVIDER=firestore, FIRESTORE_MODE=cloud, FIREBASE_PROJECT_ID=ks-flow-test), or run: ks-flow store-switch --go --carry-this-store`;
  assert.deepEqual(told, [sentence]);
  const gate = readCopyState(m.dir);
  assert.equal(gate?.state, 'copying');
  assert.equal(gate?.sentence, sentence);
  assert.deepEqual(gate?.left, { at: '2026-11-23T09:00:00.000Z', to: 'Firestore (project ks-flow-test)' });
  // The board's and the CLIs' writes are held with that sentence (PocketBase is wrapped the same way, lib/db/index.ts).
  const cli = gatedProvider(m.s.plain, () => copyBlock(m.dir));
  await assert.rejects(cli.writer().upsertReminder(P, { uid: 'x', projectId: P, kind: 'note', createdAt: T(91) } as ReminderDoc), (e: Error) => e.message === `not written (${sentence})`);
  // Looking again (every minute) tells nobody twice and writes nothing.
  const again = await leftCheck({ devices: m.s.plain.devices(), dataDir: m.dir, envPath: m.envPath, held: true, problem: (s) => told.push(s) });
  assert.equal(again.state, 'held');
  assert.equal(told.length, 1);
  assert.equal(bytes(m.s.plainDb), old, 'nothing was written into the store it left');
  // A store with no note is clear.
  assert.deepEqual(await leftCheck({ devices: m.s.part.devices(), dataDir: tmpDir(), envPath: m.envPath, held: false, problem: () => assert.fail('no problem') }), { state: 'clear', opened: false });
});

/**
 * The store this Mac runs on, built the way src/store-switch.ts builds it: loadConfig() loads the data folder's
 * .env into the environment (lib/envfile.ts: for the store names a line there wins), configFromEnv(), then
 * runningPlace(cfg). Here the session still carries the store it moved to (B), as a long-lived shell would.
 * Only .env's lines are loaded (no Keychain, no ~/.config/ks); the environment is put back after.
 */
function cliRunning(envPath: string, sessionEnv: Record<string, string>): MovePlace {
  const saved = { ...process.env };
  try {
    Object.assign(process.env, sessionEnv);
    loadEnvFile(envPath);
    return runningPlace(configFromEnv());
  } finally {
    for (const k of Object.keys(process.env)) if (!(k in saved)) delete process.env[k];
    Object.assign(process.env, saved);
  }
}

test('the way out of a left store: moved A → B, .env put back to A, device.json still says B → the CLI runs on A; --status says A was left; --go refused with the lines to put back; --go --carry-this-store goes on at a terminal only', async () => {
  // The entry takes the store from this process's config, never from device.json.
  const entry = readFileSync(join(import.meta.dirname, '..', 'store-switch.ts'), 'utf8');
  assert.match(entry, /const cfg = loadConfig\(\);/);
  assert.match(entry, /const running: MovePlace = runningPlace\(cfg\);/);
  assert.ok(!entry.includes('readDeviceFile'), 'device.json decides nothing in the CLI');
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  assert.match(daemon, /const RUNNING: MovePlace = runningPlace\(cfg\);/, 'the daemon takes it from the same place');

  const setup = async () => {
    const m = mac();
    await seed(m.s.plain);
    m.deps.now = () => new Date('2026-11-23T09:00:00.000Z');
    assert.equal((await runGo(m.deps, { carry: false })).code, 0);
    // A week on B: a row made there, so both stores hold records of this Mac.
    await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-B', deviceId: SELF, title: 'made on B', updatedAt: T(70) } as unknown as WorkUnitDoc);
    // The daemon on B wrote device.json; then .env goes back to A and ks-flow restarts. The held daemon of an older
    // build never rewrote device.json, so it still says B.
    writeDeviceFile(m.dir, { deviceId: SELF, defaultName: 'Mac A', label: 'A', name: 'A', deviceCount: 2, store: FS });
    writeFileSync(m.envPath, readFileSync(join(m.dir, ENV_BEFORE), 'utf8'));
    m.deps.running = cliRunning(m.envPath, { DB_PROVIDER: 'firestore', FIRESTORE_MODE: 'cloud', FIREBASE_PROJECT_ID: 'ks-flow-test' });
    m.deps.now = () => new Date(T(90));
    m.log.length = 0;
    m.said.length = 0;
    return m;
  };
  const m = await setup();
  assert.deepEqual(m.deps.running, PB, '.env names A; the session and device.json name B');
  assert.deepEqual(readDeviceFile(m.dir)?.store, FS);

  // --status, its store read the way the entry reads it (the store it runs on: meta/left and meta/port).
  const status = {
    dataDir: m.dir,
    running: m.deps.running,
    envPath: m.envPath,
    readEnv: m.deps.readEnv,
    readStore: async () => {
      const st = await m.deps.open(m.deps.running);
      const dev = st.provider.devices();
      const out = { left: storeSwitch.parseLeft(await dev.getMeta('left')), port: await dev.getMeta('port') };
      await st.close();
      return out;
    },
  };
  const st = await runStoreSwitch(['--status'], { ...m.deps, status });
  assert.equal(st.code, 0);
  assert.ok(st.out.includes('This Mac runs on: PocketBase.'), st.out.join('\n'));
  assert.ok(st.out.includes('This store carries a note: this Mac left it on 2026-11-23 for Firestore (project ks-flow-test).'), st.out.join('\n'));
  assert.equal(st.out.at(-1), `Next: put the store lines back in ${m.envPath} (DB_PROVIDER=firestore, FIRESTORE_MODE=cloud, FIREBASE_PROJECT_ID=ks-flow-test) and restart ks-flow, or run: ks-flow store-switch --go --carry-this-store`);

  // --go: refused with the left sentence and the lines to put back; nothing changed.
  const a = bytes(m.s.db);
  const b = bytes(m.s.plainDb);
  m.log.length = 0;
  const go = await runStoreSwitch(['--go'], { ...m.deps, status });
  assert.equal(go.code, 1);
  assert.equal(go.err[0], 'This Mac left this store on 2026-11-23 for Firestore (project ks-flow-test). Its rows here are old.');
  assert.ok(go.err.includes('  DB_PROVIDER=firestore') && go.err.includes('  FIREBASE_PROJECT_ID=ks-flow-test'));
  assert.ok(!go.out.join('').includes('Nothing to do'));
  assert.deepEqual(m.log, ['open pocketbase', 'close pocketbase']);
  assert.equal(bytes(m.s.db), a);
  assert.equal(bytes(m.s.plainDb), b);

  // --go --carry-this-store without a terminal: refused, nothing opened.
  m.log.length = 0;
  const noTty = await runStoreSwitch(['--go', '--carry-this-store'], { ...m.deps, isTTY: false, status });
  assert.equal(noTty.code, 1);
  assert.deepEqual(noTty.err, ['A store move must be run by a person in a terminal on this Mac. Nothing was changed.']);
  assert.deepEqual(m.log, []);

  // At a (fake) terminal with a typed yes: it goes on; A's rows win in B (KAR-B is kept in the removed file).
  const c = await setup();
  c.deps.isTTY = true;
  c.deps.ask = async () => 'yes';
  const carry = await runStoreSwitch(['--go', '--carry-this-store'], { ...c.deps, status: { ...status, running: c.deps.running } });
  assert.equal(carry.code, 0, carry.err.join('\n'));
  assert.equal(carry.out[0], 'Moved: this Mac runs on Firestore (project ks-flow-test) now.');
  assert.deepEqual((await rows(c.s.part)).cards, ['KAR-1', 'KAR-2']);
  const removed = readdirSync(join(c.dir, 'port')).find((f) => f.startsWith('removed-'));
  assert.ok(removed && JSON.parse(readFileSync(join(c.dir, 'port', removed), 'utf8')).removed.workUnits.some((w: { unitId: string }) => w.unitId === 'KAR-B'));
});

test('a daemon held on a store it left writes device.json first: the store it started on with held: left, its label kept; then the gate', async () => {
  const m = mac();
  await m.s.plain.devices().setMeta('left', { at: '2026-11-23T09:00:00.000Z', to: m.s.partId });
  writeDeviceFile(m.dir, { deviceId: SELF, defaultName: 'Mac A', label: 'A', name: 'A', deviceCount: 2, store: FS });
  const self = { deviceId: SELF, defaultName: 'Mac A' };
  const r = await leftCheck({ devices: m.s.plain.devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => undefined, heldStore: { self, running: PB } });
  assert.equal(r.state, 'held');
  assert.deepEqual(readDeviceFile(m.dir), { deviceId: SELF, defaultName: 'Mac A', label: 'A', name: 'A', deviceCount: 2, store: { kind: 'pocketbase', project: null, held: 'left' } });
  assert.equal(readCopyState(m.dir)?.state, 'copying');
  // Before the gate: when store-copy.json cannot be written, device.json was written already.
  const n = mac();
  await n.s.plain.devices().setMeta('left', { at: '2026-11-23T09:00:00.000Z', to: n.s.partId });
  mkdirSync(join(n.dir, 'store-copy.json'));
  await assert.rejects(leftCheck({ devices: n.s.plain.devices(), dataDir: n.dir, envPath: n.envPath, held: false, problem: () => undefined, heldStore: { self, running: PB } }));
  assert.equal(readDeviceFile(n.dir)?.store?.held, 'left');
  // Looking again while held writes nothing more; a store with no note writes nothing.
  const o = mac();
  assert.deepEqual(await leftCheck({ devices: o.s.plain.devices(), dataDir: o.dir, envPath: o.envPath, held: false, problem: () => undefined, heldStore: { self, running: PB } }), { state: 'clear', opened: false });
  assert.equal(readDeviceFile(o.dir), null);
  // The daemon passes it, before it holds.
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  assert.match(daemon, /heldStore: \{ self: SELF, running: RUNNING,/);
});

test('the lines put back and ks-flow restarted: the new daemon finds no meta/left and opens a left-store hold it did not write, on both store kinds; a first copy’s or a move’s hold stays', async () => {
  for (const [leftStore, rightStore] of [['plain', 'part'], ['part', 'plain']] as const) {
    const m = mac();
    await m.s[leftStore].devices().setMeta('left', { at: '2026-11-23T09:00:00.000Z', to: m.s.partId });
    // The daemon that started on the store it left held the gate.
    const held = await leftCheck({ devices: m.s[leftStore].devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => undefined });
    assert.equal(held.state, 'held');
    assert.ok(copyBlock(m.dir), 'every CLI is held');
    // A NEW process (after "ks-flow restart"), on the right store: nothing to hold for, so the gate opens.
    const fresh = await leftCheck({ devices: m.s[rightStore].devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => assert.fail('nothing to hold') });
    assert.deepEqual(fresh, { state: 'clear', opened: true }, leftStore);
    assert.equal(readCopyState(m.dir)?.state, 'done');
    assert.equal(copyBlock(m.dir), null);
    // Again: nothing more to open.
    assert.deepEqual(await leftCheck({ devices: m.s[rightStore].devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => undefined }), { state: 'clear', opened: false });
  }
  // A `copying` of a first-start copy, of a move, or of the 0.9 check is not the left check's to open.
  const m = mac();
  for (const o of [{ reason: 'starting' }, { reason: 'moving to Firestore (project ks-flow-test)' }, { reason: 'this Mac ran ks-flow 0.9 after its copy', recopy: { copiedAt: T(1), lastSeenAt: T(5) }, sentence: 'x' }]) {
    writeCopyState(m.dir, 'copying', o.reason, new Date(T(10)), o);
    assert.deepEqual(await leftCheck({ devices: m.s.part.devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => undefined }), { state: 'clear', opened: false });
    assert.equal(readCopyState(m.dir)?.state, 'copying', o.reason);
  }
  // The decision alone: the file and which check.
  const file = (over: object) => ({ v: 1 as const, state: 'copying' as const, updatedAt: T(1), ...over });
  assert.equal(staleCheckHold(file({ left: { at: T(0), to: 'x' } }), 'left'), true);
  assert.equal(staleCheckHold(file({ left: { at: T(0), to: 'x' } }), 'recopy'), false);
  assert.equal(staleCheckHold(file({ recopy: { copiedAt: T(0), lastSeenAt: T(1) } }), 'recopy'), true);
  assert.equal(staleCheckHold(file({ reason: 'starting' }), 'left'), false);
  assert.equal(staleCheckHold({ ...file({ left: { at: T(0), to: 'x' } }), state: 'done' }, 'left'), false);
  assert.equal(staleCheckHold(null, 'left'), false);
});

test('ks-flow migrate-store is retired: two sentences and exit 2; its script is gone from the build', () => {
  const bin = readFileSync(join(import.meta.dirname, '..', '..', 'bin', 'ks-flow'), 'utf8');
  const i = bin.indexOf('  migrate-store)');
  assert.ok(i > 0);
  const body = bin.slice(i, bin.indexOf(';;', i));
  assert.match(body, /echo "ks-flow migrate-store is retired\." >&2/);
  assert.match(body, /echo "Choose the store on the board \(Settings → Store\), then run: ks-flow store-switch --go" >&2/);
  assert.match(body, /exit 2/);
  assert.ok(!body.includes('exec node'));
  assert.ok(!bin.includes('migrate-store [--write]'), 'not offered in the usage line');
  assert.ok(!bin.includes('#   ks-flow migrate-store'), 'not offered in the header');
  assert.equal(existsSync(join(import.meta.dirname, '..', 'migrate-pocketbase-to-firestore.ts')), false);
});

test('--carry-this-store: at a terminal it says what is replaced and needs a typed yes; without a terminal it is refused', async () => {
  const setup = async () => {
    const m = mac();
    await seed(m.s.plain);
    m.deps.now = () => new Date('2026-11-23T09:00:00.000Z');
    assert.equal((await runGo(m.deps, { carry: false })).code, 0);
    await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-NEW', deviceId: SELF, title: 'made on Firestore', updatedAt: T(70) } as unknown as WorkUnitDoc);
    writeFileSync(m.envPath, readFileSync(join(m.dir, ENV_BEFORE), 'utf8'));
    m.deps.running = PB;
    m.deps.now = () => new Date(T(90));
    m.log.length = 0;
    m.said.length = 0;
    return m;
  };
  // No terminal: refused at once.
  const a = await setup();
  a.deps.isTTY = false;
  const r0 = await runGo(a.deps, { carry: true });
  assert.equal(r0.code, 1);
  assert.deepEqual(a.log, []);
  assert.deepEqual(r0.err, ['A store move must be run by a person in a terminal on this Mac. Nothing was changed.']);
  // At a terminal, the person types something else: nothing is written; ks-flow runs again on the old store.
  const b = await setup();
  b.deps.isTTY = true;
  b.deps.ask = async () => 'y';
  const target = bytes(b.s.db);
  const no = await runGo(b.deps, { carry: true });
  assert.equal(no.code, 1);
  assert.equal(bytes(b.s.db), target);
  assert.deepEqual(envPlace(parseEnv(b.env())), PB);
  assert.equal(b.log.at(-1), 'start');
  assert.ok(b.said.some((l) => /This carries the rows of PocketBase, which this Mac left on 2026-11-23, into Firestore \(project ks-flow-test\)\. There:/.test(l)));
  assert.ok(b.said.some((l) => /workUnits: 0 to add, 0 to replace, 1 to remove/.test(l)), b.said.join('\n'));
  assert.match(no.err.join('\n'), /you did not type yes: the rows were not carried\./);
  // At a terminal, yes typed: the old store's rows win in the new store; KAR-NEW is removed (kept in a file).
  const c = await setup();
  c.deps.isTTY = true;
  const asked: string[] = [];
  c.deps.ask = async (q) => {
    asked.push(q);
    return 'yes';
  };
  const yes = await runGo(c.deps, { carry: true });
  assert.equal(yes.code, 0, yes.err.join('\n'));
  assert.equal(asked.length, 1, 'asked once more, and only once');
  assert.deepEqual((await rows(c.s.part)).cards, ['KAR-1', 'KAR-2']);
  assert.equal(((await c.s.plain.devices().getMeta('left')) as { at: string }).at, T(90));
});

test('the counts guard: stops before anything is written, prints the numbers, goes on only on a typed yes', async () => {
  const setup = async () => {
    const m = mac();
    await seed(m.s.plain);
    // The new store holds five cards of this Mac the incoming set does not have.
    for (let i = 10; i < 15; i++) await m.s.part.writer().upsertWorkUnit(P, { unitId: `KAR-${i}`, deviceId: SELF, title: 'old', updatedAt: T(0) } as unknown as WorkUnitDoc);
    return m;
  };
  const a = await setup();
  a.deps.ask = async () => '';
  const before = bytes(a.s.db);
  const r = await runGo(a.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.equal(bytes(a.s.db), before);
  assert.deepEqual(envPlace(parseEnv(a.env())), PB);
  assert.ok(a.said.includes('  workUnits: 2 to add, 0 to replace, 5 to remove (2 incoming, 5 there now)'), a.said.join('\n'));
  assert.match(r.err[0], /failed at step 4: you did not type yes: nothing was moved\./);
  assert.equal(a.log.at(-1), 'start');
  // At a terminal: "no" → nothing; "yes" → it goes on, the removed rows kept in a file.
  const b = await setup();
  b.deps.isTTY = true;
  b.deps.ask = async () => 'no';
  assert.equal((await runGo(b.deps, { carry: false })).code, 1);
  assert.equal((await rows(b.s.part)).cards.length, 5);
  const c = await setup();
  c.deps.isTTY = true;
  const r2 = await runGo(c.deps, { carry: false });
  assert.equal(r2.code, 0, r2.err.join('\n'));
  assert.deepEqual((await rows(c.s.part)).cards, ['KAR-1', 'KAR-2']);
  const removed = readdirSync(join(c.dir, 'port')).find((f) => f.startsWith('removed-'));
  assert.ok(removed);
  assert.equal(JSON.parse(readFileSync(join(c.dir, 'port', removed!), 'utf8')).removed.workUnits.length, 5);
});

test('a run without a terminal: --go and --back are refused before anything; --yes is gone (a usage error); --status needs none', async () => {
  const m = mac();
  await seed(m.s.plain);
  m.deps.isTTY = false;
  m.deps.confirm = async () => assert.fail('no question without a terminal');
  m.deps.ask = async () => assert.fail('no question without a terminal');
  const before = [bytes(m.s.plainDb), bytes(m.s.db), m.env()];
  for (const r of [await runGo(m.deps, { carry: false }), await runBack(m.deps)]) {
    assert.equal(r.code, 1);
    assert.deepEqual(r.err, ['A store move must be run by a person in a terminal on this Mac. Nothing was changed.']);
  }
  assert.deepEqual(m.log, []);
  assert.deepEqual([bytes(m.s.plainDb), bytes(m.s.db), m.env()], before);
  assert.equal(existsSync(join(m.dir, SWITCH_FILE)), false);
  assert.equal(existsSync(join(m.dir, 'store-move.lock')), false);
  const status = { dataDir: m.dir, running: PB, envPath: m.envPath, readEnv: m.deps.readEnv, readStore: async () => ({ left: null, port: null }) };
  for (const argv of [['--go', '--yes'], ['--back', '--yes']]) {
    const r = await runStoreSwitch(argv, { ...m.deps, status });
    assert.equal(r.code, 2, argv.join(' '));
    assert.match(r.err[0], /^--yes is gone: a store move asks its questions in a terminal, and a person answers them\.$/);
  }
  assert.equal((await runStoreSwitch(['--status'], { ...m.deps, status })).code, 0);
  assert.deepEqual(m.log, []);
});

test('step 1 refusals: no choice, already on it, .env names another store, no key, .env a link; each changes nothing', async () => {
  const none = mac({ choice: null });
  assert.deepEqual((await runGo(none.deps, { carry: false })).err, ['No store is chosen for all Macs yet, so there is nowhere to move. Choose one on the board: Settings → Store. Nothing was changed.']);
  const on = mac({ choice: choose(PB) });
  assert.deepEqual((await runGo(on.deps, { carry: false })).out, ['This Mac is already on PocketBase, the store chosen for all Macs. Nothing to do.']);
  // ks-flow runs on PocketBase, but .env names Firestore (edited, not restarted).
  const other = mac({ env: 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=ks-flow-test\n' });
  const o = await runGo(other.deps, { carry: false });
  assert.deepEqual(o.err, [
    `This Mac runs on PocketBase, but the store lines in its .env (${other.envPath}) name Firestore (project ks-flow-test).`,
    'Its .env has: DB_PROVIDER=firestore, FIRESTORE_MODE=cloud, FIREBASE_PROJECT_ID=ks-flow-test.',
    'For PocketBase they are: DB_PROVIDER=pocketbase.',
    'Put the lines of the store you work in into .env, restart ks-flow (ks-flow restart), then run this again. Nothing was changed.',
  ]);
  const nokey = mac({ env: ENV_PB });
  const k = await runGo(nokey.deps, { carry: false });
  assert.deepEqual(k.err, [`This Mac has no Firestore key. Put the path of the key file in FIRESTORE_CREDENTIALS in this Mac's ks-flow .env (${nokey.envPath}), then run this again.`, 'Nothing was changed.']);
  assert.ok(!k.err.join('').includes('firestore-key.json'), 'never the key path');
  const gone = mac({ env: `${ENV_PB}FIRESTORE_CREDENTIALS=/nowhere/secret-key.json\n` });
  const g = await runGo(gone.deps, { carry: false });
  assert.match(g.err[0], /^The Firestore key file that FIRESTORE_CREDENTIALS names in this Mac's ks-flow \.env \(.*\) is not there\./);
  assert.ok(!g.err.join('').includes('secret-key'), 'never the key path');
  const linked = mac();
  const real = join(linked.dir, 'real.env');
  writeFileSync(real, linked.env());
  const { rmSync } = await import('node:fs');
  rmSync(linked.envPath);
  symlinkSync(real, linked.envPath);
  assert.match((await runGo(linked.deps, { carry: false })).err[0], /is a link to another file\. ks-flow does not rewrite a link\./);
  for (const x of [none, on, other, nokey, gone, linked]) assert.equal(x.log.includes('stop'), false);
});

test('bundles: the last three port/switch-* are kept after a move, older ones deleted', async () => {
  const m = mac();
  await seed(m.s.plain);
  mkdirSync(join(m.dir, 'port'), { recursive: true });
  for (const t of ['2026-11-01', '2026-11-02', '2026-11-03', '2026-11-04']) mkdirSync(join(m.dir, 'port', `switch-${t}T00-00-00-000Z`));
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  const left = readdirSync(join(m.dir, 'port')).filter((n) => n.startsWith('switch-')).sort();
  assert.deepEqual(left, ['switch-2026-11-03T00-00-00-000Z', 'switch-2026-11-04T00-00-00-000Z', `switch-${T(20).replace(/[:.]/g, '-')}`]);
});

test('--status: the choice, this Mac, the last move, the note, what to run next; --json; usage', async () => {
  const m = mac();
  const status = (read: Awaited<ReturnType<MoveDeps['open']>> | null, err?: string) => ({
    dataDir: m.dir,
    running: m.deps.running,
    envPath: m.envPath,
    readEnv: m.deps.readEnv,
    readStore: async () => (err ? { error: err } : { left: storeSwitch.parseLeft(await read!.provider.devices().getMeta('left')), port: await read!.provider.devices().getMeta('port') }),
  });
  const plain = { provider: m.s.plain, identity: m.s.plainId, close: async () => undefined };
  let r = await runStoreSwitch(['--status'], { ...m.deps, status: status(plain) });
  assert.equal(r.code, 0);
  assert.deepEqual(r.out, [
    'The store chosen for all Macs: Firestore (project ks-flow-test) (chosen 2026-11-30 09:00:01 UTC).',
    'This Mac runs on: PocketBase.',
    'Last move: none on this Mac.',
    'This store carries no note that this Mac left it.',
    'Next: ks-flow store-switch --go',
  ]);
  await m.s.plain.devices().setMeta('left', { at: '2026-11-23T09:00:00.000Z', to: m.s.partId });
  r = await runStoreSwitch(['--status', '--json'], { ...m.deps, status: status(plain) });
  const j = JSON.parse(r.out[0]) as { left: { at: string }; next: string; onChoice: boolean };
  assert.equal(j.left.at, '2026-11-23T09:00:00.000Z');
  assert.equal(j.onChoice, false);
  assert.match(j.next, /put the store lines back in .*\.env \(DB_PROVIDER=firestore, FIRESTORE_MODE=cloud, FIREBASE_PROJECT_ID=ks-flow-test\) and restart ks-flow, or run: ks-flow store-switch --go --carry-this-store/);
  r = await runStoreSwitch(['--status'], { ...m.deps, status: status(null, 'PocketBase does not answer (ks-flow is not running)') });
  assert.ok(r.out.includes('The store could not be read now: PocketBase does not answer (ks-flow is not running).'));
  // The daemon held on a store this Mac left (store-copy.json): said even when the store cannot be read now.
  await leftCheck({ devices: m.s.plain.devices(), dataDir: m.dir, envPath: m.envPath, held: false, problem: () => undefined });
  r = await runStoreSwitch(['--status'], { ...m.deps, status: status(null, 'PocketBase does not answer (ks-flow is not running)') });
  assert.ok(r.out.includes('Its daemon found a note there: this Mac left it on 2026-11-23 for Firestore (project ks-flow-test). It writes nothing there.'), r.out.join('\n'));
  assert.match(r.out.at(-1)!, /^Next: put the store lines back in .*\.env and restart ks-flow, or run: ks-flow store-switch --go --carry-this-store$/);
  for (const bad of [[], ['--status', '--go'], ['--nope'], ['--status', '--yes'], ['--back', '--carry-this-store'], ['--go', '--json']]) assert.equal((await runStoreSwitch(bad, { ...m.deps, status: status(plain) })).code, 2, bad.join(' '));
});

test('an exact import is reached from exactly two places: the move and recopy; never a master take-over (section 33), never port-store import, never the daemon’s own first copy', () => {
  const root = join(import.meta.dirname, '..');
  const found: string[] = [];
  const walk = (dir: string): void => {
    for (const name of readdirSync(dir)) {
      if (name === 'node_modules' || name === 'dist') continue;
      const p = join(dir, name);
      if (statSync(p).isDirectory()) walk(p);
      else if (name.endsWith('.ts') && !name.endsWith('.test.ts') && /mode: 'exact'/.test(readFileSync(p, 'utf8'))) found.push(p.slice(root.length + 1));
    }
  };
  walk(root);
  assert.deepEqual(found.sort(), ['lib/first-copy.ts', 'lib/store-switch.ts']);
  // first-copy.ts: only recopyFromFlat asks the copier for `exact`; firstCopy asks for a merge.
  const fc = readFileSync(join(root, 'lib', 'first-copy.ts'), 'utf8');
  assert.equal(fc.match(/mode: 'exact'/g)?.length, 1);
  const recopyFn = fc.slice(fc.indexOf('export async function recopyFromFlat'));
  assert.match(recopyFn.slice(0, recopyFn.indexOf('\n}\n')), /copyPass\(o, \{ mode: 'exact', write: o\.write, daemonSign: o\.daemonSign \}\)/);
  const firstFn = fc.slice(fc.indexOf('export async function firstCopy'));
  const firstBody = firstFn.slice(0, firstFn.indexOf('\n}\n'));
  assert.match(firstBody, /copyPass\(o, \{ mode: 'merge', write: true \}\)/);
  assert.ok(!firstBody.includes("'exact'"));
  // The daemon never reaches recopy; port-store import passes no mode.
  const daemon = readFileSync(join(root, 'daemon.ts'), 'utf8');
  assert.ok(!/recopyFromFlat|runRecopy/.test(daemon));
  const ps = readFileSync(join(root, 'lib', 'port-store.ts'), 'utf8');
  const run = ps.slice(ps.indexOf('export async function runPortStore'), ps.indexOf('async function runUnmark'));
  assert.ok(!/mode:/.test(run), 'port-store import merges');
  // master-takeover.ts: never exact (section 33): no mode, no exact collections; importPerson takes the default merge.
  const mt = readFileSync(join(root, 'lib', 'master-takeover.ts'), 'utf8');
  assert.ok(!/mode: '|exactColls|exact: true|addColls/.test(mt));
});
