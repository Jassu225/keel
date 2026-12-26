// Try mode through the real shell scripts: scripts/bootstrap.sh, bin/keel-board and
// stash/bin/keel-board-try, each run in a throwaway HOME with stand-ins for launchctl,
// lsof, pkill, pgrep, npm, curl, open and claude on PATH. Nothing here touches
// the real home, launchd, a port, or a daemon: the stand-ins only log their
// arguments. The normal setup is faked (a plist, a per-repo data folder, a
// listener) and must come out untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FLOW = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOOTSTRAP = join(FLOW, 'scripts', 'bootstrap.sh');
const KEEL_BOARD = join(FLOW, 'bin', 'keel-board');
const TRY_BIN = join(FLOW, 'stash', 'bin', 'keel-board-try');

const exe = (file: string, body: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
};

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-try-')));
  const home = join(base, 'home');
  const stubs = join(base, 'stubs');
  const log = join(base, 'log');
  mkdirSync(log, { recursive: true });
  mkdirSync(join(home, 'Library', 'LaunchAgents'), { recursive: true });
  const L = (n: string) => `echo "$*" >> "${log}/${n}"`;
  exe(join(stubs, 'launchctl'), `${L('launchctl')}\ncase "$1" in print) exit "\${STUB_LAUNCHCTL_PRINT:-1}" ;; esac\nexit 0`);
  exe(join(stubs, 'lsof'), `${L('lsof')}\nif [ -n "\${STUB_LISTENER_PID:-}" ] && case "$*" in *"tcp:$STUB_LISTENER_PORT"*) true ;; *) false ;; esac; then echo "$STUB_LISTENER_PID"; exit 0; fi\nexit 1`);
  exe(join(stubs, 'pkill'), `${L('pkill')}\nexit 1`);
  exe(join(stubs, 'pgrep'), `${L('pgrep')}\nexit 1`);
  // macOS mktemp with no template ignores $TMPDIR; bootstrap uses it for the plist.
  exe(join(stubs, 'mktemp'), `if [ $# -eq 0 ]; then exec /usr/bin/mktemp "${base}/tmp.XXXXXXXX"; fi\nexec /usr/bin/mktemp "$@"`);
  exe(join(stubs, 'open'), `${L('open')}\nexit 0`);
  exe(join(stubs, 'curl'), `${L('curl')}\nexit "\${STUB_CURL_RC:-1}"`);
  exe(join(stubs, 'npm'), `echo "$* PORT=$PORT KEEL_TRY=$KEEL_TRY" >> "${log}/npm"\ncase "$*" in *"run build"*) mkdir -p dist; : > dist/daemon.js ;; *install*) mkdir -p node_modules ;; esac\nexit 0`);
  exe(join(stubs, 'claude'), `echo "$*" > "${log}/claude-args"\nenv > "${log}/claude-env"\nexit 0`);
  const f = {
    base,
    home,
    log,
    stubs,
    flowData: join(home, '.claude', 'plugins', 'data', 'keel-board'),
    newData: join(home, '.keel', 'plugins', 'keel', 'data', 'board'),
    agents: join(home, 'Library', 'LaunchAgents'),
    cfgTry: join(home, '.config', 'keel-try'),
    cfgLive: join(home, '.config', 'keel'),
    logOf: (n: string): string[] => (existsSync(join(log, n)) ? readFileSync(join(log, n), 'utf8').split('\n').filter(Boolean) : []),
    env(more: Record<string, string> = {}): Record<string, string> {
      const e: Record<string, string> = {
        PATH: `${stubs}:${process.env.PATH ?? ''}`,
        HOME: home,
        TMPDIR: process.env.TMPDIR ?? tmpdir(),
        ...more,
      };
      return e;
    },
    run(file: string, args: string[], env: Record<string, string>, input?: string) {
      return spawnSync(file, args, { env: f.env(env), encoding: 'utf8', input, cwd: home, timeout: 120_000 });
    },
  };
  return f;
}

/** The normal setup, faked: its plist (naming its per-repo folder), that folder, and a fake PocketBase for the try folder. */
function liveSetup(f: ReturnType<typeof fixture>) {
  const repoDir = join(f.flowData, '-Users-x-karmasuite--git');
  mkdirSync(join(repoDir, 'daemon'), { recursive: true });
  writeFileSync(join(repoDir, 'project.conf'), 'PROJECT=/x\n');
  writeFileSync(join(repoDir, 'checkpoints.json'), '{"a":1}\n');
  writeFileSync(join(repoDir, 'daemon', 'marker'), 'live\n');
  const plist = join(f.agents, 'com.keel.board.plist');
  const body = `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>com.keel.board</string>\n<key>EnvironmentVariables</key><dict><key>CLAUDE_PLUGIN_DATA</key><string>${repoDir}</string></dict></dict></plist>\n`;
  writeFileSync(plist, body);
  return { repoDir, plist, plistBody: body };
}

function fakePocketbase(f: ReturnType<typeof fixture>, dataDir: string): void {
  exe(join(dataDir, 'pocketbase', 'pocketbase'), 'exit 0');
}

function tree(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      out.push(`${p}:${e.isSymbolicLink() ? 'L' : e.isDirectory() ? 'D' : 'F'}`);
      if (e.isDirectory()) walk(p);
    }
  };
  walk(dir);
  return out.sort();
}

/** A plist as JSON (macOS plutil). */
function plistJson(file: string): { Label: string; EnvironmentVariables: Record<string, string>; ProgramArguments: string[] } {
  const r = spawnSync('plutil', ['-convert', 'json', '-o', '-', file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  return JSON.parse(r.stdout);
}

test('bootstrap.sh with KEEL_TRY=1: the normal plist, folder and board port are untouched; the try job is its own', async (t) => {
  const f = fixture();
  const live = liveSetup(f);
  const tryData = join(f.flowData, 'try');
  fakePocketbase(f, tryData);
  const liveBefore = tree(f.flowData).filter((p) => !p.startsWith(tryData));
  // A listener standing for the normal board; the lsof stand-in answers for it.
  const listener: ChildProcess = spawn(process.execPath, ['-e', 'setInterval(()=>{},1000)'], { stdio: 'ignore' });
  t.after(() => listener.kill());
  const liveBoardPort = '4317';
  const r = f.run(BOOTSTRAP, [], {
    KEEL_TRY: '1',
    KEEL_BOARD_NO_RESTART: '1',
    KEEL_CONFIG_DIR: f.cfgTry,
    KEEL_ROOT_KEEL: join(FLOW, '..'),
    KEEL_ROOT_KEEL_BOARD: FLOW,
    CLAUDE_PLUGIN_OPTION_board_port: liveBoardPort, // what a session might carry: the live port
    CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090',
    STUB_LISTENER_PID: String(listener.pid),
    STUB_LISTENER_PORT: liveBoardPort,
  });
  assert.equal(r.status, 0, r.stderr);

  // The normal setup: byte for byte.
  assert.equal(readFileSync(live.plist, 'utf8'), live.plistBody, 'the normal plist is not rewritten');
  assert.equal(lstatSync(live.repoDir).isDirectory() && !lstatSync(live.repoDir).isSymbolicLink(), true, 'the normal per-repo folder is not renamed or replaced by a symlink');
  assert.deepEqual(tree(f.flowData).filter((p) => !p.startsWith(tryData)), liveBefore);
  assert.ok(!existsSync(join(f.flowData, 'mac')), 'no mac/ folder is made');
  assert.ok(!existsSync(join(f.home, '.keel')), 'nor ~/.keel');
  assert.equal(readFileSync(join(live.repoDir, 'checkpoints.json'), 'utf8'), '{"a":1}\n');
  // Nothing stopped, nothing looked at on the normal port.
  assert.equal(listener.exitCode, null, 'the process on the normal board port is still running');
  assert.doesNotThrow(() => process.kill(listener.pid!, 0));
  assert.ok(!f.logOf('lsof').some((l) => l.includes('4317')), `no lsof on 4317: ${f.logOf('lsof')}`);
  assert.deepEqual(f.logOf('pkill'), []);
  // Every launchctl call names the try job (bootout/bootstrap/enable/print): never the normal one.
  const lc = f.logOf('launchctl');
  assert.ok(lc.length > 0);
  for (const l of lc) {
    assert.ok(l.includes('com.keel.board.try'), l);
    assert.ok(!/com\.keel\.board(\.plist|\s|$)/.test(l), l);
  }

  // The try job.
  const tryPlist = join(f.agents, 'com.keel.board.try.plist');
  assert.ok(existsSync(tryPlist));
  const p = plistJson(tryPlist);
  assert.equal(p.Label, 'com.keel.board.try');
  const env = p.EnvironmentVariables;
  assert.equal(env.KEEL_TRY, '1');
  assert.equal(env.KEEL_BOARD_DATA, tryData);
  assert.equal(env.CLAUDE_PLUGIN_DATA, tryData);
  assert.equal(env.KEEL_CONFIG_DIR, f.cfgTry);
  assert.equal(env.KEEL_MEMORY_DIR, '');
  assert.equal(env.KEEL_PROJECT_ROOT_PATH, '');
  assert.equal(env.KEEL_ROOT_KEEL_BOARD, FLOW);
  assert.equal(env.KEEL_ROOT_KEEL, join(FLOW, '..'));
  assert.equal(env.CLAUDE_PLUGIN_OPTION_board_port, '4318', 'the live port in the session options does not reach the job');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_pocketbase_port, '8091');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  // Built into the try folder only.
  assert.ok(existsSync(join(tryData, 'daemon', 'dist', 'daemon.js')));
  assert.ok(!existsSync(join(live.repoDir, 'daemon', 'dist')));
});

test('bootstrap.sh without KEEL_TRY (control): the same fixture does move the normal folder and rewrite its job', () => {
  const f = fixture();
  const live = liveSetup(f);
  fakePocketbase(f, live.repoDir); // the moved folder is where PocketBase lives
  const r = f.run(BOOTSTRAP, [], { KEEL_BOARD_NO_RESTART: '1', KEEL_CONFIG_DIR: f.cfgLive });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(f.newData, 'project.conf')), 'moved into ~/.keel');
  assert.ok(lstatSync(live.repoDir).isSymbolicLink(), 'a symlink is left at the old path');
  assert.notEqual(readFileSync(live.plist, 'utf8'), live.plistBody, 'the normal plist is rewritten');
  assert.ok(f.logOf('launchctl').some((l) => l.includes(live.plist)));
});

/** A Mac whose keel-board runs from the folder before ~/.keel, with a link from the per-repo days. */
function macBefore(f: ReturnType<typeof fixture>): string {
  const mac = join(f.flowData, 'mac');
  mkdirSync(join(mac, 'master', 'p-1'), { recursive: true });
  writeFileSync(join(mac, '.env'), 'DB_PROVIDER=firestore\nFIRESTORE_MODE=cloud\nFIREBASE_PROJECT_ID=x\n');
  writeFileSync(join(mac, 'board-settings.json'), '{"a":1}');
  writeFileSync(join(mac, 'device.json'), '{"deviceId":"d"}');
  writeFileSync(join(mac, 'checkpoints.json'), '{"c":1}');
  writeFileSync(join(f.agents, 'com.keel.board.plist'), '<plist/>');
  return mac;
}

/** A launchctl that keeps whether the job is loaded; a bootout takes `linger` more `print`s to show. */
function launchd(f: ReturnType<typeof fixture>, loaded: boolean, linger = 0): { loaded: () => boolean } {
  const state = join(f.base, 'loaded');
  const going = join(f.base, 'going');
  if (loaded) writeFileSync(state, '');
  exe(join(f.stubs, 'launchctl'), `echo "$*" >> "${f.log}/launchctl"
case "$1" in
  print)
    if [ -f "${going}" ]; then n=$(cat "${going}"); if [ "$n" -gt 0 ]; then echo $((n-1)) >"${going}"; exit 0; fi; rm -f "${going}" "${state}"; fi
    [ -f "${state}" ] || exit 1
    echo "state = running" ;;
  bootout) [ -f "${state}" ] || exit 3; if [ ${linger} -gt 0 ]; then echo ${linger} >"${going}"; else rm -f "${state}"; fi ;;
  bootstrap) [ ! -f "${state}" ] || exit 37; : >"${state}" ;;
esac
exit 0`);
  return { loaded: () => existsSync(state) };
}
const verbs = (f: ReturnType<typeof fixture>, from = 0): string[] => f.logOf('launchctl').slice(from).map((l) => l.split(' ')[0]);
const configOf = (f: ReturnType<typeof fixture>): string => join(f.home, '.keel', 'plugins', 'keel', 'config', 'board');
const jobOf = (f: ReturnType<typeof fixture>) => plistJson(join(f.agents, 'com.keel.board.plist'));

for (const [how, env] of [
  ['a session start', {}],
  // keel-board's own update hands its children the old path: no override.
  ['keel board update', { KEEL_BOARD_NO_RESTART: '1', KEEL_BOARD_DATA: 'OLD' }],
] as [string, Record<string, string>][]) {
  test(`bootstrap.sh moves the folders into keel's while the daemon is not loaded (${how}): the same store, loaded from the new folder`, () => {
    const f = fixture();
    const mac = macBefore(f);
    const job = launchd(f, false);
    const given = { ...env, ...(env.KEEL_BOARD_DATA ? { KEEL_BOARD_DATA: mac } : {}) };
    const r = f.run(BOOTSTRAP, [], given);
    assert.equal(r.status, 0, r.stderr);
    assert.ok(lstatSync(mac).isSymbolicLink(), r.stderr);
    assert.equal(readFileSync(join(f.newData, 'checkpoints.json'), 'utf8'), '{"c":1}');
    assert.match(readFileSync(join(configOf(f), '.env'), 'utf8'), /DB_PROVIDER=firestore/);
    assert.ok(existsSync(join(f.home, '.keel', 'plugins', 'keel-master', 'data', 'p-1')));
    assert.ok(!existsSync(join(f.newData, 'pocketbase')), 'still the Firestore store: no PocketBase was set up');
    assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, f.newData);
    assert.equal(jobOf(f).ProgramArguments[1], join(f.newData, 'daemon', 'dist', 'daemon.js'));
    assert.ok(existsSync(jobOf(f).ProgramArguments[1]));
    assert.equal(job.loaded(), true);
    // A second run finds nothing to move and stops nothing.
    const before = f.logOf('launchctl').length;
    const again = f.run(BOOTSTRAP, [], given);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(verbs(f, before).filter((v) => v !== 'print'), []);
  });
}

test('bootstrap.sh: with the daemon loaded nothing moves and nothing is stopped, KEEL_BOARD_NO_RESTART or not', () => {
  for (const env of [{}, { KEEL_BOARD_NO_RESTART: '1' }] as Record<string, string>[]) {
    const f = fixture();
    const mac = macBefore(f);
    const job = launchd(f, true);
    const r = f.run(BOOTSTRAP, [], env);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stderr, /not moved yet, the daemon is loaded: keel board restart moves it/);
    assert.ok(!lstatSync(mac).isSymbolicLink());
    assert.ok(!existsSync(f.newData));
    assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, mac);
    assert.equal(job.loaded(), true);
    const before = f.logOf('launchctl').length;
    assert.equal(f.run(BOOTSTRAP, [], env).status, 0);
    assert.deepEqual(verbs(f, before).filter((v) => v !== 'print'), []);
  }
});

test('bin/keel-board restart moves them: it waits until the daemon is gone, then starts', () => {
  const f = fixture();
  const mac = macBefore(f);
  const job = launchd(f, true, 3);
  const r = f.run(KEEL_BOARD, ['restart'], { STUB_CURL_RC: '0' });
  assert.equal(r.status, 0, `${r.stdout}${r.stderr}`);
  assert.ok(lstatSync(mac).isSymbolicLink(), r.stderr);
  assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, f.newData);
  assert.match(r.stdout, /state = running/);
  assert.equal(job.loaded(), true);
});

test('bootstrap.sh: two sessions starting at once move the folder once; the job names the new folder', async () => {
  const f = fixture();
  const mac = macBefore(f);
  const job = launchd(f, false);
  const start = () => new Promise<string>((done) => {
    const p = spawn(BOOTSTRAP, [], { env: f.env(), cwd: f.home });
    let err = '';
    p.stderr.on('data', (d) => (err += d));
    p.on('close', () => done(err));
  });
  const said = await Promise.all([start(), start()]);
  assert.ok(lstatSync(mac).isSymbolicLink(), said.join('\n'));
  assert.equal(readFileSync(join(f.newData, 'checkpoints.json'), 'utf8'), '{"c":1}');
  assert.equal(readFileSync(join(configOf(f), 'board-settings.json'), 'utf8'), '{"a":1}');
  assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, f.newData);
  assert.equal(job.loaded(), true);
});

/** A loaded daemon whose job a run before the move wrote: nothing moved. */
function loadedBefore(f: ReturnType<typeof fixture>) {
  const mac = macBefore(f);
  const job = launchd(f, true);
  assert.equal(f.run(BOOTSTRAP, [], {}).status, 0);
  return { mac, job };
}

test('bootstrap.sh: a run that ends right after the move leaves the daemon no worse off: never stopped, its job still works, the next run loads it', () => {
  const f = fixture();
  const mac = macBefore(f);
  const job = launchd(f, false);
  // A job from before, naming the old folder.
  mkdirSync(join(mac, 'daemon', 'dist'), { recursive: true });
  writeFileSync(join(mac, 'daemon', 'dist', 'daemon.js'), '');
  const plist = join(f.agents, 'com.keel.board.plist');
  writeFileSync(plist, `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>com.keel.board</string><key>ProgramArguments</key><array><string>node</string><string>${mac}/daemon/dist/daemon.js</string></array><key>EnvironmentVariables</key><dict><key>CLAUDE_PLUGIN_DATA</key><string>${mac}</string></dict><key>StandardErrorPath</key><string>${mac}/daemon.err.log</string></dict></plist>\n`);
  const before = readFileSync(plist, 'utf8');
  // No temp file for the new job: the run stops between the move and step 3.
  exe(join(f.stubs, 'mktemp'), 'exit 1');
  const r = f.run(BOOTSTRAP, [], {});
  assert.notEqual(r.status, 0);
  assert.ok(lstatSync(mac).isSymbolicLink(), r.stderr);
  assert.deepEqual(verbs(f).filter((v) => v !== 'print'), []);
  assert.equal(readFileSync(plist, 'utf8'), before);
  // What launchd would run at the next login is still there, by the old path.
  assert.ok(existsSync(jobOf(f).ProgramArguments[1]));
  assert.ok(!existsSync(join(f.base, 'loaded')));
  rmSync(join(f.stubs, 'mktemp'));
  exe(join(f.stubs, 'mktemp'), `exec /usr/bin/mktemp "$@"`);
  const next = f.run(BOOTSTRAP, [], {});
  assert.equal(next.status, 0, next.stderr);
  assert.equal(job.loaded(), true);
});

test('bootstrap.sh after the daemon moved the folders itself: the job gets the new paths without a reload', () => {
  for (const env of [{}, { KEEL_BOARD_NO_RESTART: '1' }] as Record<string, string>[]) {
    const f = fixture();
    const { mac, job } = loadedBefore(f);
    assert.ok(!existsSync(f.newData));
    // As the daemon does at its start.
    const moved = f.run(process.execPath, [join(FLOW, 'src', 'lib', 'keel-home-move.mjs'), 'board'], {});
    assert.equal(moved.status, 0, moved.stderr);
    assert.ok(lstatSync(mac).isSymbolicLink(), moved.stdout);
    assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, mac);
    const before = f.logOf('launchctl').length;
    const r = f.run(BOOTSTRAP, [], env);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, f.newData, r.stderr);
    assert.equal(jobOf(f).ProgramArguments[1], join(f.newData, 'daemon', 'dist', 'daemon.js'));
    assert.deepEqual(verbs(f, before).filter((v) => v !== 'print'), [], r.stderr);
    assert.equal(job.loaded(), true);
  }
});

test('bootstrap.sh: a move that fails leaves the old folder in use, and the daemon is loaded from there', () => {
  const f = fixture();
  const mac = macBefore(f);
  const job = launchd(f, false);
  mkdirSync(join(f.home, '.keel', 'plugins'), { recursive: true });
  writeFileSync(join(f.home, '.keel', 'plugins', 'keel-master'), 'in the way');
  const r = f.run(BOOTSTRAP, [], {});
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /not moved, left as it was/);
  assert.ok(!lstatSync(mac).isSymbolicLink());
  assert.equal(readFileSync(join(mac, 'board-settings.json'), 'utf8'), '{"a":1}');
  assert.equal(jobOf(f).EnvironmentVariables.CLAUDE_PLUGIN_DATA, mac);
  assert.equal(job.loaded(), true);
});

test('bootstrap.sh with KEEL_TRY=1 refuses a Firestore store: says why, exits 0, starts and builds nothing', () => {
  const f = fixture();
  const live = liveSetup(f);
  // The hook runs only in a listed project: the session's folder (HOME here) is on the try list.
  spawnSync('git', ['init', '-q', f.home]);
  mkdirSync(f.cfgTry, { recursive: true });
  writeFileSync(join(f.cfgTry, 'projects.json'), JSON.stringify({ v: 1, legacyImported: '2026-12-01T00:00:00.000Z', projects: { p: { id: 'p', name: 'p', roots: [f.home] } } }));
  const r = f.run(BOOTSTRAP, [], {
    KEEL_TRY: '1',
    KEEL_BOARD_HOOK: '1',
    KEEL_CONFIG_DIR: f.cfgTry,
    CLAUDE_PLUGIN_OPTION_db_provider: 'firestore',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /try mode \(KEEL_TRY=1\) needs the PocketBase store, not firestore/);
  assert.match(r.stdout, /systemMessage/);
  assert.ok(!existsSync(join(f.agents, 'com.keel.board.try.plist')));
  assert.deepEqual(f.logOf('launchctl'), []);
  assert.deepEqual(f.logOf('npm'), []);
  assert.equal(readFileSync(live.plist, 'utf8'), live.plistBody);
  // The same through .env in the try folder.
  const tryData = join(f.flowData, 'try');
  mkdirSync(tryData, { recursive: true });
  writeFileSync(join(tryData, '.env'), 'DB_PROVIDER=firestore\n');
  const r2 = f.run(BOOTSTRAP, [], { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /not firestore/);
  assert.deepEqual(f.logOf('launchctl'), []);
});

test('bootstrap.sh with KEEL_TRY=1 pointed at the normal data folder starts nothing', () => {
  const f = fixture();
  mkdirSync(join(f.flowData, 'mac'), { recursive: true });
  const r = f.run(BOOTSTRAP, [], { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry, KEEL_BOARD_DATA: join(f.flowData, 'mac') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /pointed at the normal data folder/);
  assert.deepEqual(f.logOf('launchctl'), []);
  assert.deepEqual(readdirSync(join(f.flowData, 'mac')), []);
});

test('bin/keel-board under KEEL_TRY=1: status and stop address only the try job, folder and ports', () => {
  const f = fixture();
  const tryEnv = { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090' };
  const st = f.run(KEEL_BOARD, ['status'], tryEnv);
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /TRY MODE/);
  assert.ok(st.stdout.includes(`data folder: ${join(f.flowData, 'try')}`), st.stdout);
  assert.ok(st.stdout.includes('board UI (port 4318)'), st.stdout);
  assert.ok(f.logOf('launchctl').every((l) => l === `print gui/${process.getuid!()}/com.keel.board.try`), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')), f.logOf('lsof').join('|'));
  const stop = f.run(KEEL_BOARD, ['stop'], tryEnv);
  assert.equal(stop.status, 0, stop.stderr);
  const uid = process.getuid!();
  assert.ok(f.logOf('launchctl').includes(`bootout gui/${uid} ${join(f.agents, 'com.keel.board.try.plist')}`), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')), f.logOf('lsof').join('|'));
  const tryPb = `-f pocketbase serve --http=127.0.0.1:8091 --dir=${join(f.flowData, 'try')}/pocketbase/`;
  assert.ok(f.logOf('pkill').length > 0 && f.logOf('pkill').every((l) => l === tryPb), f.logOf('pkill').join('|'));
  assert.ok(f.logOf('pgrep').length > 0 && f.logOf('pgrep').every((l) => l === tryPb), f.logOf('pgrep').join('|'));
  assert.ok(![...f.logOf('launchctl'), ...f.logOf('lsof'), ...f.logOf('pkill')].some((l) => /4317|8090|ingester\.plist|ingester( |$)/.test(l)));
  // Pointed at the normal folder: refused.
  const bad = f.run(KEEL_BOARD, ['status'], { ...tryEnv, KEEL_BOARD_DATA: join(f.flowData, 'mac') });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /normal data folder/);
});

test('bin/keel-board without KEEL_TRY (control): the normal job, folder and ports as before', () => {
  const f = fixture();
  const st = f.run(KEEL_BOARD, ['stop'], {});
  assert.equal(st.status, 0, st.stderr);
  assert.ok(f.logOf('lsof').some((l) => l.includes('tcp:4317')));
  assert.ok(f.logOf('launchctl').includes(`bootout gui/${process.getuid!()} ${join(f.agents, 'com.keel.board.plist')}`));
  // L7: the live stop matches its own PocketBase (live port AND its own data folder), not every `pocketbase serve`.
  assert.deepEqual(f.logOf('pkill'), [`-f pocketbase serve --http=127.0.0.1:8090 --dir=${f.newData}/pocketbase/`]);
  assert.ok(!f.logOf('pkill').some((l) => /8091|\/try\//.test(l)), 'never the try PocketBase');
  assert.ok(f.logOf('lsof').every((l) => l.includes('-sTCP:LISTEN')), `L6: ${f.logOf('lsof').join('|')}`);
});

// --- the launcher ---------------------------------------------------------------

function launcherFixture() {
  const f = fixture();
  mkdirSync(f.cfgLive, { recursive: true });
  writeFileSync(
    join(f.cfgLive, 'keel.env'),
    ['KEEL_PROJECT_ROOT_PATH=~/karmasuite/karmasuite', 'KEEL_MEMORY_DIR=~/git/claude-memory', 'export KEEL_MEMORY_DIR=/other', '  KEEL_DEVICE_ID = abc123', 'KEEL_REMOTE_CONTROL=1', ''].join('\n'),
  );
  writeFileSync(join(f.cfgLive, 'linear.env'), 'LINEAR_TEAM=KAR\n');
  writeFileSync(join(f.cfgLive, 'gcs.env'), 'GCS_BUCKET=b\n');
  writeFileSync(join(f.cfgLive, 'projects.json'), '{"v":1,"projects":{"karmasuite-k3f9x2":{"id":"karmasuite-k3f9x2"}}}\n');
  writeFileSync(join(f.cfgLive, 'plugins.json'), '{}\n');
  const repo = join(f.home, 'personal');
  mkdirSync(repo, { recursive: true });
  const git = (...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd: repo, encoding: 'utf8' });
  git('init', '-q', '-b', 'main');
  git('commit', '-q', '--allow-empty', '-m', 'init');
  const registry = (extra: Record<string, unknown> = {}) =>
    writeFileSync(
      join(f.cfgTry, 'projects.json'),
      JSON.stringify({
        v: 1,
        projects: {
          'personal-a1b2c3': { id: 'personal-a1b2c3', name: 'Side project', roots: [repo], remotes: [], board: false, backup: false, addedAt: '2026-11-30T00:00:00Z', ...extra },
          'plain-d4e5f6': { id: 'plain-d4e5f6', name: 'plain-d4e5f6', roots: ['~/plain'], remotes: [], board: true, backup: true, addedAt: '2026-11-30T00:00:00Z' },
        },
      }),
    );
  return { ...f, repo, registry };
}

test('keel-board-try start: the try config copies *.env without the two keys and never projects.json; a folder not on the try list is not started without a yes', () => {
  const f = launcherFixture();
  const r = f.run(TRY_BIN, ['start', f.repo], {});
  // No terminal: keel-project add cannot ask, so nothing starts (a person types the launcher).
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /was not added to the try project list: nothing started/);
  assert.deepEqual(f.logOf('claude-args'), []);
  assert.deepEqual(readdirSync(f.cfgTry).filter((n) => n.endsWith('.env')).sort(), ['gcs.env', 'keel.env', 'linear.env']);
  const keel = readFileSync(join(f.cfgTry, 'keel.env'), 'utf8');
  assert.ok(!/KEEL_PROJECT_ROOT_PATH|KEEL_MEMORY_DIR/.test(keel), keel);
  assert.match(keel, /KEEL_DEVICE_ID = abc123/);
  assert.match(keel, /KEEL_REMOTE_CONTROL=1/);
  assert.equal(readFileSync(join(f.cfgTry, 'linear.env'), 'utf8'), 'LINEAR_TEAM=KAR\n');
  assert.ok(!existsSync(join(f.cfgTry, 'plugins.json')) || !readFileSync(join(f.cfgTry, 'plugins.json'), 'utf8').includes('karmasuite'));
  assert.ok(!readdirSync(f.cfgTry).includes('projects.json') || !readFileSync(join(f.cfgTry, 'projects.json'), 'utf8').includes('karmasuite-k3f9x2'), 'the normal projects.json is never copied');
  assert.match(r.stdout, /created .*keel-try from .*\.config\/keel: 3 \*\.env file\(s\) copied \(KEEL_PROJECT_ROOT_PATH and KEEL_MEMORY_DIR left out of keel\.env\); projects\.json not copied/);
  // The normal config is untouched.
  assert.match(readFileSync(join(f.cfgLive, 'keel.env'), 'utf8'), /KEEL_PROJECT_ROOT_PATH=~\/karmasuite\/karmasuite/);
  assert.ok(!existsSync(join(f.flowData, 'mac')));
});

test('keel-board-try start on a try project: the try environment reaches Claude, with this clone\'s plugins', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true }); // exists: kept as it is
  f.registry();
  const r = f.run(TRY_BIN, ['start', f.repo, '--', '--model', 'x'], {
    KEEL_BOARD_DATA: '/should/be/overridden',
    KEEL_CONFIG_DIR: '/should/be/overridden',
    KEEL_MEMORY_DIR: '/should/be/overridden',
    POCKETBASE_URL: 'http://127.0.0.1:8090',
    DB_PROVIDER: 'firestore',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /http:\/\/localhost:4318/);
  assert.match(r.stdout, /keel-board-try stop/);
  const args = f.logOf('claude-args')[0];
  assert.equal(args, `--plugin-dir ${join(FLOW, '..')} --plugin-dir ${FLOW} --model x`);
  const env = Object.fromEntries(f.logOf('claude-env').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(env.KEEL_TRY, '1');
  assert.equal(env.KEEL_BOARD_DATA, join(f.flowData, 'try'));
  assert.equal(env.KEEL_CONFIG_DIR, f.cfgTry);
  assert.equal(env.KEEL_PROJECT_ROOT_PATH, '');
  assert.equal(env.KEEL_MEMORY_DIR, '');
  assert.equal(env.KEEL_ROOT_KEEL, join(FLOW, '..'));
  assert.equal(env.KEEL_ROOT_KEEL_BOARD, FLOW);
  assert.equal(env.CLAUDE_PLUGIN_OPTION_board_port, '4318');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_pocketbase_port, '8091');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  assert.equal(env.POCKETBASE_URL, undefined);
  assert.equal(env.DB_PROVIDER, undefined);
  assert.ok(!existsSync(join(f.cfgTry, 'keel.env')), 'an existing try config is not rebuilt');
});

test('keel-board-try start refuses a folder that is not a git repository', () => {
  const f = launcherFixture();
  const plain = join(f.home, 'plain-folder');
  mkdirSync(plain);
  const r = f.run(TRY_BIN, ['start', plain], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a git repository/);
  assert.ok(!existsSync(f.cfgTry), 'nothing is created before the checks');
  assert.deepEqual(f.logOf('claude-args'), []);
});

test('keel-board-try stop: stops only the try job, then prints the exact line to re-add each project in normal mode', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const r = f.run(TRY_BIN, ['stop'], {});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(f.logOf('launchctl').every((l) => l.includes('com.keel.board.try')), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')));
  assert.ok(r.stdout.includes(`cd ${f.repo} && keel-project add --id personal-a1b2c3 --no-board --no-backup --name Side\\ project`), r.stdout);
  assert.ok(r.stdout.includes(`cd ${join(f.home, 'plain')} && keel-project add --id plain-d4e5f6`), r.stdout);
  assert.ok(!/plain-d4e5f6 --/.test(r.stdout), 'no switches for a project with both on and the default name');
});

test('keel-board-try status: job, ports, folders and the try project list', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const r = f.run(TRY_BIN, ['status'], {});
  assert.equal(r.status, 0, r.stderr);
  for (const part of ['com.keel.board.try: not loaded', '4318 (board): free', '8091 (pocketbase): free', join(f.flowData, 'try'), 'Side project (personal-a1b2c3)', 'plain-d4e5f6']) {
    assert.ok(r.stdout.includes(part), `${part} in:\n${r.stdout}`);
  }
  const up = f.run(TRY_BIN, ['status'], { STUB_LAUNCHCTL_PRINT: '0' });
  assert.match(up.stdout, /com\.keel\.board\.try: loaded/);
});

test('keel-board-try open: builds and starts the board in try mode on 4318 from the try folder', async () => {
  const f = launcherFixture();
  const r = f.run(TRY_BIN, ['open'], { STUB_CURL_RC: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /http:\/\/localhost:4318/);
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')));
  assert.ok(existsSync(join(f.flowData, 'try', 'web')), 'the board is built into the try folder');
  assert.ok(!existsSync(join(f.flowData, 'mac')));
  for (let i = 0; i < 20 && !f.logOf('npm').some((l) => l.startsWith('run start')); i++) await new Promise((res) => setTimeout(res, 100));
  assert.ok(f.logOf('npm').some((l) => l === 'run start PORT=4318 KEEL_TRY=1'), f.logOf('npm').join('|'));
  assert.ok(f.logOf('open').includes('http://localhost:4318'), 'the browser is asked for the try URL');
});

test('keel-board-try remove_exact deletes exactly the three try places and refuses anything else', () => {
  const f = launcherFixture();
  mkdirSync(join(f.flowData, 'try', 'daemon'), { recursive: true });
  mkdirSync(f.cfgTry, { recursive: true });
  writeFileSync(join(f.agents, 'com.keel.board.try.plist'), 'x');
  const live = liveSetup(f);
  const call = (...a: string[]) =>
    f.run('/bin/bash', ['-c', `. "${TRY_BIN}"; remove_exact "$1" "$2"`, 'x', ...a], {});
  const tp = join(f.agents, 'com.keel.board.try.plist');
  assert.match(call(join(f.flowData, 'mac'), join(f.flowData, 'mac')).stderr, /refusing to delete/, 'not the normal data folder');
  assert.match(call(live.plist, live.plist).stderr, /refusing to delete/, 'not the normal plist');
  assert.match(call(f.cfgLive, f.cfgLive).stderr, /refusing to delete/, 'not the normal config');
  assert.match(call(join(f.flowData, 'try'), join(f.flowData, 'other')).stderr, /refusing to delete/, 'a path that is not the expected one');
  assert.ok(existsSync(live.plist) && existsSync(live.repoDir) && existsSync(f.cfgLive));
  for (const p of [join(f.flowData, 'try'), f.cfgTry, tp]) {
    const r = call(p, p);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /deleted/);
    assert.ok(!existsSync(p));
  }
  assert.ok(existsSync(live.plist) && existsSync(live.repoDir) && existsSync(f.cfgLive), 'the normal setup stays');
});

test('keel-board-try clean: needs a terminal; with one and a yes it deletes the three try places', (t) => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  mkdirSync(join(f.flowData, 'try', 'daemon'), { recursive: true });
  writeFileSync(join(f.agents, 'com.keel.board.try.plist'), 'x');
  const live = liveSetup(f);
  const before = tree(f.cfgLive);
  const none = f.run(TRY_BIN, ['clean'], {});
  assert.notEqual(none.status, 0);
  assert.match(none.stderr, /needs a terminal/);
  assert.ok(existsSync(join(f.flowData, 'try')), 'nothing deleted without a terminal');
  // With a pty: `script` gives the child a terminal.
  const sc = spawnSync('/usr/bin/script', ['-q', '/dev/null', TRY_BIN, 'clean'], { env: f.env({}), input: 'y\n', encoding: 'utf8', cwd: f.home, timeout: 60_000 });
  if (!/deleted/.test(sc.stdout)) return t.skip(`no pty available here: ${sc.stderr || sc.stdout.slice(0, 200)}`);
  assert.ok(!existsSync(join(f.flowData, 'try')));
  assert.ok(!existsSync(f.cfgTry));
  assert.ok(!existsSync(join(f.agents, 'com.keel.board.try.plist')));
  assert.ok(existsSync(live.plist), 'the normal plist stays');
  assert.ok(existsSync(live.repoDir), 'the normal data folder stays');
  assert.deepEqual(tree(f.cfgLive), before, 'the normal config stays');
});

// --- H2: an installed Keel plugin that would load in the folder: refused ----------

type Entry = { scope: string; projectPath?: string; installPath?: string; version?: string };
/** A fake installed_plugins.json (the launcher reads ${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/). */
function installs(f: ReturnType<typeof fixture>, plugins: Record<string, Entry[]>): void {
  mkdirSync(join(f.home, '.claude', 'plugins'), { recursive: true });
  writeFileSync(join(f.home, '.claude', 'plugins', 'installed_plugins.json'), JSON.stringify({ version: 2, plugins }));
}

test('keel-board-try start refuses (never only warns) a folder an installed keel / keel-board would load in', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const git = (cwd: string, ...a: string[]) => spawnSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8' });
  const wt = join(f.home, 'personal-wt');
  assert.equal(git(f.repo, 'worktree', 'add', '-q', '-b', 'side', wt).status, 0);
  const sibling = join(f.home, 'personal-wt2');
  assert.equal(git(f.repo, 'worktree', 'add', '-q', '-b', 'side2', sibling).status, 0);
  const parent = join(f.home, 'work');
  const nested = join(parent, 'app');
  mkdirSync(nested, { recursive: true });
  git(nested, 'init', '-q', '-b', 'main');
  git(nested, 'commit', '-q', '--allow-empty', '-m', 'init');
  const gone = join(f.home, 'gone'); // a project path that no longer exists: compared as written

  const refused = (folder: string, plugins: Record<string, Entry[]>, why: RegExp): void => {
    installs(f, plugins);
    const r = f.run(TRY_BIN, ['start', folder], {});
    assert.notEqual(r.status, 0, `${JSON.stringify(plugins)} in ${folder}: ${r.stdout}`);
    assert.match(r.stderr, /refusing to run try mode/);
    assert.match(r.stderr, why);
    assert.match(r.stderr, /try mode can only run where no Keel plugin/i);
    assert.deepEqual(f.logOf('claude-args'), [], 'Claude is not started');
    assert.deepEqual(readdirSync(f.cfgTry), ['projects.json'], 'nothing was set up before the refusal');
    assert.ok(!existsSync(join(f.flowData, 'try')), 'no try data folder');
  };
  const e = (scope: string, projectPath?: string): Entry[] => [{ scope, projectPath, installPath: '/x', version: '1.0.0' }];
  refused(f.repo, { 'keel@keel': e('user') }, /keel@keel is installed at user scope/);
  refused(f.repo, { 'keel-board@some-other-marketplace': e('user') }, /keel-board@some-other-marketplace is installed at user scope/);
  refused(f.repo, { 'keel-board@keel': e('local', f.repo) }, /keel-board@keel is installed for .*personal \(scope local/);
  refused(f.repo, { 'keel@keel': e('project', f.repo) }, /scope project/);
  refused(f.repo, { 'keel@keel': e('local', f.home) }, /installed for .* \(scope local/); // a parent of the folder
  refused(nested, { 'keel-board@keel': e('local', parent) }, /keel-board@keel is installed for/);
  refused(wt, { 'keel@keel': e('local', f.repo) }, /installed for .*personal \(scope local/); // the worktree's main checkout
  refused(f.repo, { 'keel@keel': e('local', wt) }, /personal-wt \(scope local/); // one of its worktrees
  refused(sibling, { 'keel@keel': e('local', wt) }, /personal-wt \(scope local/); // a sibling worktree
  refused(f.repo, { 'keel@keel': [...e('local', gone), ...e('local', f.repo)] }, /installed for/); // several entries
  // The folder's own switches.
  installs(f, {});
  mkdirSync(join(f.repo, '.claude'), { recursive: true });
  writeFileSync(join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel-board@keel': true } }));
  const r = f.run(TRY_BIN, ['start', f.repo], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /keel-board@keel is enabled in .*settings\.local\.json/);
  assert.deepEqual(f.logOf('claude-args'), []);
  writeFileSync(join(f.repo, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': false } }));
  writeFileSync(join(f.repo, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'keel-board@keel': true } }));
  assert.match(f.run(TRY_BIN, ['start', f.repo], {}).stderr, /keel-board@keel is enabled in .*settings\.json/);

  // Not refused: an unrelated plugin, an install for another project, a sibling folder, a switch that is off.
  rmSync(join(f.repo, '.claude'), { recursive: true });
  installs(f, {
    'other@karmasuite': e('user'),
    'keel@keel': e('local', join(f.home, 'karmasuite')),
    'keel-board@keel': e('local', join(f.home, 'personal-elsewhere')),
  });
  const ok = f.run(TRY_BIN, ['start', f.repo], {});
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(f.logOf('claude-args').length, 1);
});

test('keel-board-try restart refuses when a try project\'s folder now has an installed Keel plugin; nothing is stopped', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  installs(f, { 'keel-board@keel': [{ scope: 'local', projectPath: f.repo, installPath: '/x' }] });
  const r = f.run(TRY_BIN, ['restart'], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /restart \(Side project\): refusing to run try mode/);
  assert.match(r.stderr, /restart refused: nothing was stopped or started/);
  assert.deepEqual(f.logOf('launchctl'), []);
  assert.deepEqual(f.logOf('pkill'), []);
  assert.deepEqual(f.logOf('lsof'), []);
});

// --- L5: try ports are never the live ones or each other -------------------------

test('try ports: 4317 / 8090 / each other / not a number are refused by keel-board-try and bin/keel-board, with nothing stopped', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const cases: Array<[Record<string, string>, RegExp]> = [
    [{ KEEL_TRY_PB_PORT: '8090' }, /PocketBase port 8090 is the normal keel-board's port/],
    [{ KEEL_TRY_BOARD_PORT: '4317' }, /board port 4317 is the normal keel-board's port/],
    [{ KEEL_TRY_BOARD_PORT: '8090' }, /board port 8090/],
    [{ KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_PB_PORT: '5000' }, /both 5000/],
    [{ KEEL_TRY_PB_PORT: 'abc' }, /not a number/],
    [{ KEEL_TRY_BOARD_PORT: '70000' }, /not a port number/],
  ];
  for (const [env, why] of cases) {
    for (const sub of ['stop', 'status', 'open', 'restart']) {
      const r = f.run(TRY_BIN, [sub], env);
      assert.notEqual(r.status, 0, `${sub} ${JSON.stringify(env)}`);
      assert.match(r.stderr, why, `${sub} ${JSON.stringify(env)}: ${r.stderr}`);
    }
    for (const sub of ['stop', 'close', 'status']) {
      const r = f.run(KEEL_BOARD, [sub], { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry, ...env });
      assert.equal(r.status, 1, `bin/keel-board ${sub} ${JSON.stringify(env)}`);
      assert.match(r.stderr, /refusing/);
    }
    const s = f.run(TRY_BIN, ['start', f.repo], env);
    assert.notEqual(s.status, 0);
  }
  assert.deepEqual(f.logOf('launchctl'), [], 'no launchctl call');
  assert.deepEqual(f.logOf('pkill'), [], 'no pkill');
  assert.deepEqual(f.logOf('lsof'), [], 'no lsof');
  assert.deepEqual(f.logOf('claude-args'), []);
  // Good overrides still work, and the plugin options stay ignored in try mode.
  const ok = f.run(KEEL_BOARD, ['stop'], { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry, KEEL_TRY_BOARD_PORT: '5000', KEEL_TRY_PB_PORT: '5001' });
  assert.equal(ok.status, 0, ok.stderr);
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:5000')));
  assert.ok(f.logOf('pkill').every((l) => l.includes('127.0.0.1:5001 ')));
});

// --- L6: lsof only for listeners ---------------------------------------------------

test('bin/keel-board close and stop look for LISTENing processes only, in both modes', () => {
  const f = launcherFixture();
  for (const env of [{}, { KEEL_TRY: '1', KEEL_CONFIG_DIR: f.cfgTry }]) {
    for (const sub of ['close', 'stop', 'status']) {
      const r = f.run(KEEL_BOARD, [sub], env);
      assert.equal(r.status, 0, r.stderr);
    }
  }
  const lines = f.logOf('lsof');
  assert.ok(lines.length >= 6, lines.join('|'));
  assert.ok(lines.every((l) => /-sTCP:LISTEN/.test(l)), lines.join('|'));
});

// --- L10: the re-add line keeps the unit prefix --------------------------------------

test('keel-board-try stop: the re-add line carries --prefix when the try entry has a unit prefix', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry({ unitPrefix: 'SIDE' });
  const r = f.run(TRY_BIN, ['stop'], {});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(r.stdout.includes(`cd ${f.repo} && keel-project add --id personal-a1b2c3 --no-board --no-backup --name Side\\ project --prefix SIDE`), r.stdout);
  assert.ok(r.stdout.includes(`cd ${join(f.home, 'plain')} && keel-project add --id plain-d4e5f6\n`) || r.stdout.trimEnd().endsWith('keel-project add --id plain-d4e5f6'), 'no --prefix for an entry without one');
  assert.ok(!/plain-d4e5f6 --prefix/.test(r.stdout));
});
