/**
 * Which setup steps of Keel's optional plugins (lib/optional-plugins.ts) are done on this Mac, by the step's `check`.
 * Reads only, and never a token's value. A check that can't be answered is left out: not known is not missing.
 */
import { spawnSync } from 'child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'fs';
import { homedir } from 'os';
import * as path from 'path';

import { PLUGIN_DIR, SCRIPTS_DIR, expandHome, parseEnvFile } from './env.js';
import { configFile } from './keel-home.mjs';
import { OPTIONAL_PLUGINS } from './optional-plugins.js';

export interface Where {
  env?: NodeJS.ProcessEnv;
  home?: string;
  /** Where Homebrew puts commands: a daemon's PATH may lack them. */
  brew?: string[];
  legacy?: string[];
}

export function setupDone(where: Where = {}): Record<string, boolean> {
  const env = where.env ?? process.env;
  const home = where.home ?? env.HOME ?? homedir();
  const localBin = path.join(home, '.local', 'bin');
  const runs = (file: string): boolean => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  };
  const tool = (name: string): boolean => {
    const own = name === 'crv' ? env.GRAIN_CRV_BIN || parseEnvFile(configFile('grain')).GRAIN_CRV_BIN : undefined;
    const bin = own ? expandHome(own, home) : name;
    if (bin.includes('/')) return runs(bin);
    return [...(env.PATH ?? '').split(':').filter(Boolean), localBin, ...(where.brew ?? ['/opt/homebrew/bin', '/usr/local/bin'])].some((d) => runs(path.join(d, bin)));
  };
  const token = (ref: string): boolean | undefined => {
    const [ns, key] = ref.split('.');
    if (env[key]) return true;
    if ((where.legacy ?? [path.join(SCRIPTS_DIR, '.env'), path.join(PLUGIN_DIR, '.config')]).some((f) => parseEnvFile(f)[key])) return true;
    // Without -w: whether it is there, not what it is. 44: no such item; anything else (a locked Keychain) says nothing.
    const r = spawnSync(env.KEEL_SECURITY_BIN || '/usr/bin/security', ['find-generic-password', '-s', `keel.${ns}`, '-a', key], { stdio: 'ignore', timeout: 5000 });
    return r.status === 0 ? true : r.status === 44 ? false : undefined;
  };
  const sandbox = (name: string): boolean | undefined => {
    const dir = env.CLAUDE_CONFIG_DIR || path.join(home, '.claude');
    if (!existsSync(dir)) return true; // no Claude Code here
    const file = path.join(dir, 'settings.json');
    if (!existsSync(file)) return false;
    try {
      const out: unknown = JSON.parse(readFileSync(file, 'utf8'))?.sandbox?.excludedCommands;
      return Array.isArray(out) && out.includes(name) && out.includes(`${name} *`);
    } catch {
      return undefined;
    }
  };
  const codexRules = (name: string): boolean => {
    const dir = env.CODEX_HOME || path.join(home, '.codex');
    return !existsSync(dir) || existsSync(path.join(dir, 'rules', `${name}.rules`));
  };
  const answer = (check: string): boolean | undefined => {
    const at = check.indexOf(':');
    const what = check.slice(at + 1);
    switch (check.slice(0, at)) {
      case 'tool': return tool(what);
      case 'token': return token(what);
      case 'shim': return runs(path.join(localBin, what));
      case 'sandbox': return sandbox(what);
      case 'codex-rules': return codexRules(what);
      default: return undefined;
    }
  };
  const out: Record<string, boolean> = {};
  for (const check of new Set(OPTIONAL_PLUGINS.flatMap((p) => p.steps.map((s) => s.check)))) {
    const a = answer(check);
    if (a !== undefined) out[check] = a;
  }
  return out;
}
