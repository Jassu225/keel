// The lock's own parts (docs/ks-flow-links-spec.md section 32, items 5, 8, 10, 12): which process counts as a
// move, who may remove the lock, the names a lock and .env are written under, and the folder's fsync after
// each rename or link. Nothing here touches a real data folder, launchd or a store; no process is started.
import { strict as assert } from 'node:assert';
import { existsSync, mkdirSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import { fsyncDir, fsyncDirHook, tempPath, type DirIo } from './fsync-dir.js';
import { forgetOwnLocks, isMoveCommand, lockPath, MOVING_SENTENCE, moveBlock, processAlive, readLock, releaseLock, takeLock, takeOverLock, type HeldLock, type MoveLock } from './move-lock.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { writeJournal, type Journal } from './move-journal.js';
import { removeStaleTemps, STALE_TMP_MS, STALE_TMP_PATTERNS, writeKeepingMode } from './store-env.js';

after(cleanTmp);
afterEach(() => {
  forgetOwnLocks();
  fsyncDirHook.onCall = undefined;
});

const PB = { kind: 'pocketbase' as const, project: null };
const FS = { kind: 'firestore' as const, project: 'p', mode: 'cloud' as const };
const lockOf = (pid: number): MoveLock => ({ v: 1, pid, at: '2026-11-30T09:00:00.000Z', from: PB, to: FS });

// ── item 5: only a store-switch counts as a move, EPERM included ─────────────

test('processAlive: a pid that is there counts only when its command is a store-switch, whether this process may signal it (EPERM) or not', () => {
  const eperm = Object.assign(new Error('EPERM'), { code: 'EPERM' });
  const esrch = Object.assign(new Error('ESRCH'), { code: 'ESRCH' });
  const asked: number[] = [];
  const io = (kill: () => void, cmd: string | (() => string)) => ({
    kill,
    ps: (pid: number) => {
      asked.push(pid);
      return typeof cmd === 'function' ? cmd() : cmd;
    },
  });
  const here = () => undefined;
  const noPerm = () => {
    throw eperm;
  };
  const gone = () => {
    throw esrch;
  };
  const move = '/usr/local/bin/node /x/ks-flow/daemon/dist/store-switch.js --go\n';
  // Signalable: the command decides.
  assert.equal(processAlive(4001, io(here, move)), true);
  assert.equal(processAlive(4002, io(here, '/usr/bin/vim notes.txt\n')), false, 'a pid another program uses now');
  // EPERM: the same question to ps (this used to count as alive without asking).
  assert.equal(processAlive(4003, io(noPerm, move)), true);
  assert.equal(processAlive(4004, io(noPerm, '/Applications/Safari.app/Contents/MacOS/Safari\n')), false, 'EPERM and not a store-switch: gone');
  // ESRCH: gone, ps is not asked.
  asked.length = 0;
  assert.equal(processAlive(4005, io(gone, move)), false);
  assert.deepEqual(asked, []);
  // ps finds no such process (it exits 1): gone between the two calls. Any other failure of ps: not known to be another program, so it counts.
  assert.equal(processAlive(4006, io(here, () => { throw Object.assign(new Error('ps'), { status: 1 }); })), false);
  assert.equal(processAlive(4007, io(noPerm, () => { throw Object.assign(new Error('ps'), { status: 1 }); })), false);
  assert.equal(processAlive(4008, io(here, () => { throw new Error('ps is not there'); })), true);
  // Bad pids and this process.
  assert.equal(processAlive(0, io(here, move)), false);
  assert.equal(processAlive(-3, io(here, move)), false);
  assert.equal(processAlive(1.5, io(here, move)), false);
  assert.equal(processAlive(process.pid, io(gone, '')), true);
  assert.equal(isMoveCommand('node /x/dist/store-switch.js --back'), true);
  assert.equal(isMoveCommand('node /x/dist/daemon.js'), false);
});

// ── item 8: the lock is removed only by its own pid ──────────────────────────

test('releaseLock removes the lock only when the one on disk carries this process\'s pid; another pid\'s, and one that cannot be read, stay (and it says so); none = absent', () => {
  const dir = tmpDir();
  assert.equal(releaseLock(dir), 'absent');
  // Its own (the default pid).
  assert.ok(takeLock(dir, lockOf(process.pid)).ok);
  assert.equal(moveBlock(dir), null);
  assert.equal(releaseLock(dir), 'removed');
  assert.equal(existsSync(lockPath(dir)), false);
  // A given pid (a move with an injected pid).
  assert.ok(takeLock(dir, lockOf(5151)).ok);
  assert.equal(releaseLock(dir), 'kept', 'not this process\'s pid');
  assert.equal(existsSync(lockPath(dir)), true);
  assert.equal(releaseLock(dir, 6262), 'kept');
  assert.equal(releaseLock(dir, 5151), 'removed');
  // Taken over by another run: the first one's release leaves it.
  assert.ok(takeLock(dir, lockOf(process.pid)).ok);
  const read = readLock(dir) as HeldLock;
  forgetOwnLocks();
  assert.ok(takeOverLock(dir, read, { pid: 7777, takenOverAt: '2026-11-30T09:01:00.000Z', fallback: { at: '', from: PB, to: PB } }).ok);
  const text = readFileSync(lockPath(dir), 'utf8');
  assert.equal(releaseLock(dir), 'kept');
  assert.equal(readFileSync(lockPath(dir), 'utf8'), text, 'the other run\'s lock is untouched');
  assert.equal(moveBlock(dir), MOVING_SENTENCE, 'and this process no longer passes the gate by it');
  assert.equal(releaseLock(dir, 7777), 'removed');
  // A lock that cannot be read is nobody's to remove here.
  writeFileSync(lockPath(dir), 'not json');
  assert.equal(releaseLock(dir), 'kept');
  assert.equal(readFileSync(lockPath(dir), 'utf8'), 'not json');
});

// ── item 10: temp names carry a random part; stale ones are removed ──────────

test('temp names carry a random part and match the patterns the stale clean-up removes; the lock\'s and .env\'s writes leave none behind', () => {
  const a = tempPath('/d/store-move.lock', 123, 4);
  const b = tempPath('/d/store-move.lock', 123, 4);
  assert.notEqual(a, b, 'two names of one process and sequence differ');
  assert.match(a, /^\/d\/store-move\.lock\.123\.4\.[0-9a-f]{8}\.tmp$/);
  assert.match(tempPath('/d/.env', 123), /^\/d\/\.env\.123\.[0-9a-f]{8}\.tmp$/);
  for (const p of [a, tempPath('/d/.env', 9), tempPath('/d/.env.before-switch', 9)]) assert.ok(STALE_TMP_PATTERNS.some((re) => re.test(basename(p))), p);
  for (let i = 0; i < 5; i++) {
    const d = tmpDir();
    assert.ok(takeLock(d, lockOf(process.pid)).ok);
    forgetOwnLocks();
    assert.ok(takeOverLock(d, readLock(d) as HeldLock, { pid: 9, takenOverAt: 'x', fallback: { at: '', from: PB, to: PB } }).ok);
    writeKeepingMode(join(d, '.env'), `A=${i}\n`);
    assert.ok(!readdirSync(d).some((f) => f.endsWith('.tmp')), 'no temp file left');
  }
});

test('removeStaleTemps: the lock\'s and .env\'s own temp names older than an hour, plain files only; the journal\'s temp, a young one, a folder and every other file stay', () => {
  const dir = tmpDir();
  const now = new Date('2026-11-30T12:00:00.000Z');
  const old = now.getTime() - STALE_TMP_MS - 60_000;
  const young = now.getTime() - STALE_TMP_MS + 60_000;
  const gone = ['store-move.lock.1.0.tmp', 'store-move.lock.12.3.ab12cd34.tmp', '.env.55.tmp', '.env.55.ab12cd34.tmp', '.env.before-switch.55.ab12cd34.tmp'];
  const stays = ['store-switch.json.55.ab12cd34.tmp', 'store-move.lock', '.env', '.env.before-switch', '.env.55.ab12cd34.tmp.bak', 'x.tmp', 'store-move.lock.1.0.XYZ.tmp'];
  for (const f of [...gone, ...stays]) {
    writeFileSync(join(dir, f), 'x');
    utimesSync(join(dir, f), old / 1000, old / 1000);
  }
  writeFileSync(join(dir, '.env.77.ab12cd34.tmp'), 'x');
  utimesSync(join(dir, '.env.77.ab12cd34.tmp'), young / 1000, young / 1000);
  mkdirSync(join(dir, '.env.88.tmp'));
  utimesSync(join(dir, '.env.88.tmp'), old / 1000, old / 1000);
  const removed = removeStaleTemps(dir, now).map((p) => p.slice(dir.length + 1)).sort();
  assert.deepEqual(removed, [...gone].sort());
  for (const f of stays) assert.ok(existsSync(join(dir, f)), f);
  assert.ok(existsSync(join(dir, '.env.77.ab12cd34.tmp')), 'young');
  assert.ok(existsSync(join(dir, '.env.88.tmp')), 'a folder');
  // A data folder that is not there: nothing happens.
  assert.deepEqual(removeStaleTemps(join(dir, 'nope'), now), []);
});

// ── item 12: the folder is fsynced after the rename or link that makes the lock, the journal, .env ──

test('fsyncDir: opens the folder read-only, fsyncs and closes it; EISDIR, EINVAL and EPERM (a platform that cannot) are ignored; any other error is thrown', () => {
  const calls: string[] = [];
  const io = (over: Partial<DirIo> = {}): DirIo => ({
    open: (d) => (calls.push(`open ${d}`), 7),
    fsync: (fd) => void calls.push(`fsync ${fd}`),
    close: (fd) => void calls.push(`close ${fd}`),
    ...over,
  });
  fsyncDir('/data', io());
  assert.deepEqual(calls, ['open /data', 'fsync 7', 'close 7']);
  for (const code of ['EISDIR', 'EINVAL', 'EPERM']) {
    calls.length = 0;
    const err = Object.assign(new Error(code), { code });
    assert.doesNotThrow(() => fsyncDir('/data', io({ open: () => { throw err; } })), `open: ${code}`);
    calls.length = 0;
    assert.doesNotThrow(() => fsyncDir('/data', io({ fsync: () => { throw err; } })), `fsync: ${code}`);
    assert.deepEqual(calls, ['open /data', 'close 7'], 'closed after an ignored error');
  }
  assert.throws(() => fsyncDir('/data', io({ fsync: () => { throw Object.assign(new Error('disk'), { code: 'EIO' }); } })), /disk/);
  assert.throws(() => fsyncDir('/data', io({ open: () => { throw Object.assign(new Error('gone'), { code: 'ENOENT' }); } })), /gone/);
  // The real thing, on a real folder: it does not throw here.
  assert.doesNotThrow(() => fsyncDir(tmpDir()));
});

test('the lock (taken and taken over), the journal and .env each fsync their folder after the rename or link; writes still work', () => {
  const dir = tmpDir();
  const calls: string[] = [];
  fsyncDirHook.onCall = (d) => void calls.push(d);
  // The lock: a hard link.
  assert.ok(takeLock(dir, lockOf(process.pid)).ok);
  assert.deepEqual(calls, [dir]);
  // A second take finds the lock there and made no link: no fsync of a lock it did not make.
  calls.length = 0;
  assert.equal(takeLock(dir, lockOf(process.pid)).ok, false);
  assert.deepEqual(calls, []);
  // Taken over: a rename.
  forgetOwnLocks();
  assert.ok(takeOverLock(dir, readLock(dir) as HeldLock, { pid: 8, takenOverAt: 'x', fallback: { at: '', from: PB, to: PB } }).ok);
  assert.deepEqual(calls, [dir]);
  // .env and the journal: writeKeepingMode, a rename.
  calls.length = 0;
  writeKeepingMode(join(dir, '.env'), 'DB_PROVIDER=pocketbase\n');
  assert.deepEqual(calls, [dir]);
  assert.equal(readFileSync(join(dir, '.env'), 'utf8'), 'DB_PROVIDER=pocketbase\n');
  calls.length = 0;
  const j: Journal = { v: 2, state: 'moving', pid: 1, at: 'x', from: PB, fromStore: null, to: FS, toStore: null, bundle: null, acts: [] };
  writeJournal(dir, j);
  assert.deepEqual(calls, [dir]);
  assert.equal((JSON.parse(readFileSync(join(dir, 'store-switch.json'), 'utf8')) as Journal).state, 'moving');
});

test('a folder fsync that fails for real (not an ignored error): a lock being taken is removed again and the error thrown; one taken over is this process\'s, and the error thrown', () => {
  const dir = tmpDir();
  fsyncDirHook.onCall = () => {
    throw Object.assign(new Error('disk'), { code: 'EIO' });
  };
  assert.throws(() => takeLock(dir, lockOf(process.pid)), /disk/);
  assert.equal(existsSync(lockPath(dir)), false, 'no lock a process could not make durable');
  assert.equal(moveBlock(dir), null);
  fsyncDirHook.onCall = undefined;
  assert.ok(takeLock(dir, lockOf(4040)).ok);
  forgetOwnLocks();
  fsyncDirHook.onCall = () => {
    throw Object.assign(new Error('disk'), { code: 'EIO' });
  };
  assert.throws(() => takeOverLock(dir, readLock(dir) as HeldLock, { pid: 8, takenOverAt: 'x', fallback: { at: '', from: PB, to: PB } }), /disk/);
  assert.equal(readLock(dir).state, 'held');
  assert.equal((readLock(dir) as HeldLock).lock?.pid, 8, 'the rename happened: the lock is the clean-up\'s');
  assert.equal(moveBlock(dir), null, 'and owned here');
});
