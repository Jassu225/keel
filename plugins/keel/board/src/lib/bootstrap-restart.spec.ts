// scripts/bootstrap.sh across releases: the daemon is restarted only where board/ changed (build.json's
// boardHash against the running daemon's), a failed build keeps the one built before, and the options the
// plugin had are saved once from the launchd job (scripts/options.sh). A copy of this board in a throwaway
// HOME; `launchctl`, `npm`, `curl` and `lsof` are stand-ins, so nothing of this Mac is reached.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { appendFileSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const BOARD = join(dirname(fileURLToPath(import.meta.url)), '..', '..');

function mac() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-restart-')));
  const home = join(base, 'home');
  const stubs = join(base, 'stubs');
  const data = join(home, 'data');
  const board = join(base, 'board');
  const plist = join(home, 'Library', 'LaunchAgents', 'com.keel.board.plist');
  for (const d of [stubs, data, join(home, 'Library', 'LaunchAgents')]) mkdirSync(d, { recursive: true });
  for (const d of ['.claude-plugin', 'bin', 'scripts', 'src']) {
    cpSync(join(BOARD, d), join(board, d), { recursive: true, filter: (f) => !f.includes('node_modules') });
  }
  const exe = (file: string, body: string) => writeFileSync(file, `#!/bin/bash\n${body}\n`, { mode: 0o755 });
  // The job as launchd keeps it: <base>/loaded. <base>/disabled: bootstrap fails until enabled;
  // <base>/busy: as many bootstraps fail as it has lines; <base>/kill: the run is killed at bootout.
  exe(
    join(stubs, 'launchctl'),
    `echo "$1" >>"${base}/launchctl"
case "$1" in
  print) [ -f "${base}/loaded" ] ;;
  bootout) rm -f "${base}/loaded"; [ ! -f "${base}/kill" ] || { rm "${base}/kill"; kill -TERM $PPID; } ;;
  enable) rm -f "${base}/disabled" ;;
  bootstrap)
    [ ! -f "${base}/disabled" ] || exit 5
    if [ -s "${base}/busy" ]; then sed -i '' 1d "${base}/busy"; exit 37; fi
    touch "${base}/loaded" ;;
esac`,
  );
  // `npm install` passes; `npm run build` writes dist/daemon.js (which build it is), or fails with <base>/fail.
  exe(join(stubs, 'npm'), `echo "$1" >>"${base}/npm"\n[ "$1" = run ] || { [ -f "${base}/no-store" ] && exit 0; d=node_modules/@firenook/cli-darwin-${process.arch}/bin; mkdir -p $d; : >$d/firenook; chmod +x $d/firenook; exit 0; }\n[ ! -f "${base}/fail" ] || exit 1\nmkdir -p dist && grep -c . daemon.ts >dist/daemon.js`);
  for (const c of ['curl', 'lsof', 'pkill', 'pgrep', 'open']) exe(join(stubs, c), 'exit 1');

  const calls = (name: string): string[] => (existsSync(join(base, name)) ? readFileSync(join(base, name), 'utf8').split('\n').filter(Boolean) : []);
  const json = <T>(file: string): T => JSON.parse(readFileSync(join(data, file), 'utf8')) as T;
  const built = () => json<{ version: string; pluginRoot: string; boardHash: string }>('daemon/build.json');
  const run = (more: Record<string, string> = {}) => {
    rmSync(join(base, 'launchctl'), { force: true });
    rmSync(join(base, 'npm'), { force: true });
    return spawnSync('/bin/bash', [join(board, 'scripts', 'bootstrap.sh')], {
      encoding: 'utf8',
      cwd: home,
      timeout: 120_000,
      env: {
        PATH: `${stubs}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin`,
        HOME: home,
        TMPDIR: base,
        KEEL_BOARD_DATA: data,
        KEEL_CONFIG_DIR: join(home, '.keel', 'config'),
        ...more,
      },
    });
  };
  const version = (v: string) => writeFileSync(join(board, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'keel-board', version: v }));
  /** The daemon as it would say it runs: started from the build of now. */
  const daemonRuns = () =>
    writeFileSync(join(data, 'daemon-status.json'), JSON.stringify({ updatedAt: 'x', pid: process.pid, boardHash: built().boardHash, listeners: [] }));
  const restarted = () => calls('launchctl').includes('kickstart');
  return { base, data, board, plist, calls, built, run, version, daemonRuns, restarted };
}

test('a release that changed nothing under board/ moves build.json on without a restart; any other change restarts', () => {
  const m = mac();
  m.version('9.0.0');
  const first = m.run();
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(m.calls('npm'), ['install', 'run']);
  assert.match(m.built().boardHash, /^[0-9a-f]{40}$/);
  const hash = m.built().boardHash;
  m.daemonRuns();

  m.version('9.0.1'); // the manifest changes at every release and does not count
  const same = m.run();
  assert.equal(same.status, 0, same.stderr);
  assert.deepEqual([m.built().version, m.built().boardHash], ['9.0.1', hash]);
  assert.deepEqual(m.calls('npm'), []);
  assert.equal(m.restarted(), false, same.stderr);
  assert.match(same.stderr, /without a restart/);

  appendFileSync(join(m.board, 'scripts', 'notify-stop.sh'), '# changed\n');
  m.version('9.0.2');
  const script = m.run();
  assert.equal(script.status, 0, script.stderr);
  assert.notEqual(m.built().boardHash, hash);
  assert.equal(m.restarted(), true, script.stderr);
  m.daemonRuns();

  appendFileSync(join(m.board, 'src', 'daemon.ts'), '// changed\n');
  const src = m.run();
  assert.deepEqual(m.calls('npm'), ['install', 'run']);
  assert.equal(m.restarted(), true, src.stderr);

  // No daemon saying what it runs (an older one): restarted, as before.
  rmSync(join(m.data, 'daemon-status.json'));
  m.version('9.0.3');
  m.run();
  assert.equal(m.restarted(), true);
});

test('a failed build keeps the daemon built before, moves nothing on, and the next run builds again', () => {
  const m = mac();
  m.version('9.0.0');
  assert.equal(m.run().status, 0);
  m.daemonRuns();
  const dist = () => readFileSync(join(m.data, 'daemon', 'dist', 'daemon.js'), 'utf8');
  const [old, was] = [dist(), m.built()];

  appendFileSync(join(m.board, 'src', 'daemon.ts'), '// changed\n');
  m.version('9.0.1');
  writeFileSync(join(m.base, 'fail'), '');
  const failed = m.run();
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /did not build/);
  assert.equal(dist(), old);
  assert.deepEqual(m.built(), was);
  assert.equal(m.restarted(), false);

  rmSync(join(m.base, 'fail'));
  const again = m.run();
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(m.calls('npm'), ['install', 'run']);
  assert.notEqual(dist(), old);
  assert.equal(m.built().version, '9.0.1');
  assert.equal(m.restarted(), true);
  assert.ok(!existsSync(join(m.data, 'daemon', '.unbuilt')) && !existsSync(join(m.data, 'daemon', 'dist.prev')));
});

test("the plugin's options are saved once from the launchd job, 0600, and read on every run; the environment wins", () => {
  const m = mac();
  const entry = (k: string, v: string) => `<key>CLAUDE_PLUGIN_OPTION_${k}</key><string>${v}</string>`;
  writeFileSync(join(m.data, '.env'), 'DB_PROVIDER=local\n');
  writeFileSync(
    m.plist,
    `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict><key>EnvironmentVariables</key><dict>${[
      entry('board_port', '4999'),
      entry('idle_minutes', '12'),
      entry('db_provider', 'local'),
      entry('firestore_private_key', 'SECRET'),
    ].join('')}</dict></dict></plist>`,
  );
  const file = join(m.data, 'plugin-options.env');
  const job = () => readFileSync(m.plist, 'utf8');

  const first = m.run();
  assert.equal(first.status, 0, first.stderr);
  // db_provider is the .env's already (a later store switch writes there); a key's content never.
  assert.deepEqual(readFileSync(file, 'utf8').trim().split('\n').sort(), ['board_port=4999', 'idle_minutes=12']);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.match(job(), /CLAUDE_PLUGIN_OPTION_board_port<\/key><string>4999</);
  assert.match(job(), /CLAUDE_PLUGIN_OPTION_idle_minutes<\/key><string>12</);
  assert.doesNotMatch(job(), /SECRET/);

  // Saved once: what the job holds later doesn't rewrite it, and an option in the environment wins.
  const env = m.run({ CLAUDE_PLUGIN_OPTION_board_port: '5001' });
  assert.equal(env.status, 0, env.stderr);
  assert.match(job(), /board_port<\/key><string>5001</);
  assert.match(readFileSync(file, 'utf8'), /^board_port=4999$/m);
  m.run();
  assert.match(job(), /board_port<\/key><string>4999</);
});

test('a reload never ends with no daemon: a disabled job, launchd still busy with the old one, a run killed midway', () => {
  const m = mac();
  m.version('9.0.0');
  const loaded = () => existsSync(join(m.base, 'loaded'));
  writeFileSync(join(m.base, 'disabled'), '');
  assert.equal(m.run().status, 0);
  assert.ok(loaded(), 'enabled before it is loaded');

  // Another port: another job file, so bootout and bootstrap.
  writeFileSync(join(m.base, 'busy'), '1\n2\n');
  const busy = m.run({ CLAUDE_PLUGIN_OPTION_board_port: '5001' });
  assert.equal(busy.status, 0, busy.stderr);
  assert.ok(loaded(), busy.stderr);
  assert.equal(m.calls('launchctl').filter((c) => c === 'bootstrap').length, 3);
  assert.match(busy.stderr, /\(re\)loaded/);

  writeFileSync(join(m.base, 'kill'), '');
  const killed = m.run({ CLAUDE_PLUGIN_OPTION_board_port: '5002' });
  assert.notEqual(killed.status, 0);
  assert.ok(loaded(), 'loaded again on the way out');

  writeFileSync(join(m.base, 'busy'), 'x\n'.repeat(100));
  const never = m.run({ CLAUDE_PLUGIN_OPTION_board_port: '5003' });
  assert.equal(never.status, 0, never.stderr);
  assert.match(never.stderr, /did not load: run `keel board restart`/);
  assert.doesNotMatch(never.stderr, /\(re\)loaded/);
});

test("a local store whose program npm could not fetch: said, and fetched by the next run; a board on the cloud does not need it", () => {
  const m = mac();
  m.version('9.0.0');
  writeFileSync(join(m.base, 'no-store'), '');
  const first = m.run();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stderr, /npm could not fetch this Mac's store/);
  m.daemonRuns();
  rmSync(join(m.base, 'no-store'));
  const second = m.run();
  assert.deepEqual(m.calls('npm'), ['install', 'run']);
  assert.doesNotMatch(second.stderr, /could not fetch/);
  m.daemonRuns();
  m.run();
  assert.deepEqual(m.calls('npm'), []);

  rmSync(join(m.data, 'daemon', 'node_modules', '@firenook'), { recursive: true });
  m.run({ CLAUDE_PLUGIN_OPTION_firestore_mode: 'cloud', CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', CLAUDE_PLUGIN_OPTION_gcp_project_id: 'p' });
  assert.deepEqual(m.calls('npm'), []);
});
