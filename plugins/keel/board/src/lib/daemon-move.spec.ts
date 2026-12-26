// lib/daemon-move.spec.ts — the daemon's start moves keel-board's folders into keel's when nothing
// else of keel-board runs (lib/keel-home-move.mjs), and exits, for launchd to start it on the new
// paths. A Mac that only ever updates itself moves this way. Its own HOME; no store is reached.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

test('the daemon moves the folders at its start and exits; the events it had read are not replayed', () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-daemon-move-')));
  const was = join(home, '.keel', 'plugins', 'keel-board', 'data');
  const data = join(home, '.keel', 'plugins', 'keel', 'data', 'board');
  mkdirSync(was, { recursive: true });
  mkdirSync(join(home, '.keel', 'plugins', 'keel-board', 'config'), { recursive: true });
  writeFileSync(join(was, 'events.jsonl'), '{}\n');
  const r = spawnSync(process.execPath, ['--import', 'tsx', join(SRC, 'daemon.ts')], {
    cwd: SRC,
    env: { PATH: process.env.PATH, HOME: home, TMPDIR: process.env.TMPDIR },
    encoding: 'utf8',
    timeout: 60_000,
  });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.ok(lstatSync(was).isSymbolicLink());
  assert.ok(lstatSync(data).isDirectory());
  assert.equal(realpathSync(was), data);
  assert.match(readFileSync(join(data, 'daemon.log'), 'utf8'), /moved .*keel-board\/data -> /);
  assert.ok(!existsSync(join(data, 'checkpoints.json')), 'it did nothing else');
});
