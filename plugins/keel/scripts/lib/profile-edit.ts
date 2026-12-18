/**
 * What `keel project profile import|set|unset`, `override` and `sync-write` do to
 * a project's entry (docs/project-layers-contract.md, sections 1, 2 and 4), kept
 * apart from the command line so the specs can run them directly.
 *
 *   convertLegacyProfile   a plugin's profile.json → the new shape (`keelProfile`)
 *   setAt / unsetAt        edit a profile by a dotted path (unsetAt prunes objects it leaves empty)
 *   parseReplace           the whole profile `profile replace` reads on stdin
 *   checkOverrideKey       the keys of `overrides`
 *   parseSyncWrite         the JSON keel-board's daemon hands `keel project sync-write`
 */
import { existsSync, readFileSync } from 'fs';
import * as path from 'path';

import { checkProfile } from './profile-check.js';
import { parseRef, pluginsAnswering, pluginsOn, pluginFolder, readPluginManifest, type RefOptions } from './plugin-refs.js';
import type { KeelProfile } from './project.js';

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The name a profile plugin is switched on under: `name` in its .claude-plugin/plugin.json, else its folder's name. */
export function profilePluginName(dir: string): string {
  try {
    const name = (JSON.parse(readFileSync(path.join(dir, '.claude-plugin', 'plugin.json'), 'utf8')) as { name?: unknown }).name;
    if (typeof name === 'string' && name) return name;
  } catch {
    // no plugin.json
  }
  return path.basename(dir);
}

export interface Converted {
  /** The plugin the references point into. */
  plugin: string;
  /** The profile in the new shape: complete even when `problems` is not empty. */
  profile: KeelProfile;
  /** Why it cannot be used yet, one line each naming the field; empty means it can be written. */
  problems: string[];
}

const BARE_COMMAND = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const SOURCE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/** `rules/x.md` of the profile plugin `plugin` as a reference; an entry already of the form `<plugin>:<path>` stays. */
function prefixed(plugin: string, entry: unknown): unknown {
  if (typeof entry !== 'string') return entry;
  return parseRef(entry) ? entry : `${plugin}:${entry}`;
}

/** `<plugin>:<name>` of the declared command a legacy bare `start` names (the command's name, or the file it runs), in a plugin switched on in the project. */
function commandFor(start: string, root: string, opts: RefOptions): string | null {
  for (const plugin of pluginsOn(root, opts)) {
    const folder = pluginFolder(plugin, root, opts);
    const commands = folder ? readPluginManifest(folder)?.commands : null;
    if (!isObject(commands)) continue;
    for (const [name, rel] of Object.entries(commands)) {
      if (name === start || (typeof rel === 'string' && path.basename(rel) === start)) return `${plugin}:${name}`;
    }
  }
  return null;
}

/**
 * The legacy profile.json (read from the profile plugin's folder `dir`) as a
 * profile of the new shape, for the project whose main checkout is `root`:
 *   - `name`, `project` and `neon` are dropped, and `worktree.before`/`setup` (a
 *     plugin's events.worktree-setup does that now);
 *   - `rules` and `master.rules` entries become `<plugin>:<path>`;
 *   - each source with a `use` text gets its file `rules/sources/<name>.md` of the
 *     plugin added to `rules`, and loses the text; a bare `start` command becomes
 *     the `<plugin>:<command>` of a declared command.
 * Refused (problems) unless the result passes checkProfile with its references
 * resolved, a plugin switched on in the project answers worktree-setup when the
 * legacy profile had setup commands, and every `use` found its file.
 */
export function convertLegacyProfile(legacy: unknown, dir: string, root: string, opts: RefOptions = {}): Converted {
  const plugin = profilePluginName(dir);
  const problems: string[] = [];
  if (!isObject(legacy)) return { plugin, profile: {}, problems: ['profile.json: must hold one JSON object'] };
  const out: Record<string, unknown> = structuredClone(legacy);
  delete out.name;
  delete out.project;
  delete out.neon;

  let hadSetup = false;
  if (isObject(out.worktree)) {
    for (const k of ['before', 'setup'] as const) {
      const v = out.worktree[k];
      if (Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null && v !== '') hadSetup = true;
      delete out.worktree[k];
    }
  }

  const rules: unknown[] = Array.isArray(out.rules) ? out.rules.map((r) => prefixed(plugin, r)) : [];

  if (Array.isArray(out.sources)) {
    out.sources = out.sources.map((s: unknown, i: number) => {
      const at = `sources[${i}]`;
      if (typeof s === 'string') return { name: s };
      if (!isObject(s)) return s;
      const src: Record<string, unknown> = { ...s };
      const hasUse = src.use !== undefined && src.use !== null && src.use !== '';
      delete src.use;
      if (hasUse) {
        const name = src.name;
        if (typeof name !== 'string' || !SOURCE_NAME.test(name)) {
          problems.push(`${at}: has a \`use\` text but no name its file can be named after`);
        } else {
          const rel = `rules/sources/${name}.md`;
          if (!existsSync(path.join(dir, rel))) problems.push(`${at}: has a \`use\` text, but ${plugin}:${rel} does not exist; write the text there first`);
          else if (!rules.includes(`${plugin}:${rel}`)) rules.push(`${plugin}:${rel}`);
        }
      }
      if (typeof src.start === 'string' && !parseRef(src.start)) {
        const bare = src.start.trim();
        if (!BARE_COMMAND.test(bare)) problems.push(`${at}.start: "${src.start}" is more than a bare command; a start is a command a plugin declares (<plugin>:<name>)`);
        else {
          const ref = commandFor(bare, root, opts);
          if (ref) src.start = ref;
          else problems.push(`${at}.start: no plugin switched on in this project declares a command "${bare}" in its keel-plugin.json`);
        }
      }
      return src;
    });
  }

  if (rules.length > 0 || Array.isArray(out.rules)) out.rules = rules; // a `rules` that is not a list stays, and is reported
  if (isObject(out.master) && Array.isArray(out.master.rules)) out.master.rules = out.master.rules.map((r) => prefixed(plugin, r));

  if (hadSetup && pluginsAnswering('worktree-setup', root, opts).length === 0) {
    problems.push(
      "worktree.before/setup: the legacy profile has setup commands, but no plugin switched on in this project declares events.worktree-setup in its keel-plugin.json, so nothing would do them",
    );
  }
  for (const p of checkProfile(out, { root, resolveRefs: true }, opts)) if (!problems.includes(p)) problems.push(p);
  return { plugin, profile: out as KeelProfile, problems };
}

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);

/** `a.b.0.c` as its parts; throws on an empty part or one that would reach the prototype. */
export function splitPath(dotted: string): string[] {
  const parts = dotted.split('.');
  if (parts.some((p) => p === '' || UNSAFE.has(p))) throw new Error(`"${dotted}" is not a path of the profile (dot-separated, e.g. worktree.dir)`);
  return parts;
}

const isIndex = (s: string) => /^(0|[1-9][0-9]*)$/.test(s);

/** A profile edited: `value` at the dotted `dotted` (objects made on the way; a number steps into a list). Returns a copy. */
export function setAt<T extends object>(profile: T, dotted: string, value: unknown): T {
  const out = structuredClone(profile) as Record<string, unknown>;
  const parts = splitPath(dotted);
  let at: Record<string, unknown> | unknown[] = out;
  parts.forEach((part, i) => {
    const last = i === parts.length - 1;
    if (Array.isArray(at)) {
      if (!isIndex(part)) throw new Error(`${parts.slice(0, i).join('.')} is a list: step into it with a number, not "${part}"`);
      const idx = Number(part);
      if (idx > at.length) throw new Error(`${dotted}: the list has ${at.length} item(s); ${part} is past its end`);
      if (last) at[idx] = value;
      else {
        if (at[idx] === undefined) at[idx] = {};
        at = at[idx] as Record<string, unknown> | unknown[];
      }
    } else if (last) at[part] = value;
    else {
      if (at[part] === undefined) at[part] = {};
      if (typeof at[part] !== 'object' || at[part] === null) throw new Error(`${parts.slice(0, i + 1).join('.')} is not an object or a list, so ${dotted} cannot go inside it`);
      at = at[part] as Record<string, unknown> | unknown[];
    }
  });
  return out as T;
}

/**
 * A profile with the value at `dotted` removed (a list item is taken out of its list). `removed` says whether there was one.
 * An object the removal leaves empty is removed too, up the path (unsetting `review.loop` when it was the only key of
 * `review` removes `review`); the profile itself, and a list (even an empty one), is never pruned.
 */
export function unsetAt<T extends object>(profile: T, dotted: string): { profile: T; removed: boolean } {
  const out = structuredClone(profile) as Record<string, unknown>;
  const parts = splitPath(dotted);
  // The containers on the way down: trail[i] is what parts[i] is read from.
  const trail: unknown[] = [out];
  let at: unknown = out;
  for (const part of parts.slice(0, -1)) {
    at = Array.isArray(at) ? (isIndex(part) ? at[Number(part)] : undefined) : isObject(at) ? at[part] : undefined;
    if (at === undefined || at === null || typeof at !== 'object') return { profile: out as T, removed: false };
    trail.push(at);
  }
  const key = parts[parts.length - 1];
  if (Array.isArray(at)) {
    if (!isIndex(key) || Number(key) >= at.length) return { profile: out as T, removed: false };
    at.splice(Number(key), 1);
    return { profile: out as T, removed: true };
  }
  const o = at as Record<string, unknown>;
  if (!Object.hasOwn(o, key)) return { profile: out as T, removed: false };
  delete o[key];
  for (let i = trail.length - 1; i > 0; i--) {
    const child = trail[i];
    const parent = trail[i - 1];
    if (!isObject(child) || Object.keys(child).length > 0 || !isObject(parent)) break;
    delete parent[parts[i - 1]];
  }
  return { profile: out as T, removed: true };
}

/** The text of a `profile set` value: JSON when it is JSON (`true`, `["a"]`, `"x"`), else the text itself as a string. */
export function parseValue(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

/** Why `key` is not a key of `overrides`, or null: `worktree.dir`, `knowledge.path`, `agent` or `plugins.<plugin>.<key…>`. */
export function checkOverrideKey(key: string): string | null {
  if (key === 'worktree.dir' || key === 'knowledge.path' || key === 'agent') return null;
  const parts = key.split('.');
  if (parts[0] === 'plugins' && parts.length >= 3 && parts.every((p) => p !== '' && !UNSAFE.has(p))) return null;
  return `"${key}" is not a key of this Mac's overrides: worktree.dir, knowledge.path, agent or plugins.<plugin>.<key…>`;
}

/**
 * The whole profile `keel project profile replace` reads on stdin: one JSON object (an empty one is a profile with
 * nothing in it). Its fields are not looked at here; the command runs the checks on it.
 */
export function parseReplace(text: string): KeelProfile {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('profile replace: standard input is not JSON');
  }
  if (!isObject(data)) throw new Error('profile replace: expected one JSON object (the whole profile) on standard input');
  return data as KeelProfile;
}

export interface SyncWrite {
  id: string;
  fields: {
    keelProfile?: KeelProfile;
    keelProfileUpdatedAt?: string;
    keelProfileUpdatedBy?: string;
    settings?: Record<string, unknown>;
  };
  /**
   * Given `expectKeelProfile`: the keelProfile the caller compared before it wrote (`value`: an object, or null for
   * "the entry had none"). The write is refused as stale when the entry's keelProfile is not deep-equal to it.
   */
  expect?: { keelProfile: KeelProfile | null };
}

/**
 * The JSON keel-board's daemon gives `keel project sync-write`: `{id, keelProfile?,
 * keelProfileUpdatedAt?, keelProfileUpdatedBy?, settings?, expectKeelProfile?}`. The
 * profile and the settings must be objects, the other two strings; fields it does
 * not name are not touched. `expectKeelProfile` (an object, or JSON null for
 * "absent") is what the caller compared: with it the write happens only while the
 * entry's keelProfile is still that. The profile is not checked against the plugins
 * on this Mac: it arrives from the store and is written as it is.
 */
export function parseSyncWrite(text: string): SyncWrite {
  let data: unknown;
  try {
    data = JSON.parse(text);
  } catch {
    throw new Error('sync-write: standard input is not JSON');
  }
  if (!isObject(data)) throw new Error('sync-write: expected one JSON object {id, keelProfile?, keelProfileUpdatedAt?, keelProfileUpdatedBy?, settings?}');
  if (typeof data.id !== 'string' || data.id === '') throw new Error('sync-write: "id" must be the project id');
  const fields: SyncWrite['fields'] = {};
  for (const k of ['keelProfile', 'settings'] as const) {
    if (data[k] === undefined) continue;
    if (!isObject(data[k])) throw new Error(`sync-write: "${k}" must be a JSON object`);
    (fields as Record<string, unknown>)[k] = data[k];
  }
  for (const k of ['keelProfileUpdatedAt', 'keelProfileUpdatedBy'] as const) {
    if (data[k] === undefined) continue;
    if (typeof data[k] !== 'string') throw new Error(`sync-write: "${k}" must be a string`);
    fields[k] = data[k] as string;
  }
  if (!('expectKeelProfile' in data) || data.expectKeelProfile === undefined) return { id: data.id, fields };
  if (data.expectKeelProfile !== null && !isObject(data.expectKeelProfile)) throw new Error('sync-write: "expectKeelProfile" must be a JSON object, or null for "absent"');
  return { id: data.id, fields, expect: { keelProfile: data.expectKeelProfile as KeelProfile | null } };
}
