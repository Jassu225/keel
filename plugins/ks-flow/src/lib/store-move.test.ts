// The store move rebuilt around one lock and a journal (docs/ks-flow-links-spec.md
// section 26, "The designer's decisions on part 2b"): a move stopped dead at
// every act of its journal, before it and after it, then what the daemon, the
// CLIs, the first-start copy and `--back` do; two moves at once; the daemon
// coming back while a move runs; the outbox; the guards; the move's own
// PocketBase. Two memory stores stand in for the two kinds (lib/fixtures/move-kit.test.ts).
// A kill is a move that stops at a journal write and never goes on (no catch
// block, no signal handler runs), after which this process forgets the lock it
// took, as a dead process would; the real thing, a child process and SIGKILL,
// is in store-move-child.test.ts. Nothing here touches launchd, a real store,
// a real data folder or a real .env.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { allowCopyWrites, copyBlock, copyHold, forgetPortReads, gatedProvider, writeCopyState } from './copy-gate.js';
import { MemoryDocDb } from './db/docdb.js';
import { legacyEntryVerdict, Outbox, type DocStore, type StoreOp } from './db/outbox.js';
import { directWrites } from './db/providers/firestore.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './db/rooted.js';
import type { DbProvider, DocDb, ReminderDoc, WorkUnitDoc } from './db/types.js';
import { firstCopy } from './first-copy.js';
import { NOT_STARTED_SENTENCE, NOT_STOPPED_SENTENCE, undoFromJournal, type Journal } from './move-journal.js';
import { forgetOwnLocks, lockPath, MOVING_SENTENCE, moveBlock, moveLockCheck, movingProblemText, readLock, releaseLock, takeLock, takeOverLock, type HeldLock } from './move-lock.js';
import { pocketbaseForMove, refreshMigrations } from './move-pocketbase.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import type { StoreIdentity } from './port-store.js';
import { readBoardSettings, writeBoardSettings } from './sharedsettings.js';
import { ANOTHER_CLEANUP_SENTENCE, envPlace, fileChoice, parseEnv, readSwitch, restoredSource, runBack, runGo, SWITCH_FILE, type ActName, type MoveControl } from './store-switch.js';
import { bytes, choose, FS, mac, P, PB, rows, seed, SELF, stores, T, type Mac } from './fixtures/move-kit.test.js';

after(cleanTmp);
afterEach(() => {
  forgetOwnLocks();
  allowCopyWrites(false);
  forgetPortReads();
});

const PREFIX = devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF);
const LOCK = 'store-move.lock';

/** Every act of a --go, in order, before it and after it. */
const GO_ACTS: Array<[ActName, 'about' | 'done']> = (
  ['lockTaken', 'stopped', 'exported', 'envRewritten', 'importStarted', 'importDone', 'targetPortWritten', 'targetLeftRemoved', 'sourceLeftWritten', 'started'] as ActName[]
).flatMap((a) => [
  [a, 'about'],
  [a, 'done'],
] as Array<[ActName, 'about' | 'done']>);

/** The move stops dead at `act`/`state` (the journal was just written) and never goes on; then this process forgets its lock, as a dead one would. */
async function killAt(m: Mac, act: ActName, state: 'about' | 'done', run: (m: Mac) => Promise<unknown> = (x) => runGo(x.deps, { carry: false })): Promise<void> {
  let reached!: () => void;
  const there = new Promise<void>((r) => (reached = r));
  m.deps.checkpoint = (a, s) => {
    if (a !== act || s !== state) return;
    reached();
    return new Promise<void>(() => undefined);
  };
  void run(m);
  await there;
  m.deps.checkpoint = undefined;
  forgetOwnLocks();
}

/**
 * A Mac on PocketBase whose target (this device's Firestore part) it left once
 * already: the part carries `meta/left` and the `meta/port` of that earlier move,
 * and a stale card; PocketBase carries the `meta/port` of the move back.
 * `fresh`: the part holds nothing at all (as a part nothing ever filled).
 */
async function setup(fresh = false): Promise<{ m: Mac; oldBytes: string; partNotes: { left: unknown; port: unknown } }> {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  if (!fresh) {
    await m.s.part.devices().setMeta('port', { from: 'switch', at: T(2), fromStore: m.s.plainId, deviceId: SELF });
    await m.s.part.devices().setMeta('left', { at: T(3), to: m.s.plainId });
    await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-OLD', deviceId: SELF, title: 'stale', updatedAt: T(2) } as unknown as WorkUnitDoc);
    await m.s.plain.devices().setMeta('port', { from: 'switch', at: T(3), fromStore: m.s.partId, deviceId: SELF });
  }
  // The flat layout of the same database holds a row of this Mac (what a first-start copy would bring).
  await m.s.db.write([{ op: 'set', path: 'workUnits/KAR-FLAT', data: { unitId: 'KAR-FLAT', deviceId: SELF, title: 'flat', updatedAt: T(1) } }]);
  return { m, oldBytes: bytes(m.s.plainDb), partNotes: { left: await m.s.part.devices().getMeta('left'), port: await m.s.part.devices().getMeta('port') } };
}

/** The part of the database as a daemon's Firestore provider would write it: every write (create and transact too) asks the copy gate first. */
function gatedPart(db: MemoryDocDb, dir: string): DbProvider {
  const hold = (): Promise<string | null> => copyHold(dir, { prefix: PREFIX, probe: async () => (await db.get(`${PREFIX}/meta/port`)) !== null });
  const gate = async (): Promise<void> => {
    const why = await hold();
    if (why) throw new Error(`not written (${why})`);
  };
  const gated: DocDb = {
    get: (p) => db.get(p),
    list: (c, f, w, o) => db.list(c, f, w, o),
    create: async (p, d) => (await gate(), db.create(p, d)),
    write: async (ops: StoreOp[]) => (await gate(), db.write(ops)),
    transact: async (p, fn) => (await gate(), db.transact(p, fn)),
    watch: db.watch.bind(db),
    watchDoc: db.watchDoc.bind(db),
  };
  return createMemoryProvider({ db: gated as unknown as MemoryDocDb, prefix: PREFIX });
}

const RELEASE = { version: '0.10.0', schemaVersion: 2, dev: false, devReason: null };

/** Everything that must hold while the lock of a dead move is there. */
async function heldEverywhere(m: Mac): Promise<void> {
  const dir = m.dir;
  assert.ok(existsSync(join(dir, LOCK)), 'the lock is there');
  // The daemon's start check holds, and looking writes nothing.
  const files = readdirSync(dir).sort();
  const before = [bytes(m.s.plainDb), bytes(m.s.db)];
  const c = moveLockCheck(dir, () => false);
  assert.equal(c.state, 'held');
  assert.match((c as { sentence: string }).sentence, /^A store move is running, or stopped half way, on this Mac\. If no move is running, run: ks-flow store-switch --back \(The move started .* Its process \(\d+\) is not running any more\.\)$/);
  assert.deepEqual(readdirSync(dir).sort(), files);
  // A CLI's write is refused with the sentence, on both store kinds (PocketBase: the wrapper; Firestore: the outbox's gate).
  const cli = gatedProvider(m.s.plain, () => copyBlock(dir));
  await assert.rejects(cli.writer().upsertReminder(P, { uid: 'x', projectId: P, kind: 'note', createdAt: T(91) } as ReminderDoc), (e: Error) => e.message === `not written (${MOVING_SENTENCE})`);
  assert.equal(await copyHold(dir, { prefix: PREFIX, probe: async () => true }), MOVING_SENTENCE);
  // Even the daemon's own writes (allowCopyWrites) are held by the lock.
  allowCopyWrites(true);
  assert.equal(copyBlock(dir), MOVING_SENTENCE);
  // A first-start copy into the (maybe half-filled) Firestore part writes nothing there.
  const r = await firstCopy({
    flat: createMemoryProvider({ db: m.s.db }),
    part: gatedPart(m.s.db, dir),
    self: SELF,
    projectId: P,
    dataDir: dir,
    code: RELEASE,
    outbox: null,
    flatIdentity: { provider: 'memory', id: 'db', root: '' },
    partIdentity: m.s.partId,
  }).catch((e: Error) => ({ state: 'waiting' as const, reason: e.message }));
  allowCopyWrites(false);
  assert.notEqual(r.state, 'copied');
  assert.deepEqual([bytes(m.s.plainDb), bytes(m.s.db)], before, 'nothing was written anywhere');
  assert.equal(await m.s.part.devices().getWorkUnit('KAR-FLAT'), null);
}

for (const fresh of [false, true]) {
  for (const [act, state] of GO_ACTS) {
    test(`killed at ${act} (${state})${fresh ? ', into a part nothing filled' : ''}: held everywhere; --back puts everything back once; again changes nothing; a new --go then fills the target exactly`, async () => {
      const { m, oldBytes, partNotes } = await setup(fresh);
      await killAt(m, act, state);
      await heldEverywhere(m);
      if (!fresh && act === 'targetPortWritten' && state === 'done') {
        assert.equal(((await m.s.part.devices().getMeta('port')) as { at: string }).at, T(20), 'the move wrote its meta/port');
      }
      // --back, in a new process: the lock's process is gone.
      m.log.length = 0;
      m.said.length = 0;
      m.deps.now = () => new Date(T(40));
      const r = await runBack(m.deps);
      assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
      assert.equal(existsSync(join(m.dir, LOCK)), false, 'the lock is gone');
      if (act === 'started' && state === 'done') {
        // The move had finished: nothing is undone, ks-flow goes on on the new store.
        assert.deepEqual(m.log, []);
        assert.deepEqual(envPlace(parseEnv(m.env())), FS);
        assert.equal(readSwitch(m.dir)?.state, 'done');
        assert.match(r.out[0], /^The move to Firestore \(project ks-flow-test\) had finished; only its lock was left\. It is removed/);
        assert.deepEqual(await rows(m.s.part), await rows(m.s.plain));
        return;
      }
      assert.deepEqual(envPlace(parseEnv(m.env())), PB, 'the store lines name the store it left');
      assert.equal(bytes(m.s.plainDb), oldBytes, 'the old store is byte for byte as before the move');
      assert.deepEqual({ left: await m.s.part.devices().getMeta('left'), port: await m.s.part.devices().getMeta('port') }, partNotes, 'the notes of the target are as they were');
      if (act === 'lockTaken') {
        // Killed before it stopped ks-flow: the undo does not start it (spec section 32, item 3).
        assert.ok(!m.log.includes('start') && !m.log.includes('stop'), m.log.join(', '));
        assert.ok(r.out.includes(NOT_STOPPED_SENTENCE), r.out.join('\n'));
      } else {
        assert.equal(m.log.filter((l) => l === 'start').length, 1, 'started once');
        assert.equal(m.log.at(-1), 'start');
      }
      if (act === 'started') assert.deepEqual(m.log.slice(0, 1), ['stop'], 'what started on the new store is stopped first');
      assert.equal(readSwitch(m.dir)?.state ?? 'none', act === 'lockTaken' && state === 'about' ? 'none' : 'undone');
      assert.ok(r.out.some((l) => /^This Mac runs on PocketBase/.test(l)), r.out.join('\n'));
      // A second --back changes nothing.
      const snap = [bytes(m.s.plainDb), bytes(m.s.db), m.env()];
      m.log.length = 0;
      const again = await runBack(m.deps);
      assert.equal(again.code, 1);
      assert.deepEqual(m.log, []);
      assert.deepEqual([bytes(m.s.plainDb), bytes(m.s.db), m.env()], snap);
      // A new --go completes; the target then holds exactly the source's rows.
      m.deps.now = () => new Date(T(60));
      const go = await runGo(m.deps, { carry: false });
      assert.equal(go.code, 0, [...go.out, ...go.err].join('\n'));
      assert.deepEqual(await rows(m.s.part), await rows(m.s.plain));
      assert.deepEqual((await rows(m.s.part)).cards, ['KAR-1', 'KAR-2']);
      assert.equal(existsSync(join(m.dir, LOCK)), false);
    });
  }
}

test('killed at choiceWritten of a --back (about and done): the shared choice goes back to what it was, the lines to the store it left', async () => {
  for (const state of ['about', 'done'] as const) {
    const m = mac({ dir: tmpDir() });
    await seed(m.s.plain);
    assert.equal((await runGo(m.deps, { carry: false })).code, 0);
    m.deps.running = FS;
    m.deps.now = () => new Date(T(50));
    const choiceBefore = fileChoice(readBoardSettings(m.dir));
    const partBefore = bytes(m.s.db, [`${PREFIX}/meta/left`]);
    await killAt(m, 'choiceWritten', state, (x) => runBack(x.deps));
    await heldEverywhere(m);
    if (state === 'done') assert.deepEqual(fileChoice(readBoardSettings(m.dir)), { kind: 'pocketbase', at: T(50) });
    m.log.length = 0;
    const r = await runBack(m.deps);
    assert.equal(r.code, 0, r.err.join('\n'));
    assert.deepEqual(fileChoice(readBoardSettings(m.dir)), choiceBefore, 'the choice is what it was');
    assert.deepEqual(envPlace(parseEnv(m.env())), FS);
    assert.equal(await m.s.part.devices().getMeta('left'), null, 'the note the move wrote into the store it left is out again');
    assert.equal(bytes(m.s.db, [`${PREFIX}/meta/left`]), partBefore);
    assert.deepEqual(m.log.filter((l) => l === 'start'), ['start']);
  }
});

test('the daemon coming back while a move runs: at every act the start check holds; a CLI write in another process after the lock and before the export is refused', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  const seen: string[] = [];
  let cli: string | null = null;
  m.deps.checkpoint = (act, state) => {
    if (act === 'started' && state === 'done') return;
    const c = moveLockCheck(m.dir);
    seen.push(`${act}:${state}:${c.state}`);
    if (act === 'stopped' && state === 'done') {
      // Another process (a CLI): the copy gate of that process reads the lock.
      const code = `import { copyBlock, gatedProvider } from './lib/copy-gate.ts';
import { createMemoryProvider } from './lib/db/providers/memory.ts';
const p = gatedProvider(createMemoryProvider(), () => copyBlock(process.argv[1]));
p.writer().upsertReminder('proj', { uid: 'x', projectId: 'proj', kind: 'note', createdAt: '2026-11-30T09:00:00Z' }).then(() => console.log('WRITTEN'), (e) => console.log(e.message));`;
      const r = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', code, m.dir], {
        cwd: join(import.meta.dirname, '..'),
        encoding: 'utf8',
        env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpDir(), KS_CONFIG_DIR: tmpDir(), KS_FLOW_DATA: m.dir, KS_MEMORY_DIR: '' },
        timeout: 30_000,
      });
      cli = r.stdout.trim() || r.stderr.trim();
    }
  };
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 0, r.err.join('\n'));
  assert.ok(seen.length >= 18);
  assert.ok(seen.every((s) => s.endsWith(':held')), seen.join(', '));
  assert.equal(cli, `not written (${MOVING_SENTENCE})`);
  // The move's own process passes: it took the lock. After the move, nothing holds.
  assert.equal(moveLockCheck(m.dir).state, 'clear');
  assert.equal(copyBlock(m.dir), null);
});

test('two --go at once: one takes the lock, the other refuses; nothing is corrupted', async () => {
  const s = stores();
  await seed(s.plain);
  const dir = tmpDir();
  const a = mac({ dir, s });
  const b = mac({ dir, s, fresh: false });
  // Both processes live (here: this one).
  a.deps.alive = () => true;
  b.deps.alive = () => true;
  const [ra, rb] = await Promise.all([runGo(a.deps, { carry: false }), runGo(b.deps, { carry: false })]);
  const codes = [ra.code, rb.code].sort();
  assert.deepEqual(codes, [0, 1], JSON.stringify([ra, rb]));
  const lost = ra.code === 1 ? ra : rb;
  assert.match(lost.err[0], /^A store move is already running on this Mac/);
  assert.ok(!(ra.code === 1 ? a : b).log.includes('stop'), 'the loser never stopped ks-flow');
  assert.equal(readSwitch(dir)?.state, 'done');
  assert.deepEqual(await rows(s.part), await rows(s.plain));
  assert.equal(existsSync(join(dir, LOCK)), false);
  // A lock whose process lives: refused at once, nothing changed.
  const c = mac({ dir: tmpDir() });
  await seed(c.s.plain);
  assert.ok(takeLock(c.dir, { v: 1, pid: 4242, at: T(5), from: PB, to: FS }).ok);
  c.deps.alive = (pid) => pid === 4242;
  const before = [bytes(c.s.plainDb), bytes(c.s.db), c.env()];
  const r = await runGo(c.deps, { carry: false });
  assert.deepEqual(r.err, ['A store move is already running on this Mac (started 2026-11-30 09:00:05 UTC).', 'Nothing was changed. Wait until it ends.']);
  assert.deepEqual(c.log, []);
  assert.deepEqual([bytes(c.s.plainDb), bytes(c.s.db), c.env()], before);
  assert.equal((await runBack(c.deps)).err[0], 'A store move is already running on this Mac (started 2026-11-30 09:00:05 UTC).');
});

test('a new --go that finds a move that stopped half way cleans it up first and says to run --go again', async () => {
  const { m, oldBytes } = await setup();
  await killAt(m, 'importStarted', 'done');
  m.log.length = 0;
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.deepEqual(r.err, ['The earlier move was cleaned up. Run --go again to move.']);
  assert.ok(r.out.includes('Firestore (project ks-flow-test) may now hold some of this Mac\'s rows; nothing reads them there until this Mac moves there again.'), r.out.join('\n'));
  assert.deepEqual(m.log.filter((l) => l === 'start'), ['start']);
  assert.ok(!m.log.includes('writeEnv') || envPlace(parseEnv(m.env())).kind === 'pocketbase');
  assert.equal(bytes(m.s.plainDb), oldBytes);
  // At the clean-up's question, no: nothing changes, the lock stays.
  const n = await setup();
  await killAt(n.m, 'envRewritten', 'done');
  n.m.deps.confirm = async () => false;
  const no = await runBack(n.m.deps);
  assert.equal(no.code, 1);
  assert.ok(existsSync(join(n.m.dir, LOCK)));
  assert.deepEqual(envPlace(parseEnv(n.m.env())), FS);
});

test('an undo that cannot put a note back keeps the lock and the journal moving; running --back again finishes it', async () => {
  const { m, oldBytes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  m.failures.open = [null, 'the store does not answer'];
  m.log.length = 0;
  const r = await runBack(m.deps);
  assert.equal(r.code, 1);
  assert.ok(existsSync(join(m.dir, LOCK)), 'the lock stays');
  assert.equal(readSwitch(m.dir)?.state, 'moving');
  assert.ok(r.out.some((l) => /could not be put back \(the store does not answer\)\. Run this again when that store answers: ks-flow store-switch --back/.test(l)), r.out.join('\n'));
  m.log.length = 0;
  const again = await runBack(m.deps);
  assert.equal(again.code, 0, again.out.join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.equal(bytes(m.s.plainDb), oldBytes);
  assert.deepEqual(envPlace(parseEnv(m.env())), PB);
});

test('the lock: created whole or not at all; a second one is refused; the sentence says whether the move still runs; the gate passes only its own process', () => {
  const dir = tmpDir();
  const lock = { v: 1 as const, pid: 77, at: T(1), from: PB, to: FS };
  assert.deepEqual(takeLock(dir, lock), { ok: true });
  assert.equal(moveBlock(dir), null, 'this process took it');
  assert.deepEqual(takeLock(dir, { ...lock, pid: 78 }), { ok: false, other: lock });
  assert.deepEqual(readLock(dir), { state: 'held', lock });
  assert.ok(!readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temp file left');
  forgetOwnLocks();
  assert.equal(moveBlock(dir), MOVING_SENTENCE);
  assert.equal(movingProblemText(lock, true), `${MOVING_SENTENCE} (The move started 2026-11-30 09:00:01 UTC. Its process (77) is still running.)`);
  // A lock that cannot be read is still a lock.
  const d2 = tmpDir();
  writeFileSync(lockPath(d2), 'not json');
  assert.deepEqual(readLock(d2), { state: 'held', lock: null });
  assert.equal(moveLockCheck(d2).state, 'held');
  assert.equal(moveBlock(d2), MOVING_SENTENCE);
});

test('the daemon: the lock is the very first thing it looks at (before PocketBase starts and before storeReady\'s other checks), every 30 seconds, with a notice', () => {
  const daemon = readFileSync(join(import.meta.dirname, '..', 'daemon.ts'), 'utf8');
  const main = daemon.slice(daemon.indexOf('async function main()'));
  assert.ok(main.indexOf('await holdOnMoveLock();') < main.indexOf('startPocketbase('), 'held before PocketBase starts');
  const ready = daemon.slice(daemon.indexOf('async function storeReady()'));
  assert.match(ready, /^async function storeReady\(\): Promise<void> \{\n {2}\/\/ [^\n]*\n {2}await holdOnMoveLock\(\);/);
  const hold = daemon.slice(daemon.indexOf('async function holdOnMoveLock()'));
  assert.match(hold.slice(0, 800), /key: 'store:moving',\n {4}everyMs: 30_000,/);
  assert.match(hold.slice(0, 800), /problem\('store:moving', 'Store move', c\.sentence\);/);
});

test('the move writes no store-copy.json, and a copying an older build\'s move left is opened once no lock is there; a first copy\'s is not', async () => {
  const lib = readFileSync(join(import.meta.dirname, 'store-switch.ts'), 'utf8');
  assert.ok(!/writeCopyState\(d\.dataDir/.test(lib), 'the move never writes the gate file');
  const dir = tmpDir();
  const { openStaleMoveHold, readCopyState } = await import('./copy-gate.js');
  writeCopyState(dir, 'copying', 'moving to Firestore (project x)', new Date(T(1)));
  assert.equal(openStaleMoveHold(dir), true);
  assert.equal(readCopyState(dir)?.state, 'done');
  writeCopyState(dir, 'copying', 'starting', new Date(T(1)));
  assert.equal(openStaleMoveHold(dir), false);
  assert.equal(readCopyState(dir)?.state, 'copying');
});

// ── the outbox ────────────────────────────────────────────────────────────────

test('the move writes straight to the store: a write that fails throws and nothing is queued; the set-aside is gone', async () => {
  const dir = tmpDir();
  const failing: DocStore = { apply: async () => Promise.reject(Object.assign(new Error('getaddrinfo ENOTFOUND firestore.googleapis.com'), { code: 'ENOTFOUND' })) };
  await assert.rejects(directWrites(failing, dir).write([{ op: 'set', path: 'a/b', data: {} }]), /ENOTFOUND/);
  const slow: DocStore = { apply: () => new Promise(() => undefined) };
  await assert.rejects(directWrites(slow, dir, 50).write([{ op: 'set', path: 'a/b', data: {} }]), /did not answer/);
  assert.equal(existsSync(join(dir, 'outbox')), false, 'nothing queued');
  // Its own lock passes it; another process's lock holds it.
  assert.ok(takeLock(dir, { v: 1, pid: 1, at: T(1), from: PB, to: FS }).ok);
  const ok: StoreOp[] = [];
  await directWrites({ apply: async (ops) => void ok.push(...ops) }, dir).write([{ op: 'set', path: 'a/b', data: {} }]);
  assert.equal(ok.length, 1);
  forgetOwnLocks();
  await assert.rejects(directWrites({ apply: async () => undefined }, dir).write([{ op: 'set', path: 'a/b', data: {} }]), new RegExp(MOVING_SENTENCE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
  const entry = readFileSync(join(import.meta.dirname, '..', 'store-switch.ts'), 'utf8');
  assert.match(entry, /createFirestoreProvider\(c, \{ deviceId: self, direct: true \}\)/);
  for (const src of [entry, readFileSync(join(import.meta.dirname, 'store-switch.ts'), 'utf8')]) {
    assert.ok(!src.includes('setAsideOutbox') && !src.includes('outbox-not-sent') && !src.includes('allowCopyWrites'));
  }
});

test('outbox entries name their store: one of another store goes to failed/ (one log line), never sent; an entry with no name is sent only with no lock and no move since it was written', async () => {
  const dir = tmpDir();
  const sent: StoreOp[] = [];
  const store: DocStore = { apply: async (ops) => void sent.push(...ops) };
  const here = { provider: 'firestore', project: 'p-new', mode: 'cloud', root: PREFIX };
  const logs: string[] = [];
  let moveAt: string | null = null;
  let lockThere = false;
  const ob = new Outbox(join(dir, 'outbox'), store, { store: here, settleMs: 0, log: (...a) => logs.push(a.join(' ')), legacy: (e) => legacyEntryVerdict(e.at, { lockThere, lastMoveAt: moveAt }) });
  const put = (name: string, entry: object): void => {
    mkdirSync(join(dir, 'outbox'), { recursive: true });
    writeFileSync(join(dir, 'outbox', name), JSON.stringify({ op: 'set', data: {}, reason: 'network', ...entry }));
  };
  put('1-a.json', { path: `${PREFIX}/reminders/a`, at: T(1), store: { provider: 'firestore', project: 'p-old', mode: 'cloud', root: PREFIX } });
  put('2-b.json', { path: `${PREFIX}/reminders/b`, at: T(2), store: { provider: 'firestore', project: 'p-old', mode: 'cloud', root: PREFIX } });
  put('3-c.json', { path: `${PREFIX}/reminders/c`, at: T(3), store: here });
  const r = await ob.flush();
  assert.equal(r.failed, 2);
  assert.deepEqual(sent.map((o) => o.path), [`${PREFIX}/reminders/c`]);
  assert.deepEqual(readdirSync(join(dir, 'outbox', 'failed')).sort(), ['1-a.json', '2-b.json']);
  assert.equal(logs.filter((l) => l.includes('another store')).length, 1, 'one line for both');
  // A new entry carries the store it was written for.
  const ob2 = new Outbox(join(dir, 'ob2'), { apply: async () => Promise.reject(Object.assign(new Error('offline'), { code: 'UNAVAILABLE' })) }, { store: here, log: () => undefined });
  await ob2.write([{ op: 'set', path: 'x/y', data: {} }]);
  assert.deepEqual(ob2.entries()[0].entry.store, here);
  // No name: sent when no lock and no move since; else failed/.
  sent.length = 0;
  put('4-d.json', { path: `${PREFIX}/reminders/d`, at: T(10) });
  moveAt = T(5);
  await ob.flush();
  assert.deepEqual(sent.map((o) => o.path), [`${PREFIX}/reminders/d`], 'written after the last move: sent');
  put('5-e.json', { path: `${PREFIX}/reminders/e`, at: T(10) });
  moveAt = T(20);
  await ob.flush();
  assert.ok(existsSync(join(dir, 'outbox', 'failed', '5-e.json')), 'written before a move: not sent');
  put('6-f.json', { path: `${PREFIX}/reminders/f`, at: T(30) });
  lockThere = true;
  assert.match(legacyEntryVerdict(T(30), { lockThere: true, lastMoveAt: null })!, /a store move holds its lock/);
  assert.equal(legacyEntryVerdict(T(30), { lockThere: false, lastMoveAt: null }), null);
  assert.match(legacyEntryVerdict('not a time', { lockThere: false, lastMoveAt: T(1) })!, /cannot be compared/);
  // The times are compared as times.
  assert.equal(legacyEntryVerdict('2026-11-30T10:00:00+05:30', { lockThere: false, lastMoveAt: '2026-11-30T05:00:00Z' }), 'written before outbox entries named their store, and before the store move of 2026-11-30T05:00:00Z');
});

// ── the guards ────────────────────────────────────────────────────────────────

test('the target says a move filled it from this very store, and this store carries no meta/left (a restored data folder): refused like a left store; --carry-this-store goes on', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  // The data folder (and PocketBase with it) is restored from a copy made before the move: no meta/left, the .env of before.
  await m.s.plain.devices().deleteMeta('left');
  writeFileSync(m.envPath, readFileSync(join(m.dir, '.env.before-switch'), 'utf8'));
  writeFileSync(join(m.dir, SWITCH_FILE), '{}');
  const target = bytes(m.s.db);
  m.log.length = 0;
  m.deps.now = () => new Date(T(90));
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^Firestore \(project ks-flow-test\) was filled from this very store by a move on 2026-11-30, but this store carries no note that this Mac left it \(was its data folder restored from a copy\?\)\.$/);
  assert.ok(r.err.includes("To carry this store's rows into Firestore (project ks-flow-test) anyway, run: ks-flow store-switch --go --carry-this-store"));
  assert.ok(!m.log.includes('stop'), 'refused before ks-flow stops');
  assert.equal(bytes(m.s.db), target);
  const carry = await runGo(m.deps, { carry: true });
  assert.equal(carry.code, 0, carry.err.join('\n'));
  // The pure rule: not when the target carries meta/left, nor when this store was filled by a later move.
  const base = { source: m.s.plainId, sourceLeft: null, sourcePort: null, target: m.s.partId, targetPort: { from: 'switch', at: T(5), fromStore: m.s.plainId }, targetLeft: null };
  assert.ok(restoredSource(base));
  assert.equal(restoredSource({ ...base, targetLeft: { at: T(6), to: m.s.plainId } }), null);
  assert.equal(restoredSource({ ...base, sourcePort: { from: 'switch', at: T(7) } }), null);
  assert.equal(restoredSource({ ...base, targetPort: { ...base.targetPort, fromStore: { provider: 'pocketbase', url: 'other' } as StoreIdentity } }), null);
});

test('the counts question also counts rows newer in the target: it asks for a typed yes when one would be replaced; the kept file holds the replaced and the removed rows', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  // The target holds KAR-1 edited later than the incoming row, and nothing to remove.
  await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-1', deviceId: SELF, title: 'newer there', updatedAt: '2026-11-30T15:00:00+05:30' } as unknown as WorkUnitDoc);
  // As times, 15:00+05:30 is 09:30Z: after T(1) (09:00:01Z) although "2026-11-30T09…" < "2026-11-30T15…" also holds; use a case where text and time disagree too.
  await m.s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-2', deviceId: SELF, title: 'older there', updatedAt: '2026-11-30T14:00:00+05:30' } as unknown as WorkUnitDoc);
  const asked: string[] = [];
  m.deps.ask = async (q) => (asked.push(q), 'no');
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.equal(asked.length, 1);
  assert.ok(m.said.includes('  workUnits: 0 to add, 2 to replace (1 of them newer there), 0 to remove (2 incoming, 2 there now)'), m.said.join('\n'));
  assert.equal((await m.s.part.devices().getWorkUnit('KAR-1'))?.title, 'newer there', 'nothing replaced on a no');
  m.deps.ask = async () => 'yes';
  m.deps.now = () => new Date(T(30));
  const yes = await runGo(m.deps, { carry: false });
  assert.equal(yes.code, 0, yes.err.join('\n'));
  const file = readdirSync(join(m.dir, 'port')).find((f) => f.startsWith('removed-'))!;
  const kept = JSON.parse(readFileSync(join(m.dir, 'port', file), 'utf8')) as { removed: Record<string, unknown[]>; replaced: Record<string, Array<{ unitId: string; title: string }>> };
  assert.deepEqual(kept.removed, {});
  assert.deepEqual(kept.replaced.workUnits.map((w) => [w.unitId, w.title]), [['KAR-1', 'newer there'], ['KAR-2', 'older there']]);
});

test('the kept file cannot be written: nothing is replaced or removed, and the move undoes', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  for (let i = 10; i < 15; i++) await m.s.part.writer().upsertWorkUnit(P, { unitId: `KAR-${i}`, deviceId: SELF, title: 'old', updatedAt: T(0) } as unknown as WorkUnitDoc);
  // port/ is a file: neither the bundle folder… so make only the kept file fail: a folder where its name would be.
  const before = bytes(m.s.db);
  mkdirSync(join(m.dir, 'port'), { recursive: true });
  mkdirSync(join(m.dir, 'port', `removed-${T(20).replace(/[:.]/g, '-')}.json`));
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /failed at step 6: the rows that would be replaced or removed could not be kept first .*; nothing was written$/);
  assert.equal(bytes(m.s.db), before, 'nothing written into the target');
  assert.deepEqual(envPlace(parseEnv(m.env())), PB);
});

// ── the move's own PocketBase, and the probe ─────────────────────────────────

test('the move refreshes PocketBase\'s migrations from the plugin before it starts its own server, always; a server that answers is used as it is', async () => {
  const dir = tmpDir();
  const plugin = join(dir, 'plugin', 'pb_migrations');
  mkdirSync(plugin, { recursive: true });
  writeFileSync(join(plugin, '1700000008_device_commands.js'), '// new');
  const mine = join(dir, 'data', 'pocketbase', 'pb_migrations');
  mkdirSync(mine, { recursive: true });
  writeFileSync(join(mine, '1600000000_old.js'), '// old');
  const order: string[] = [];
  const got = await pocketbaseForMove({
    url: 'http://127.0.0.1:8090',
    port: 8090,
    up: async () => false,
    programMissing: () => null,
    migrations: { from: plugin, to: mine },
    start: async () => {
      order.push(`start: ${readdirSync(mine).sort().join(',')}`);
      return { stop: () => undefined, pid: () => 4321 };
    },
  });
  assert.deepEqual(order, ['start: 1700000008_device_commands.js'], 'the old migration is gone and the new one there before the start');
  assert.equal(got.started?.pid(), 4321);
  // A server that answers: nothing is copied or started.
  const used = await pocketbaseForMove({ url: 'http://127.0.0.1:8090', port: 8090, up: async () => true, programMissing: () => 'x', migrations: { from: null, to: mine }, start: async () => assert.fail('no start') });
  assert.equal(used.started, null);
  // No program: the sentence, nothing touched.
  await assert.rejects(pocketbaseForMove({ url: 'http://127.0.0.1:8090', port: 8090, up: async () => false, programMissing: () => 'the PocketBase program is not on this Mac', migrations: { from: plugin, to: mine }, start: async () => assert.fail('no start') }), /not on this Mac/);
  assert.throws(() => refreshMigrations(null, mine), /migrations of the plugin were not found/);
  cpSync(plugin, join(dir, 'copy'), { recursive: true });
});

test('a target that lacks a collection the move reads (device_commands) fails at the probe, before ks-flow stops, with a sentence', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  const part = m.s.part;
  const broken: DbProvider = {
    ...part,
    devices: () => ({
      ...part.devices(),
      getDeviceCommands: async () => Promise.reject(Object.assign(new Error("Missing collection context: device_commands"), { status: 404 })),
    }),
  };
  m.deps.open = async (place) => {
    m.log.push(`open ${place.kind}`);
    return place.kind === 'firestore' ? { provider: broken, identity: m.s.partId, close: async () => undefined } : { provider: m.s.plain, identity: m.s.plainId, close: async () => undefined };
  };
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.match(r.err[0], /^Firestore \(project ks-flow-test\) could not be read: Missing collection context: device_commands\.$/);
  assert.equal(r.err.at(-1), 'Nothing was changed. ks-flow was not stopped.');
  assert.ok(!m.log.includes('stop'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
});

test('the journal never holds a credential: the store lines only, the key file never; .env.before-switch is kept', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  writeFileSync(m.envPath, `${m.env()}CLAUDE_PLUGIN_OPTION_firestore_credentials=/secret/key.json\nFIREBASE_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----abc"\nFIREBASE_CLIENT_EMAIL=a@b.c\n`);
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  const j = readFileSync(join(m.dir, SWITCH_FILE), 'utf8');
  for (const secret of ['/secret/key.json', 'PRIVATE KEY', 'a@b.c', 'firestore-key.json', 'CREDENTIALS']) assert.ok(!j.includes(secret), secret);
  assert.ok(readFileSync(m.envPath, 'utf8').includes('CLAUDE_PLUGIN_OPTION_firestore_credentials=/secret/key.json'), 'the key line is not rewritten');
  assert.ok(existsSync(join(m.dir, '.env.before-switch')));
  writeBoardSettings(m.dir, readBoardSettings(m.dir));
  assert.deepEqual(choose(FS).kind, 'firestore');
});

test('no usage line offers --yes for a move: bin/ks-flow and the library', async () => {
  const bin = readFileSync(join(import.meta.dirname, '..', '..', 'bin', 'ks-flow'), 'utf8');
  assert.ok(!/store-switch[^\n|]*--yes/.test(bin), 'bin/ks-flow');
  const { USAGE } = await import('./store-switch.js');
  assert.deepEqual(USAGE, ['usage: ks-flow store-switch --go [--carry-this-store]', '       ks-flow store-switch --back', '       ks-flow store-switch --status [--json]']);
});

// ── review round 17 (docs/ks-flow-links-spec.md section 32) ───────────────────

/** A store whose writes go the way the move's Firestore writes go: `directWrites`, held by a lock this process does not own. */
function directlyGated(db: MemoryDocDb, dir: string, prefix?: string): DbProvider {
  const way = directWrites({ apply: (ops) => db.write(ops) }, dir);
  return createMemoryProvider({ db, prefix, outbox: way as unknown as Outbox });
}

/** Both stores of this Mac written through the move's gate (on Firestore it is `directWrites`; here PocketBase's stand-in too). `wait`: before each open. */
function gateStores(m: Mac, wait?: () => Promise<void>): void {
  const plain = directlyGated(m.s.plainDb, m.dir);
  const part = directlyGated(m.s.db, m.dir, PREFIX);
  m.deps.open = async (place) => {
    await wait?.();
    m.log.push(`open ${place.kind}`);
    return place.kind === 'firestore' ? { provider: part, identity: m.s.partId, close: async () => undefined } : { provider: plain, identity: m.s.plainId, close: async () => undefined };
  };
}

const notesOf = async (p: DbProvider): Promise<{ left: unknown; port: unknown }> => ({ left: await p.devices().getMeta('left'), port: await p.devices().getMeta('port') });

/** A promise and its release. */
function latch(): { wait: Promise<void>; open: () => void } {
  let open!: () => void;
  const wait = new Promise<void>((r) => (open = r));
  return { wait, open };
}

test('the clean-up takes the dead move\'s lock over: its undo\'s writes pass the gate of directWrites; PocketBase to Firestore: the target\'s earlier meta/port and meta/left are back, the lock goes', async () => {
  const { m, oldBytes, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  assert.equal(((await m.s.part.devices().getMeta('port')) as { at: string }).at, T(20), 'the move wrote its meta/port');
  // Not this process's lock: a write through the gate is refused before the clean-up.
  gateStores(m);
  await assert.rejects(directlyGated(m.s.db, m.dir, PREFIX).devices().setMeta('left', { at: T(1) }), (e: Error) => e.message === `not written (${MOVING_SENTENCE})`);
  m.log.length = 0;
  const r = await runBack(m.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false, 'the lock is gone');
  assert.deepEqual(await notesOf(m.s.part), partNotes, 'the target\'s earlier meta/port and meta/left are back');
  assert.equal(bytes(m.s.plainDb), oldBytes, 'the note in the store it left is out again');
  assert.equal(readSwitch(m.dir)?.state, 'undone');
  assert.deepEqual(envPlace(parseEnv(m.env())), PB);
});

test('the clean-up takes the lock over: Firestore to PocketBase (a --back killed after its notes): meta/left is out of the Firestore part again, PocketBase\'s notes are back', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  assert.equal((await runGo(m.deps, { carry: false })).code, 0);
  m.deps.running = FS;
  m.deps.now = () => new Date(T(50));
  const before = { part: await notesOf(m.s.part), plain: await notesOf(m.s.plain) };
  await killAt(m, 'sourceLeftWritten', 'done', (x) => runBack(x.deps));
  assert.equal(((await m.s.part.devices().getMeta('left')) as { at: string }).at, T(50), 'the killed --back wrote meta/left into the Firestore part');
  gateStores(m);
  const r = await runBack(m.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.deepEqual({ part: await notesOf(m.s.part), plain: await notesOf(m.s.plain) }, before);
  assert.deepEqual(envPlace(parseEnv(m.env())), FS);
});

test('a second clean-up while the first holds the taken-over lock (its process lives) refuses and changes nothing; the first then ends well', async () => {
  const { m, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  const hold = latch();
  const atOpen = latch();
  gateStores(m, async () => {
    atOpen.open();
    await hold.wait;
  });
  m.deps.pid = 5151;
  m.deps.now = () => new Date(T(40));
  const first = runBack(m.deps);
  await atOpen.wait;
  const taken = readLock(m.dir);
  assert.equal(taken.state, 'held');
  assert.deepEqual((taken as { lock: unknown }).lock, { v: 1, pid: 5151, at: T(20), from: PB, to: FS, takenOverAt: T(40) }, 'the clean-up\'s pid, the move\'s at, from and to');
  const text = readFileSync(join(m.dir, LOCK), 'utf8');
  // Another process: 5151 lives.
  const n = mac({ dir: m.dir, s: m.s, fresh: false });
  gateStores(n);
  n.deps.pid = 6262;
  n.deps.alive = (pid) => pid === 5151;
  const second = await runBack(n.deps);
  assert.equal(second.code, 1);
  assert.deepEqual(second.err, ['A store move is already running on this Mac (started 2026-11-30 09:00:20 UTC).', 'Nothing was changed. Wait until it ends.']);
  assert.deepEqual(n.log, []);
  assert.equal(readFileSync(join(m.dir, LOCK), 'utf8'), text, 'the lock is as the first left it');
  hold.open();
  const r = await first;
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.deepEqual(await notesOf(m.s.part), partNotes);
});

test('two clean-ups that both judged the dead lock: the one that takes it over first goes on; the other finds it changed and refuses with the sentence', async () => {
  const { m, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  const n = mac({ dir: m.dir, s: m.s, fresh: false });
  const yesA = latch();
  const yesB = latch();
  const asked = { a: latch(), b: latch() };
  m.deps.confirm = async () => (asked.a.open(), await yesA.wait, true);
  n.deps.confirm = async () => (asked.b.open(), await yesB.wait, true);
  const hold = latch();
  gateStores(m, () => hold.wait);
  gateStores(n);
  m.deps.pid = 5151;
  n.deps.pid = 6262;
  const a = runBack(m.deps);
  const b = runBack(n.deps);
  await Promise.all([asked.a.wait, asked.b.wait]);
  // Both read the dead move's lock; A answers first and takes it over (its undo then waits at the store).
  yesA.open();
  for (let i = 0; i < 50 && (readLock(m.dir) as { lock?: { pid?: number } | null }).lock?.pid !== 5151; i++) await new Promise((r) => setImmediate(r));
  assert.equal((readLock(m.dir) as { lock: { pid: number } }).lock.pid, 5151);
  yesB.open();
  const rb = await b;
  assert.equal(rb.code, 1);
  assert.deepEqual(rb.err, [ANOTHER_CLEANUP_SENTENCE]);
  assert.ok(!n.log.some((l) => l === 'writeEnv' || l === 'start' || l === 'stop' || l.startsWith('open ')), n.log.join(', '));
  assert.equal((readLock(m.dir) as { lock: { pid: number } }).lock.pid, 5151, 'the lock is A\'s still');
  hold.open();
  const ra = await a;
  assert.equal(ra.code, 0, [...ra.out, ...ra.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.deepEqual(await notesOf(m.s.part), partNotes);
});

test('takeOverLock: only the very lock that was read; one that changed or went in between is not taken over; one that cannot be read is replaced', () => {
  const dir = tmpDir();
  const lock = { v: 1 as const, pid: 77, at: T(1), from: PB, to: FS };
  assert.ok(takeLock(dir, lock).ok);
  forgetOwnLocks();
  const fallback = { at: T(9), from: PB, to: PB };
  // Changed between the read and the take-over (another clean-up took it): not taken over, left as it is.
  const read = readLock(dir) as HeldLock;
  writeFileSync(lockPath(dir), `${JSON.stringify({ ...lock, pid: 88, takenOverAt: T(2) }, null, 2)}\n`);
  const changed = readFileSync(lockPath(dir), 'utf8');
  assert.deepEqual(takeOverLock(dir, read, { pid: 99, takenOverAt: T(3), fallback }), { ok: false });
  assert.equal(readFileSync(lockPath(dir), 'utf8'), changed);
  assert.equal(moveBlock(dir), MOVING_SENTENCE, 'not owned here');
  // Gone in between: not taken over, nothing created.
  const read2 = readLock(dir) as HeldLock;
  rmSync(lockPath(dir));
  assert.deepEqual(takeOverLock(dir, read2, { pid: 99, takenOverAt: T(3), fallback }), { ok: false });
  assert.equal(existsSync(lockPath(dir)), false);
  // The same lock: replaced whole (a rename, no temp file left), owned here.
  assert.ok(takeLock(dir, lock).ok);
  forgetOwnLocks();
  const r = takeOverLock(dir, readLock(dir) as HeldLock, { pid: 99, takenOverAt: T(3), fallback });
  assert.deepEqual(r, { ok: true, lock: { ...lock, pid: 99, takenOverAt: T(3) } });
  assert.deepEqual(readLock(dir), { state: 'held', lock: { ...lock, pid: 99, takenOverAt: T(3) } });
  assert.equal(moveBlock(dir), null, 'owned here');
  assert.ok(!readdirSync(dir).some((f) => f.endsWith('.tmp')));
  // A lock that cannot be read: replaced the same way, with the caller's at, from and to.
  const d2 = tmpDir();
  writeFileSync(lockPath(d2), 'not json');
  const bad = readLock(d2) as HeldLock;
  assert.equal(bad.lock, null);
  assert.deepEqual(takeOverLock(d2, bad, { pid: 99, takenOverAt: T(3), fallback }), { ok: true, lock: { v: 1, pid: 99, ...fallback, takenOverAt: T(3) } });
  assert.deepEqual(readLock(d2), { state: 'held', lock: { v: 1, pid: 99, ...fallback, takenOverAt: T(3) } });
  assert.equal(moveBlock(d2), null);
  // A different unreadable content in between is a change.
  forgetOwnLocks();
  const d3 = tmpDir();
  writeFileSync(lockPath(d3), 'not json');
  const bad3 = readLock(d3) as HeldLock;
  writeFileSync(lockPath(d3), 'still not json');
  assert.deepEqual(takeOverLock(d3, bad3, { pid: 99, takenOverAt: T(3), fallback }), { ok: false });
});

test('a dead move\'s lock that cannot be read is taken over: the journal still moving is undone through the gate, the lock goes', async () => {
  const { m, oldBytes, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  writeFileSync(join(m.dir, LOCK), 'not json');
  gateStores(m);
  const r = await runBack(m.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.deepEqual(await notesOf(m.s.part), partNotes);
  assert.equal(bytes(m.s.plainDb), oldBytes);
  assert.equal(readSwitch(m.dir)?.state, 'undone');
});

test('a clean-up killed in turn leaves its taken-over lock: the next --back takes it over again and undoes the move\'s journal; with no lock, a journal still moving gets a new lock first', async () => {
  const { m, oldBytes, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  // The first clean-up takes the lock over and dies at its first store (its process gone: forgets the lock).
  const atOpen = latch();
  gateStores(m, () => (atOpen.open(), new Promise<void>(() => undefined)));
  m.deps.pid = 5151;
  void runBack(m.deps);
  await atOpen.wait;
  forgetOwnLocks();
  assert.equal((readLock(m.dir) as { lock: { pid: number; takenOverAt?: string } }).lock.pid, 5151);
  const n = mac({ dir: m.dir, s: m.s, fresh: false });
  gateStores(n);
  n.deps.pid = 6262;
  const r = await runBack(n.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  assert.deepEqual(await notesOf(m.s.part), partNotes, 'the move\'s journal was undone, not only its lock');
  assert.equal(bytes(m.s.plainDb), oldBytes);
  // No lock, a journal still moving: the clean-up takes a lock first, so its writes pass.
  const o = await setup();
  await killAt(o.m, 'sourceLeftWritten', 'done');
  rmSync(join(o.m.dir, LOCK));
  assert.equal(readSwitch(o.m.dir)?.state, 'moving');
  gateStores(o.m);
  const taken: string[] = [];
  const open = o.m.deps.open;
  o.m.deps.open = async (place) => {
    const l = readLock(o.m.dir) as { lock?: { takenOverAt?: string } };
    taken.push(l.lock?.takenOverAt ?? 'none');
    return open(place);
  };
  const ro = await runBack(o.m.deps);
  assert.equal(ro.code, 0, [...ro.out, ...ro.err].join('\n'));
  assert.ok(taken.length && taken.every((t) => t === T(20)), taken.join(', '));
  assert.equal(existsSync(join(o.m.dir, LOCK)), false);
  assert.deepEqual(await notesOf(o.m.s.part), o.partNotes);
});

// ── the undo starts ks-flow only when the move stopped it ─────────────────────

const journal = (acts: Journal['acts']): Journal => ({ v: 2, state: 'moving', pid: 0, at: T(10), from: PB, fromStore: null, to: FS, toStore: null, bundle: null, acts });

test('the undo starts ks-flow only after a stopped act that does not say wasRunning: false; a journal from before the field starts it', async () => {
  const cases: Array<[string, Journal['acts'], boolean]> = [
    ['no stopped act', [{ act: 'lockTaken', state: 'done', at: T(10) }], false],
    ['stopped, wasRunning: false', [{ act: 'lockTaken', state: 'done', at: T(10) }, { act: 'stopped', state: 'about', at: T(10) }, { act: 'stopped', state: 'done', at: T(11), data: { wasRunning: false } }], false],
    ['stopped, wasRunning: true', [{ act: 'lockTaken', state: 'done', at: T(10) }, { act: 'stopped', state: 'about', at: T(10) }, { act: 'stopped', state: 'done', at: T(11), data: { wasRunning: true } }], true],
    ['stopped, from before the field', [{ act: 'lockTaken', state: 'done', at: T(10) }, { act: 'stopped', state: 'about', at: T(10) }, { act: 'stopped', state: 'done', at: T(11) }], true],
    ['stopped about only (killed while it stopped)', [{ act: 'lockTaken', state: 'done', at: T(10) }, { act: 'stopped', state: 'about', at: T(10) }], true],
  ];
  for (const [name, acts, starts] of cases) {
    for (const ending of ['ok', 'not ok'] as const) {
      const m = mac({ dir: tmpDir() });
      const j = journal([...acts, ...(ending === 'not ok' ? [{ act: 'sourceLeftWritten' as const, state: 'done' as const, at: T(12), data: { wrote: { at: T(12), to: m.s.partId }, replaced: null } }] : [])]);
      if (ending === 'not ok') m.failures.open = ['the store does not answer'];
      const u = await undoFromJournal(j, m.deps, { final: 'undone' });
      assert.equal(u.ok, ending === 'ok', `${name} (${ending})`);
      assert.equal(m.log.includes('start'), starts, `${name} (${ending}): ${m.log.join(', ')}`);
      assert.equal(u.startSkipped, !starts, `${name} (${ending})`);
      assert.equal(u.started === null, !starts, `${name} (${ending})`);
    }
  }
});

test('a move whose ks-flow was not running records it; its undo says so and does not start it; the clean-up\'s exit is 0', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  m.deps.stop = async () => (m.log.push('stop'), { ok: true, wasRunning: false });
  m.failures.writeEnv = ['EACCES: permission denied'];
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 1);
  assert.ok(r.err.includes(NOT_STARTED_SENTENCE), r.err.join('\n'));
  assert.ok(!m.log.includes('start'), m.log.join(', '));
  const sw = readSwitch(m.dir)!;
  assert.equal(sw.state, 'failed');
  assert.deepEqual(sw.acts.find((a) => a.act === 'stopped' && a.state === 'done')?.data, { wasRunning: false });
  // A move that stopped half way, ks-flow not running before it: the clean-up puts it back and does not start it.
  const n = mac({ dir: tmpDir() });
  await seed(n.s.plain);
  n.deps.stop = async () => (n.log.push('stop'), { ok: true, wasRunning: false });
  await killAt(n, 'envRewritten', 'done');
  n.log.length = 0;
  const back = await runBack(n.deps);
  assert.equal(back.code, 0, [...back.out, ...back.err].join('\n'));
  assert.ok(back.out.includes(NOT_STARTED_SENTENCE), back.out.join('\n'));
  assert.ok(!n.log.includes('start'));
  assert.deepEqual(envPlace(parseEnv(n.env())), PB);
  // Running before the move: recorded, and started again.
  const o = mac({ dir: tmpDir() });
  await seed(o.s.plain);
  o.deps.stop = async () => (o.log.push('stop'), { ok: true, wasRunning: true });
  o.failures.writeEnv = ['EACCES: permission denied'];
  assert.equal((await runGo(o.deps, { carry: false })).code, 1);
  assert.deepEqual(readSwitch(o.dir)!.acts.find((a) => a.act === 'stopped' && a.state === 'done')?.data, { wasRunning: true });
  assert.deepEqual(o.log.filter((l) => l === 'start'), ['start']);
});

// ── no journal write once the undo has begun ──────────────────────────────────

test('an act that ends after a signal\'s undo finished (it ran past the settle time) writes nothing: the journal stays undone, no lock', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  const inStop = latch();
  const stopEnds = latch();
  m.deps.stop = async () => {
    m.log.push('stop');
    inStop.open();
    await stopEnds.wait;
    return { ok: true, wasRunning: true };
  };
  let control!: MoveControl;
  m.deps.control = (c) => (control = c);
  m.deps.settleMs = 30;
  const run = runGo(m.deps, { carry: false });
  await inStop.wait;
  control.interrupt('SIGTERM');
  const r = await run;
  assert.equal(r.code, 143, [...r.out, ...r.err].join('\n'));
  assert.equal(readSwitch(m.dir)?.state, 'undone');
  const text = readFileSync(join(m.dir, SWITCH_FILE), 'utf8');
  // The stop ends now, after the undo.
  stopEnds.open();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(readFileSync(join(m.dir, SWITCH_FILE), 'utf8'), text, 'the journal was not written again');
  assert.equal(readSwitch(m.dir)?.state, 'undone');
  assert.equal(existsSync(join(m.dir, LOCK)), false);
  // The start of step 7 the same way: it ends after the undo; the run does not go on to say it moved.
  const n = mac({ dir: tmpDir() });
  await seed(n.s.plain);
  const inStart = latch();
  const startEnds = latch();
  let starts = 0;
  n.deps.start = async () => {
    n.log.push('start');
    if (++starts > 1) return { ok: true };
    inStart.open();
    await startEnds.wait;
    return { ok: true };
  };
  let c2!: MoveControl;
  n.deps.control = (c) => (c2 = c);
  n.deps.settleMs = 30;
  const run2 = runGo(n.deps, { carry: false });
  await inStart.wait;
  c2.interrupt('SIGINT');
  const r2 = await run2;
  assert.equal(r2.code, 130, [...r2.out, ...r2.err].join('\n'));
  const text2 = readFileSync(join(n.dir, SWITCH_FILE), 'utf8');
  startEnds.open();
  await new Promise((res) => setTimeout(res, 50));
  assert.equal(readFileSync(join(n.dir, SWITCH_FILE), 'utf8'), text2);
  assert.equal(readSwitch(n.dir)?.state, 'undone');
  assert.equal(existsSync(join(n.dir, LOCK)), false);
  assert.deepEqual(envPlace(parseEnv(n.env())), PB);
});

// ── review round 17, report 2 (docs/ks-flow-links-spec.md section 32, items 7, 8, 10 and the sentence of item 3) ──

/** The refusal of a lock whose journal cannot be read while .env names another store than the lock's `from` (item 7). */
const unreadableSentence = (m: Mac, named: string, from: string): string =>
  `The move's record cannot be read and this Mac's .env names ${named}, not ${from}. Nothing was changed. Put the store lines of ${from} back in ${m.envPath} (the copy before the move is .env.before-switch), then run: ks-flow store-switch --back`;

const DAMAGES: Array<[string, (dir: string) => void]> = [
  ['damaged', (dir) => writeFileSync(join(dir, SWITCH_FILE), '{"v": 2, "state": "mov')],
  ['deleted', (dir) => rmSync(join(dir, SWITCH_FILE))],
  ['a newer format (v 3)', (dir) => writeFileSync(join(dir, SWITCH_FILE), `${JSON.stringify({ ...JSON.parse(readFileSync(join(dir, SWITCH_FILE), 'utf8')), v: 3 })}\n`)],
];

test('a lock whose journal cannot be read, while .env names another store than the lock\'s `from`: the clean-up refuses with the one sentence and changes nothing; with the lines put back it goes on as before', async () => {
  for (const [name, damage] of DAMAGES) {
    const { m, oldBytes } = await setup();
    await killAt(m, 'envRewritten', 'done');
    assert.deepEqual(envPlace(parseEnv(m.env())), FS, `${name}: the move had rewritten .env`);
    damage(m.dir);
    assert.equal(readSwitch(m.dir), null, `${name}: the journal cannot be read`);
    const lock = readFileSync(join(m.dir, LOCK), 'utf8');
    const env = m.env();
    gateStores(m);
    m.log.length = 0;
    for (const run of [runBack, (d: typeof m.deps) => runGo(d, { carry: false })]) {
      const r = await run(m.deps);
      assert.equal(r.code, 1, name);
      assert.deepEqual(r.err, [unreadableSentence(m, 'Firestore (project ks-flow-test)', 'PocketBase')], name);
      assert.deepEqual(r.out, [], name);
    }
    assert.deepEqual(m.log, [], `${name}: no store opened, ks-flow not stopped or started`);
    assert.equal(readFileSync(join(m.dir, LOCK), 'utf8'), lock, `${name}: the lock is as it was`);
    assert.equal(m.env(), env, `${name}: .env is as it was`);
    // The person puts the lines of the store it left back (the copy before the move is kept): the clean-up goes on as today.
    writeFileSync(m.envPath, readFileSync(join(m.dir, '.env.before-switch'), 'utf8'));
    const ok = await runBack(m.deps);
    assert.equal(ok.code, 0, `${name}: ${[...ok.out, ...ok.err].join('\n')}`);
    assert.equal(existsSync(join(m.dir, LOCK)), false, name);
    assert.deepEqual(envPlace(parseEnv(m.env())), PB, name);
    assert.equal(bytes(m.s.plainDb), oldBytes, `${name}: the old store is as it was`);
  }
});

test('a lock whose journal cannot be read, while .env still names the lock\'s `from` (a kill before the first journal write, or a move that never reached .env): the clean-up goes on as today, no refusal', async () => {
  for (const [name, damage] of DAMAGES) {
    // Killed after the stop, before .env was rewritten; the journal then cannot be read.
    const { m, oldBytes } = await setup();
    await killAt(m, 'exported', 'done');
    assert.deepEqual(envPlace(parseEnv(m.env())), PB);
    damage(m.dir);
    gateStores(m);
    const r = await runBack(m.deps);
    assert.equal(r.code, 0, `${name}: ${[...r.out, ...r.err].join('\n')}`);
    assert.ok(![...r.out, ...r.err].some((l) => l.includes('cannot be read')), name);
    assert.equal(existsSync(join(m.dir, LOCK)), false, name);
    assert.equal(bytes(m.s.plainDb), oldBytes, name);
  }
  // No journal ever (the first move, killed before its first journal write): .env names the store it left.
  const n = mac({ dir: tmpDir() });
  await seed(n.s.plain);
  await killAt(n, 'lockTaken', 'about');
  assert.equal(readSwitch(n.dir), null);
  const r = await runBack(n.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.equal(existsSync(join(n.dir, LOCK)), false);
  // A .env that cannot be read says nothing against it.
  const o = mac({ dir: tmpDir() });
  await seed(o.s.plain);
  await killAt(o, 'lockTaken', 'about');
  o.deps.readEnv = () => {
    throw new Error('EACCES');
  };
  const ro = await runBack(o.deps);
  assert.ok(![...ro.out, ...ro.err].some((l) => l.includes('cannot be read and')), [...ro.out, ...ro.err].join('\n'));
});

test('the lock is removed only by the run that carries its pid: a clean-up whose lock another one took over leaves it and says so; the move\'s own end and the undo both ask for their own pid', async () => {
  // A clean-up (pid 5151) takes the dead move's lock over; another (6262) takes it over from it while its undo waits at the store.
  const { m, partNotes } = await setup();
  await killAt(m, 'sourceLeftWritten', 'done');
  const hold = latch();
  const atOpen = latch();
  gateStores(m, async () => {
    atOpen.open();
    await hold.wait;
  });
  m.deps.pid = 5151;
  const first = runBack(m.deps);
  await atOpen.wait;
  const lock = JSON.parse(readFileSync(join(m.dir, LOCK), 'utf8')) as Record<string, unknown>;
  assert.equal(lock.pid, 5151);
  writeFileSync(join(m.dir, LOCK), `${JSON.stringify({ ...lock, pid: 6262, takenOverAt: T(41) }, null, 2)}\n`);
  const other = readFileSync(join(m.dir, LOCK), 'utf8');
  hold.open();
  const r = await first;
  assert.equal(r.code, 1, 'the lock is not gone: the run does not say all is well');
  assert.ok(r.out.some((l) => l.startsWith(`The move's lock (${join(m.dir, LOCK)}) was left in place: it is not this run's any more`)), r.out.join('\n'));
  assert.equal(readFileSync(join(m.dir, LOCK), 'utf8'), other, 'the other run\'s lock is untouched');
  assert.deepEqual(await notesOf(m.s.part), partNotes, 'what the undo reverses was reversed');
  // The lock then is the other run's: this process no longer passes the gate by it.
  assert.equal(moveBlock(m.dir), MOVING_SENTENCE);
});

test('a move whose lock was replaced before its end (a clean-up took it over): the move ends and says so, the other\'s lock stays', async () => {
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  m.deps.pid = 5151;
  let swapped = '';
  m.deps.checkpoint = (act, state) => {
    if (act !== 'started' || state !== 'about') return;
    const lock = JSON.parse(readFileSync(join(m.dir, LOCK), 'utf8')) as Record<string, unknown>;
    writeFileSync(join(m.dir, LOCK), (swapped = `${JSON.stringify({ ...lock, pid: 6262, takenOverAt: T(30) }, null, 2)}\n`));
  };
  const r = await runGo(m.deps, { carry: false });
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.ok(r.out[0].includes('was left in place'), r.out.join('\n'));
  assert.equal(readFileSync(join(m.dir, LOCK), 'utf8'), swapped);
  // The same move with its lock untouched removes it (the pid it took it with).
  const n = mac({ dir: tmpDir() });
  await seed(n.s.plain);
  n.deps.pid = 5151;
  const ok = await runGo(n.deps, { carry: false });
  assert.equal(ok.code, 0, [...ok.out, ...ok.err].join('\n'));
  assert.equal(existsSync(join(n.dir, LOCK)), false);
  assert.ok(!ok.out.some((l) => l.includes('was left in place')));
});

test('the undo\'s sentence when it does not start ks-flow: no stopped act = "the move had not stopped it"; stopped with wasRunning: false = "it was not running before the move"', async () => {
  // Through the clean-up of a move killed before it stopped ks-flow.
  const m = mac({ dir: tmpDir() });
  await seed(m.s.plain);
  await killAt(m, 'lockTaken', 'done');
  const r = await runBack(m.deps);
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.ok(r.out.includes('ks-flow was not started: the move had not stopped it.'), r.out.join('\n'));
  assert.ok(!r.out.includes(NOT_STARTED_SENTENCE));
  // And of one that stopped it when it was not running.
  const n = mac({ dir: tmpDir() });
  await seed(n.s.plain);
  n.deps.stop = async () => (n.log.push('stop'), { ok: true, wasRunning: false });
  await killAt(n, 'exported', 'done');
  const back = await runBack(n.deps);
  assert.ok(back.out.includes('ks-flow was not started: it was not running before the move.'), back.out.join('\n'));
  assert.ok(!back.out.includes(NOT_STOPPED_SENTENCE));
  // The undo's own result: the same words through notStartedSentence.
  assert.equal(NOT_STOPPED_SENTENCE, 'ks-flow was not started: the move had not stopped it.');
  assert.equal(NOT_STARTED_SENTENCE, 'ks-flow was not started: it was not running before the move.');
});

test('step 1 of a move and the clean-up remove the move\'s own stale temp files (the lock\'s and .env\'s), older than an hour, and nothing else', async () => {
  const old = new Date(T(20)).getTime() - 2 * 3_600_000;
  const fresh = new Date(T(20)).getTime() - 10 * 60_000;
  const stale = ['store-move.lock.4242.0.tmp', 'store-move.lock.4242.3.a1b2c3d4.tmp', '.env.4242.tmp', '.env.4242.a1b2c3d4.tmp', '.env.before-switch.4242.a1b2c3d4.tmp'];
  const keep = ['store-move.lock.4243.1.deadbeef.tmp', '.env.4243.deadbeef.tmp']; // too young
  const others = ['store-switch.json.4242.a1b2c3d4.tmp', 'notes.tmp', '.env.bak', '.env.4242.tmp.keep', 'store-move.lock.x.tmp', '.env.before-switch', 'daemon.log'];
  const make = (dir: string): void => {
    for (const f of [...stale, ...others]) {
      writeFileSync(join(dir, f), 'x');
      utimesSync(join(dir, f), old / 1000, old / 1000);
    }
    for (const f of keep) {
      writeFileSync(join(dir, f), 'x');
      utimesSync(join(dir, f), fresh / 1000, fresh / 1000);
    }
    mkdirSync(join(dir, '.env.9.tmp'));
    utimesSync(join(dir, '.env.9.tmp'), old / 1000, old / 1000);
  };
  // A move that is refused at step 1 (it is already on the chosen store) has cleaned already.
  const a = mac({ dir: tmpDir(), choice: choose(PB) });
  make(a.dir);
  const r = await runGo(a.deps, { carry: false });
  assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
  assert.ok(a.said.some((l) => l.includes(`Removed ${stale.length} old temporary file(s)`)), a.said.join('\n'));
  for (const f of stale) assert.equal(existsSync(join(a.dir, f)), false, f);
  for (const f of [...keep, ...others, '.env.9.tmp']) assert.ok(existsSync(join(a.dir, f)), `${f} stays`);
  // The clean-up does the same.
  const { m } = await setup();
  await killAt(m, 'exported', 'done');
  make(m.dir);
  const c = await runBack(m.deps);
  assert.equal(c.code, 0, [...c.out, ...c.err].join('\n'));
  for (const f of stale) assert.equal(existsSync(join(m.dir, f)), false, `clean-up: ${f}`);
  for (const f of [...keep, ...others]) assert.ok(existsSync(join(m.dir, f)), `clean-up: ${f} stays`);
});
