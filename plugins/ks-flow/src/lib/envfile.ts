// lib/envfile.ts — minimal .env loader (no dependency).
//
// The always-on launchd daemon does NOT inherit your shell environment, so a
// secret exported in ~/.zshrc never reaches it. Instead the daemon reads one
// file it can always find: $CLAUDE_PLUGIN_DATA/.env. Values already
// present in the real environment win (so userConfig / launchd plist override
// the file). Supports KEY=VALUE, optional quotes, and # comments.
//
// One exception (docs/ks-flow-links-spec.md section 23, "One place names the
// store"): for the names that pick the store (STORE_ENV_PAIRS), a line in the
// data folder's .env wins over the environment. A plain name and its
// CLAUDE_PLUGIN_OPTION_ form are one pair: when .env has a line of either form,
// the environment's values of that pair are not used, and the pair holds what
// .env says. So a long-lived session that still carries old values, or the
// plugin's own db_provider setting, cannot turn a Mac back to a store it left.
// The Firestore key file (FIRESTORE_CREDENTIALS) is one of these names too.
// Without such a line everything is as before.
//
// One rule for reading a line, the same in every reader (this file, the
// board's twin web/lib/envfile.ts, bootstrap.sh's store-env block and its
// envval, and plugins/ks/scripts/lib/ks-config.sh ksc_flow_env; one table of
// cases tests them all, lib/env-cases.json): the FIRST line of a key counts; a
// line starting with `export ` is ignored; the value is trimmed, a trailing
// ` # comment` of an unquoted value is dropped, and quotes are taken off; for
// the provider (DB_PROVIDER, CLAUDE_PLUGIN_OPTION_db_provider) the value is
// lower-cased, a line whose value is empty is no line (the first line of the key
// still decides: a later line of it does not count), and anything else but
// `pocketbase` or `firestore` is refused with one sentence that names the file
// and the line. Every other store name keeps an empty value as a value. Every CR
// of a line is deleted, not only the ones at its ends.
import { readFileSync } from 'node:fs';
import { expandHome, loadKsLayer } from './ksconfig.js';

/** The names that pick the store: [plain name, plugin-option name]. A line of either form in .env wins over the environment. */
export const STORE_ENV_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_db_provider'],
  ['FIRESTORE_MODE', 'CLAUDE_PLUGIN_OPTION_firestore_mode'],
  ['FIREBASE_PROJECT_ID', 'CLAUDE_PLUGIN_OPTION_gcp_project_id'],
  ['FIRESTORE_ROOT', 'CLAUDE_PLUGIN_OPTION_firestore_root'],
  ['FIRESTORE_CREDENTIALS', 'CLAUDE_PLUGIN_OPTION_firestore_credentials'],
];

/** Every name that picks the store, both forms. */
export const STORE_ENV_NAMES: readonly string[] = STORE_ENV_PAIRS.flat();

/** The provider's two names: their value is lower-cased and must be a store ks-flow knows. */
export const PROVIDER_NAMES: readonly string[] = ['DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_db_provider'];
export const PROVIDERS: readonly string[] = ['pocketbase', 'firestore'];

/** One value as written after `=`: trimmed; quotes taken off up to the closing one; else a trailing ` # comment` dropped. */
export function envValue(raw: string): string {
  const t = raw.replace(/\r/g, '').trim();
  const q = t[0];
  if (q === '"' || q === "'") {
    const end = t.indexOf(q, 1);
    if (end > 0) return t.slice(1, end);
  }
  // Nothing but a comment after `=`: an empty value.
  if (t.startsWith('#')) return '';
  const hash = /\s#/.exec(t);
  return (hash ? t.slice(0, hash.index) : t).trim();
}

/** A .env line by key: its value (by the rule above) and its line number (1-based). */
export interface EnvLine {
  value: string;
  line: number;
  /** The value as written (trimmed), for a sentence. */
  raw: string;
}

/** A .env text's lines by key, by the one rule (see the header). Values are not expanded. */
export function parseEnvLines(raw: string): Map<string, EnvLine> {
  const out = new Map<string, EnvLine>();
  const seen = new Set<string>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const trimmed = lines[i].replace(/\r/g, '').trim();
    if (!trimmed || trimmed.startsWith('#') || /^export\s/.test(trimmed)) continue;
    const eq = trimmed.indexOf('=');
    if (eq < 0) continue;
    const key = trimmed.slice(0, eq).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const after = trimmed.slice(eq + 1);
    let value = envValue(after);
    if (PROVIDER_NAMES.includes(key)) {
      // An empty provider line is no line; it still is the key's first line, so a later one does not count.
      if (!value) continue;
      value = value.toLowerCase();
    }
    out.set(key, { value, line: i + 1, raw: after.trim() });
  }
  return out;
}

/** A .env text's values by key (parseEnvLines without the line numbers). */
export function parseEnvText(raw: string): Map<string, string> {
  return new Map([...parseEnvLines(raw)].map(([k, v]) => [k, v.value]));
}

/** The sentence for a provider line that names no store ks-flow knows, or null when every provider line is right. */
export function providerProblem(lines: Map<string, EnvLine>, path: string): string | null {
  for (const k of PROVIDER_NAMES) {
    const l = lines.get(k);
    if (l && !PROVIDERS.includes(l.value)) {
      return `Line ${l.line} of ${path} (${k}=${l.raw}) names no store ks-flow knows: write ${k}=pocketbase or ${k}=firestore there, then run ks-flow restart.`;
    }
  }
  return null;
}

/**
 * Apply a parsed .env to an environment object: the store pairs from the file
 * win (see the header), every other key only fills what the environment lacks.
 */
export function applyEnvValues(env: NodeJS.ProcessEnv, file: Map<string, string>): void {
  for (const pair of STORE_ENV_PAIRS) {
    if (!pair.some((k) => file.has(k))) continue;
    for (const k of pair) {
      if (file.has(k)) env[k] = expandHome(file.get(k) as string);
      else delete env[k];
    }
  }
  for (const [key, val] of file) {
    if (STORE_ENV_NAMES.includes(key)) continue;
    if (env[key] !== undefined) continue; // real env wins
    env[key] = expandHome(val);
  }
}

/** Load the data folder's .env into this process's environment. A provider line that names no store ks-flow knows throws its sentence. */
export function loadEnvFile(path: string): void {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return; // no file → nothing to load
  }
  const lines = parseEnvLines(raw);
  const bad = providerProblem(lines, path);
  if (bad) throw new Error(bad);
  applyEnvValues(process.env, new Map([...lines].map(([k, v]) => [k, v.value])));
}

/**
 * The daemon's and CLIs' config: <dataDir>/.env first (real env still wins,
 * except for the store names), then the shared KS store (Keychain +
 * ~/.config/ks, see lib/ksconfig.ts) for whatever is still missing — tokens are
 * set once for every KS plugin.
 */
export function loadDataEnv(path: string): void {
  loadEnvFile(path);
  loadKsLayer();
}
