// lib/fileLock.ts (the board's copy of src/lib/db/file-lock.ts): one holder at
// a time; a dead holder's lock is taken over; a live one times out. The race
// between waiters in several processes is tested on the daemon's side
// (src/lib/db/file-lock.test.ts), which also checks the two files' code is the same.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { LockLostError, withFileLock } from '@/lib/fileLock';

const dir = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-weblock-'));

test('withFileLock: read-modify-writes at once run one after the other, and the lock is gone after', async () => {
  const lock = join(dir(), 'locks', 'meta-settings.lock');
  let counter = 0;
  const bump = () =>
    withFileLock(lock, async () => {
      const seen = counter;
      await new Promise((r) => setTimeout(r, 15));
      counter = seen + 1;
    });
  await Promise.all([bump(), bump(), bump()]);
  assert.equal(counter, 3);
  assert.equal(existsSync(lock), false);
});

test("withFileLock: a dead holder's lock is taken over (nothing left behind); a live holder's times out", async () => {
  const d = dir();
  const lock = join(d, 'x.lock');
  writeFileSync(lock, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x' }));
  assert.equal(await withFileLock(lock, async () => 'taken', { timeoutMs: 500 }), 'taken');
  assert.deepEqual(readdirSync(d), []);
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 'x' }));
  await assert.rejects(withFileLock(lock, async () => 'never', { timeoutMs: 80 }), /held by another keel-board/);
});

test('round 27: a live holder older than staleMs keeps the lock; stillMine() is false after a take-over', async () => {
  const d = dir();
  const lock = join(d, 'live.lock');
  writeFileSync(lock, JSON.stringify({ pid: process.ppid, at: 'x' }));
  const old = (Date.now() - 10 * 60_000) / 1000;
  utimesSync(lock, old, old);
  await assert.rejects(withFileLock(lock, async () => 'never', { timeoutMs: 100, staleMs: 1_000 }), /held by another keel-board/);
  assert.equal(JSON.parse(readFileSync(lock, 'utf8')).pid, process.ppid);

  const mine = join(d, 'mine.lock');
  let lost: boolean | null = null;
  await withFileLock(mine, async (held) => {
    assert.equal(held.stillMine(), true);
    writeFileSync(mine, JSON.stringify({ pid: 2 ** 22 + 12345, at: 'x', token: 'other' })); // taken over
    lost = !held.stillMine();
  });
  assert.equal(lost, true);
  assert.ok(new LockLostError('x') instanceof Error);
});
