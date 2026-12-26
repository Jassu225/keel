// scripts/bootstrap.sh with KEEL_BOARD_IF_DOWN=1 (a Codex session's start): a daemon that is built and
// loaded is left as it is, and only the version line is printed. A throwaway HOME and data folder; `launchctl`
// is a stand-in that writes down its calls, and `npm` one that fails, so nothing of this Mac is reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'bootstrap.sh');

// The session starts in `proj`, on the project list unless `listed` is false (the hook does nothing elsewhere).
function run(loaded: boolean, listed = true, from = '') {
  const base = realpathSync(mkdtempSync(join(tmpdir(), 'keel-ifdown-')));
  const data = join(base, 'data');
  const bin = join(base, 'bin');
  const calls = join(base, 'calls');
  const proj = join(base, 'proj');
  const config = join(base, 'config');
  for (const d of [bin, config, join(data, 'daemon/dist')]) mkdirSync(d, { recursive: true });
  spawnSync('git', ['init', '-q', proj]);
  writeFileSync(join(config, 'projects.json'), JSON.stringify({ v: 1, legacyImported: '2026-12-01T00:00:00.000Z', projects: listed ? { p: { id: 'p', name: 'proj', roots: [proj] } } : {} }));
  writeFileSync(join(data, 'daemon/dist/daemon.js'), '');
  writeFileSync(join(data, 'version-status.json'), JSON.stringify({ versionBehind: true, version: '1.0.0', storeVersion: '1.1.0' }));
  writeFileSync(join(bin, 'launchctl'), `#!/bin/bash\necho "$1" >>"${calls}"\n[ "$1" != print ] || { ${from ? `echo "	path = ${from}"; ` : ''}exit ${loaded ? 0 : 1}; }\n`, { mode: 0o755 });
  writeFileSync(join(bin, 'npm'), `#!/bin/bash\necho npm >>"${calls}"\nexit 1\n`, { mode: 0o755 });
  const r = spawnSync('/bin/bash', [SCRIPT], {
    env: { HOME: base, PATH: `${bin}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`, TMPDIR: base, KEEL_CONFIG_DIR: config, KEEL_BOARD_DATA: data, KEEL_BOARD_HOOK: '1', KEEL_BOARD_IF_DOWN: '1' },
    encoding: 'utf8',
    cwd: proj,
  });
  return { r, calls: existsSync(calls) ? readFileSync(calls, 'utf8').trim().split('\n') : [], plist: existsSync(join(base, 'Library/LaunchAgents/com.keel.board.plist')) };
}

test('a loaded daemon is left alone; the version line is printed', () => {
  const { r, calls, plist } = run(true);
  assert.equal(r.status, 0, r.stderr);
  assert.match(JSON.parse(r.stdout).systemMessage, /behind \(1\.0\.0 → 1\.1\.0\)/);
  assert.deepEqual([...new Set(calls)], ['print'], 'only looked at');
  assert.equal(plist, false, 'no launchd job written');
});

test("a loaded job that is another home's is not left alone", () => {
  assert.ok(run(true, true, '/nowhere/com.keel.board.plist').calls.includes('npm'), 'the setup goes on, which loads our own');
});

test('under another HOME the real launchd is never reached', { skip: process.platform !== 'darwin' }, () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'keel-otherhome-')));
  const env = { HOME: home, PATH: `${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`, TMPDIR: home };
  const r = spawnSync('/bin/bash', [SCRIPT], { env, encoding: 'utf8', input: '' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /is not this account's home folder/);
  assert.equal(existsSync(join(home, 'Library')) || existsSync(join(home, '.keel')), false);
  const stop = spawnSync('/bin/bash', [join(dirname(SCRIPT), '../bin/keel-board'), 'stop'], { env, encoding: 'utf8', input: '' });
  assert.match(stop.stderr, /nothing stopped/);
});

test('a daemon that is not loaded: the setup goes on', () => {
  const { calls } = run(false);
  assert.equal(calls[0], 'print');
  assert.ok(calls.includes('npm'), 'it went on to the build');
});

test('a session outside the project list: nothing is checked, printed or built', () => {
  const { r, calls, plist } = run(false, false);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '');
  assert.deepEqual(calls, []);
  assert.equal(plist, false);
});
