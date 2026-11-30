// bootstrap.sh renders the launchd agent from the store names: for those a line
// in the data folder's .env wins over the environment it runs in (the same rule
// as lib/envfile.ts; docs/ks-flow-links-spec.md section 23, finding A2). The
// whole bootstrap is never run here: the piece between the `>>> store-env` and
// `<<< store-env` markers is cut out and run alone under /bin/bash (the macOS
// 3.2 one) with a bare environment (as `env -i`), a throwaway HOME, config and
// data folder, and no shared-memory clone.
import { strict as assert } from 'node:assert';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';

after(cleanTmp);

const BOOTSTRAP = join(import.meta.dirname, '..', '..', 'scripts', 'bootstrap.sh');

function piece(): string {
  const text = readFileSync(BOOTSTRAP, 'utf8');
  const a = text.indexOf('# >>> store-env');
  const b = text.indexOf('# <<< store-env');
  assert.ok(a >= 0 && b > a, 'the markers are in bootstrap.sh');
  return text.slice(a, b);
}

const NAMES = ['DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_db_provider', 'FIRESTORE_MODE', 'CLAUDE_PLUGIN_OPTION_firestore_mode', 'FIREBASE_PROJECT_ID', 'CLAUDE_PLUGIN_OPTION_gcp_project_id', 'FIRESTORE_ROOT', 'CLAUDE_PLUGIN_OPTION_firestore_root', 'GCS_BUCKET'];

/** Run the piece with `env` (nothing else of this process's environment) and a data folder holding `dotenv`; the names as it leaves them. */
function run(dotenv: string | null, env: Record<string, string>): Record<string, string | null> {
  const home = tmpDir();
  const data = join(home, 'data');
  const script = `set -euo pipefail\nDATA_DIR="$1"\nmkdir -p "$DATA_DIR"\n${piece()}\nstore_env_wins\n/usr/bin/env\n`;
  if (dotenv !== null) {
    spawnSync('/bin/mkdir', ['-p', data]);
    writeFileSync(join(data, '.env'), dotenv);
  }
  const r = spawnSync('/bin/bash', ['-c', script, 'bash', data], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'ks-config'), KS_FLOW_DATA: data, KS_MEMORY_DIR: '', ...env },
  });
  assert.equal(r.status, 0, r.stderr);
  // What the environment holds after the piece ran (every name it may set is exported).
  const out: Record<string, string | null> = Object.fromEntries(NAMES.map((k) => [k, null]));
  for (const line of r.stdout.split('\n')) {
    const eq = line.indexOf('=');
    if (eq > 0 && NAMES.includes(line.slice(0, eq))) out[line.slice(0, eq)] = line.slice(eq + 1);
  }
  return out;
}

test('bootstrap: a store line in .env wins over the environment; the plist option carries what .env says', () => {
  const out = run('DB_PROVIDER=firestore\nFIRESTORE_MODE="cloud"\nFIREBASE_PROJECT_ID=ks-flow-test  \r\nGCS_BUCKET=from-file\n', {
    CLAUDE_PLUGIN_OPTION_db_provider: 'pocketbase',
    DB_PROVIDER: 'pocketbase',
    CLAUDE_PLUGIN_OPTION_gcp_project_id: 'old-project',
    GCS_BUCKET: 'from-env',
  });
  assert.equal(out.DB_PROVIDER, 'firestore');
  assert.equal(out.CLAUDE_PLUGIN_OPTION_db_provider, 'firestore');
  assert.equal(out.FIRESTORE_MODE, 'cloud', 'quotes taken off');
  assert.equal(out.CLAUDE_PLUGIN_OPTION_firestore_mode, 'cloud');
  assert.equal(out.FIREBASE_PROJECT_ID, 'ks-flow-test', 'spaces and a CR taken off');
  assert.equal(out.CLAUDE_PLUGIN_OPTION_gcp_project_id, 'ks-flow-test');
  assert.equal(out.FIRESTORE_ROOT, null, 'no root line: the root pair is left as it was');
  assert.equal(out.GCS_BUCKET, 'from-env', 'another key is not touched');
});

test('bootstrap: the plugin-option line in .env wins over the plain one; the first line of a key counts', () => {
  const out = run('DB_PROVIDER=firestore\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase\nCLAUDE_PLUGIN_OPTION_db_provider=firestore\n', {});
  assert.equal(out.CLAUDE_PLUGIN_OPTION_db_provider, 'pocketbase');
  assert.equal(out.DB_PROVIDER, 'firestore');
});

test('bootstrap: without a store line in .env (or without .env) nothing changes', () => {
  const env = { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', CLAUDE_PLUGIN_OPTION_gcp_project_id: 'env-project' };
  for (const dotenv of ['GCS_BUCKET=b\n# DB_PROVIDER=pocketbase\n', null]) {
    const out = run(dotenv, env);
    assert.equal(out.CLAUDE_PLUGIN_OPTION_db_provider, 'firestore');
    assert.equal(out.CLAUDE_PLUGIN_OPTION_gcp_project_id, 'env-project');
    assert.equal(out.DB_PROVIDER, null);
  }
});

test('bootstrap.sh is /bin/bash 3.2-clean', () => {
  const r = spawnSync('/bin/bash', ['-n', BOOTSTRAP], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
  assert.equal(r.status, 0, r.stderr);
});

// ── one rule in every reader: the shared table (lib/env-cases.json) ──────────

/** Run a script after the piece, with a data folder holding `dotenv`; its status, stdout and stderr. */
function runWith(dotenv: string | null, script: string, env: Record<string, string> = {}): { status: number | null; stdout: string; stderr: string } {
  const home = tmpDir();
  const data = join(home, 'data');
  spawnSync('/bin/mkdir', ['-p', data]);
  if (dotenv !== null) writeFileSync(join(data, '.env'), dotenv);
  const r = spawnSync('/bin/bash', ['-c', `set -euo pipefail\nDATA_DIR="$1"\n${piece()}\n${script}\n`, 'bash', data], {
    encoding: 'utf8',
    env: { PATH: '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'ks-config'), KS_FLOW_DATA: data, KS_MEMORY_DIR: '', ...env },
  });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

test('bootstrap reads every case of the shared table as the daemon does: store_env_first and envval per key, store_env_wins refuses a bad provider with its line', () => {
  const table = (JSON.parse(readFileSync(join(import.meta.dirname, 'env-cases.json'), 'utf8')) as { cases: Array<{ name: string; text: string; want: Record<string, string | null>; refused: { key: string; line: number } | null }> }).cases;
  for (const c of table) {
    for (const [key, want] of Object.entries(c.want)) {
      const r = runWith(c.text, `if v="$(store_env_first ${key})"; then printf 'HAS:%s' "$v"; else printf 'NONE'; fi; printf '|%s' "$(envval ${key})"`);
      assert.equal(r.status, 0, `${c.name}: ${r.stderr}`);
      const isProvider = key === 'DB_PROVIDER' || key === 'CLAUDE_PLUGIN_OPTION_db_provider';
      // The provider is lower-cased where it is used (store_env_wins); the reader hands the value on.
      const got = isProvider ? r.stdout.replace(/:(.*)\|(.*)$/, (_, a: string, b: string) => `:${a.toLowerCase()}|${b.toLowerCase()}`) : r.stdout;
      assert.equal(got, want === null ? 'NONE|' : `HAS:${want}|${want}`, `${c.name}: ${key}`);
    }
    const w = runWith(c.text, 'store_env_wins; printf "%s" "${CLAUDE_PLUGIN_OPTION_db_provider:-}"');
    if (c.refused) {
      assert.notEqual(w.status, 0, c.name);
      assert.match(w.stderr, new RegExp(`^\\[ks-flow\\] Line ${c.refused.line} of .*/data/\\.env \\(${c.refused.key}=.*\\) names no store ks-flow knows: write ${c.refused.key}=pocketbase or ${c.refused.key}=firestore there, then run ks-flow restart\\.$`, 'm'), c.name);
    } else {
      assert.equal(w.status, 0, `${c.name}: ${w.stderr}`);
      // The plugin option carries the option-form line when there is one, else the plain one.
      const want = c.want.CLAUDE_PLUGIN_OPTION_db_provider ?? c.want.DB_PROVIDER;
      if (want) assert.equal(w.stdout, want, c.name);
    }
  }
});

test('bootstrap: FIRESTORE_CREDENTIALS is pinned; the option carries what .env says, and envval reads it by the rule', () => {
  const r = runWith('FIRESTORE_CREDENTIALS="~/keys/k.json" # the key\n', 'store_env_wins; printf "%s|%s" "$CLAUDE_PLUGIN_OPTION_firestore_credentials" "$FIRESTORE_CREDENTIALS"', { CLAUDE_PLUGIN_OPTION_firestore_credentials: '/from/env.json', FIRESTORE_CREDENTIALS: '/from/env.json' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, '~/keys/k.json|~/keys/k.json');
  // No line: the environment's value stays.
  const none = runWith('GCS_BUCKET=b\n', 'store_env_wins; printf "%s" "$CLAUDE_PLUGIN_OPTION_firestore_credentials"', { CLAUDE_PLUGIN_OPTION_firestore_credentials: '/from/env.json' });
  assert.equal(none.stdout, '/from/env.json');
});

test('bootstrap: before a line is appended, a file that does not end with a newline gets one; one that does is left', () => {
  const r = runWith('DB_PROVIDER=pocketbase', `env_end_newline "$DATA_DIR/.env"; printf 'POCKETBASE_ADMIN_EMAIL=x\\n' >>"$DATA_DIR/.env"; env_end_newline "$DATA_DIR/.env"; env_end_newline "$DATA_DIR/none"; cat "$DATA_DIR/.env"`);
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'DB_PROVIDER=pocketbase\nPOCKETBASE_ADMIN_EMAIL=x\n');
  const empty = runWith('', 'env_end_newline "$DATA_DIR/.env"; wc -c <"$DATA_DIR/.env" | tr -d " "');
  assert.equal(empty.stdout.trim(), '0');
  // The append in bootstrap goes through it.
  const text = readFileSync(BOOTSTRAP, 'utf8');
  assert.match(text, /env_end_newline "\$DATA_DIR\/\.env"\n {6}printf 'POCKETBASE_ADMIN_EMAIL=%s\\nPOCKETBASE_ADMIN_PASSWORD=%s\\n'/);
  assert.match(text, /^store_env_wins \|\| exit 1$/m);
});

test('bootstrap: an empty provider line is no line: the environment is kept, nothing is refused', () => {
  const env = { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', DB_PROVIDER: 'firestore' };
  for (const dotenv of ['DB_PROVIDER=\n', 'DB_PROVIDER=  # none\n', 'CLAUDE_PLUGIN_OPTION_db_provider=""\nDB_PROVIDER=pocketbase\n']) {
    const r = runWith(dotenv, 'store_env_wins; printf "%s|%s|%s" "$CLAUDE_PLUGIN_OPTION_db_provider" "$DB_PROVIDER" "$(envval DB_PROVIDER)"', env);
    assert.equal(r.status, 0, `${dotenv}: ${r.stderr}`);
    assert.ok(!r.stderr.includes('[ks-flow] Line'), r.stderr);
    // The second text has an empty option line and a filled plain one: the plain line makes the pair win.
    assert.equal(r.stdout, dotenv.startsWith('CLAUDE') ? 'pocketbase|pocketbase|pocketbase' : `firestore|firestore|`, dotenv);
  }
});

test('bootstrap: an empty plain provider line beside a filled option line: the option reads, the plain name is dropped', () => {
  const r = runWith('DB_PROVIDER=\nCLAUDE_PLUGIN_OPTION_db_provider=pocketbase\n', 'store_env_wins; printf "%s|%s" "$CLAUDE_PLUGIN_OPTION_db_provider" "${DB_PROVIDER-unset}"', { CLAUDE_PLUGIN_OPTION_db_provider: 'firestore', DB_PROVIDER: 'firestore' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, 'pocketbase|unset');
  // Every other store name keeps an empty value as a value: its pair wins.
  const root = runWith('FIRESTORE_ROOT=\n', 'store_env_wins; printf "%s|%s" "$CLAUDE_PLUGIN_OPTION_firestore_root" "${FIRESTORE_ROOT-unset}"', { CLAUDE_PLUGIN_OPTION_firestore_root: 'old', FIRESTORE_ROOT: 'old' });
  assert.equal(root.stdout, '|');
});

// ── a store move's lock: bootstrap leaves the PocketBase store alone ─────────

test('bootstrap: store_move_lock_exists says yes with store-move.lock in the data folder and no without', () => {
  const without = runWith(null, 'if store_move_lock_exists; then echo yes; else echo no; fi');
  assert.equal(without.status, 0, without.stderr);
  assert.equal(without.stdout.trim(), 'no');
  const withLock = runWith(null, 'touch "$DATA_DIR/store-move.lock"; if store_move_lock_exists; then echo yes; else echo no; fi');
  assert.equal(withLock.stdout.trim(), 'yes');
});

const PB_MOVING = '[ks-flow] a store move is running, or stopped half way, on this Mac: the store is not set up now. If no move is running, run: ks-flow store-switch --back';

function pbPiece(): string {
  const text = readFileSync(BOOTSTRAP, 'utf8');
  const a = text.indexOf('# >>> pb-setup');
  const b = text.indexOf('# <<< pb-setup');
  assert.ok(a >= 0 && b > a, 'the pb-setup markers are in bootstrap.sh');
  return text.slice(a, b);
}

/**
 * Run bootstrap's PocketBase block (between `>>> pb-setup` and `<<< pb-setup`) for real, in a throwaway data
 * folder with a stub plugin root and, when `stub`, a fake executable `pocketbase` that records its arguments.
 * Nothing is downloaded: with the stub in place the download branch is skipped, and without it `curl` and `unzip`
 * are not on the PATH given (the download attempt would fail, and the test asserts it was never started).
 */
function runPb(opts: { lock: boolean | string; stub: boolean; dotenv: string; path?: string }): { status: number | null; stderr: string; data: string } {
  const home = tmpDir();
  const data = join(home, 'data');
  const plugin = join(home, 'plugin');
  mkdirSync(join(plugin, 'pocketbase', 'pb_migrations'), { recursive: true });
  writeFileSync(join(plugin, 'pocketbase', 'pb_migrations', 'new.js'), 'new');
  mkdirSync(join(data, 'pocketbase', 'pb_migrations'), { recursive: true });
  writeFileSync(join(data, 'pocketbase', 'pb_migrations', 'old.js'), 'old');
  writeFileSync(join(data, '.env'), opts.dotenv);
  if (opts.lock !== false) writeFileSync(join(data, 'store-move.lock'), opts.lock === true ? '{}' : opts.lock);
  if (opts.stub) {
    const exe = join(data, 'pocketbase', 'pocketbase');
    writeFileSync(exe, '#!/bin/sh\necho "$@" >>"$(dirname "$0")/calls.txt"\n');
    chmodSync(exe, 0o755);
  }
  // A PATH of the system tools the block uses, with no curl or unzip stand-in: a download would be seen (and fail) here.
  const script = `set -euo pipefail\nDATA_DIR="$1"\nPLUGIN_ROOT="$2"\nPB_VERSION=0.0.0\nDBP=pocketbase\n${piece()}\n${pbPiece()}\necho done >&2\n`;
  const r = spawnSync('/bin/bash', ['-c', script, 'bash', data, plugin], {
    encoding: 'utf8',
    env: { PATH: opts.path ?? '/usr/bin:/bin', HOME: home, KS_CONFIG_DIR: join(home, 'ks-config'), KS_FLOW_DATA: data, KS_MEMORY_DIR: '', TMPDIR: home },
  });
  return { status: r.status, stderr: r.stderr, data };
}

test('bootstrap: while store-move.lock exists the PocketBase block does nothing: .env, migrations and the binary stay, one line on stderr', () => {
  const dotenv = 'DB_PROVIDER=pocketbase\nGCS_BUCKET=b'; // no final newline, no admin lines: both would be touched
  for (const stub of [true, false]) {
    const r = runPb({ lock: true, stub, dotenv });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, `${PB_MOVING}\ndone\n`, 'one line, and bootstrap went on');
    assert.equal(readFileSync(join(r.data, '.env'), 'utf8'), dotenv, '.env byte for byte');
    assert.equal(readFileSync(join(r.data, 'pocketbase', 'pb_migrations', 'old.js'), 'utf8'), 'old', 'migrations not refreshed');
    assert.ok(!existsSync(join(r.data, 'pocketbase', 'pb_migrations', 'new.js')));
    assert.ok(!existsSync(join(r.data, 'pocketbase', 'calls.txt')), 'no superuser upsert');
    assert.equal(existsSync(join(r.data, 'pocketbase', 'pocketbase')), stub, 'no download');
  }
});

test('bootstrap: without the lock the PocketBase block runs as before: migrations refreshed, admin lines appended, superuser upsert', () => {
  const r = runPb({ lock: false, stub: true, dotenv: 'DB_PROVIDER=pocketbase' });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stderr, 'done\n');
  assert.ok(!existsSync(join(r.data, 'pocketbase', 'pb_migrations', 'old.js')));
  assert.equal(readFileSync(join(r.data, 'pocketbase', 'pb_migrations', 'new.js'), 'utf8'), 'new');
  const env = readFileSync(join(r.data, '.env'), 'utf8');
  assert.match(env, /^DB_PROVIDER=pocketbase\nPOCKETBASE_ADMIN_EMAIL=ks-flow@example\.com\nPOCKETBASE_ADMIN_PASSWORD=[A-Za-z0-9]{24}\n$/);
  const calls = readFileSync(join(r.data, 'pocketbase', 'calls.txt'), 'utf8');
  assert.match(calls, /^superuser upsert ks-flow@example\.com [A-Za-z0-9]{24} --dir=/);
});

test('bootstrap: the lock is read right before the PocketBase block, and all four acts sit in the branch it guards', () => {
  const block = pbPiece();
  assert.match(block, /^# >>> pb-setup[^\n]*\nif \[ "\$DBP" = "pocketbase" \] && store_move_lock_exists; then\n {2}if store_move_lock_alive; then\n {4}echo "\[ks-flow\] a store move is running on this Mac: the store is set up when it ends\." >&2\n {2}else\n {4}echo "\[ks-flow\] a store move is running, or stopped half way/);
  const guarded = block.slice(block.indexOf('elif [ "$DBP" = "pocketbase" ]; then'));
  for (const act of [/rm -rf "\$PB_DIR\/pb_migrations"/, /curl -fsSL/, />>"\$DATA_DIR\/\.env"/, /superuser upsert/]) {
    assert.ok(act.test(guarded), `${act} is in the guarded branch`);
    assert.ok(!act.test(block.slice(0, block.indexOf('elif'))), `${act} is not before the guard's elif`);
  }
  // Nothing of the four acts is anywhere else in the script.
  const rest = readFileSync(BOOTSTRAP, 'utf8').replace(block, '');
  for (const act of [/rm -rf "\$PB_DIR\/pb_migrations"/, /pocketbase" superuser upsert/, /POCKETBASE_ADMIN_PASSWORD=%s/, /curl -fsSL/]) assert.ok(!act.test(rest), `${act} only in the pb-setup block`);
});

// ── a move that is going well: its own step 7 starts ks-flow under its lock (spec section 32, item 2) ──

const PB_MOVE_RUNNING = '[ks-flow] a store move is running on this Mac: the store is set up when it ends.';

/** A pid no process has now (asked from the top of the range a Mac hands out, downwards). */
function deadPid(): number {
  for (let pid = 99_990; pid > 1000; pid--) {
    try {
      process.kill(pid, 0);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ESRCH') return pid;
    }
  }
  throw new Error('no free pid found');
}

/** Does the real `ps` run here? (A sandbox may refuse it: the tests that need it are skipped then, the stubbed ones still run.) */
const PS_RUNS = spawnSync('/bin/ps', ['-p', String(process.pid), '-o', 'command='], { encoding: 'utf8' }).status === 0;

/**
 * A folder with a stand-in `ps` that answers `ps -p <pid> -o command=` for a few made-up pids: 111 is a store-switch,
 * 222 is another program, 333 is a `ps` that cannot be run (status 127), every other pid is not there (status 1).
 * Returns the PATH that puts it first.
 */
function psStubPath(): string {
  const dir = tmpDir();
  mkdirSync(dir, { recursive: true });
  const exe = join(dir, 'ps');
  writeFileSync(
    exe,
    '#!/bin/sh\n[ "$1" = "-p" ] && [ "$3" = "-o" ] && [ "$4" = "command=" ] || exit 2\ncase "$2" in\n  111) echo "/usr/local/bin/node /x/ks-flow/daemon/dist/store-switch.js --go"; exit 0 ;;\n  222) echo "/usr/bin/vim notes.txt"; exit 0 ;;\n  333) exit 127 ;;\n  *) exit 1 ;;\nesac\n',
  );
  chmodSync(exe, 0o755);
  return `${dir}:/usr/bin:/bin`;
}

const lockWith = (pid: number | string): string => JSON.stringify({ v: 1, pid, at: '2026-11-30T09:00:00.000Z', from: { kind: 'pocketbase', project: null }, to: { kind: 'firestore', project: 'p' } }, null, 2);

test('bootstrap: store_move_lock_alive reads the lock\'s pid (JSON, with sed and grep) and asks `ps -p <pid> -o command=`: alive only for a store-switch; another program, a pid no process has and an unreadable lock are gone; a ps that cannot be run counts as alive, as processAlive does', () => {
  const PATH = psStubPath();
  const check = (text: string | null): string => {
    const r = runWith(null, `${text === null ? '' : `printf '%s' '${text}' >"$DATA_DIR/store-move.lock"; `}if store_move_lock_alive; then echo alive; else echo gone; fi`, { PATH });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const cases: Array<[string, string | null, string]> = [
    ['a store-switch, as the move writes the lock (2 spaces)', lockWith(111), 'alive'],
    ['a store-switch, on one line', '{"v":1,"pid":111,"at":"x"}', 'alive'],
    ['another program (a pid used again)', lockWith(222), 'gone'],
    ['a pid no process has (ps: status 1)', lockWith(444), 'gone'],
    ['a ps that cannot be run (status 127): not known to be another program', lockWith(333), 'alive'],
    ['no pid', '{}', 'gone'],
    ['not JSON', 'not json', 'gone'],
    ['a pid that is no number', '{"pid": "abc"}', 'gone'],
    ['pid 0', '{"pid": 0}', 'gone'],
    ['no lock at all (the guard asks store_move_lock_exists first)', null, 'gone'],
  ];
  for (const [name, text, want] of cases) assert.equal(check(text), want, name);
});

test('bootstrap: store_move_lock_alive with the real ps: this test\'s own process (a node that is no store-switch) counts as gone; a throwaway process whose command line has store-switch in it is alive until it is killed', { skip: PS_RUNS ? false : 'the real ps cannot be run here (sandbox)' }, () => {
  const lock = (pid: number): string => `printf '%s' '${lockWith(pid)}' >"$DATA_DIR/store-move.lock"; if store_move_lock_alive; then echo alive; else echo gone; fi`;
  assert.equal(runWith(null, lock(process.pid)).stdout.trim(), 'gone', 'this test\'s own pid');
  assert.equal(runWith(null, lock(deadPid())).stdout.trim(), 'gone', 'a pid no process has');
  const child = storeSwitchLookalike();
  try {
    assert.equal(runWith(null, lock(child.pid)).stdout.trim(), 'alive', 'a store-switch process');
  } finally {
    child.stop();
  }
  for (let i = 0; i < 100 && spawnSync('/bin/ps', ['-p', String(child.pid)]).status === 0; i++) spawnSync('/bin/sleep', ['0.05']);
  assert.equal(runWith(null, lock(child.pid)).stdout.trim(), 'gone', 'the same pid once the process is gone');
});

/**
 * A throwaway process whose command line has `store-switch` in it (a node that sleeps, with `store-switch` as an
 * argument: what `ps -o command=` shows is what a ks-flow store-switch would show). It is ended by `stop()`; the test
 * that starts it ends it in a `finally`.
 */
function storeSwitchLookalike(): { pid: number; stop: () => void } {
  const child: ChildProcess = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)', 'store-switch'], { stdio: 'ignore' });
  const stop = (): void => void child.kill('SIGKILL');
  const pid = child.pid;
  if (!pid) throw new Error('the throwaway process did not start');
  try {
    // Until `ps` shows its command (the exec is done).
    for (let i = 0; i < 100; i++) {
      const out = spawnSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8' }).stdout;
      if (out.includes('store-switch')) return { pid, stop };
      spawnSync('/bin/sleep', ['0.05']);
    }
  } catch (e) {
    stop();
    throw e;
  }
  stop();
  throw new Error('ps never showed the throwaway process');
}

test('bootstrap: during a move that is going well (the lock\'s process is a store-switch) the PocketBase block says it is set up when the move ends, and nothing about --back; with the process gone, another program\'s, or no pid, the sentence of section 31; skipped in all of them', () => {
  const dotenv = 'DB_PROVIDER=pocketbase\nGCS_BUCKET=b';
  const PATH = psStubPath();
  const cases: Array<[string, string, string]> = [
    ['alive', lockWith(111), PB_MOVE_RUNNING],
    ['gone', lockWith(444), PB_MOVING],
    ['a process that is no store-switch (a pid used again)', lockWith(222), PB_MOVING],
    ['no readable pid', '{"v": 1, "at": "x"}', PB_MOVING],
  ];
  for (const [name, lock, line] of cases) {
    const r = runPb({ lock, stub: true, dotenv, path: PATH });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(r.stderr, `${line}\ndone\n`, name);
    assert.ok(!(name === 'alive' && r.stderr.includes('--back')), name);
    assert.equal(readFileSync(join(r.data, '.env'), 'utf8'), dotenv, `${name}: .env byte for byte`);
    assert.equal(readFileSync(join(r.data, 'pocketbase', 'pb_migrations', 'old.js'), 'utf8'), 'old', `${name}: migrations not refreshed`);
    assert.ok(!existsSync(join(r.data, 'pocketbase', 'calls.txt')), `${name}: no superuser upsert`);
  }
});

// ── the admin password is read by the one rule (spec section 32, item 22) ──

test('bootstrap: POCKETBASE_ADMIN_PASSWORD is read by store_env_first: an indented line, quotes, a comment and CRLF are found (no second pair is appended); with no line a pair is appended once', () => {
  const cases: Array<[string, string, string]> = [
    ['an indented line with spaces around =', 'DB_PROVIDER=pocketbase\n   POCKETBASE_ADMIN_PASSWORD  =  indented123  \n', 'indented123'],
    ['CRLF: no CR in the password', 'DB_PROVIDER=pocketbase\r\nPOCKETBASE_ADMIN_EMAIL=ks-flow@example.com\r\nPOCKETBASE_ADMIN_PASSWORD=crlf456\r\n', 'crlf456'],
    ['quotes and a trailing comment', 'POCKETBASE_ADMIN_PASSWORD="quoted789" # the admin\n', 'quoted789'],
    ['the first line of the key', 'POCKETBASE_ADMIN_PASSWORD=first\nPOCKETBASE_ADMIN_PASSWORD=second\n', 'first'],
    ['a line that starts with a byte-order mark', '﻿POCKETBASE_ADMIN_PASSWORD=bom000\n', 'bom000'],
  ];
  for (const [name, dotenv, pass] of cases) {
    const r = runPb({ lock: false, stub: true, dotenv });
    assert.equal(r.status, 0, `${name}: ${r.stderr}`);
    assert.equal(readFileSync(join(r.data, '.env'), 'utf8'), dotenv, `${name}: .env byte for byte (nothing appended)`);
    const calls = readFileSync(join(r.data, 'pocketbase', 'calls.txt'), 'utf8');
    assert.ok(calls.startsWith(`superuser upsert ks-flow@example.com ${pass} --dir=`), `${name}: ${JSON.stringify(calls)}`);
    assert.ok(!calls.includes('\r'), `${name}: no CR reaches the superuser call`);
  }
  // No line: one pair is appended, and the password it holds is the one the superuser gets.
  const none = runPb({ lock: false, stub: true, dotenv: 'DB_PROVIDER=pocketbase\n# POCKETBASE_ADMIN_PASSWORD=commented\n' });
  const env = readFileSync(join(none.data, '.env'), 'utf8');
  const pass = /^POCKETBASE_ADMIN_PASSWORD=([A-Za-z0-9]{24})$/m.exec(env)?.[1];
  assert.ok(pass, env);
  assert.equal(env.match(/^POCKETBASE_ADMIN_PASSWORD=/gm)?.length, 1);
  assert.ok(readFileSync(join(none.data, 'pocketbase', 'calls.txt'), 'utf8').startsWith(`superuser upsert ks-flow@example.com ${pass} `));
  // A second run reads that line and appends nothing.
  const again = runPb({ lock: false, stub: true, dotenv: env });
  assert.equal(readFileSync(join(again.data, '.env'), 'utf8'), env);
  assert.ok(readFileSync(join(again.data, 'pocketbase', 'calls.txt'), 'utf8').startsWith(`superuser upsert ks-flow@example.com ${pass} `));
  // The plain grep is gone from the block.
  assert.ok(!/grep[^\n]*POCKETBASE_ADMIN_PASSWORD/.test(pbPiece()));
});

// ── the daemon is not rebuilt while a store move's lock exists (spec section 32, "Bootstrap under the lock, more") ──

const BUILD_MOVING = '[ks-flow] a store move is running, or stopped half way, on this Mac: the daemon is not rebuilt now.';

function guardPiece(): string {
  const text = readFileSync(BOOTSTRAP, 'utf8');
  const a = text.indexOf('# >>> build-guard');
  const b = text.indexOf('# <<< build-guard');
  assert.ok(a >= 0 && b > a, 'the build-guard markers are in bootstrap.sh');
  return text.slice(a, b);
}

/** Run the guard block alone with the flags a build would be set by, and a data folder with or without the lock. */
function runGuard(lock: boolean, flags: { need: number; stale: number }): { status: number | null; stderr: string; stdout: string } {
  const home = tmpDir();
  const data = join(home, 'data');
  mkdirSync(data, { recursive: true });
  if (lock) writeFileSync(join(data, 'store-move.lock'), '{}');
  const script = `set -euo pipefail\nDATA_DIR="$1"\nNEED_BUILD=${flags.need}\nBUILD_STALE=${flags.stale}\n${guardPiece()}\nprintf 'NEED=%s STALE=%s' "$NEED_BUILD" "$BUILD_STALE"\n`;
  const r = spawnSync('/bin/bash', ['-c', script, 'bash', data], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin', HOME: home, KS_MEMORY_DIR: '' } });
  return { status: r.status, stderr: r.stderr, stdout: r.stdout };
}

test('bootstrap: while store-move.lock exists the build flags go to 0 and one line is said; without it they stay as they were and nothing is said', () => {
  for (const [need, stale] of [[1, 0], [0, 1], [1, 1], [0, 0]]) {
    const held = runGuard(true, { need, stale });
    assert.equal(held.status, 0, held.stderr);
    assert.equal(held.stdout, 'NEED=0 STALE=0', `${need}/${stale}`);
    assert.equal(held.stderr, `${BUILD_MOVING}\n`);
    const free = runGuard(false, { need, stale });
    assert.equal(free.stdout, `NEED=${need} STALE=${stale}`);
    assert.equal(free.stderr, '');
  }
});

test('bootstrap: the build guard sits after the flags are worked out and before the rebuild; nothing else in the script deletes the daemon\'s lib or dist', () => {
  const text = readFileSync(BOOTSTRAP, 'utf8');
  const guard = text.indexOf('# >>> build-guard');
  const flagsSet = text.indexOf('BUILD_STALE=1');
  const rebuild = text.indexOf('if [ "$NEED_BUILD" = "1" ]; then\n  echo "[ks-flow] installing/building daemon');
  assert.ok(flagsSet > 0 && guard > flagsSet && rebuild > guard, 'flags, then the guard, then the rebuild');
  // Everything that removes the built files is in the rebuild branch, after the guard.
  for (const m of text.matchAll(/rm -rf[^\n]*\$DAEMON_DIR[^\n]*|find "\$DAEMON_DIR"[^\n]*-delete[^\n]*/g)) assert.ok((m.index ?? 0) > rebuild, `${m[0]} comes after the guard, inside the rebuild`);
  assert.match(text.slice(rebuild), /^if \[ "\$NEED_BUILD" = "1" \]; then\n(?:[^\n]*\n)*?  rm -rf "\$DAEMON_DIR\/lib" "\$DAEMON_DIR\/dist"/);
  // The restart that follows a rebuild reads the same flags.
  assert.match(text, /elif \{ \[ "\$NEED_BUILD" = "1" \] \|\| \[ "\$BUILD_STALE" = "1" \]; \} && \[ -z "\$\{KS_FLOW_NO_RESTART:-\}" \]; then/);
  assert.equal(guardPiece().includes(BUILD_MOVING), true);
});
