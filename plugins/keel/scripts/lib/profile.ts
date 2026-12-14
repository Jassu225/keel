/**
 * A project's profile: what is that project's own, kept out of the workflow
 * plugin. One `profile.json` in a profile plugin (plugins/ks-<name> in this
 * repo), read by the scripts that would otherwise carry one project's commands:
 *
 *   project.remotes   the addresses of the project it is for (host/owner/repo)
 *   worktree          dir, ticket_names, before[], copy[], setup[]
 *   rules             files of the profile plugin added to a session's context
 *   sources           where its work comes from (keel-start, the workflow commands)
 *   knowledge         path of its knowledge base
 *   ticketPrefixes    the keys of its tracker's tickets (`KAR`), so no unit prefix takes one
 *   review.loop       the name of the review-loop skill the agent runs after its PR (`greploop`)
 *   review.rerequest  the PR comment that asks the project's reviewer for a re-review, posted after every push
 *   master.plugins    plugins the project's master session loads for itself (--plugin-dir, never installed)
 *   master.rules      files of the profile plugin appended to the master's system prompt, after the Keel rules
 *
 * A project on the list uses the profile folder a person gave it
 * (`keel-project profile --set <folder>`), else the first profile that names one
 * of its remotes. A project without one still works: only the scripts that run
 * a project's own commands do nothing for it.
 *
 * A profile is NEVER read from the project's own repository: its commands are
 * run by hooks, so a cloned repository could otherwise run anything.
 *
 * Hooks read the same file with jq (lib/project.sh, ksp_profile_file); the two
 * lookups are kept equal by lib/project-sh.spec.ts.
 *
 * Two shapes (docs/project-layers-contract.md, section 1): a project whose
 * entry has a `keelProfile` object uses that (kind `new`, this Mac's overrides
 * on top; its prompt files and commands are references into plugins, lib/plugin-refs.ts);
 * every other project uses the profile.json lookup above (kind `legacy`),
 * unchanged. findProfile answers for both.
 */
import { existsSync, readdirSync, readFileSync, realpathSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

import { PLUGIN_DIR } from './env.js';
import { expandStored, resolveProject, type KeelProfile, type ProjectEntry, type ResolveOptions } from './project.js';

export interface Profile {
  name?: string;
  project?: { remotes?: string[] };
  worktree?: { dir?: string; ticket_names?: boolean; before?: string[]; copy?: string[]; setup?: string[] };
  rules?: string[];
  /** Where the project's work comes from, beside the backlog and the user's words (keel-start, the workflow commands). */
  sources?: unknown[];
  /** The project's knowledge base, for the workflow commands. */
  knowledge?: { path?: string };
  /** The keys of the project's tracker tickets (`["KAR"]`): a unit prefix never takes one (lib/unit-prefix.ts). */
  ticketPrefixes?: string[];
  /** What the agent does with a PR once it is open. The commands read it with `keel-project profile --json` (`.profile.review.loop`). */
  review?: { loop?: string; rerequest?: string };
  /** The project's master session: `plugins`, loaded by claude-keel-master after keel-master (--plugin-dir from their marketplace's copy, never installed); `rules`, files of the profile plugin appended to the master's system prompt after the Keel rules. */
  master?: { plugins?: string[]; rules?: string[] };
  [key: string]: unknown;
}

export interface FoundProfile {
  /**
   * `new`: the entry's own `keelProfile` (docs/project-layers-contract.md), with
   * this Mac's overrides applied; no folder or file. `legacy`: a plugin's
   * profile.json, found as always.
   */
  kind: 'new' | 'legacy';
  profile: Profile;
  /** The profile plugin's folder; legacy only. */
  dir?: string;
  /** Its profile.json; legacy only. */
  file?: string;
}

export interface ProfileOptions {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** The folder of the keel plugin whose neighbours are looked at (default: this copy). */
  pluginDir?: string;
}

/** The profile.json files of the plugins in `dir`, by folder name. */
function profilesIn(dir: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  return names.map((n) => path.join(dir, n, 'profile.json')).filter((f) => existsSync(f));
}

/**
 * Every profile.json this copy of the plugin can see, first match wins: the
 * folders in KEEL_PROFILE_PATH (a profile kept outside this repo, and tests), the
 * plugins beside this one (a clone, a worktree, the marketplace's own copy),
 * then every known marketplace's copy of its repo (for an installed copy,
 * whose neighbours in the plugin cache are other versions of itself; a
 * project's profile plugin may come from a marketplace of its own).
 */
export function profileFiles(opts: ProfileOptions = {}): string[] {
  const env = opts.env ?? process.env;
  const home = opts.home ?? homedir();
  const files: string[] = [];
  for (const d of (env.KEEL_PROFILE_PATH ?? '').split(':')) {
    if (d && existsSync(path.join(d, 'profile.json'))) files.push(path.join(d, 'profile.json'));
  }
  files.push(...profilesIn(path.dirname(opts.pluginDir ?? PLUGIN_DIR)));
  try {
    const known = JSON.parse(
      readFileSync(path.join(env.CLAUDE_CONFIG_DIR ?? path.join(home, '.claude'), 'plugins', 'known_marketplaces.json'), 'utf8'),
    ) as Record<string, { installLocation?: string; source?: { path?: string } } | null>;
    for (const m of Object.values(known ?? {})) {
      const market = m?.installLocation ?? m?.source?.path;
      if (market) files.push(...profilesIn(path.join(market.replace(/\/+$/, ''), 'plugins')));
    }
  } catch {
    // no marketplace on this Mac
  }
  return files;
}

function real(p: string): string | null {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
}

function readProfile(file: string): Profile | null {
  try {
    const data = JSON.parse(readFileSync(file, 'utf8')) as unknown;
    return data && typeof data === 'object' && !Array.isArray(data) ? (data as Profile) : null;
  } catch {
    return null;
  }
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * The profile of the new shape with this Mac's `overrides` on top: `worktree.dir`
 * and `knowledge.path` (a non-empty string each). `plugins.*` overrides go to the
 * settings, not here (effectiveSettings). Never changes `entry`.
 */
export function applyOverrides(profile: KeelProfile, overrides: unknown): KeelProfile {
  const out = structuredClone(profile);
  if (!isObject(overrides)) return out;
  const dir = overrides['worktree.dir'];
  if (typeof dir === 'string' && dir !== '') out.worktree = { ...(isObject(out.worktree) ? out.worktree : {}), dir };
  const kb = overrides['knowledge.path'];
  if (typeof kb === 'string' && kb !== '') out.knowledge = { ...(isObject(out.knowledge) ? out.knowledge : {}), path: kb };
  return out;
}

/** The project's `settings` with this Mac's `plugins.<plugin>.<key…>` overrides on top; {} when it has none. Never changes `entry`. */
export function effectiveSettings(entry: ProjectEntry): Record<string, unknown> {
  const out = isObject(entry.settings) ? structuredClone(entry.settings) : {};
  if (!isObject(entry.overrides)) return out;
  for (const [key, value] of Object.entries(entry.overrides)) {
    const parts = key.split('.');
    if (parts[0] !== 'plugins' || parts.length < 3 || parts.some((p) => p === '' || p === '__proto__')) continue;
    let at: Record<string, unknown> = out;
    for (const part of parts.slice(0, -1)) {
      if (!isObject(at[part])) at[part] = {};
      at = at[part] as Record<string, unknown>;
    }
    at[parts[parts.length - 1]] = value;
  }
  return out;
}

/**
 * The profile of a project on the list, and which shape it is (contract section 1):
 *   - `new`: the entry's `keelProfile`, when it is an object, with the overrides
 *     applied. It is the profile; nothing else is looked at.
 *   - `legacy`: no `keelProfile`; today's lookup of a plugin's profile.json
 *     (legacyProfile).
 */
export function findProfile(project: ProjectEntry, opts: ProfileOptions = {}): FoundProfile | null {
  if (isObject(project.keelProfile)) {
    return { kind: 'new', profile: applyOverrides(project.keelProfile, project.overrides) as Profile };
  }
  return legacyProfile(project, opts);
}

/**
 * The profile.json of a project on the list: the one in the folder given by hand
 * (that one or none; never a folder inside the project), else the first that
 * names one of its remotes.
 */
export function legacyProfile(project: ProjectEntry, opts: ProfileOptions = {}): FoundProfile | null {
  const roots = project.roots.map((r) => real(expandStored(r, opts.home))).filter((r): r is string => r !== null);
  const inside = (dir: string) => roots.some((root) => dir === root || dir.startsWith(root + '/'));
  if (project.profile) {
    const dir = real(expandStored(project.profile, opts.home));
    if (!dir || inside(dir)) return null;
    const file = path.join(dir, 'profile.json');
    const profile = readProfile(file);
    return profile ? { kind: 'legacy', dir, file, profile } : null;
  }
  if (project.remotes.length === 0) return null;
  const have = new Set(project.remotes);
  for (const found of profileFiles(opts)) {
    const dir = real(path.dirname(found));
    if (!dir || inside(dir)) continue;
    const file = path.join(dir, 'profile.json');
    const profile = readProfile(file);
    const remotes = (profile?.project?.remotes ?? []).filter((r): r is string => typeof r === 'string');
    if (profile && remotes.some((r) => have.has(r.toLowerCase()))) return { kind: 'legacy', dir, file, profile };
  }
  return null;
}

/**
 * Why a profile.json cannot be used, or null when it can: a file a person wrote
 * by hand and mistyped must not look the same as "no profile".
 */
export function profileFileProblem(file: string): string | null {
  let text: string;
  try {
    text = readFileSync(file, 'utf8');
  } catch {
    return `${file} cannot be read`;
  }
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch (e) {
    return `${file} is not valid JSON (${e instanceof Error ? e.message : String(e)})`;
  }
  return data && typeof data === 'object' && !Array.isArray(data) ? null : `${file} must hold one JSON object`;
}

/**
 * The profile files that cannot be used, with the reason: the one given to this
 * project by hand, and every one the lookup sees (a broken file cannot say
 * which project it is for, so it is reported for all).
 */
export function brokenProfiles(project: ProjectEntry, opts: ProfileOptions = {}): string[] {
  const files = project.profile
    ? [path.join(expandStored(project.profile, opts.home), 'profile.json')]
    : profileFiles(opts);
  return files.flatMap((f) => profileFileProblem(f) ?? []);
}

/** The profile of the project `cwd` is in; null outside a project on the list, or without a profile. */
export function profileFor(cwd: string, opts: ProfileOptions & ResolveOptions = {}): FoundProfile | null {
  const here = resolveProject(cwd, opts);
  return here ? findProfile(here.project, opts) : null;
}

/** The profile's `ticketPrefixes`, upper case; [] when it names none. */
export function ticketPrefixesOf(profile: Profile | undefined | null): string[] {
  const list = Array.isArray(profile?.ticketPrefixes) ? profile.ticketPrefixes : [];
  return list.filter((k): k is string => typeof k === 'string' && k.trim() !== '').map((k) => k.trim().toUpperCase());
}

/** The profile's `review.loop` (the name of a review-loop skill, e.g. `greploop`); null when it names none. */
export function reviewLoopOf(profile: Profile | undefined | null): string | null {
  const loop = profile?.review?.loop;
  return typeof loop === 'string' && loop.trim() !== '' ? loop.trim() : null;
}

/** The profile's `review.rerequest` (the PR comment asking for a re-review, e.g. a reviewer bot's mention); null when it names none. */
export function reviewRerequestOf(profile: Profile | undefined | null): string | null {
  const text = profile?.review?.rerequest;
  return typeof text === 'string' && text.trim() !== '' ? text.trim() : null;
}
