// lib/restart.ts — restart ks-flow the way an update does: run the plugin's
// bootstrap (it rewrites the launchd agent from the data folder's .env and the
// plugin's options, and fetches PocketBase when it is the store and missing),
// restart the daemon, then the board when it runs. `ks-flow update`
// (update.ts) uses it.
//
// The names that pick the store need no care here: a line in the data
// folder's .env wins over the environment for them, in bootstrap, the daemon
// and the board (lib/envfile.ts), so a restart cannot carry an old store along.
import { execFileSync, spawnSync } from 'node:child_process';
import { join } from 'node:path';
import type { RunResult, Step } from './update.js';

export const LABEL = 'com.ksflow.ingester';

/** The launchd job's CLAUDE_PLUGIN_OPTION_* settings, so bootstrap renders the same plist from a plain shell. */
export function plistOptions(home: string): Record<string, string> {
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

/**
 * The environment bootstrap runs in: the agent's options, then this process's
 * own environment over them; no restart from bootstrap itself (the caller
 * restarts).
 */
export function bootstrapEnv(base: NodeJS.ProcessEnv, plist: Record<string, string>, o: { projectPath: string | null }): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...plist, ...base, KS_FLOW_NO_RESTART: '1' };
  if (o.projectPath && !env.CLAUDE_PLUGIN_OPTION_project_path) env.CLAUDE_PLUGIN_OPTION_project_path = o.projectPath;
  delete env.KS_FLOW_HOOK;
  return env;
}

/** The environment the board restarts in. */
export function boardEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, KS_FLOW_NO_BROWSER: '1' };
}

function printed(out: string): void {
  if (out.trim()) process.stdout.write(out.endsWith('\n') ? out : `${out}\n`);
}

export function runBootstrap(root: string, env: NodeJS.ProcessEnv): RunResult {
  const r = spawnSync(join(root, 'scripts', 'bootstrap.sh'), [], { env, encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}${r.error ? r.error.message : ''}`;
  printed(out);
  return { code: r.status ?? 1, out };
}

export function restartDaemon(run: (s: Step) => RunResult, home: string): RunResult {
  const uid = process.getuid?.() ?? 0;
  return run({ label: 'restart daemon', cmd: 'launchctl', args: ['kickstart', '-k', `gui/${uid}/${LABEL}`], cwd: home });
}

/** Close and open the board again when it runs (on the board port); null when it does not run. */
export function restartBoard(root: string, o: { run: (s: Step) => RunResult; home: string; env: NodeJS.ProcessEnv; log: (m: string) => void; plist: Record<string, string> }): RunResult | null {
  const port = o.env.CLAUDE_PLUGIN_OPTION_board_port || o.plist.CLAUDE_PLUGIN_OPTION_board_port || '4317';
  const up = spawnSync('lsof', ['-ti', `tcp:${port}`], { encoding: 'utf8' });
  if (!(up.stdout ?? '').trim()) {
    o.log(`board not running on port ${port}: not started`);
    return null;
  }
  const bin = join(root, 'bin', 'ks-flow');
  const closed = o.run({ label: 'close board', cmd: bin, args: ['close'], cwd: o.home });
  if (closed.code !== 0) return closed;
  const r = spawnSync(bin, ['open'], { env: o.env, encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`;
  printed(out);
  return { code: r.status ?? 1, out };
}
