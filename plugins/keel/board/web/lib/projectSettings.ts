// web/lib/projectSettings.ts — each project's own settings (schema 5).
//
// meta/settings.projectSettings[<projectId>] holds a project's gcsArchive,
// reminders, transcriptBackup and briefing (`enabled`, `schedule` and `sources` only), with
// `updatedAt`, the time that project's settings were last saved. The top-level
// blocks stay as they were: the fallback for a project without an entry, and the
// home of Briefing's `names` and `halfTime`, one set for the whole board.
// board-settings.json mirrors the map (lib/sharedsettings.ts), so the synchronous
// readers read a project's block from the file with projectBlock().
//
// `agent` (a plain string: the project's default agent, an id of web/lib/agents.ts) sits beside
// the blocks in the entry. It is not a block: a save of any block keeps it, a save of it keeps
// the blocks, and a new project's seed has none.
//
// The worktree removal command is this device's own, per project:
// board-settings.json `removeCommands[<projectId>]`, else the old single
// `removeCommand`. It runs through a shell, so it never comes from the store.
//
// A copy of src/lib/projectsettings.ts (the board does not import the daemon
// code); keep the two the same.

type Json = Record<string, unknown>;

export const PROJECT_BLOCKS = ['gcsArchive', 'reminders', 'transcriptBackup', 'briefing'] as const;
export type ProjectBlock = (typeof PROJECT_BLOCKS)[number];
/** Briefing keys kept per project; the rest of the block (names, halfTime) is global. */
export const PROJECT_BRIEFING_KEYS = ['enabled', 'schedule', 'sources'] as const;

function isObject(v: unknown): v is Json {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}

/** The project's entry in a settings object's `projectSettings`, if any. */
export function projectEntry(s: Json, projectId: string | null | undefined): Json | undefined {
  if (!projectId) return undefined;
  const all = s.projectSettings;
  if (!isObject(all)) return undefined;
  const e = all[projectId];
  return isObject(e) ? e : undefined;
}

/**
 * One block for a project, from board-settings.json or meta/settings: the
 * project's own, else the top-level one. For `briefing`, the project's
 * `enabled`, `schedule` and `sources` over the top-level block (which keeps names and
 * halfTime). No project id: the top-level block, as before projects had settings.
 */
export function projectBlock(s: Json, projectId: string | null | undefined, key: ProjectBlock): Json | undefined {
  const top = isObject(s[key]) ? (s[key] as Json) : undefined;
  const own = projectEntry(s, projectId)?.[key];
  if (!isObject(own)) return top;
  if (key !== 'briefing') return own;
  const out: Json = { ...(top ?? {}) };
  for (const k of PROJECT_BRIEFING_KEYS) if (k in own) out[k] = own[k];
  return out;
}

/** The project's shared default agent (`agent` in its entry), or undefined when none is set. */
export function projectAgent(s: Json, projectId: string | null | undefined): string | undefined {
  const a = projectEntry(s, projectId)?.agent;
  return typeof a === 'string' && a ? a : undefined;
}

/** This device's worktree removal command for a project ('' = the default keel worktree remove). */
export function removeCommandFor(file: Json, projectId: string | null | undefined): string {
  const per = isObject(file.removeCommands) && projectId ? file.removeCommands[projectId] : undefined;
  if (typeof per === 'string') return per.trim();
  return typeof file.removeCommand === 'string' ? file.removeCommand.trim() : '';
}

/** A new project's entry: a copy of the top-level blocks (today's values), never stamped, so any save wins. No `agent`: none is chosen for it. */
export function seedEntry(s: Json): Json {
  const e: Json = {};
  for (const k of PROJECT_BLOCKS) {
    const v = s[k];
    if (!isObject(v)) continue;
    if (k === 'briefing') {
      const b: Json = {};
      for (const bk of PROJECT_BRIEFING_KEYS) if (bk in v) b[bk] = v[bk];
      e[k] = b;
    } else e[k] = { ...v };
  }
  return e;
}

/** The store patch that gives each project without an entry its seed, or null when every one has one. */
export function seedPatch(s: Json, projectIds: Iterable<string>): { projectSettings: Record<string, Json> } | null {
  const have = isObject(s.projectSettings) ? s.projectSettings : {};
  const add: Record<string, Json> = {};
  for (const id of projectIds) if (id && !isObject(have[id]) && !add[id]) add[id] = seedEntry(s);
  return Object.keys(add).length ? { projectSettings: add } : null;
}
