// lib/checkpoints-move.spec.ts — the data folder moved (keel-home-move.mjs): the events file has a
// new path, and the daemon resumes where it was instead of replaying it.
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const base = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-checkpoints-'));
const now = join(base, 'now');
const before = join(base, 'before');
mkdirSync(now);
symlinkSync(now, before);
writeFileSync(join(now, 'events.jsonl'), '{}\n');
writeFileSync(
  join(now, 'checkpoints.json'),
  JSON.stringify({ [join(before, 'events.jsonl')]: { byteOffset: 3, fileSize: 3, inode: 0, sessionId: '__events__' } }),
);
process.env.KEEL_BOARD_DATA = now;

test('the events offset follows the file to its new path', async () => {
  const { Checkpoints } = await import('./checkpoints.js');
  const c = new Checkpoints();
  c.load();
  assert.equal(c.get(join(now, 'events.jsonl'))?.byteOffset, 3);
});
