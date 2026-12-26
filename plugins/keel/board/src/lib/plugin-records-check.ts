// lib/plugin-records-check.ts — may a plugin use `keel board data` for a collection in a project?
// Two things must hold: the plugin is switched on in the project, and its installed keel-plugin.json
// names the collection in `data.collections` (docs/keel-plugins.md "Data: `data`"). Found the way the
// daemon's jobs find a plugin (lib/plugin-jobs.ts), so both read the same copy.
import { join } from 'node:path';
import { realFs, type RootFs } from './ksroot.js';
import { enabledPluginKeys, findPluginFolder, type Locations } from './plugin-jobs.js';
import { RECORD_NAME_RE } from './plugin-records.js';

const asRecord = (v: unknown): Record<string, unknown> | null => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);

function readJson(fs: RootFs, path: string): unknown {
  try {
    const text = fs.read(path);
    return text === null ? null : JSON.parse(text);
  } catch {
    return null;
  }
}

/** Why `plugin` may not keep `collection` records in the project at `root`, or null when it may. */
export function collectionProblem(plugin: string, collection: string, root: string, loc: Locations, fs: RootFs = realFs): string | null {
  const key = enabledPluginKeys(root, loc, fs).find((k) => k.slice(0, k.indexOf('@')) === plugin);
  if (!key) return `plugin "${plugin}" is not switched on in this project (${root})`;
  const folder = findPluginFolder(key, root, loc, fs);
  if (!folder) return `plugin "${plugin}" is switched on (${key}) but its installed copy was not found`;
  const decl = asRecord(readJson(fs, join(folder, 'keel-plugin.json')));
  const data = asRecord(decl?.data);
  const names = Array.isArray(data?.collections) ? data!.collections.filter((c): c is string => typeof c === 'string' && RECORD_NAME_RE.test(c)) : [];
  if (!names.includes(collection)) {
    return `plugin "${plugin}" does not declare the collection "${collection}" in keel-plugin.json "data": { "collections": [...] }${names.length ? ` (it declares: ${names.join(', ')})` : ''}`;
  }
  return null;
}
