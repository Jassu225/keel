// lib/db/pb-kit.test.ts — a throwaway PocketBase for the tests that want a real
// one (the provider contract, the port tool). It holds no tests of its own (it
// only matches the test file pattern so it is not built). Nothing is downloaded:
// it uses a binary that is already on this Mac, on a free port, with a temp
// folder, and removes the folder when stopped.
import { spawn, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createServer } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Config } from '../config.js';
import { createPocketbaseProvider } from './providers/pocketbase.js';
import type { DbProvider } from './types.js';

/** A PocketBase binary that is already on this Mac: an explicit one, the daemon's own, or any ks-flow data folder's. */
export function findPocketbaseBin(): string | null {
  const candidates: string[] = [];
  if (process.env.KS_TEST_POCKETBASE_BIN) candidates.push(process.env.KS_TEST_POCKETBASE_BIN);
  const data = join(homedir(), '.claude', 'plugins', 'data');
  try {
    for (const plugin of readdirSync(data).filter((n) => n.startsWith('ks-flow'))) {
      for (const project of readdirSync(join(data, plugin))) candidates.push(join(data, plugin, project, 'pocketbase', 'pocketbase'));
    }
  } catch {
    // no plugin data folder here
  }
  return candidates.find((c) => existsSync(c)) ?? null;
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer();
    srv.once('error', reject);
    srv.listen(0, '127.0.0.1', () => {
      const port = (srv.address() as { port: number }).port;
      srv.close(() => resolve(port));
    });
  });
}

const MIGRATIONS = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..', 'pocketbase', 'pb_migrations');

/** A PocketBase server on a temp folder and a free port, with this repo's migrations. */
export async function startPocketbase(bin: string): Promise<{ provider: DbProvider; stop: () => void }> {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-pb-'));
  const migrations = join(dir, 'pb_migrations');
  cpSync(MIGRATIONS, migrations, { recursive: true });
  const port = await freePort();
  let child: ChildProcess | null = spawn(bin, ['serve', `--http=127.0.0.1:${port}`, `--dir=${join(dir, 'pb_data')}`, `--migrationsDir=${migrations}`], {
    stdio: 'ignore',
    // A throwaway home, config and data folder, and no shared-memory clone: the process touches nothing of this Mac's.
    env: { ...process.env, HOME: dir, KS_CONFIG_DIR: dir, KS_FLOW_DATA: dir, KS_MEMORY_DIR: '' },
  });
  const stop = (): void => {
    child?.kill('SIGTERM');
    child = null;
    rmSync(dir, { recursive: true, force: true });
  };
  const deadline = Date.now() + 30_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break;
    } catch {
      // not listening yet
    }
    if (Date.now() > deadline) {
      stop();
      throw new Error('pocketbase did not become healthy in 30 s');
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  return { provider: createPocketbaseProvider({ pocketbaseUrl: `http://127.0.0.1:${port}` } as Config), stop };
}

