#!/usr/bin/env node
// store-switch.ts — `keel board store-switch --go --project <gcp id> --credentials <key.json>`:
// brings this Mac, whose store is its own, onto the shared Firestore database
// (copy what the daemon can't rebuild, set up the database's settings if it has
// none, point this Mac's .env at Firestore, restart keel-board). The steps are in
// lib/store-switch.ts; this file reads the arguments and builds the real stores.
//
//   node dist/store-switch.js --go --project <gcp id> --credentials <key.json>
//
// Typed by a person in a terminal on that Mac, asks once, has no --yes.
// Exit codes: 0 moved, 1 refused, declined or failed, 2 usage.
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { dataDir, loadConfig, type Config } from './lib/config.js';
import { firstTrackedRoot } from './lib/projects.js';
import { deviceIdentity } from './lib/device.js';
import { sharedBlocks } from './lib/device-backfill.js';
import { createFirestoreProvider, directFirestoreDocDb, directFirestoreStore } from './lib/db/providers/firestore.js';
import { outboxCount } from './lib/db/outbox.js';
import { expandHome } from './lib/ksconfig.js';
import { ksPluginRoot, liveRoot, rootContext } from './lib/ksroot.js';
import { COLLECTIONS, keyPath, storeInEnv, storeSwitch, type Collection, type Row, type SwitchDeps } from './lib/store-switch.js';
import { tryMode } from './lib/trymode.js';
import { boardFiles } from './lib/keel-home.mjs';
import type { DocDb, SettingsDoc } from './lib/db/types.js';

// The children get the environment this process started with: loading the data
// folder's .env below would hand them the old store lines, which keel setup is
// about to rewrite.
const startEnv: NodeJS.ProcessEnv = { ...process.env };

function arg(name: string): string | undefined {
  const i = process.argv.indexOf(name);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

/** The one-time backfill command, ready to paste (the daemon prints the same one). */
function backfillCommand(): string {
  const root = ksPluginRoot('keel-board');
  const q = (p: string) => `'${p.replace(/'/g, `'\\''`)}'`;
  const src = root ? q(join(root, 'src')) : 'plugins/keel/board/src';
  return `cd ${src} && { [ -d node_modules ] || npm ci; } && npx tsx ../scripts/one-off/backfill-devices.ts --data-dir ${q(dataDir())}`;
}

/** keel's scripts/keel-setup, found as `keel board update` finds it; or null. */
function findKsSetup(): string | null {
  const projectPath = firstTrackedRoot(dataDir());
  const ctx = rootContext();
  const keel =
    liveRoot('keel', {
      ...ctx,
      cwd: projectPath && existsSync(projectPath) ? projectPath : ctx.cwd,
      projectPath: process.env.KEEL_PROJECT_ROOT_PATH || projectPath || undefined,
    }) ?? ksPluginRoot('keel');
  const bin = keel ? join(keel, 'scripts', 'keel-setup') : null;
  return bin && existsSync(bin) ? bin : null;
}

function ask(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      // resolve first: close() fires 'close' at once, and its resolve('') would win
      resolve(a);
      rl.close();
    });
    rl.on('close', () => resolve(''));
  });
}

/** This Mac's own store, which the running daemon serves. */
function localSource(cfg: Config): Pick<SwitchDeps, 'localProblem' | 'readSource' | 'readProjects' | 'sharedSettings' | 'sourceSchemaVersion'> {
  const docs = directFirestoreDocDb(cfg);
  const settings = () => docs.get('meta/settings') as Promise<SettingsDoc | null>;
  const noAnswer = (): Promise<never> => new Promise((_, no) => setTimeout(() => no(new Error(`no answer on port ${cfg.storePort} in 10 s`)), 10_000).unref());
  return {
    async localProblem() {
      const waiting = outboxCount(dataDir());
      if (waiting) return `${waiting} change(s) still wait for this Mac's store: run keel board start, then try again`;
      try {
        await Promise.race([settings(), noAnswer()]);
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    async readSource() {
      const all = await Promise.all(COLLECTIONS.map(async (c) => [c, await docs.list(c)] as const));
      return Object.fromEntries(all) as Record<Collection, Row[]>;
    },
    readProjects: () => docs.list('projects'),
    async sourceSchemaVersion() {
      const v = (await settings())?.schemaVersion;
      return typeof v === 'number' ? v : null;
    },
    async sharedSettings() {
      // The daemon made the store's meta/settings from board-settings.json; that file is the fallback.
      const own = await settings();
      if (own) return sharedBlocks(own);
      try {
        return sharedBlocks(JSON.parse(readFileSync(boardFiles(dataDir()).settings, 'utf8')));
      } catch {
        return {};
      }
    },
  };
}

async function main(): Promise<number> {
  if (tryMode()) {
    console.error('[keel-board store-switch] try mode (KEEL_TRY=1) keeps its own store: it never moves onto the shared Firestore. Run this in your normal keel-board, without keel-board-try.');
    return 1;
  }
  const base = loadConfig();
  const project = arg('--project');
  // Absolute (or ~/…) from here on: the daemon and the board read the key from their own folders, not this terminal's.
  const typed = arg('--credentials');
  const credentials = typed ? keyPath(typed, process.cwd()) : undefined;
  const keyFile = credentials ? expandHome(credentials) : '';
  const fsCfg: Config = {
    ...base,
    storeMode: 'cloud',
    gcpProjectId: project,
    firestoreCredentials: keyFile,
    // the key file named here wins over any client-email / private-key pair in the environment
    firestoreClientEmail: undefined,
    firestorePrivateKey: undefined,
  };
  // Built on first use, so a bad key or project surfaces as the check's "Firestore does not answer".
  let fs: ReturnType<typeof createFirestoreProvider> | undefined;
  const firestore = () => (fs ??= createFirestoreProvider(fsCfg));
  // Direct, like `apply`: this Mac's outbox and write gate are about its own store.
  let direct: DocDb | undefined;
  const cloud = () => (direct ??= directFirestoreDocDb(fsCfg));
  const flowBin = process.env.KEEL_BOARD_BIN || join(ksPluginRoot('keel-board') ?? '', 'bin', 'keel-board');

  const deps: SwitchDeps = {
    isTerminal: !!process.stdin.isTTY,
    store: base.storeMode,
    selfId: deviceIdentity(dataDir()).deviceId,
    backfillCommand: backfillCommand(),
    now: () => new Date(),
    out: (line) => console.log(line),
    ask,
    keyProblem(file) {
      try {
        JSON.parse(readFileSync(expandHome(file), 'utf8'));
        return null;
      } catch (e) {
        return (e as Error).message;
      }
    },
    ksSetup: findKsSetup(),
    ...localSource(base),
    target: {
      async list(coll) {
        return cloud().list(coll, coll === 'pluginRecords' ? ['uid'] : undefined);
      },
      listProjects: () => cloud().list('projects'),
      createProject: (row) => cloud().create(`projects/${row.id}`, row.data),
      async changeProject(id, fn) {
        let now: Record<string, unknown> | null = null;
        const changed = await cloud().transact!(`projects/${id}`, (cur) => {
          if (!cur) throw new Error(`projects/${id} is not there`);
          now = cur;
          return fn(cur);
        });
        return changed ?? now!;
      },
      getSettings: () => firestore().devices().getSettings(),
      getLegacyProject: () => firestore().devices().getLegacyProject(),
      createSettings: (doc) => firestore().devices().createSettings(doc),
      apply: (ops) => directFirestoreStore(fsCfg).apply(ops),
    },
    runKsSetup: (bin, args) => spawnSync(bin, args, { stdio: 'inherit', env: startEnv }).status ?? 1,
    storeAfterSwitch() {
      try {
        return storeInEnv(readFileSync(boardFiles(dataDir()).env, 'utf8'));
      } catch {
        return 'local';
      }
    },
    restart: () => spawnSync(flowBin, ['restart'], { stdio: 'inherit', env: startEnv }).status ?? 1,
  };
  return storeSwitch({ project, credentials }, deps);
}

if (!process.argv.includes('--go')) {
  console.log('usage: keel board store-switch --go --project <gcp id> --credentials <key.json>');
  process.exit(2);
}
main()
  .then((code) => process.exit(code))
  .catch((e) => {
    console.error(`[keel-board store-switch] ${(e as Error).message}`);
    process.exit(1);
  });
