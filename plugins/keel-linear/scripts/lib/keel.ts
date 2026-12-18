// The keel plugin's shared helpers, loaded at run time from the keel plugin's
// own folder: the config loader (lib/env.ts: Keychain and ~/.config/keel, the
// key list) and the source guard (lib/source-guard.ts: refuses a project whose
// profile does not name this source). One copy for every Keel plugin, so a fix
// there reaches this CLI without a release here. Plugins never point at each
// other's files by a relative path: the folder comes from KEEL_SCRIPTS (the
// `linear` wrapper sets it) or from `keel root keel`.
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** keel's scripts/ folder: KEEL_SCRIPTS, else `keel root keel` (PATH, then ~/.local/bin). */
export function keelScriptsDir(): string {
  const set = process.env.KEEL_SCRIPTS?.trim();
  if (set) return set;
  const home = join(homedir(), '.local', 'bin');
  const tries: [string, string[]][] = [
    ['keel', ['root', 'keel']],
    [join(home, 'keel'), ['root', 'keel']],
  ];
  for (const [bin, args] of tries) {
    try {
      const root = execFileSync(bin, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
      if (root && existsSync(join(root, 'scripts', 'lib', 'env.ts'))) return join(root, 'scripts');
    } catch {
      // not this one
    }
  }
  console.error('keel-linear: the keel plugin was not found (keel root keel). Install keel, then run keel setup apply.');
  process.exit(1);
}

interface KeelEnv {
  loadEnv(): void;
  restoreCallerCwd(): void;
}
interface KeelSourceGuard {
  guardSource(source: string, argv?: string[]): void;
}
interface KeelWriteGuard {
  guardOutput(path: string | undefined | null, flag?: string): void;
}

const dir = keelScriptsDir();
const load = async <T>(file: string): Promise<T> => (await import(pathToFileURL(join(dir, 'lib', file)).href)) as T;

export const { loadEnv, restoreCallerCwd } = await load<KeelEnv>('env.ts');
export const { guardSource } = await load<KeelSourceGuard>('source-guard.ts');

/**
 * Refuses an output path a Codex session may not write (lib/write-guard.ts: outside its checkout and
 * $TMPDIR). A keel from before that file cannot check, so under Codex it refuses every explicit path
 * rather than let one through.
 */
export const guardOutput: KeelWriteGuard['guardOutput'] = await load<KeelWriteGuard>('write-guard.ts').then(
  (m) => m.guardOutput,
  () => (path, flag = '--out') => {
    if (!path || !process.env.CODEX_THREAD_ID) return;
    console.error(`${flag} ${path}: refused: this keel is too old to check where a Codex session may write. Update it (keel setup update), or leave the path out.`);
    process.exit(1);
  },
);
