// lib/auto-ready.ts — can a session of a ticket's app reach the master, so auto-mode may go on?
//
// keel decides (`keel auto-ready <dir> --app <id>`, plugins/keel/scripts/lib/auto-ready.mjs): a
// Claude Code session always can, any other app only where a route to the master is open and
// on both Macs. This file only runs it for a ticket whose app is not Claude Code (lib/auto-state.ts
// writeAuto), so a Claude ticket's switch keeps working beside an older keel without the command.
//
// keel's exit codes: 0 ready (warnings, if any, on stderr), 1 refused (the reason and the fix on
// stderr), 2 usage. Anything else, or no such command, is an older keel: refused as well, never
// guessed ready.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { childEnv } from './child-env.js';
import { ksScriptsDir } from './master.js';

export type AutoReady = { ok: true } | { ok: false; reason: string };
/** Checks one ticket's folder (the checkout or worktree holding its workflow folder) for an app. */
export type AutoReadyCheck = (dir: string, app: string) => AutoReady;
/** The same check for a caller that must not block its event loop (the daemon). */
export type AutoReadyCheckAsync = (dir: string, app: string) => Promise<AutoReady>;

export const AUTO_READY_TOO_OLD = "this Mac's keel is too old to check auto-mode for a Codex ticket: keel setup update";

const LOGIN_PRELUDE = '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; [ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null;';

/** The checkout/worktree a state.yaml (`<dir>/workflow/<user>/<tickets|units>/<unit>/state.yaml`) belongs to, or null. */
export function dirOfState(statePath: string): string | null {
  const m = /^(.+)\/workflow\/[^/]+\/[^/]+\/[^/]+\/state\.yaml$/.exec(statePath);
  return m ? m[1] : null;
}

const READY_TIMEOUT_MS = 30_000;

/** `keel auto-ready`'s own program and arguments, or null when this Mac has no keel with it (too old). */
function readyCommand(dir: string, app: string): { file: string; args: string[] } | null {
  const scripts = ksScriptsDir();
  const bin = scripts ? join(scripts, 'keel') : null;
  if (!bin || !existsSync(bin)) return null;
  return { file: '/bin/zsh', args: ['-c', `${LOGIN_PRELUDE} exec "$0" "$@"`, bin, 'auto-ready', dir, '--app', app] };
}

/** keel's answer, as the exit code and stderr say it. */
function readyVerdict(status: number | null, stderr: string): AutoReady {
  if (status === 0) return { ok: true };
  const said = stderr.trim();
  if (status === 1 && said) return { ok: false, reason: said };
  return { ok: false, reason: `${AUTO_READY_TOO_OLD}${said ? ` (${said.split('\n')[0]})` : ''}` };
}

/** The real check: `keel auto-ready` of this Mac's keel plugin, through the login shell's PATH. */
export const keelAutoReady: AutoReadyCheck = (dir, app) => {
  const cmd = readyCommand(dir, app);
  if (!cmd) return { ok: false, reason: AUTO_READY_TOO_OLD };
  const r = spawnSync(cmd.file, cmd.args, { cwd: dir, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: READY_TIMEOUT_MS, env: childEnv() });
  return readyVerdict(r.status, r.stderr ?? '');
};

/** The same, as a child process the event loop doesn't wait for; killed after 30 s (then it counts as refused). */
export const keelAutoReadyAsync: AutoReadyCheckAsync = (dir, app) =>
  new Promise((resolve) => {
    const cmd = readyCommand(dir, app);
    if (!cmd) return resolve({ ok: false, reason: AUTO_READY_TOO_OLD });
    let stderr = '';
    let settled = false;
    const done = (v: AutoReady): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(v);
    };
    const child = spawn(cmd.file, cmd.args, { cwd: dir, stdio: ['ignore', 'ignore', 'pipe'], env: childEnv() });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      done({ ok: false, reason: `${AUTO_READY_TOO_OLD} (keel auto-ready did not answer in ${READY_TIMEOUT_MS / 1000} s)` });
    }, READY_TIMEOUT_MS);
    child.stderr!.on('data', (d: Buffer) => {
      if (stderr.length < 8192) stderr += d.toString();
    });
    child.on('error', (e) => done({ ok: false, reason: `${AUTO_READY_TOO_OLD} (${e.message})` }));
    child.on('close', (code) => done(readyVerdict(code, stderr)));
  });
