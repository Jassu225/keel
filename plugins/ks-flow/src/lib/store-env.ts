// lib/store-env.ts — the store lines of the data folder's .env, as a store
// move reads and writes them (lib/store-switch.ts, lib/move-journal.ts). Only
// the lines that name the store are ever changed: DB_PROVIDER, and for
// Firestore FIRESTORE_MODE and FIREBASE_PROJECT_ID (with their plugin-option
// forms). FIRESTORE_CREDENTIALS, the key file, is read to know a key is there,
// and never rewritten, recorded or printed.
import { chmodSync, closeSync, fsyncSync, lstatSync, openSync, readdirSync, renameSync, rmSync, writeSync, type Stats } from 'node:fs';
import { dirname, join } from 'node:path';
import { parseEnvText, STORE_ENV_PAIRS } from './envfile.js';
import { fsyncDir, tempPath } from './fsync-dir.js';
import type { StoreKind, StorePlace } from './store-choice.js';

/** A store and how this Mac reaches it (Firestore: the cloud or the emulator). */
export interface MovePlace extends StorePlace {
  mode?: 'cloud' | 'emulator';
}

const LINE = /^(\s*)([A-Za-z_][A-Za-z0-9_]*)(\s*=\s*)(.*?)(\r?)$/;

/** .env's values by key, by the one rule every reader uses (lib/envfile.ts: the first line of a key counts, `export` lines ignored, quotes and a trailing comment taken off, the provider lower-cased, an empty provider line no line). */
export function parseEnv(text: string | null): Record<string, string> {
  return Object.fromEntries(parseEnvText(text ?? ''));
}

const pick = (env: Record<string, string>, opt: string, raw: string): string | undefined => env[`CLAUDE_PLUGIN_OPTION_${opt}`] || env[raw] || undefined;

/** The store .env alone picks, the way the daemon picks it (lib/config.ts resolveDbProvider; with no line: PocketBase). */
export function envPlace(env: Record<string, string>): MovePlace {
  const explicit = pick(env, 'db_provider', 'DB_PROVIDER');
  const mode = pick(env, 'firestore_mode', 'FIRESTORE_MODE') === 'cloud' ? 'cloud' : 'emulator';
  const project = pick(env, 'gcp_project_id', 'FIREBASE_PROJECT_ID') ?? null;
  const kind: StoreKind = explicit === 'firestore' ? 'firestore' : explicit ? 'pocketbase' : mode === 'cloud' && project ? 'firestore' : 'pocketbase';
  return kind === 'firestore' ? { kind, project, mode } : { kind, project: null };
}

/** Two places are the same store for the store lines: kind, and on Firestore the project and the mode. */
export function sameLines(a: MovePlace, b: MovePlace): boolean {
  if (a.kind !== b.kind) return false;
  return a.kind === 'pocketbase' || ((a.project ?? null) === (b.project ?? null) && (a.mode ?? 'cloud') === (b.mode ?? 'cloud'));
}

/** The store lines .env has now ("DB_PROVIDER=firestore", …), in the order of STORE_ENV_PAIRS. Never the key file. */
export function storeLinesIn(env: Record<string, string>): string[] {
  const out: string[] = [];
  for (const pair of STORE_ENV_PAIRS.slice(0, 3)) for (const k of [...pair].reverse()) if (k in env) out.push(`${k}=${env[k]}`);
  return out;
}

/** The store lines a move writes for a place (rewriteEnv writes these). */
export function storeLinesFor(p: MovePlace): string[] {
  const out = [`DB_PROVIDER=${p.kind}`];
  if (p.kind === 'firestore') out.push(`FIRESTORE_MODE=${p.mode ?? 'cloud'}`, `FIREBASE_PROJECT_ID=${p.project ?? ''}`);
  return out;
}

/**
 * .env with only the store lines changed: DB_PROVIDER, and for Firestore
 * FIRESTORE_MODE and FIREBASE_PROJECT_ID; a line of the plugin option with the
 * same meaning (CLAUDE_PLUGIN_OPTION_db_provider, …) is changed too, since it
 * wins over the plain one. Every line of a key is changed (the readers take the
 * first; an older bootstrap took the last); a missing one is added at the end.
 * A line starting with `export ` is not a line of the key (every reader ignores
 * it) and stays. Every other line, comment and blank stays byte for byte; a
 * quoted value stays quoted the same way. The file always ends with a newline.
 */
export function rewriteEnv(text: string | null, to: { kind: StoreKind; project?: string | null; mode?: 'cloud' | 'emulator' }): string {
  const want: Array<[string, string, string]> = [['DB_PROVIDER', 'db_provider', to.kind]];
  if (to.kind === 'firestore') {
    want.push(['FIRESTORE_MODE', 'firestore_mode', to.mode ?? 'cloud']);
    want.push(['FIREBASE_PROJECT_ID', 'gcp_project_id', to.project ?? '']);
  }
  const value: Record<string, string> = {};
  for (const [raw, opt, v] of want) {
    value[raw] = v;
    value[`CLAUDE_PLUGIN_OPTION_${opt}`] = v;
  }
  const seen = new Set<string>();
  const src = text ?? '';
  const lines = src.split('\n');
  const out = lines.map((line) => {
    const m = LINE.exec(line);
    if (!m || !(m[2] in value)) return line;
    const [, lead, key, eq, old, cr] = m;
    seen.add(key);
    const q = old.length >= 2 && (old[0] === '"' || old[0] === "'") && old[old.length - 1] === old[0] ? old[0] : '';
    return `${lead}${key}${eq}${q}${value[key]}${q}${cr}`;
  });
  const missing = want.filter(([raw]) => !seen.has(raw)).map(([raw, , v]) => `${raw}=${v}`);
  let body = out.join('\n');
  if (body.length && !body.endsWith('\n')) body += '\n';
  if (!missing.length) return body;
  return `${body}${missing.join('\n')}\n`;
}

/** lstat: a link is seen as a link. Null when there is no file. */
function statSyncNoFollow(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}

/**
 * Write a file whole: a temp file, fsync, then a rename, keeping the old file's
 * mode (a new file: 0600). A path that is a symbolic link is refused: the
 * rename would replace the link, not the file it points to.
 */
export function writeKeepingMode(path: string, text: string): void {
  let mode = 0o600;
  const st = statSyncNoFollow(path);
  if (st?.isSymbolicLink()) throw new Error(`${path} is a link to another file. ks-flow does not rewrite a link. Replace the link by a plain file with the same lines, then run this again`);
  if (st) mode = st.mode & 0o777;
  // A random part: a name left by a killed process is never met again (removeStaleTemps clears it later).
  const tmp = tempPath(path, process.pid);
  const fd = openSync(tmp, 'wx', mode);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  chmodSync(tmp, mode);
  renameSync(tmp, path);
  fsyncDir(dirname(path));
}

/** The temp files of the move's own writes that a kill can leave in the data folder: the lock's (`store-move.lock.<pid>.<n>[.<hex>].tmp`) and .env's (`.env.<pid>[.<hex>].tmp`, and `.env.before-switch`'s). */
export const STALE_TMP_PATTERNS: readonly RegExp[] = [/^store-move\.lock\.\d+\.\d+(\.[0-9a-f]+)?\.tmp$/, /^\.env(\.before-switch)?\.\d+(\.[0-9a-f]+)?\.tmp$/];

/** How old a temp file must be to be removed: a write in hand takes milliseconds. */
export const STALE_TMP_MS = 3_600_000;

/**
 * Remove the move's own temp files in the data folder that are older than an
 * hour (docs/ks-flow-links-spec.md section 32, item 10): only the names of
 * STALE_TMP_PATTERNS, only plain files (a link is never followed), never
 * anything else. Returns what was removed. Best effort: a file that cannot be
 * removed stays, and nothing throws.
 */
export function removeStaleTemps(dataDir: string, now: Date = new Date()): string[] {
  const gone: string[] = [];
  let names: string[];
  try {
    names = readdirSync(dataDir);
  } catch {
    return gone;
  }
  for (const name of names) {
    if (!STALE_TMP_PATTERNS.some((re) => re.test(name))) continue;
    const path = join(dataDir, name);
    try {
      const st = lstatSync(path);
      if (!st.isFile() || now.getTime() - st.mtimeMs <= STALE_TMP_MS) continue;
      rmSync(path, { force: true });
      gone.push(path);
    } catch {
      /* stays */
    }
  }
  return gone;
}

/** The .env is a symbolic link (refused before anything is changed). */
export function isLink(path: string): boolean {
  return statSyncNoFollow(path)?.isSymbolicLink() === true;
}
