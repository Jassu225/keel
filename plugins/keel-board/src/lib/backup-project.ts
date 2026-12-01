// lib/backup-project.ts — which project a backup, restore or migrate call is about
// (docs/ks-flow-multi-project-spec.md D6, section 8 P3).
//
// The CLIs (transcript-backup, transcript-restore, migrate-legacy-archives) take
// the project from, in order:
//   1. --project <id or name>   (an id or name among tracked.json's projects,
//                                else among the store's `projects` rows);
//   2. --worktree <path>        the project whose root or worktrees hold the
//                                path (the removal hook: `keel-board archive`);
//   3. the current folder       its common git dir is a key of tracked.json;
//   4. the only project this Mac follows;
// and refuse with a message when none of these gives one. Everything here is
// pure but for the injected `deps`, so the choice is tested without git.
import { realpathSync } from 'node:fs';
import { gitCommonDirOf, projectForCli, readTracked, resolveProjectArg, trackedProjects, type NamedProject, type Tracked } from './projects.js';
import { listWorktrees } from './worktree.js';

/** The project a call is about, and where its checkouts are on this Mac. */
export interface BackupProject {
  id: string;
  name: string;
  /** What chose it: `--project`, `the worktree`, `the current folder`, `the only project this Mac follows`. */
  why: string;
  /** Its main checkouts here (tracked.json), `[]` for a project this Mac does not follow (only the store and bucket can be read for it). */
  scope: { roots: { root: string; commonDir: string }[] };
  /** The first main checkout, or null: where the workflow folder goes when a worktree is gone. */
  root: string | null;
}

/** What the worktree test asks of the machine. */
export interface WorktreeDeps {
  /** A path's common git dir (real path), null when it is not in a repository (or is gone). */
  commonDirOf: (path: string) => string | null;
  /** The worktree paths (real) of the repository at `root`. */
  worktreesOf: (root: string) => string[];
}

export const defaultWorktreeDeps: WorktreeDeps = {
  commonDirOf: gitCommonDirOf,
  worktreesOf: (root) => listWorktrees(root).map((w) => w.path),
};

const real = (p: string): string => {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
};

/**
 * The tracked project that holds `path`: its common git dir is one of
 * tracked.json's keys, else (the path is not a repository any more) the path is
 * a root or a worktree of one of the roots. Null: none.
 */
export function projectOfWorktreePath(path: string, tracked: Tracked, deps: WorktreeDeps = defaultWorktreeDeps): NamedProject | null {
  const cd = deps.commonDirOf(path);
  const hit = cd ? tracked[cd] : undefined;
  if (hit) return { id: hit.id, name: hit.name };
  const want = real(path);
  for (const e of Object.values(tracked)) {
    if (real(e.root) === want || deps.worktreesOf(e.root).some((w) => real(w) === want)) return { id: e.id, name: e.name };
  }
  return null;
}

/** The project's roots among tracked.json's entries. */
function scopeOf(id: string, tracked: Tracked): BackupProject['scope'] {
  return {
    roots: Object.entries(tracked)
      .filter(([, e]) => e.id === id)
      .map(([commonDir, e]) => ({ root: e.root, commonDir })),
  };
}

function build(p: NamedProject, why: string, tracked: Tracked): BackupProject {
  const scope = scopeOf(p.id, tracked);
  return { id: p.id, name: p.name, why, scope, root: scope.roots[0]?.root ?? null };
}

export interface ChooseOpts {
  /** `--project`'s value. */
  arg?: string | null;
  /** `--worktree`'s value (already `~`-expanded). Used when `--project` is not given. */
  worktree?: string | null;
  /** The current folder's common git dir, null outside a repository. */
  cwdCommonDir: string | null;
  tracked: Tracked;
  /** The store's `projects` rows, for a `--project` this Mac does not follow. */
  rows?: readonly NamedProject[];
  deps?: WorktreeDeps;
}

/** The project the call is about, or `{error}` saying why none could be chosen (nothing is guessed). */
export function chooseBackupProject(o: ChooseOpts): BackupProject | { error: string } {
  if (!o.arg && o.worktree) {
    const p = projectOfWorktreePath(o.worktree, o.tracked, o.deps);
    if (p) return build(p, 'the worktree', o.tracked);
    const follows = trackedProjects(o.tracked).map((x) => x.name);
    return {
      error:
        `the worktree ${o.worktree} is in none of the projects this Mac follows (${follows.join(', ') || 'none'}): ` +
        'name its project with --project <id or name>',
    };
  }
  const p = projectForCli({ arg: o.arg, cwdCommonDir: o.cwdCommonDir, tracked: o.tracked, rows: o.rows });
  if ('error' in p) return p;
  return build(p, p.why, o.tracked);
}

/**
 * The real thing for a CLI: tracked.json from `dataDir`, the current folder's
 * common git dir, and the store's project rows only when `--project` names
 * something this Mac does not follow (`getRows`, which may throw: no rows).
 */
export async function resolveBackupProject(opts: {
  dataDir: string;
  arg?: string | null;
  worktree?: string | null;
  cwd?: string;
  getRows?: () => Promise<NamedProject[]>;
  deps?: WorktreeDeps;
}): Promise<BackupProject | { error: string }> {
  const tracked = readTracked(opts.dataDir);
  let rows: NamedProject[] = [];
  if (opts.arg && opts.getRows && !resolveProjectArg(opts.arg, trackedProjects(tracked))) {
    rows = await opts.getRows().catch(() => []);
  }
  return chooseBackupProject({
    arg: opts.arg,
    worktree: opts.worktree,
    cwdCommonDir: (opts.deps ?? defaultWorktreeDeps).commonDirOf(opts.cwd ?? process.cwd()),
    tracked,
    rows,
    deps: opts.deps,
  });
}

/** A flag's value from `argv` (`--project <v>` or `--project=<v>`), undefined when absent or valueless. */
export function flagValue(argv: readonly string[], flag: string): string | undefined {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === flag) {
      const v = argv[i + 1];
      return v !== undefined && !v.startsWith('--') ? v : undefined;
    }
    if (argv[i].startsWith(`${flag}=`)) return argv[i].slice(flag.length + 1) || undefined;
  }
  return undefined;
}
