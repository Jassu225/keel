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

function cli(args: string[], opts: { cwd?: string; tracked?: Record<string, unknown>; devicesCache?: Record<string, unknown>; env?: Record<string, string> } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'ksf-cli-')));
  const data = join(base, 'data');
  mkdirSync(data);
  mkdirSync(join(base, 'cfg'));
  if (opts.tracked) writeFileSync(join(data, 'tracked.json'), JSON.stringify(opts.tracked));
  if (opts.devicesCache) writeFileSync(join(data, 'devices.json'), JSON.stringify(opts.devicesCache));
  return spawnSync(process.execPath, ['--import', TSX, join(SRC, 'device-cli.ts'), ...args], {
    cwd: opts.cwd ?? base,
    env: {
      PATH: process.env.PATH,
      // tsx keeps a cache under the temp folder (a sandbox allows only its own).
      ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
      HOME: base,
      KEEL_BOARD_DATA: data,
      KEEL_CONFIG_DIR: join(base, 'cfg'),
      KEEL_DEVICE_ID: 'test-dev',
      KEEL_BOARD_DRYRUN: '1',
      KEEL_MEMORY_DIR: '',
      ...opts.env,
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

test('keel-board master-address: refused (exit 1, one line of why) with no master running; --json still prints; usage errors exit 2', () => {
  const tracked = { '/k/.git': { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: '/k', backup: true } };
  const r = cli(['master-address', '--project', 'karmasuite', '--json'], { tracked });
  assert.equal(r.status, 1, r.stderr);
  const out = JSON.parse(r.stdout);
  assert.equal(out.project, 'karmasuite-k3f9x2');
  assert.equal(out.master, null);
  assert.deepEqual(out.self, { peer: null, address: null, app: null });
  assert.equal(out.reachable, false);
  assert.equal(out.restartHelps, false);
  assert.match(out.why, /no master session is running for karmasuite \(looked for karmasuite-master\)/);
  assert.equal(r.stderr.trim().split('\n').length, 1, 'one line of why');
  assert.match(r.stderr, /keel-board: no master session is running for karmasuite/);
  // Without --project: the only project this Mac follows.
  assert.equal(cli(['master-address'], { tracked }).status, 1);
  assert.equal(cli(['master-address', '--project', 'nope'], { tracked }).status, 2);
  assert.equal(cli(['master-address', '--project'], { tracked }).status, 2);
  assert.equal(cli(['master-address']).status, 2, 'no project to choose');
  // A Codex session asks ($CODEX_THREAD_ID, no $CLAUDE_PID): its app is known even before its row is.
  const codex = JSON.parse(cli(['master-address', '--project', 'karmasuite', '--json'], { tracked, env: { CODEX_THREAD_ID: 'thread-1' } }).stdout);
  assert.equal(codex.self.app, 'codex');
  assert.equal(codex.reachable, false);
  assert.equal(codex.restartHelps, false);
});

test('keel-board device-run: --auto only on start-ticket; auto needs a unit and on|off (checked before the store is read)', () => {
  const run = (...a: string[]) => cli(['device-run', 'self', ...a]);
  const ping = run('ping', '--auto');
  assert.equal(ping.status, 2);
  assert.match(ping.stderr, /--auto goes with start-ticket only/);
  assert.match(run('backup', '--auto').stderr, /--auto goes with start-ticket only/);
  assert.match(run('auto', 'KAR-1').stderr, /usage: keel-board device-run <device> auto <unit> on\|off/);
  assert.match(run('auto', 'KAR-1', 'maybe').stderr, /usage: keel-board device-run <device> auto <unit> on\|off/);
  assert.match(run('auto', 'on').stderr, /usage: keel-board device-run <device> auto <unit> on\|off/);
  assert.match(run('ping', 'extra', 'more').stderr, /takes one argument/);
  // Well-formed: it gets as far as the device lookup (the in-memory store has none).
  assert.match(run('auto', 'KAR-1', 'on').stderr, /no device "self"/);
  assert.match(run('start-ticket', 'KAR-1', '--auto').stderr, /no device "self"/);
  // --app: a known agent, on start-ticket only.
  assert.match(run('start-ticket', 'KAR-1', '--app', 'codex').stderr, /no device "self"/);
  assert.match(run('start-ticket', 'KAR-1', '--auto', '--app', 'claude').stderr, /no device "self"/);
  assert.match(run('start-ticket', 'KAR-1', '--app', 'gemini').stderr, /--app needs one of: claude, codex/);
  assert.match(run('start-ticket', 'KAR-1', '--app').stderr, /--app needs one of: claude, codex/);
  assert.match(run('ping', '--app', 'codex').stderr, /--app goes with start-ticket only/);
  assert.match(run('restart-session', 'KAR-1', '--app', 'codex').stderr, /--app goes with start-ticket only/);
  // --session: a Codex thread id, on restart-session only.
  assert.match(run('restart-session', 'my-unit', '--session', '019e-ab_C', '--wait', '30').stderr, /no device "self"/);
  assert.match(run('restart-session', 'KAR-1', '--session', 'a b;c').stderr, /--session needs a Codex session id/);
  assert.match(run('restart-session', 'KAR-1', '--session').stderr, /--session needs a Codex session id/);
  assert.match(run('start-ticket', 'KAR-1', '--session', 'abc').stderr, /--session goes with restart-session only/);
});

test('keel-board devices --cache --json: only the daemon’s devices.json (sessions and projectPlugins in it); exit 2 without one; not with --live', () => {
  const none = cli(['devices', '--cache', '--json']);
  assert.equal(none.status, 2);
  assert.match(none.stderr, /no devices cache yet/);
  assert.equal(cli(['devices', '--cache', '--live']).status, 2);

  const session = { app: 'codex', unitId: 'KAR-1', name: 'B:KAR-1', sessionId: 's1', plugins: ['keel', 'keel-messaging'], status: 'idle', pid: 7, bridgeSessionId: null, title: null, folder: 'f', tmuxPane: null, startedAt: '2026-12-18T10:00:00.000Z', statusAt: null, waiting: null };
  const row = { label: 'A', name: 'Mac A', deviceId: 'dev-a', lastSeenAt: new Date().toISOString(), self: false, master: false, masterProjects: [], forgotten: false, stale: false, sessions: [session], projectPlugins: { 'p-1': ['keel', 'keel-messaging'] } };
  const r = cli(['devices', '--cache', '--json'], { devicesCache: { updatedAt: '2026-12-18T10:00:00.000Z', self: 'test-dev', devices: [row] } });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { source: string; updatedAt: string; self: string; devices: Array<typeof row> };
  assert.equal(out.source, 'cache');
  assert.equal(out.updatedAt, '2026-12-18T10:00:00.000Z');
  assert.equal(out.self, 'test-dev');
  assert.deepEqual(out.devices[0].projectPlugins, { 'p-1': ['keel', 'keel-messaging'] });
  assert.deepEqual(out.devices[0].sessions, [session]);
});
