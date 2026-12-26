// lib/shellrun.ts — SERVER-only: run a Keel command the way a terminal would.
//
// The board server's own PATH has no ~/.local/bin (where the Keel shims are:
// keel setup, keel-board) and none of the login shell's additions, so a command
// goes through `zsh -c` after sourcing ~/.zprofile and ~/.zshrc, as
// /api/run-command does (a login shell would also work, but a non-login one
// keeps the output clean of prompts and motd).
import { spawn } from 'node:child_process';
import { childEnv } from './child-env';

export const SHELL = '/bin/zsh';

/** `zsh -c` arguments that run `command` with the user's PATH. */
export function shellArgs(command: string): string[] {
  const prelude =
    '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; [ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null; ' +
    'export PATH="$HOME/.local/bin:$PATH"; ';
  return ['-c', prelude + command];
}

export interface ShellResult {
  /** null when it was killed (timeout) or could not start. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/**
 * The environment to give a command that rebuilds or replaces this board
 * (`keel board update`): this process's, without what names this copy or Next's
 * own runtime. `next start` sets NODE_ENV=production, and npm skips
 * devDependencies under it, so the rebuild would fail; PORT and
 * KEEL_BOARD_PLUGIN_ROOT name the running board's port and old copy (the
 * update decides both itself); NEXT_* / __NEXT_* are Next's, and what
 * `npm run start` leaves (npm_*, INIT_CWD, NODE) is npm's for that one script.
 */
export function updateEnv(env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) {
    if (k === 'NODE_ENV' || k === 'PORT' || k === 'KEEL_BOARD_PLUGIN_ROOT' || k === 'INIT_CWD' || k === 'NODE') continue;
    if (k.startsWith('NEXT_') || k.startsWith('__NEXT_') || k.startsWith('npm_')) continue;
    out[k] = v;
  }
  return out as NodeJS.ProcessEnv;
}

/** Run `command` to its end (its whole process group is killed after `timeoutMs`), collecting its output. */
export function runShell(command: string, timeoutMs: number): Promise<ShellResult> {
  return new Promise((resolve) => {
    // Its own process group: a timeout kills what the shell started too (a grandchild that holds the pipes open would
    // keep 'close' from ever coming, and the caller waiting on it).
    const child = spawn(SHELL, shellArgs(command), { env: childEnv(), stdio: ['ignore', 'pipe', 'pipe'], detached: true });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const done = (code: number | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    };
    const killGroup = (): void => {
      try {
        if (child.pid) process.kill(-child.pid, 'SIGKILL');
      } catch {
        try {
          child.kill('SIGKILL');
        } catch {
          /* already gone */
        }
      }
    };
    const timer = setTimeout(() => {
      stderr += `\n[keel-board] timed out after ${Math.round(timeoutMs / 1000)} s\n`;
      killGroup();
      // Resolve now: do not wait for the pipes to close.
      child.stdout.destroy();
      child.stderr.destroy();
      done(null);
    }, timeoutMs);
    child.stdout.on('data', (d: Buffer) => (stdout += d.toString()));
    child.stderr.on('data', (d: Buffer) => (stderr += d.toString()));
    child.on('error', (e) => {
      stderr += `\n[keel-board] could not start ${SHELL}: ${e.message}\n`;
      done(null);
    });
    child.on('close', (code) => done(code));
  });
}
