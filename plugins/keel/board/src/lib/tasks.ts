// lib/tasks.ts — a card's task list: what its session planned for the implementation, and how far it is.
//
// Two places hold one, in the same shape, a <id>.json per task ({ id, subject, status, blockedBy, owner? }):
//   keel-tasks   <the unit's workflow folder>/tasks/, Codex's, where the project has the plugin
//   Claude Code  its own list: ~/.claude/tasks/<list id>/, the id from the worktree's .claude/settings.local.json
//                (create-worktree writes it), else the branch with / as -, as keel-claude does
// Only read here. The card gets what the board shows, never a description.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import type { CardTask, WorkUnitDoc } from './db/types.js';

const MAX_TASKS = 200;
const MAX_TITLE = 200;
const STATUSES = new Set(['pending', 'in_progress', 'completed']);

const text = (p: string): string | null => {
  try {
    return readFileSync(p, 'utf8');
  } catch {
    return null;
  }
};

/** The checked-out branch of a worktree, from its HEAD file (no git process: this runs on every tick). */
function branchOf(worktree: string): string | null {
  const own = text(join(worktree, '.git'))?.match(/^gitdir: (.+)$/m)?.[1];
  return text(join(own ?? join(worktree, '.git'), 'HEAD'))?.match(/^ref: refs\/heads\/(.+)$/m)?.[1] ?? null;
}

/** The folders that may hold the list of the card with this state.yaml and worktree. */
export function taskDirs(u: Pick<WorkUnitDoc, 'stateYamlPath' | 'worktreeDir'>, home: string = homedir()): string[] {
  const dirs = [join(dirname(u.stateYamlPath), 'tasks')];
  if (!u.worktreeDir) return dirs;
  let id: unknown = null;
  try {
    id = JSON.parse(text(join(u.worktreeDir, '.claude', 'settings.local.json')) ?? 'null')?.env?.CLAUDE_CODE_TASK_LIST_ID;
  } catch {
    // Not JSON: as without one.
  }
  if (typeof id !== 'string' || !id) id = branchOf(u.worktreeDir)?.replaceAll('/', '-');
  // One folder name, never a path.
  if (typeof id === 'string' && /^[\w.-]+$/.test(id) && !/^\.+$/.test(id)) dirs.push(join(home, '.claude', 'tasks', id));
  return dirs;
}

/** What is in a folder now: names, sizes and times, and the newest time. Null without a task. */
function stamp(dir: string): { sig: string; newest: number; files: string[] } | null {
  let names: string[];
  try {
    names = readdirSync(dir).filter((n) => /^\d+\.json$/.test(n));
  } catch {
    return null;
  }
  const files = names.sort((a, b) => parseInt(a) - parseInt(b));
  let newest = 0;
  const parts: string[] = [];
  for (const f of files) {
    try {
      const s = statSync(join(dir, f));
      newest = Math.max(newest, s.mtimeMs);
      parts.push(`${f}:${s.mtimeMs}:${s.size}`);
    } catch {
      // Gone since the listing.
    }
  }
  return parts.length ? { sig: `${dir}\n${parts.join('\n')}`, newest, files } : null;
}

function readTasks(dir: string, files: string[]): CardTask[] | null {
  const all: Array<{ id: string; subject: string; status: string; blockedBy: unknown; owner: unknown }> = [];
  for (const f of files) {
    try {
      const t = JSON.parse(readFileSync(join(dir, f), 'utf8'));
      if (typeof t?.id === 'string' && typeof t.subject === 'string' && STATUSES.has(t.status)) all.push(t);
    } catch {
      return null; // in the middle of a write: the next tick reads it
    }
  }
  const open = new Set(all.filter((t) => t.status !== 'completed').map((t) => t.id));
  return all.slice(0, MAX_TASKS).map((t) => {
    const waitsFor = t.status === 'completed' || !Array.isArray(t.blockedBy) ? [] : t.blockedBy.filter((b): b is string => open.has(b));
    return {
      id: t.id,
      subject: t.subject.slice(0, MAX_TITLE),
      status: t.status as CardTask['status'],
      ...(waitsFor.length ? { waitsFor } : {}),
      ...(typeof t.owner === 'string' && t.owner ? { owner: t.owner.slice(0, 80) } : {}),
    };
  });
}

/** The cards' lists by state.yaml path, read again only where a file changed. */
export class TaskLists {
  private readonly known = new Map<string, { sig: string; tasks: CardTask[] }>();
  constructor(private readonly home: string = homedir()) {}

  get(stateYamlPath: string): CardTask[] | null {
    return this.known.get(stateYamlPath)?.tasks ?? null;
  }

  /** Looks at every card's folders; true when a list changed. With a list in both, the one written last counts. */
  scan(cards: Iterable<Pick<WorkUnitDoc, 'stateYamlPath' | 'worktreeDir'>>): boolean {
    let changed = false;
    const seen = new Set<string>();
    for (const u of cards) {
      seen.add(u.stateYamlPath);
      let best: { dir: string; sig: string; newest: number; files: string[] } | null = null;
      for (const dir of taskDirs(u, this.home)) {
        const s = stamp(dir);
        if (s && (!best || s.newest > best.newest)) best = { dir, ...s };
      }
      const was = this.known.get(u.stateYamlPath);
      if (!best) {
        if (was) changed = this.known.delete(u.stateYamlPath) || changed;
        continue;
      }
      if (was?.sig === best.sig) continue;
      const tasks = readTasks(best.dir, best.files);
      if (!tasks) continue;
      this.known.set(u.stateYamlPath, { sig: best.sig, tasks });
      changed = true;
    }
    for (const k of this.known.keys()) if (!seen.has(k)) changed = this.known.delete(k) || changed;
    return changed;
  }
}
