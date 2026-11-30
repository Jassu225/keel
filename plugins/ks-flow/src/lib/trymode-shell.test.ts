// Try mode through the real shell scripts: scripts/bootstrap.sh, bin/ks-flow and
// bin/ks-flow-try, each run in a throwaway HOME with stand-ins for launchctl,
// lsof, pkill, pgrep, npm, curl, open and claude on PATH. Nothing here touches
// the real home, launchd, a port, or a daemon: the stand-ins only log their
// arguments. The normal setup is faked (a plist, a per-repo data folder, a
// listener) and must come out untouched.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const FLOW = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const BOOTSTRAP = join(FLOW, 'scripts', 'bootstrap.sh');
const KS_FLOW = join(FLOW, 'bin', 'ks-flow');
const TRY_BIN = join(FLOW, 'bin', 'ks-flow-try');

const exe = (file: string, body: string): void => {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `#!/bin/bash\n${body}\n`);
  chmodSync(file, 0o755);
};

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ksflow-try-')));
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
  exe(join(stubs, 'npm'), `echo "$* PORT=$PORT KS_TRY=$KS_TRY" >> "${log}/npm"\ncase "$*" in *"run build"*) mkdir -p dist; : > dist/daemon.js ;; *install*) mkdir -p node_modules ;; esac\nexit 0`);
  exe(join(stubs, 'claude'), `echo "$*" > "${log}/claude-args"\nenv > "${log}/claude-env"\nexit 0`);
  const f = {
    base,
    home,
    log,
    stubs,
    flowData: join(home, '.claude', 'plugins', 'data', 'ks-flow'),
    agents: join(home, 'Library', 'LaunchAgents'),
    cfgTry: join(home, '.config', 'ks-try'),
    cfgLive: join(home, '.config', 'ks'),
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
  const plist = join(f.agents, 'com.ksflow.ingester.plist');
  const body = `<?xml version="1.0"?>\n<plist version="1.0"><dict><key>Label</key><string>com.ksflow.ingester</string>\n<key>EnvironmentVariables</key><dict><key>CLAUDE_PLUGIN_DATA</key><string>${repoDir}</string></dict></dict></plist>\n`;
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

test('bootstrap.sh with KS_TRY=1: the normal plist, folder and board port are untouched; the try job is its own', async (t) => {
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
    KS_TRY: '1',
    KS_FLOW_NO_RESTART: '1',
    KS_CONFIG_DIR: f.cfgTry,
    KS_ROOT_KS: join(FLOW, '..', 'ks'),
    KS_ROOT_KS_FLOW: FLOW,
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
    assert.ok(l.includes('com.ksflow.ingester.try'), l);
    assert.ok(!/com\.ksflow\.ingester(\.plist|\s|$)/.test(l), l);
  }

  // The try job.
  const tryPlist = join(f.agents, 'com.ksflow.ingester.try.plist');
  assert.ok(existsSync(tryPlist));
  const p = plistJson(tryPlist);
  assert.equal(p.Label, 'com.ksflow.ingester.try');
  const env = p.EnvironmentVariables;
  assert.equal(env.KS_TRY, '1');
  assert.equal(env.KS_FLOW_DATA, tryData);
  assert.equal(env.CLAUDE_PLUGIN_DATA, tryData);
  assert.equal(env.KS_CONFIG_DIR, f.cfgTry);
  assert.equal(env.KS_MEMORY_DIR, '');
  assert.equal(env.KS_PROJECT_ROOT_PATH, '');
  assert.equal(env.KS_ROOT_KS_FLOW, FLOW);
  assert.equal(env.KS_ROOT_KS, join(FLOW, '..', 'ks'));
  assert.equal(env.CLAUDE_PLUGIN_OPTION_board_port, '4318', 'the live port in the session options does not reach the job');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_pocketbase_port, '8091');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  // Built into the try folder only.
  assert.ok(existsSync(join(tryData, 'daemon', 'dist', 'daemon.js')));
  assert.ok(!existsSync(join(live.repoDir, 'daemon', 'dist')));
});

test('bootstrap.sh without KS_TRY (control): the same fixture does move the normal folder and rewrite its job', () => {
  const f = fixture();
  const live = liveSetup(f);
  fakePocketbase(f, live.repoDir); // the moved folder is where PocketBase lives
  const r = f.run(BOOTSTRAP, [], { KS_FLOW_NO_RESTART: '1', KS_CONFIG_DIR: f.cfgLive });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(f.flowData, 'mac', 'project.conf')), 'moved to mac/');
  assert.ok(lstatSync(live.repoDir).isSymbolicLink(), 'a symlink is left at the old path');
  assert.notEqual(readFileSync(live.plist, 'utf8'), live.plistBody, 'the normal plist is rewritten');
  assert.ok(f.logOf('launchctl').some((l) => l.includes(live.plist)));
});

test('bootstrap.sh with KS_TRY=1 refuses a Firestore store: says why, exits 0, starts and builds nothing', () => {
  const f = fixture();
  const live = liveSetup(f);
  const r = f.run(BOOTSTRAP, [], {
    KS_TRY: '1',
    KS_FLOW_HOOK: '1',
    KS_CONFIG_DIR: f.cfgTry,
    CLAUDE_PLUGIN_OPTION_db_provider: 'firestore',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /try mode \(KS_TRY=1\) needs the PocketBase store, not firestore/);
  assert.match(r.stdout, /systemMessage/);
  assert.ok(!existsSync(join(f.agents, 'com.ksflow.ingester.try.plist')));
  assert.deepEqual(f.logOf('launchctl'), []);
  assert.deepEqual(f.logOf('npm'), []);
  assert.equal(readFileSync(live.plist, 'utf8'), live.plistBody);
  // The same through .env in the try folder.
  const tryData = join(f.flowData, 'try');
  mkdirSync(tryData, { recursive: true });
  writeFileSync(join(tryData, '.env'), 'DB_PROVIDER=firestore\n');
  const r2 = f.run(BOOTSTRAP, [], { KS_TRY: '1', KS_CONFIG_DIR: f.cfgTry });
  assert.equal(r2.status, 0, r2.stderr);
  assert.match(r2.stderr, /not firestore/);
  assert.deepEqual(f.logOf('launchctl'), []);
});

test('bootstrap.sh with KS_TRY=1 pointed at the normal data folder starts nothing', () => {
  const f = fixture();
  mkdirSync(join(f.flowData, 'mac'), { recursive: true });
  const r = f.run(BOOTSTRAP, [], { KS_TRY: '1', KS_CONFIG_DIR: f.cfgTry, KS_FLOW_DATA: join(f.flowData, 'mac') });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /pointed at the normal data folder/);
  assert.deepEqual(f.logOf('launchctl'), []);
  assert.deepEqual(readdirSync(join(f.flowData, 'mac')), []);
});

test('bin/ks-flow under KS_TRY=1: status and stop address only the try job, folder and ports', () => {
  const f = fixture();
  const tryEnv = { KS_TRY: '1', KS_CONFIG_DIR: f.cfgTry, CLAUDE_PLUGIN_OPTION_board_port: '4317', CLAUDE_PLUGIN_OPTION_pocketbase_port: '8090' };
  const st = f.run(KS_FLOW, ['status'], tryEnv);
  assert.equal(st.status, 0, st.stderr);
  assert.match(st.stdout, /TRY MODE/);
  assert.ok(st.stdout.includes(`data folder: ${join(f.flowData, 'try')}`), st.stdout);
  assert.ok(st.stdout.includes('board UI (port 4318)'), st.stdout);
  assert.ok(f.logOf('launchctl').every((l) => l === `print gui/${process.getuid!()}/com.ksflow.ingester.try`), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')), f.logOf('lsof').join('|'));
  const stop = f.run(KS_FLOW, ['stop'], tryEnv);
  assert.equal(stop.status, 0, stop.stderr);
  const uid = process.getuid!();
  assert.ok(f.logOf('launchctl').includes(`bootout gui/${uid} ${join(f.agents, 'com.ksflow.ingester.try.plist')}`), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')), f.logOf('lsof').join('|'));
  assert.ok(f.logOf('pkill').every((l) => l === '-f pocketbase serve --http=127.0.0.1:8091'), f.logOf('pkill').join('|'));
  assert.ok(f.logOf('pgrep').every((l) => l === '-f pocketbase serve --http=127.0.0.1:8091'), f.logOf('pgrep').join('|'));
  assert.ok(![...f.logOf('launchctl'), ...f.logOf('lsof'), ...f.logOf('pkill')].some((l) => /4317|8090|ingester\.plist|ingester( |$)/.test(l)));
  // Pointed at the normal folder: refused.
  const bad = f.run(KS_FLOW, ['status'], { ...tryEnv, KS_FLOW_DATA: join(f.flowData, 'mac') });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /normal data folder/);
});

test('bin/ks-flow without KS_TRY (control): the normal job, folder and ports as before', () => {
  const f = fixture();
  const st = f.run(KS_FLOW, ['stop'], {});
  assert.equal(st.status, 0, st.stderr);
  assert.ok(f.logOf('lsof').some((l) => l.includes('tcp:4317')));
  assert.ok(f.logOf('launchctl').includes(`bootout gui/${process.getuid!()} ${join(f.agents, 'com.ksflow.ingester.plist')}`));
  assert.ok(f.logOf('pkill').includes('-f pocketbase serve'));
});

// --- the launcher ---------------------------------------------------------------

function launcherFixture() {
  const f = fixture();
  mkdirSync(f.cfgLive, { recursive: true });
  writeFileSync(
    join(f.cfgLive, 'ks.env'),
    ['KS_PROJECT_ROOT_PATH=~/karmasuite/karmasuite', 'KS_MEMORY_DIR=~/git/claude-memory', 'export KS_MEMORY_DIR=/other', '  KS_DEVICE_ID = abc123', 'KS_REMOTE_CONTROL=1', ''].join('\n'),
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

test('ks-flow-try start: the try config copies *.env without the two keys and never projects.json; a folder not on the try list is not started without a yes', () => {
  const f = launcherFixture();
  const r = f.run(TRY_BIN, ['start', f.repo], {});
  // No terminal: ks-project add cannot ask, so nothing starts (a person types the launcher).
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /was not added to the try project list: nothing started/);
  assert.deepEqual(f.logOf('claude-args'), []);
  assert.deepEqual(readdirSync(f.cfgTry).filter((n) => n.endsWith('.env')).sort(), ['gcs.env', 'ks.env', 'linear.env']);
  const ks = readFileSync(join(f.cfgTry, 'ks.env'), 'utf8');
  assert.ok(!/KS_PROJECT_ROOT_PATH|KS_MEMORY_DIR/.test(ks), ks);
  assert.match(ks, /KS_DEVICE_ID = abc123/);
  assert.match(ks, /KS_REMOTE_CONTROL=1/);
  assert.equal(readFileSync(join(f.cfgTry, 'linear.env'), 'utf8'), 'LINEAR_TEAM=KAR\n');
  assert.ok(!existsSync(join(f.cfgTry, 'plugins.json')) || !readFileSync(join(f.cfgTry, 'plugins.json'), 'utf8').includes('karmasuite'));
  assert.ok(!readdirSync(f.cfgTry).includes('projects.json') || !readFileSync(join(f.cfgTry, 'projects.json'), 'utf8').includes('karmasuite-k3f9x2'), 'the normal projects.json is never copied');
  assert.match(r.stdout, /created .*ks-try from .*\.config\/ks: 3 \*\.env file\(s\) copied \(KS_PROJECT_ROOT_PATH and KS_MEMORY_DIR left out of ks\.env\); projects\.json not copied/);
  // The normal config is untouched.
  assert.match(readFileSync(join(f.cfgLive, 'ks.env'), 'utf8'), /KS_PROJECT_ROOT_PATH=~\/karmasuite\/karmasuite/);
  assert.ok(!existsSync(join(f.flowData, 'mac')));
});

test('ks-flow-try start on a try project: the try environment reaches Claude, with this clone\'s plugins', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true }); // exists: kept as it is
  f.registry();
  const r = f.run(TRY_BIN, ['start', f.repo, '--', '--model', 'x'], {
    KS_FLOW_DATA: '/should/be/overridden',
    KS_CONFIG_DIR: '/should/be/overridden',
    KS_MEMORY_DIR: '/should/be/overridden',
    POCKETBASE_URL: 'http://127.0.0.1:8090',
    DB_PROVIDER: 'firestore',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /http:\/\/localhost:4318/);
  assert.match(r.stdout, /ks-flow-try stop/);
  const args = f.logOf('claude-args')[0];
  assert.equal(args, `--plugin-dir ${join(FLOW, '..', 'ks')} --plugin-dir ${FLOW} --model x`);
  const env = Object.fromEntries(f.logOf('claude-env').map((l) => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]));
  assert.equal(env.KS_TRY, '1');
  assert.equal(env.KS_FLOW_DATA, join(f.flowData, 'try'));
  assert.equal(env.KS_CONFIG_DIR, f.cfgTry);
  assert.equal(env.KS_PROJECT_ROOT_PATH, '');
  assert.equal(env.KS_MEMORY_DIR, '');
  assert.equal(env.KS_ROOT_KS, join(FLOW, '..', 'ks'));
  assert.equal(env.KS_ROOT_KS_FLOW, FLOW);
  assert.equal(env.CLAUDE_PLUGIN_OPTION_board_port, '4318');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_pocketbase_port, '8091');
  assert.equal(env.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  assert.equal(env.POCKETBASE_URL, undefined);
  assert.equal(env.DB_PROVIDER, undefined);
  assert.ok(!existsSync(join(f.cfgTry, 'ks.env')), 'an existing try config is not rebuilt');
});

test('ks-flow-try start refuses a folder that is not a git repository', () => {
  const f = launcherFixture();
  const plain = join(f.home, 'plain-folder');
  mkdirSync(plain);
  const r = f.run(TRY_BIN, ['start', plain], {});
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not a git repository/);
  assert.ok(!existsSync(f.cfgTry), 'nothing is created before the checks');
  assert.deepEqual(f.logOf('claude-args'), []);
});

test('ks-flow-try stop: stops only the try job, then prints the exact line to re-add each project in normal mode', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const r = f.run(TRY_BIN, ['stop'], {});
  assert.equal(r.status, 0, r.stderr);
  assert.ok(f.logOf('launchctl').every((l) => l.includes('com.ksflow.ingester.try')), f.logOf('launchctl').join('|'));
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')));
  assert.ok(r.stdout.includes(`cd ${f.repo} && ks-project add --id personal-a1b2c3 --no-board --no-backup --name Side\\ project`), r.stdout);
  assert.ok(r.stdout.includes(`cd ${join(f.home, 'plain')} && ks-project add --id plain-d4e5f6`), r.stdout);
  assert.ok(!/plain-d4e5f6 --/.test(r.stdout), 'no switches for a project with both on and the default name');
});

test('ks-flow-try status: job, ports, folders and the try project list', () => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  const r = f.run(TRY_BIN, ['status'], {});
  assert.equal(r.status, 0, r.stderr);
  for (const part of ['com.ksflow.ingester.try: not loaded', '4318 (board): free', '8091 (pocketbase): free', join(f.flowData, 'try'), 'Side project (personal-a1b2c3)', 'plain-d4e5f6']) {
    assert.ok(r.stdout.includes(part), `${part} in:\n${r.stdout}`);
  }
  const up = f.run(TRY_BIN, ['status'], { STUB_LAUNCHCTL_PRINT: '0' });
  assert.match(up.stdout, /com\.ksflow\.ingester\.try: loaded/);
});

test('ks-flow-try open: builds and starts the board in try mode on 4318 from the try folder', async () => {
  const f = launcherFixture();
  const r = f.run(TRY_BIN, ['open'], { STUB_CURL_RC: '0' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout + r.stderr, /http:\/\/localhost:4318/);
  assert.ok(f.logOf('lsof').every((l) => l.includes('tcp:4318')));
  assert.ok(existsSync(join(f.flowData, 'try', 'web')), 'the board is built into the try folder');
  assert.ok(!existsSync(join(f.flowData, 'mac')));
  for (let i = 0; i < 20 && !f.logOf('npm').some((l) => l.startsWith('run start')); i++) await new Promise((res) => setTimeout(res, 100));
  assert.ok(f.logOf('npm').some((l) => l === 'run start PORT=4318 KS_TRY=1'), f.logOf('npm').join('|'));
  assert.ok(f.logOf('open').includes('http://localhost:4318'), 'the browser is asked for the try URL');
});

test('ks-flow-try remove_exact deletes exactly the three try places and refuses anything else', () => {
  const f = launcherFixture();
  mkdirSync(join(f.flowData, 'try', 'daemon'), { recursive: true });
  mkdirSync(f.cfgTry, { recursive: true });
  writeFileSync(join(f.agents, 'com.ksflow.ingester.try.plist'), 'x');
  const live = liveSetup(f);
  const call = (...a: string[]) =>
    f.run('/bin/bash', ['-c', `. "${TRY_BIN}"; remove_exact "$1" "$2"`, 'x', ...a], {});
  const tp = join(f.agents, 'com.ksflow.ingester.try.plist');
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

test('ks-flow-try clean: needs a terminal; with one and a yes it deletes the three try places', (t) => {
  const f = launcherFixture();
  mkdirSync(f.cfgTry, { recursive: true });
  f.registry();
  mkdirSync(join(f.flowData, 'try', 'daemon'), { recursive: true });
  writeFileSync(join(f.agents, 'com.ksflow.ingester.try.plist'), 'x');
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
  assert.ok(!existsSync(join(f.agents, 'com.ksflow.ingester.try.plist')));
  assert.ok(existsSync(live.plist), 'the normal plist stays');
  assert.ok(existsSync(live.repoDir), 'the normal data folder stays');
  assert.deepEqual(tree(f.cfgLive), before, 'the normal config stays');
});
