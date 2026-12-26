// lib/agentsServer.ts — SERVER-only: which agents are installed on this Mac (a program of that
// name on PATH or in ~/.local/bin, else on the login shell's PATH: the board's own PATH lacks
// Homebrew's folder, as /api/reminders-preflight notes). The Settings page says so next to the
// choice; it never blocks it.
import { execFileSync } from 'node:child_process';
import { accessSync, constants } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';
import { AGENTS } from './agents';

type Env = Record<string, string | undefined>;

function executable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether `binary` is on PATH or in ~/.local/bin. */
export function onThisMac(binary: string, env: Env = process.env, home = homedir()): boolean {
  const dirs = [...(env.PATH ?? '').split(delimiter).filter(Boolean), join(home, '.local', 'bin')];
  return dirs.some((d) => executable(join(d, binary)));
}

// Source the login shell's files, then look the name up (the same prelude as the preflight routes).
const SHELL_PRELUDE = '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; [ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null; ';

/** Whether the login shell finds `binary` (the name is one of the list's, never a request's). */
function onLoginPath(binary: string): boolean {
  try {
    return execFileSync('/bin/zsh', ['-c', `${SHELL_PRELUDE}command -v ${binary}`], { encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0;
  } catch {
    return false;
  }
}

/** Each agent of the list, installed here or not. `login` looks a name up the way the user's terminal would (a stub in tests). */
export function installedAgents(env: Env = process.env, home = homedir(), login: (binary: string) => boolean = onLoginPath): Record<string, boolean> {
  return Object.fromEntries(AGENTS.map((a) => [a.id, onThisMac(a.binary, env, home) || login(a.binary)]));
}
