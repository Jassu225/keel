import dotenv from 'dotenv';
import { execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { setDefaultAutoSelectFamilyAttemptTimeout } from 'net';
import { homedir } from 'os';
import * as path from 'path';
import { fileURLToPath } from 'url';
import { configFile } from './keel-home.mjs';

// Node tries each of a host's addresses for only 250 ms (happy eyeballs). Where
// IPv6 is unreachable and the IPv4 handshake takes longer than that (api.grain.com:
// ~280 ms), every attempt is cut off and fetch fails ("fetch failed", ETIMEDOUT).
// Every Keel CLI loads this file, so one longer per-address wait covers them all.
setDefaultAutoSelectFamilyAttemptTimeout(1000);

const __dirname = path.dirname(fileURLToPath(import.meta.url));

/**
 * Absolute path to the scripts/ directory. Built, this file is dist/lib/env.js,
 * one level deeper, so step out of dist/ too: .env and the shell scripts live
 * beside the sources, not in the build.
 */
const parent = path.resolve(__dirname, '..');
export const SCRIPTS_DIR = path.basename(parent) === 'dist' ? path.dirname(parent) : parent;

/** Absolute path to the plugin root (plugins/keel/) */
export const PLUGIN_DIR = path.resolve(SCRIPTS_DIR, '..');

/** One known config key (lib/keel-config-keys.txt). */
export interface KsKey {
  namespace: string;
  key: string;
  secret: boolean;
}

/** The key list shared with lib/keel-config.sh and the keel config CLI. */
export function readKeys(file = path.join(SCRIPTS_DIR, 'lib', 'keel-config-keys.txt')): KsKey[] {
  const out: KsKey[] = [];
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    if (!line.trim() || line.startsWith('#')) continue;
    const [namespace, key, kind] = line.trim().split(/\s+/);
    if (namespace && key && kind) out.push({ namespace, key, secret: kind === 'secret' });
  }
  return out;
}

/** KEY=VALUE pairs of a file (quotes stripped, `export` allowed); {} when missing. */
export function parseEnvFile(file: string): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(file, 'utf8');
  } catch {
    return {};
  }
  return dotenv.parse(raw.replace(/^\s*export\s+/gm, ''));
}

export interface StoreOptions {
  /** One folder for every <ns>.env. Default: where lib/keel-home.mjs puts each ($KEEL_CONFIG_DIR, else ~/.keel). */
  configDir?: string;
  /** Default: $KEEL_SECURITY_BIN, else /usr/bin/security. */
  securityBin?: string;
  keys?: KsKey[];
}

/** A secret from the Keychain (service keel.<namespace>, account <KEY>), or undefined. */
export function keychainValue(ns: string, key: string, securityBin: string): string | undefined {
  try {
    const v = execFileSync(securityBin, ['find-generic-password', '-s', `keel.${ns}`, '-a', key, '-w'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 5000,
    }).replace(/\n$/, '');
    return v || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The Keel store's values for every known key that is NOT already in `env`:
 * secrets from the Keychain, plain values from <ns>.env.
 */
export function storeValues(env: NodeJS.ProcessEnv, opts: StoreOptions = {}): Record<string, string> {
  const fileOf = (ns: string): string => (opts.configDir ? path.join(opts.configDir, `${ns}.env`) : configFile(ns));
  const securityBin = opts.securityBin ?? process.env.KEEL_SECURITY_BIN ?? '/usr/bin/security';
  const keys = opts.keys ?? readKeys();
  const files = new Map<string, Record<string, string>>();
  const out: Record<string, string> = {};
  for (const k of keys) {
    if (env[k.key] !== undefined && env[k.key] !== '') continue;
    let v: string | undefined;
    if (k.secret) {
      v = keychainValue(k.namespace, k.key, securityBin);
    } else {
      if (!files.has(k.namespace)) files.set(k.namespace, parseEnvFile(fileOf(k.namespace)));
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
 * Anything else is returned unchanged.
 */
export function expandHome(v: string, home = homedir()): string {
  const m = /^(?:~|\$HOME|\$\{HOME\})(?=\/|$)/.exec(v);
  return m ? home + v.slice(m[0].length) : v;
}

/**
 * Load the config every CLI needs, in the shared lookup order:
 *   1. the real environment
 *   2. the Keel store: Keychain secrets and the <ns>.env files (see keel config; lib/keel-home.mjs)
 *   3. the legacy files scripts/.env and the plugin's .config (read only)
 */
export function loadEnv(): void {
  const before = new Set(Object.keys(process.env));
  try {
    Object.assign(process.env, storeValues(process.env));
    // A plain value set in the real environment as ~/… or $HOME/… too.
    for (const k of readKeys()) {
      const v = process.env[k.key];
      if (!k.secret && v) process.env[k.key] = expandHome(v);
    }
  } catch {
    // No key list or no store: the legacy files below still apply.
  }
  dotenv.config({
    path: [
      path.join(SCRIPTS_DIR, '.env'),
      path.join(PLUGIN_DIR, '.config'),
    ],
    // Without this, dotenv v17 prints an "injecting env" banner to STDOUT,
    // which corrupts every `--json` output when piped into jq.
    quiet: true,
  });
  for (const name of Object.keys(process.env)) if (!before.has(name)) loadedNames.add(name);
}

/** The names loadEnv put into process.env (not ones the real environment already had). */
const loadedNames = new Set<string>();

/**
 * `base` (default: the process environment) without what loadEnv loaded into it: the tokens and
 * settings this process fetched from the Keychain and the config files for its own use. A child
 * that starts a session or an agent must not hold them (a sandbox hides files, not environment
 * variables); a Keel CLI in it loads its own. What the caller's environment already had stays.
 */
export function envWithoutLoaded(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(base)) if (!loadedNames.has(k)) out[k] = v;
  return out;
}

/**
 * Return to the directory the CLI was invoked from. The `linear`, `slack` and
 * `grain` wrappers cd into scripts/ so `npx tsx` resolves, and pass the caller's
 * directory as KEEL_ORIGINAL_DIR; without this, relative paths (`--content-file
 * doc.md`, `-f shot.png`, `-o out.mp4`) resolved against scripts/ instead.
 */
export function restoreCallerCwd(): void {
  const dir = process.env.KEEL_ORIGINAL_DIR;
  if (!dir) return;
  try {
    process.chdir(dir);
  } catch {
    // The caller's directory is gone; relative paths fall back to scripts/.
  }
}
