#!/usr/bin/env node
// update.ts — `keel board update`: the same run as `keel update`, recorded for
// the board (lib/update.ts has the steps and the clone's safety checks). `keel
// update` fetches and installs; this rebuilds the board and restarts what changed.
//
//   keel board update             update now (by hand)
//   keel board update --dry-run   print what it would do, change nothing
//   keel board update --no-fetch  the board's part only (keel update runs this after it fetched)
//   (--auto: started by the daemon when a newer release is out)
//
// It logs to stdout (the daemon points that at <dataDir>/update.log), writes
// <dataDir>/update-state.json, and exits 0 when updated, 1 when refused or
// failed. One run at a time: a second one exits while the first one's pid lives;
// another update holding keel setup's lock → "another update is running", exit 0,
// state "busy" (not a failure: the daemon retries later).
//
// The daemon copy is rebuilt while this runs (from the new plugin folder): it
// is loaded whole at start and imports nothing later, so that is safe.
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { childEnv } from './lib/child-env.js';
import { dataDir } from './lib/config.js';
import { firstTrackedRoot } from './lib/projects.js';
import { keelCopyRoot } from './lib/keel-home.mjs';
import { ksPluginRoot, liveRoot, rootContext, type RootContext } from './lib/ksroot.js';
import { pluginVersion, readBuildFile, realGit } from './lib/build-info.js';
import { daemonCurrent, newestCachedRoot, planUpdate, runUpdate, type RunResult, type Step } from './lib/update.js';
import { readUpdateState, writeUpdateState } from './lib/versioning.js';
import { launchdLabel, tryBoardPort, tryMode } from './lib/trymode.js';

// Try mode (KEEL_TRY=1) addresses its own job; main() refuses to update at all.
const LABEL = launchdLabel();
const LOGIN_PRELUDE =
  '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
  '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

const args = process.argv.slice(2);
const has = (f: string): boolean => args.includes(f);
const by: 'auto' | 'manual' = has('--auto') ? 'auto' : 'manual';
const log = (m: string): void => console.log(`[${new Date().toISOString()}] [keel-board update] ${m}`);

// The launchd PATH is bare: add the usual tool folders (lsof is in /usr/sbin).
const home = homedir();
process.env.PATH = [
  dirname(process.execPath),
  process.env.PATH ?? '',
  '/opt/homebrew/bin',
  '/usr/local/bin',
  join(home, '.local', 'bin'),
  '/usr/bin',
  '/bin',
  '/usr/sbin',
  '/sbin',
].filter(Boolean).join(':');

const DATA_DIR = dataDir();
process.env.KEEL_BOARD_DATA = DATA_DIR;
const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..');
const build = readBuildFile(daemonDir);
const pluginRoot = build?.pluginRoot || ksPluginRoot('keel-board');
const fromVersion = build?.version || (pluginRoot ? pluginVersion(pluginRoot) : null) || 'unknown';
// The first followed project's checkout (tracked.json), where keel setup resolves the installs; else none (home).
const projectPath = firstTrackedRoot(DATA_DIR);

/** The resolver's context as seen from the first followed project's checkout (its installed entries win). */
function checkoutContext(): RootContext {
  const ctx = rootContext();
  return {
    ...ctx,
    cwd: projectPath && existsSync(projectPath) ? projectPath : ctx.cwd,
    projectPath: process.env.KEEL_PROJECT_ROOT_PATH || projectPath || undefined,
  };
}

/** keel's scripts/keel-setup, or null (keel not found, or no keel setup there). */
function findKsSetup(): string | null {
  // Without a copy of Keel's own yet: Claude Code's newest one, whose keel setup makes it.
  const keel = liveRoot('keel', checkoutContext()) ?? newestCachedRoot('keel', 'keel', home);
  const bin = keel ? join(keel, 'scripts', 'keel-setup') : null;
  return bin && existsSync(bin) ? bin : null;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

function run(s: Step): RunResult {
  // keel setup updates every plugin in every worktree: give it longer.
  const timeout = (s.ksSetup ? 30 : 10) * 60_000;
  const r = s.login
    ? spawnSync('/bin/zsh', ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, s.cmd, ...s.args], { cwd: s.cwd, encoding: 'utf8', timeout, env: childEnv() })
    : spawnSync(s.cmd, s.args, { cwd: s.cwd, encoding: 'utf8', timeout, env: childEnv() });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`;
  if (out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  return { code: r.status ?? 1, out, stdout: r.stdout ?? '' };
}

/** The launchd job's CLAUDE_PLUGIN_OPTION_* settings, so bootstrap renders the same plist from a plain shell. */
function plistOptions(): Record<string, string> {
  try {
    const plist = join(home, 'Library', 'LaunchAgents', `${LABEL}.plist`);
    const json = execFileSync('plutil', ['-extract', 'EnvironmentVariables', 'json', '-o', '-', plist], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const env = JSON.parse(json) as Record<string, unknown>;
    return Object.fromEntries(
      Object.entries(env).filter(([k, v]) => k.startsWith('CLAUDE_PLUGIN_OPTION_') && typeof v === 'string') as [string, string][],
    );
  } catch {
    return {};
  }
}

function newRoot(plan: Parameters<Parameters<typeof runUpdate>[0]['newRoot']>[0]): string | null {
  if (plan.mode === 'clone') return pluginRoot;
  // Keel's own copy: `current` read again after keel setup moved it (its real version folder), else the old root.
  if (plan.mode === 'keel') return keelCopyRoot('keel-board', home) ?? pluginRoot;
  // Keel's own copy when the update made one, else board/ of the newest Keel in Claude Code's cache.
  const copy = keelCopyRoot('keel-board', home);
  if (copy) return copy;
  const keel = newestCachedRoot(plan.marketplace, 'keel', home);
  return keel && existsSync(join(keel, 'board', 'bin', 'keel-board')) ? join(keel, 'board') : liveRoot('keel-board', checkoutContext());
}

function bootstrap(root: string): RunResult {
  // Nothing added to the job's own options: another plist would restart the daemon.
  const env: NodeJS.ProcessEnv = { ...plistOptions(), ...childEnv(), KEEL_BOARD_NO_RESTART: '1' };
  delete env.KEEL_BOARD_HOOK;
  const r = spawnSync(join(root, 'scripts', 'bootstrap.sh'), [], { env, encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`;
  if (out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  return { code: r.status ?? 1, out };
}

function restartDaemon(): RunResult {
  const uid = process.getuid?.() ?? 0;
  const r = run({ label: 'restart daemon', cmd: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${LABEL}`], cwd: home });
  if (r.code !== 0) return r;
  // kickstart says 0 for a daemon that ends at once too: running 2 s later, or within 15 s, counts.
  let state: string | undefined;
  for (let i = 0; i < 7; i++) {
    state = /^\s*state = (.+)$/m.exec(spawnSync('launchctl', ['print', `gui/${uid}/${LABEL}`], { encoding: 'utf8' }).stdout ?? '')?.[1];
    if (!state || (state === 'running' && i > 0)) return r;
    spawnSync('sleep', ['2']);
  }
  if (state === 'running') return r;
  return { code: 1, out: `the daemon did not start again (launchd: ${state}): keel board restart` };
}

function restartBoard(root: string, keep = false): RunResult | null {
  const port = String(tryBoardPort() ?? (process.env.CLAUDE_PLUGIN_OPTION_board_port || plistOptions().CLAUDE_PLUGIN_OPTION_board_port || '4317'));
  const up = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' });
  if (!(up.stdout ?? '').trim()) {
    log(`board not running on port ${port}: not started`);
    return null;
  }
  const bin = join(root, 'bin', 'keel-board');
  // keep: `open` alone leaves the server running, and rebuilds and restarts it only where
  // its sources or the plugins' pages differ; either way the page shows the new version.
  if (!keep) {
    const closed = run({ label: 'close board', cmd: bin, args: ['close'], cwd: home });
    if (closed.code !== 0) return closed;
  }
  const env = { ...childEnv(), KEEL_BOARD_NO_BROWSER: '1' };
  const r = spawnSync(bin, ['open'], { env, encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  if (out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
  return { code: r.status ?? 1, out };
}

function main(): number {
  if (tryMode()) {
    log('try mode (KEEL_TRY=1): keel board update is off; the try setup runs this clone as it is (no self-update, no restart)');
    return 0;
  }
  const noFetch = has('--no-fetch');
  const ksSetup = noFetch ? null : findKsSetup();
  const plan = planUpdate({ pluginRoot, projectPath, git: realGit, home, ksSetup, auto: by === 'auto', noFetch });
  if (has('--dry-run')) {
    console.log(JSON.stringify({ dataDir: DATA_DIR, pluginRoot, fromVersion, projectPath, ksSetup, noFetch, plan }, null, 2));
    return plan.ok ? 0 : 1;
  }
  const last = readUpdateState(DATA_DIR);
  if (last?.state === 'running' && last.pid && last.pid !== process.pid && alive(last.pid)) {
    log(`another update is running (pid ${last.pid})`);
    return 1;
  }
  const out = runUpdate({
    plan,
    fromVersion,
    by,
    run,
    newRoot,
    bootstrap,
    unchanged: () => daemonCurrent(daemonDir, DATA_DIR, alive),
    restartDaemon,
    restartBoard,
    writeState: (s) => writeUpdateState(DATA_DIR, s),
    log,
    // The daemon's launch record names the target; a manual run has none.
    target: by === 'auto' && last?.state === 'running' ? (last.target ?? null) : null,
  });
  if (out.state === 'busy') return 0; // logged by runUpdate: "another update is running"
  if (out.state !== 'ok') console.error(`keel board update ${out.state}: ${out.reason ?? ''}`);
  return out.state === 'ok' ? 0 : 1;
}

process.exit(main());
