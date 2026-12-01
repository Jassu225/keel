// `keel-board projects find` and the CLI's project choice (D6), run as the real
// CLI (device-cli.ts) against the in-memory store (KEEL_BOARD_DRYRUN=1), with a
// throwaway HOME, config folder and data folder.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');
const TSX = pathToFileURL(createRequire(join(SRC, 'package.json')).resolve('tsx')).href;

function cli(args: string[], opts: { cwd?: string; tracked?: Record<string, unknown> } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ksf-cli-')));
  const data = join(base, 'data');
  mkdirSync(data);
  mkdirSync(join(base, 'cfg'));
  if (opts.tracked) writeFileSync(join(data, 'tracked.json'), JSON.stringify(opts.tracked));
  return spawnSync(process.execPath, ['--import', TSX, join(SRC, 'device-cli.ts'), ...args], {
    cwd: opts.cwd ?? base,
    env: {
      PATH: process.env.PATH,
      HOME: base,
      KEEL_BOARD_DATA: data,
      KEEL_CONFIG_DIR: join(base, 'cfg'),
      KEEL_DEVICE_ID: 'test-dev',
      KEEL_BOARD_DRYRUN: '1',
      KEEL_MEMORY_DIR: '',
    },
    encoding: 'utf8',
  });
}

test('keel-board projects find --remote … --json: {} when the store has none; usage without a remote', () => {
  const r = cli(['projects', 'find', '--remote', 'git@github.com:acme/karmasuite.git', '--json']);
  assert.equal(r.status, 0, r.stderr);
  assert.deepEqual(JSON.parse(r.stdout), {});
  const bad = cli(['projects', 'find']);
  assert.equal(bad.status, 2);
  assert.match(bad.stderr, /usage: keel-board projects find --remote/);
});

test('keel-board projects list | set-prefix | next-unit: exit codes through the real CLI (empty in-memory store)', () => {
  const list = cli(['projects', 'list', '--json']);
  assert.equal(list.status, 0, list.stderr);
  assert.deepEqual(JSON.parse(list.stdout), []);
  const bad = cli(['projects', 'set-prefix', 'alpha-aaaaaa', 'a-b', '--json']);
  assert.equal(bad.status, 1, 'a prefix that is not 1-4 letters or digits is refused');
  assert.match(bad.stderr, /not a unit prefix/);
  const missing = cli(['projects', 'set-prefix', 'alpha-aaaaaa', 'agw', '--json']);
  assert.equal(missing.status, 2, 'no row for the project: the store cannot answer');
  assert.match(missing.stderr, /no row for project alpha-aaaaaa/);
  const noRow = cli(['projects', 'next-unit', 'alpha-aaaaaa', '--at-least', '4', '--json']);
  assert.equal(noRow.status, 2);
  assert.equal(cli(['projects', 'next-unit', 'alpha-aaaaaa', '--at-least', 'x']).status, 2);
  assert.equal(cli(['projects', 'next-unit']).status, 2);
  assert.equal(cli(['projects', 'set-prefix', 'alpha-aaaaaa']).status, 2);
});

test('keel-board card-owner: refused with no project to choose; --project builds the card uid', () => {
  const none = cli(['card-owner', 'KAR-1', '--json']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /follows no project/);
  const tracked = {
    '/k/.git': { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: '/k', backup: true },
    '/o/.git': { id: 'other-a1b2c3', name: 'other', root: '/o', backup: true },
  };
  const several = cli(['card-owner', 'KAR-1', '--json'], { tracked });
  assert.equal(several.status, 2);
  assert.match(several.stderr, /none of the projects this Mac follows/);
  const named = cli(['card-owner', 'KAR-1', '--project', 'other', '--json'], { tracked });
  assert.equal(named.status, 0, named.stderr);
  const out = JSON.parse(named.stdout);
  assert.equal(out.uid, 'other-a1b2c3~KAR-1');
  assert.equal(out.projectId, 'other-a1b2c3');
  assert.equal(out.unitId, 'KAR-1');
  assert.equal(out.exists, false);
  const unknown = cli(['card-owner', 'KAR-1', '--project', 'nope'], { tracked });
  assert.equal(unknown.status, 2);
  assert.match(unknown.stderr, /no project "nope"/);
});
