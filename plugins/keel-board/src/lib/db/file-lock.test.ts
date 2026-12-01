// lib/db/file-lock.ts: one holder at a time; a lock left by a dead process or
// an old one is taken over; a live holder past the timeout is an error.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, linkSync, mkdtempSync, readdirSync, readFileSync, statSync, unlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertStillMine, LOCK_UNREADABLE_STALE_MS, LOCK_WAIT_MS, LockLostError, PB_LOCK_OPTIONS, PB_MERGE_BUDGET_MS, PB_REQUEST_TIMEOUT_MS, withFileLock } from './file-lock.js';

const dir = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-filelock-'));

test('withFileLock: two read-modify-writes at once run one after the other', async () => {
  const lock = join(dir(), 'x.lock');
  let counter = 0;
  const bump = () =>
    withFileLock(lock, async () => {
      const seen = counter;
      await new Promise((r) => setTimeout(r, 20));
      counter = seen + 1;
      return seen;
    });
  const got = await Promise.all([bump(), bump(), bump()]);
  assert.deepEqual(got.sort(), [0, 1, 2]);
  assert.equal(counter, 3);
  assert.equal(existsSync(lock), false);
});

test('withFileLock: released when fn throws; a dead holder\'s lock is taken over; a live one times out, however old', async () => {
  const d = dir();
  const lock = join(d, 'y.lock');
  await assert.rejects(withFileLock(lock, async () => { throw new Error('boom'); }), /boom/);
  assert.equal(existsSync(lock), false);

  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' })); // no such process
  assert.equal(await withFileLock(lock, async () => 'dead holder', { timeoutMs: 500 }), 'dead holder');

  writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 'x' })); // alive, fresh
  await assert.rejects(withFileLock(lock, async () => 'never', { timeoutMs: 100 }), /held by another keel-board/);

  // Round 27: a LIVE holder older than staleMs (a slow request, a Mac that slept) keeps the lock.
  const old = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(lock, old, old);
  await assert.rejects(withFileLock(lock, async () => 'never', { timeoutMs: 100, staleMs: 1_000 }), /held by another keel-board/);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.ppid, 'still the holder\'s file');

  // Only a lock with no readable pid falls back to its age.
  writeFileSync(lock, 'not json');
  await assert.rejects(withFileLock(lock, async () => 'never', { timeoutMs: 80, staleMs: 60_000 }), /held by another keel-board/);
  utimesSync(lock, old, old);
  assert.equal(await withFileLock(lock, async () => 'by age', { timeoutMs: 500, staleMs: 1_000 }), 'by age');
  writeFileSync(lock, JSON.stringify({ at: 'x' })); // parses, no pid
  utimesSync(lock, old, old);
  assert.equal(await withFileLock(lock, async () => 'no pid', { timeoutMs: 500, staleMs: 1_000 }), 'no pid');
});

test('withFileLock: stillMine() is true while the lock is ours, false after a take-over, and the holder\'s release leaves the new holder\'s lock alone', async () => {
  const lock = join(dir(), 'z.lock');
  const wrote: string[] = [];
  let releaseA: () => void = () => {};
  let aMine: () => boolean = () => false;
  const aInside = new Promise<void>((entered) => {
    void withFileLock(lock, async (held) => {
      aMine = held.stillMine;
      entered();
      await new Promise<void>((r) => (releaseA = r));
      // A read-modify-write's last step: the write is made only while the lock is still ours.
      if (held.stillMine()) wrote.push('A');
    });
  });
  await aInside;
  assert.equal(aMine(), true);
  // A's process "died": its lock names a dead pid (the same file, rewritten), and B takes it over.
  writeFileSync(lock, JSON.stringify({ ...JSON.parse(readFileSync(lock, 'utf8')), pid: 2 ** 22 + 12345 }));
  let bMine: boolean | null = null;
  const bDone = withFileLock(lock, async (held) => {
    bMine = held.stillMine();
    assert.equal(aMine(), false, "A's lock was taken over");
    releaseA(); // A goes on to its write and its release while B holds
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(existsSync(lock), true, "A's release left B's lock alone");
    assert.equal(held.stillMine(), true);
  }, { timeoutMs: 2_000 });
  await bDone;
  assert.equal(bMine, true);
  assert.deepEqual(wrote, [], 'A did not write: it was no longer the holder');
  assert.equal(existsSync(lock), false);
});

test('withFileLock: stillMine() is false when the lock file is gone or replaced; assertStillMine throws LockLostError then', async () => {
  const lock = join(dir(), 'g.lock');
  await withFileLock(lock, async (held) => {
    assert.doesNotThrow(() => assertStillMine(held, 'x'));
    unlinkSync(lock);
    assert.equal(held.stillMine(), false);
    assert.throws(() => assertStillMine(held, 'meta/settings'), (e: unknown) => e instanceof LockLostError && /meta\/settings: the lock was lost/.test((e as Error).message));
    writeFileSync(lock, JSON.stringify({ pid: process.pid, at: 'x', token: 'other' })); // another's lock, same pid
    assert.equal(held.stillMine(), false);
  });
  assert.equal(existsSync(lock), true, 'not ours: left alone');
  assert.doesNotThrow(() => assertStillMine(undefined, 'no lock to check'));
});

test('the shared lock constants: one block for the daemon, the board and the move', () => {
  assert.equal(PB_REQUEST_TIMEOUT_MS, 30_000);
  assert.equal(LOCK_UNREADABLE_STALE_MS, 90_000);
  assert.equal(PB_MERGE_BUDGET_MS, 60_000);
  assert.deepEqual({ ...PB_LOCK_OPTIONS }, { timeoutMs: 30_000, staleMs: 90_000 });
});

test('withFileLock: a take-over mark left by a waiter that died while breaking the lock is cleared after staleMs', async () => {
  const d = dir();
  const lock = join(d, 'm.lock');
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' })); // no such process
  const s = statSync(lock);
  linkSync(lock, `${lock}.break-${s.dev}-${s.ino}-${Math.trunc(s.mtimeMs)}`);
  const t0 = Date.now();
  assert.equal(await withFileLock(lock, async () => 'taken', { staleMs: 150, timeoutMs: 3_000, pollMs: 10 }), 'taken');
  assert.ok(Date.now() - t0 >= 100, 'waited for the mark to go stale');
  assert.deepEqual(readdirSync(d), []);
});

// Several processes (the board's server, the daemon, a CLI) at once on a lock
// left by a dead process: exactly one takes it over at a time (L2).
test('withFileLock: waiters in several processes on a dead holder\'s lock never hold it together', async () => {
  const d = dir();
  const lock = join(d, 'w.lock');
  const log = join(d, 'log');
  const child = join(d, 'child.mjs');
  const moduleUrl = new URL('./file-lock.ts', import.meta.url).href;
  writeFileSync(
    child,
    [
      "import { appendFileSync, existsSync, writeFileSync } from 'node:fs';",
      `import { withFileLock } from ${JSON.stringify(moduleUrl)};`,
      'const [lock, log, go, id] = process.argv.slice(2);',
      'writeFileSync(`${go}.ready.${id}`, "");',
      'while (!existsSync(go)) {}',
      "await withFileLock(lock, async () => { appendFileSync(log, `in ${id}\\n`); await new Promise((r) => setTimeout(r, 25)); appendFileSync(log, `out ${id}\\n`); }, { timeoutMs: 30000, pollMs: 1 });",
    ].join('\n'),
  );
  const srcDir = fileURLToPath(new URL('../../', import.meta.url));
  const rounds = 8;
  const n = 6;
  for (let round = 0; round < rounds; round++) {
    writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' }));
    const go = join(d, `go${round}`);
    const done = Promise.all(
      Array.from({ length: n }, (_, i) =>
        new Promise<void>((res, rej) =>
          execFile(process.execPath, ['--import', 'tsx', child, lock, log, go, `${round}.${i}`], { cwd: srcDir }, (e) => (e ? rej(e) : res())),
        ),
      ),
    );
    // Every child started and spinning, then all go at once.
    let failed: unknown = null;
    done.catch((e) => (failed = e));
    const deadline = Date.now() + 30_000;
    while (readdirSync(d).filter((f) => f.startsWith(`go${round}.ready.`)).length < n) {
      if (failed || Date.now() > deadline) throw failed ?? new Error('children did not start');
      await new Promise((r) => setTimeout(r, 10));
    }
    writeFileSync(go, '');
    await done;
    for (const f of readdirSync(d)) if (f.startsWith(`go${round}`)) unlinkSync(join(d, f));
  }
  const lines = readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(lines.length, rounds * n * 2);
  for (let i = 0; i < lines.length; i += 2) {
    const [inn, out] = [lines[i].split(' '), lines[i + 1].split(' ')];
    assert.deepEqual([inn[0], out[0], out[1]], ['in', 'out', inn[1]], `two holders at once near line ${i + 1}`);
  }
  assert.deepEqual(readdirSync(d).sort(), ['child.mjs', 'log']);
});

test("the board's copy (web/lib/fileLock.ts) has the same code, and the two exclude each other", async () => {
  const body = (s: string): string => s.slice(s.indexOf('import { randomBytes }'));
  const ours = readFileSync(new URL('./file-lock.ts', import.meta.url), 'utf8');
  const web = readFileSync(new URL('../../../web/lib/fileLock.ts', import.meta.url), 'utf8');
  assert.equal(body(web), body(ours));
  const block = (t: string): string => t.slice(t.indexOf('export const PB_REQUEST_TIMEOUT_MS'), t.indexOf('export interface FileLockOptions'));
  assert.match(block(ours), /PB_LOCK_OPTIONS/);
  assert.equal(block(web), block(ours), 'the shared constants block is identical in both copies');
  const boardConsts = (await import('../../../web/lib/fileLock.ts')) as Record<string, unknown>;
  for (const k of ['PB_REQUEST_TIMEOUT_MS', 'LOCK_WAIT_MS', 'LOCK_UNREADABLE_STALE_MS', 'PB_MERGE_BUDGET_MS']) assert.equal(boardConsts[k], ({ PB_REQUEST_TIMEOUT_MS, LOCK_WAIT_MS, LOCK_UNREADABLE_STALE_MS, PB_MERGE_BUDGET_MS } as Record<string, number>)[k], k);
  assert.deepEqual({ ...(boardConsts.PB_LOCK_OPTIONS as object) }, { ...PB_LOCK_OPTIONS });
  const board = (await import('../../../web/lib/fileLock.ts')) as { withFileLock: typeof withFileLock };
  const lock = join(dir(), 'meta-settings.lock');
  await withFileLock(lock, async () => {
    await assert.rejects(board.withFileLock(lock, async () => 'never', { timeoutMs: 80 }), /held by another keel-board/);
  });
  assert.equal(await board.withFileLock(lock, async () => 'board'), 'board');
});
