// lib/ksconfig.ts — the shared Keel config store, as keel-board reads it.
//
// Tokens and machine settings live once for every Keel plugin (see the keel
// plugin's `keel config`): secrets in the macOS Keychain (service keel.<namespace>,
// account <KEY>), plain values in <ns>.env (lib/keel-home.mjs configFile).
// keel-board's per-project <dataDir>/.env still wins (store settings, overrides),
// and the real environment beats both. Only the keys keel-board consumes are
// listed here; the full list is the keel plugin's scripts/lib/keel-config-keys.txt.
// This is the board server's copy of src/lib/ksconfig.ts (web can't import src/).
import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { noteLoaded } from './child-env';
import { configFile } from './keel-home.mjs';

export interface KsKey {
  namespace: string;
  key: string;
  secret: boolean;
}

export const KEEL_BOARD_KEYS: KsKey[] = [
  { namespace: 'slack', key: 'SLACK_TOKEN', secret: true },
  { namespace: 'linear', key: 'LINEAR_API_KEY', secret: true },
  { namespace: 'gcs', key: 'GCS_BUCKET', secret: false },
  { namespace: 'gcs', key: 'GCS_PROJECT_ID', secret: false },
  { namespace: 'gcs', key: 'GCS_CREDENTIALS', secret: false },
  { namespace: 'gcs', key: 'GCS_CLIENT_EMAIL', secret: false },
  { namespace: 'gcs', key: 'GCS_PRIVATE_KEY', secret: true },
  { namespace: 'keel', key: 'KEEL_PROJECT_ROOT_PATH', secret: false },
  { namespace: 'keel', key: 'KEEL_MEMORY_DIR', secret: false },
];

function parseFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  for (const line of raw.split('\n')) {
    const t = line.trim().replace(/^export\s+/, '');
    if (!t || t.startsWith('#')) continue;
    const eq = t.indexOf('=');
    if (eq < 0) continue;
    let v = t.slice(eq + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[t.slice(0, eq).trim()] = v;
  }
  return out;
}

function keychain(ns: string, key: string, bin: string): string | undefined {
  try {
    const v = execFileSync(bin, ['find-generic-password', '-s', `keel.${ns}`, '-a', key, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).replace(/\n$/, '');
    return v || undefined;
  } catch {
    return undefined;
  }
}

export interface StoreOptions {
  configDir?: string;
  securityBin?: string;
  keys?: KsKey[];
}

/** Store values for the listed keys that `env` doesn't already have. */
export function storeValues(env: NodeJS.ProcessEnv, opts: StoreOptions = {}): Record<string, string> {
  const fileOf = (ns: string): string => (opts.configDir ? join(opts.configDir, `${ns}.env`) : configFile(ns));
  const bin = opts.securityBin ?? process.env.KEEL_SECURITY_BIN ?? '/usr/bin/security';
  const files = new Map<string, Record<string, string>>();
  const out: Record<string, string> = {};
  for (const k of opts.keys ?? KEEL_BOARD_KEYS) {
    if (env[k.key]) continue;
    let v: string | undefined;
    if (k.secret) v = keychain(k.namespace, k.key, bin);
    else {
      if (!files.has(k.namespace)) files.set(k.namespace, parseFile(fileOf(k.namespace)));
      v = files.get(k.namespace)![k.key] || undefined;
      if (v !== undefined) v = expandHome(v);
    }
    if (v !== undefined) out[k.key] = v;
  }
  return out;
}

/**
 * A path in the home folder may be stored as `~/…`, `$HOME/…` or `${HOME}/…`
 * (the same on every machine whatever the user name): the home folder put in.
 * Anything else is returned unchanged. Twin of src/lib/ksconfig.ts.
 */
export function expandHome(v: string, home = homedir()): string {
  const m = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(v);
  return m ? home + v.slice(m[0].length) : v;
}

let loaded = false;

/** Fill the Keel store's values into process.env once per process (real env and
 * anything already loaded, e.g. <dataDir>/.env, win). A change needs a restart. */
export function loadKsLayer(): void {
  if (loaded) return;
  loaded = true;
  try {
    const values = storeValues(process.env);
    for (const name of Object.keys(values)) noteLoaded(name);
    Object.assign(process.env, values);
  } catch {
    // no store: nothing to add
  }
  // A plain value set in the real environment as ~/… or $HOME/… too.
  for (const k of KEEL_BOARD_KEYS) {
    const v = process.env[k.key];
    if (!k.secret && v) process.env[k.key] = expandHome(v);
  }
}
