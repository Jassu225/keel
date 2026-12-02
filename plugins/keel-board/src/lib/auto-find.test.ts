// Tests for lib/auto-find.ts and the `keel-board auto` command (auto-cmd.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findLiveState, stateFilesUnder } from './auto-find.js';

const tmp = (): string => realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-find-')));

function put(root: string, kind: 'tickets' | 'units', id: string, worktree: string | null, extra = ''): string {
  const path = join(root, 'workflow', 'x', kind, id, 'state.yaml');
  mkdirSync(dirname(path), { recursive: true });
  const head = kind === 'tickets' ? `ticket:\n  identifier: ${id.toUpperCase()}\n` : `unit:\n  identifier: ${id}\n`;
  writeFileSync(path, `${head}${worktree ? `worktree_dir: ${worktree}\n` : ''}${extra}`);
  return path;
}

test('stateFilesUnder: reads tickets and units, identifier from the file, worktree resolved', () => {
  const root = tmp();
  put(root, 'tickets', 'kar-9', root);
  put(root, 'units', 'fix-it', null);
  const found = stateFilesUnder(root);
  assert.deepEqual(found.map((c) => [c.folder, c.identifier, c.worktree]).sort(), [['fix-it', 'fix-it', null], ['kar-9', 'KAR-9', root]]);
});

test('findLiveState: without a unit, the copy whose worktree_dir is this folder; stale copies are ignored', () => {
  const a = tmp();
  const b = tmp();
  const live = put(a, 'tickets', 'kar-9', a);
  put(a, 'tickets', 'kar-5', b); // another unit's file in a's checkout: stale here
  put(b, 'tickets', 'kar-9', a); // kar-9's copy in b: stale
  const r = findLiveState([a, b], a);
  assert.deepEqual(r, { ok: true, path: live, identifier: 'KAR-9' });
});

test('findLiveState: --unit finds it from another worktree, case-insensitive; unknown and none-here are errors', () => {
  const main = tmp();
  const wt = tmp();
  const live = put(wt, 'tickets', 'kar-9', wt);
  const r = findLiveState([main, wt], main, 'KAR-9');
  assert.equal(r.ok && r.path, live);
  const none = findLiveState([main, wt], main);
  assert.equal(none.ok, false);
  assert.match(none.ok ? '' : none.error, /--unit/);
  const unk = findLiveState([main, wt], main, 'KAR-1');
  assert.equal(unk.ok, false);
});

test('findLiveState: two units claiming this worktree need --unit', () => {
  const a = tmp();
  put(a, 'tickets', 'kar-1', a);
  put(a, 'tickets', 'kar-2', a);
  const r = findLiveState([a], a);
  assert.equal(r.ok, false);
  assert.match(r.ok ? '' : r.error, /KAR-1, KAR-2|KAR-2, KAR-1/);
  assert.equal(findLiveState([a], a, 'kar-2').ok, true);
});

// The command itself, in a real git checkout.
const here = dirname(fileURLToPath(import.meta.url));
const cmd = join(here, '..', 'auto-cmd.ts');
const tsx = pathToFileURL(createRequire(import.meta.url).resolve('tsx')).href;
const run = (cwd: string, ...args: string[]) =>
  spawnSync(process.execPath, ['--import', tsx, cmd, ...args], { cwd, encoding: 'utf8', env: { ...process.env, TMPDIR: process.env.TMPDIR ?? tmpdir() } });

function repo(): string {
  const root = tmp();
  const g = (...a: string[]) => spawnSync('git', a, { cwd: root, encoding: 'utf8' });
  g('init', '-q');
  put(root, 'tickets', 'kar-9', root);
  mkdirSync(join(root, '.claude'), { recursive: true });
  writeFileSync(join(root, '.claude', 'settings.local.json'), JSON.stringify({ permissions: { ask: ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(rm *)'] }, other: 1 }, null, 2) + '\n');
  return root;
}

test('keel-board auto: on lifts the git ask rules, status reports, off puts them back; by is you', () => {
  const root = repo();
  const settings = join(root, '.claude', 'settings.local.json');
  const on = run(root, 'on', '--json');
  assert.equal(on.status, 0, on.stderr);
  const j = JSON.parse(on.stdout);
  assert.equal(j.unit, 'KAR-9');
  assert.equal(j.on, true);
  assert.equal(j.by, 'you');
  assert.deepEqual(j.lifted.sort(), ['Bash(git commit:*)', 'Bash(git push *)']);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')).permissions.ask, ['Bash(rm *)']);
  const st = run(root, 'status');
  assert.equal(st.status, 0);
  assert.match(st.stdout, /KAR-9: auto-mode on since .* \(by you\)/);
  const sj = JSON.parse(run(root, 'status', '--json').stdout);
  assert.equal(sj.on, true);
  const off = run(root, 'off');
  assert.equal(off.status, 0, off.stderr);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')).permissions.ask.sort(), ['Bash(git commit:*)', 'Bash(git push *)', 'Bash(rm *)']);
  assert.match(run(root, 'status').stdout, /auto-mode off/);
});

test('keel-board auto: usage errors exit 2, unknown unit exits 1', () => {
  const root = repo();
  assert.equal(run(root).status, 2);
  assert.equal(run(root, 'maybe').status, 2);
  assert.equal(run(root, 'on', '--unit').status, 2);
  assert.equal(run(root, 'on', '--unit', 'KAR-404').status, 1);
  const outside = tmp();
  assert.equal(run(outside, 'status').status, 2);
});
