// lib/envfile.ts — SERVER-only .env loading for the board's API routes, one
// copy instead of one per route. <dataDir>/.env first (the real environment
// wins), then the shared KS store (Keychain + ~/.config/ks, lib/ksconfig.ts)
// for anything still missing, so tokens are set once for every KS plugin.
//
// One exception, as in the daemon (src/lib/envfile.ts, its twin): for the
// names that pick the store (STORE_ENV_PAIRS, the Firestore key file among
// them) a line in .env wins over the environment, a plain name and its
// CLAUDE_PLUGIN_OPTION_ form being one pair. So the board reads the store the
// daemon reads, whatever the environment it was started from still carries.
// Without such a line everything is as before.
//
// One rule for reading a line, the same in every reader (the shared table of
// cases is src/lib/env-cases.json): the FIRST line of a key counts; a line
// starting with `export ` is ignored; the value is trimmed, a trailing
// ` # comment` of an unquoted value is dropped, and quotes are taken off; for
// the provider (DB_PROVIDER, CLAUDE_PLUGIN_OPTION_db_provider) the value is
// lower-cased, a line whose value is empty is no line (the first line of the key
// still decides: a later line of it does not count), and anything else but
// `pocketbase` or `firestore` is refused with one sentence that names the file
// and the line. Every other store name keeps an empty value as a value. Every CR
// of a line is deleted, not only the ones at its ends.
import { readFileSync } from 'node:fs';
import { expandHome, loadKsLayer } from './ksconfig';

/** The names that pick the store: [plain name, plugin-option name] (src/lib/envfile.ts twin). */
export const STORE_ENV_PAIRS: ReadonlyArray<readonly [string, string]> = [
  ['DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_db_provider'],
  ['FIRESTORE_MODE', 'CLAUDE_PLUGIN_OPTION_firestore_mode'],
  ['FIREBASE_PROJECT_ID', 'CLAUDE_PLUGIN_OPTION_gcp_project_id'],
  ['FIRESTORE_ROOT', 'CLAUDE_PLUGIN_OPTION_firestore_root'],
  ['FIRESTORE_CREDENTIALS', 'CLAUDE_PLUGIN_OPTION_firestore_credentials'],
];

const STORE_ENV_NAMES: readonly string[] = STORE_ENV_PAIRS.flat();
const PROVIDER_NAMES: readonly string[] = ['DB_PROVIDER', 'CLAUDE_PLUGIN_OPTION_db_provider'];
const PROVIDERS: readonly string[] = ['pocketbase', 'firestore'];

/** One value as written after `=`: trimmed; quotes taken off up to the closing one; else a trailing ` # comment` dropped. */
export function envValue(raw: string): string {
  const t = raw.replace(/\r/g, '').trim();
  const q = t[0];
  if (q === '"' || q === "'") {
    const end = t.indexOf(q, 1);
    if (end > 0) return t.slice(1, end);
  }
  if (t.startsWith('#')) return '';
  const hash = /\s#/.exec(t);
  return (hash ? t.slice(0, hash.index) : t).trim();
}

/** A .env text's lines by key, by the one rule: value, line number (1-based), the value as written. */
export function parseEnvLines(raw: string): Map<string, { value: string; line: number; raw: string }> {
  const out = new Map<string, { value: string; line: number; raw: string }>();
  const seen = new Set<string>();
  const lines = raw.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const t = lines[i].replace(/\r/g, '').trim();
    if (!t || t.startsWith('#') || /^export\s/.test(t)) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    const key = t.slice(0, eq).trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    const after = t.slice(eq + 1);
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

/** The sentence for a provider line that names no store ks-flow knows, or null. */
export function providerProblem(lines: Map<string, { value: string; line: number; raw: string }>, path: string): string | null {
  for (const k of PROVIDER_NAMES) {
    const l = lines.get(k);
    if (l && !PROVIDERS.includes(l.value)) {
      return `Line ${l.line} of ${path} (${k}=${l.raw}) names no store ks-flow knows: write ${k}=pocketbase or ${k}=firestore there, then run ks-flow restart.`;
    }
  }
  return null;
}

export function loadEnvFile(path: string): void {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return;
  }
  const lines = parseEnvLines(raw);
  const bad = providerProblem(lines, path);
  if (bad) throw new Error(bad);
  const file = new Map([...lines].map(([k, v]) => [k, v.value]));
  for (const pair of STORE_ENV_PAIRS) {
    if (!pair.some((k) => file.has(k))) continue;
    for (const k of pair) {
      if (file.has(k)) process.env[k] = expandHome(file.get(k) as string);
      else delete process.env[k];
    }
  }
  for (const [key, val] of file) {
    if (STORE_ENV_NAMES.includes(key) || process.env[key] !== undefined) continue;
    process.env[key] = expandHome(val);
  }
}

/** <dataDir>/.env, then the KS store. */
export function loadDataEnv(path: string): void {
  loadEnvFile(path);
  loadKsLayer();
}
