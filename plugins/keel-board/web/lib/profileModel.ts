// lib/profileModel.ts — the pure part of Settings → "Profile and this Mac"
// (docs/project-layers.md, docs/project-layers-contract.md). No fs, no process: the
// browser, the routes (lib/profileServer.ts) and the tests all use it.
//
// What the page shows is three layers of one project's setup:
//   profile  keelProfile (shared, newest wins)       edited with `keel project profile set|unset`
//   store    the shared settings (projectSettings)    edited where they already are on the page
//   device   this Mac's overrides and folders         edited with `keel project override set|unset`
// Everything here is about telling them apart and building the edits; the commands
// themselves are run by the server (the board never writes projects.json).

import { AGENTS } from './agents';

export type Json = Record<string, unknown>;
export type Layer = 'profile' | 'store' | 'device';

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

// ── paths and keys ──────────────────────────────────────────────────────────

const UNSAFE = new Set(['__proto__', 'constructor', 'prototype']);
const SEGMENT_RE = /^[A-Za-z0-9_-]+$/;

/** A dotted profile path as `keel project profile set|unset` takes it (worktree.dir, sources.0.start). */
export function isProfilePath(path: unknown): path is string {
  if (typeof path !== 'string' || !path || path.length > 200) return false;
  return path.split('.').every((p) => SEGMENT_RE.test(p) && !UNSAFE.has(p));
}

/** Twin of keel's checkOverrideKey (scripts/lib/profile-edit.ts): worktree.dir, knowledge.path, agent, or plugins.<plugin>.<key…>. */
export function isOverrideKey(key: unknown): key is string {
  if (typeof key !== 'string' || !key || key.length > 200) return false;
  if (key === 'worktree.dir' || key === 'knowledge.path' || key === 'agent') return true;
  const parts = key.split('.');
  return parts[0] === 'plugins' && parts.length >= 3 && parts.every((p) => p !== '' && !UNSAFE.has(p) && !/[\s\0]/.test(p));
}

/** `<plugin>:<path>` as a prompt reference (twin of keel's parseRef). */
export function parseRef(ref: unknown): { plugin: string; rest: string } | null {
  if (typeof ref !== 'string') return null;
  const m = /^([A-Za-z0-9][A-Za-z0-9._-]*):(.+)$/.exec(ref);
  return m ? { plugin: m[1], rest: m[2] } : null;
}

/** A path inside a plugin that a prompt reference may name: relative, no `..`, ends in `.md`. */
export function isPromptPath(rest: string): boolean {
  return rest !== '' && !rest.startsWith('/') && !rest.includes('\\') && !rest.split('/').includes('..') && rest.endsWith('.md');
}

/** The value at a dotted path of a profile, or undefined. */
export function valueAt(obj: unknown, dotted: string): unknown {
  let cur: unknown = obj;
  for (const k of dotted.split('.')) {
    if (Array.isArray(cur)) cur = cur[Number(k)];
    else if (isObject(cur)) cur = cur[k];
    else return undefined;
  }
  return cur;
}

// ── which layer a value comes from ──────────────────────────────────────────

export interface Shown {
  /** What is in force on this Mac. */
  value: unknown;
  /** The layer that value is from. */
  from: 'profile' | 'device' | 'none';
  /** The profile's own value when a device override replaces it. */
  overridden?: unknown;
}

/** A field that an override can replace (`worktree.dir`, `knowledge.path`): the override wins over the profile. */
export function shownValue(profile: unknown, overrides: Record<string, string>, path: string): Shown {
  const own = valueAt(profile, path);
  if (path in overrides) return { value: overrides[path], from: 'device', ...(own !== undefined ? { overridden: own } : {}) };
  return own === undefined ? { value: undefined, from: 'none' } : { value: own, from: 'profile' };
}

/** The leaves of a settings `plugins` block as `plugins.<plugin>.<key…>` rows: objects are walked, arrays and scalars are values. */
export function flattenPlugins(plugins: unknown): { key: string; value: unknown }[] {
  const out: { key: string; value: unknown }[] = [];
  const walk = (prefix: string, v: unknown): void => {
    if (isObject(v) && Object.keys(v).length > 0) {
      for (const [k, x] of Object.entries(v)) walk(`${prefix}.${k}`, x);
    } else out.push({ key: prefix, value: v });
  };
  if (isObject(plugins)) for (const [k, v] of Object.entries(plugins)) walk(`plugins.${k}`, v);
  return out.sort((a, b) => a.key.localeCompare(b.key));
}

export interface PluginSettingRow {
  key: string;
  /** The store's value (undefined when only this Mac has the key). */
  store: unknown;
  /** This Mac's override, when it has one. */
  override?: string;
}

/** The store's `plugins.*` values with this Mac's overrides laid over them, plus overrides of keys the store doesn't have. */
export function pluginSettingRows(plugins: unknown, overrides: Record<string, string>): PluginSettingRow[] {
  const rows = new Map<string, PluginSettingRow>();
  for (const { key, value } of flattenPlugins(plugins)) rows.set(key, { key, store: value, ...(key in overrides ? { override: overrides[key] } : {}) });
  for (const [key, value] of Object.entries(overrides)) if (key.startsWith('plugins.') && !rows.has(key)) rows.set(key, { key, store: undefined, override: value });
  return [...rows.values()].sort((a, b) => a.key.localeCompare(b.key));
}

/** A value as one line of text for a row ("not set" for nothing). */
export function showScalar(v: unknown): string {
  if (v === undefined || v === null || v === '') return 'not set';
  if (typeof v === 'string') return v;
  return JSON.stringify(v);
}

// ── answers of keel project ─────────────────────────────────────────────────

export interface Failure {
  /** refused: an edit that fails the profile's checks (exit 1); error: anything else (exit 2, a start failure). */
  kind: 'refused' | 'error';
  message: string;
  /** One line per problem of a refused edit. */
  problems: string[];
}

/** What a failed `keel project` run says: its first line (without the `keel project: ` prefix) and the `  - problem` lines under it. */
export function parseFailure(code: number | null, stderr: string): Failure {
  const lines = stderr.split('\n').map((l) => l.replace(/\s+$/, ''));
  const problems = lines.flatMap((l) => {
    const m = /^\s+- (.+)$/.exec(l);
    return m ? [m[1]] : [];
  });
  const head = lines.find((l) => l.trim() && !/^\s+- /.test(l)) ?? '';
  const message = head.replace(/^keel[- ]project:\s*/, '').trim() || (code === null ? 'keel project did not finish' : `keel project failed (exit ${code})`);
  // Exit 1 with problems listed is a refused edit; exit 1 without any (no such project, not a project) is an error.
  return { kind: code === 1 && problems.length > 0 ? 'refused' : 'error', message, problems };
}

// ── edits ───────────────────────────────────────────────────────────────────

export type EditRequest =
  | { action: 'set'; path: string; value: unknown }
  | { action: 'unset'; path: string }
  | { action: 'override-set'; key: string; value: string }
  | { action: 'override-unset'; key: string };

/** A request body as an edit, or why not. The value of `set` is any JSON; an override's is a non-empty text. */
export function parseEdit(body: unknown): EditRequest | { error: string } {
  if (!isObject(body)) return { error: 'invalid request body' };
  switch (body.action) {
    case 'set':
      if (!isProfilePath(body.path)) return { error: 'path is not a path of the profile (dot-separated, e.g. worktree.dir)' };
      if (body.value === undefined) return { error: 'value is required' };
      return { action: 'set', path: body.path, value: body.value };
    case 'unset':
      if (!isProfilePath(body.path)) return { error: 'path is not a path of the profile (dot-separated, e.g. worktree.dir)' };
      return { action: 'unset', path: body.path };
    case 'override-set':
      if (!isOverrideKey(body.key)) return { error: 'key must be worktree.dir, knowledge.path, agent or plugins.<plugin>.<key…>' };
      if (typeof body.value !== 'string' || !body.value.trim() || body.value.length > 1000 || body.value.includes('\0')) {
        return { error: 'an override needs a value (to remove one, use override-unset)' };
      }
      if (body.key === 'agent' && !AGENTS.some((a) => a.id === body.value)) return { error: `the agent must be one of: ${AGENTS.map((a) => a.id).join(', ')}` };
      return { action: 'override-set', key: body.key, value: body.value };
    case 'override-unset':
      if (!isOverrideKey(body.key)) return { error: 'key must be worktree.dir, knowledge.path, agent or plugins.<plugin>.<key…>' };
      return { action: 'override-unset', key: body.key };
    default:
      return { error: 'action must be set, unset, override-set or override-unset' };
  }
}

/**
 * The argv of `keel project` for an edit (after the command name). The project goes in with
 * `--project`, then `--` so a value that starts with a dash is a value, not an option. A profile
 * value is sent as JSON, always (a string "123" stays a string: `profile set` would read a bare 123 as a number).
 */
export function editArgs(projectId: string, req: EditRequest): string[] {
  switch (req.action) {
    case 'set':
      return ['profile', 'set', '--project', projectId, '--', req.path, JSON.stringify(req.value)];
    case 'unset':
      return ['profile', 'unset', '--project', projectId, '--', req.path];
    case 'override-set':
      return ['override', 'set', '--project', projectId, '--', req.key, req.value];
    case 'override-unset':
      return ['override', 'unset', '--project', projectId, '--', req.key];
  }
}

// ── restore ─────────────────────────────────────────────────────────────────

export type RestoreStep = { op: 'unset'; path: string } | { op: 'set'; path: string; value: unknown };

/** Structural equality of two JSON values (key order does not matter). */
export function sameJson(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((x, i) => sameJson(x, b[i]));
  }
  if (isObject(a) && isObject(b)) {
    const ka = Object.keys(a);
    return ka.length === Object.keys(b).length && ka.every((k) => k in b && sameJson(a[k], b[k]));
  }
  return false;
}

/**
 * The edits that turn `current` into `target`, one per top-level key. `keel project profile set` takes a
 * dotted path (it has no root), so a restore is: unset the keys the version lacks, then set the keys that
 * differ. Keys that already match are left alone. The checks run on every step against the whole profile
 * at that moment, which is why the unsets come first (a step never meets a key that is about to go).
 */
export function restorePlan(current: unknown, target: unknown): RestoreStep[] {
  const cur = isObject(current) ? current : {};
  const tgt = isObject(target) ? target : {};
  const steps: RestoreStep[] = [];
  for (const k of Object.keys(cur)) if (!(k in tgt)) steps.push({ op: 'unset', path: k });
  for (const [k, v] of Object.entries(tgt)) if (!(k in cur) || !sameJson(cur[k], v)) steps.push({ op: 'set', path: k, value: v });
  return steps;
}

/** The top-level keys a restore would change, for the confirm text. */
export function restoreChanges(current: unknown, target: unknown): string[] {
  return restorePlan(current, target).map((s) => s.path);
}

// ── versions ────────────────────────────────────────────────────────────────

/** One saved version of a project's profile as the page shows it (store `profileVersions`). */
export interface ProfileVersion {
  uid: string;
  updatedAt: string;
  updatedBy: string;
  replaced: boolean;
  profile: Json;
}

/** The newest `limit` versions, newest first; rows that are not a version (no profile object) are left out. */
export function newestVersions(rows: unknown[], limit = 10): ProfileVersion[] {
  const out: ProfileVersion[] = [];
  for (const r of rows) {
    if (!isObject(r) || !isObject(r.profile) || typeof r.uid !== 'string') continue;
    out.push({
      uid: r.uid,
      updatedAt: typeof r.updatedAt === 'string' ? r.updatedAt : '',
      updatedBy: typeof r.updatedBy === 'string' ? r.updatedBy : '',
      replaced: r.replaced === true,
      profile: r.profile,
    });
  }
  return out.sort((a, b) => Date.parse(b.updatedAt || '0') - Date.parse(a.updatedAt || '0') || b.uid.localeCompare(a.uid)).slice(0, limit);
}

// ── the profile's source rows ───────────────────────────────────────────────

export interface SourceForm {
  name: string;
  can: string;
  recognises: string;
  start: string;
}

/** A source entry of the profile as the editor's text fields (`can` as a comma list). */
export function sourceToForm(s: unknown): SourceForm {
  const o = isObject(s) ? s : {};
  return {
    name: typeof o.name === 'string' ? o.name : '',
    can: Array.isArray(o.can) ? o.can.filter((x) => typeof x === 'string').join(', ') : '',
    recognises: typeof o.recognises === 'string' ? o.recognises : '',
    start: typeof o.start === 'string' ? o.start : '',
  };
}

/** The editor's fields back as a source entry; empty optional fields are left out. */
export function formToSource(f: SourceForm): Json {
  const can = f.can.split(/[,\s]+/).map((x) => x.trim()).filter(Boolean);
  return {
    name: f.name.trim(),
    ...(can.length ? { can } : {}),
    ...(f.recognises.trim() ? { recognises: f.recognises.trim() } : {}),
    ...(f.start.trim() ? { start: f.start.trim() } : {}),
  };
}

/** A textarea's lines as a list: trimmed, empty lines and repeats dropped. */
export function linesToList(text: string): string[] {
  return [...new Set(text.split('\n').map((l) => l.trim()).filter(Boolean))];
}
