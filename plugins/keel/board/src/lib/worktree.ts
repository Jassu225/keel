// lib/worktree.ts — git-common-dir membership + worktree enumeration.
//
// Membership key = the shared git-common-dir. All worktrees of a repo share
// one common git dir, so a session belongs to a followed project iff its cwd's
// resolved common-dir equals one of that project's roots' common dirs.
import { execFileSync } from 'node:child_process';
import { existsSync, realpathSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { projectOfFolder, type ProjectContext } from './projects.js';

function git(cwd: string, args: string[]): string | null {
  try {
    return execFileSync('git', ['-C', cwd, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

function realpathSafe(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/**
 * Resolve the absolute, realpath'd git-common-dir for a working directory.
 * ENOENT-safe (returns null if cwd is gone or not a git repo).
 */
export function commonDir(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  const raw = git(cwd, ['rev-parse', '--git-common-dir']);
  if (raw === null) return null;
  // `--git-common-dir` may be relative to cwd (".git").
  const abs = isAbsolute(raw) ? raw : resolve(cwd, raw);
  return realpathSafe(abs);
}

/** The worktree root containing `cwd` (`git rev-parse --show-toplevel`). */
export function toplevel(cwd: string): string | null {
  if (!existsSync(cwd)) return null;
  const top = git(cwd, ['rev-parse', '--show-toplevel']);
  return top ? realpathSafe(top) : null;
}

export interface Worktree {
  path: string;
  branch: string | null;
}

/** `git worktree list --porcelain` → absolute, realpath'd worktree paths. */
export function listWorktrees(projectPath: string): Worktree[] {
  const out = git(projectPath, ['worktree', 'list', '--porcelain']);
  if (out === null) return [];
  const trees: Worktree[] = [];
  let cur: Partial<Worktree> = {};
  for (const line of out.split('\n')) {
    if (line.startsWith('worktree ')) {
      if (cur.path) trees.push({ path: cur.path, branch: cur.branch ?? null });
      cur = { path: realpathSafe(line.slice('worktree '.length)) };
    } else if (line.startsWith('branch ')) {
      cur.branch = line.slice('branch '.length).replace('refs/heads/', '');
    } else if (line === '' && cur.path) {
      trees.push({ path: cur.path, branch: cur.branch ?? null });
      cur = {};
    }
  }
  if (cur.path) trees.push({ path: cur.path, branch: cur.branch ?? null });
  return trees;
}

/**
 * The followed project a session cwd belongs to (its id), or null for none
 * (lib/projects.ts projectOfFolder). Primary: common-dir equality with one of
 * a context's roots. Fallback (cwd gone / not a repo): path-prefix match
 * against each context's last-known worktree paths.
 */
export function isInProject(
  cwd: string,
  contexts: readonly Pick<ProjectContext, 'id' | 'roots' | 'worktreePaths'>[],
): string | null {
  const cd = commonDir(cwd);
  return projectOfFolder(cd === null ? realpathSafe(cwd) : cwd, cd, contexts);
}
