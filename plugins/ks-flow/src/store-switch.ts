#!/usr/bin/env node
// store-switch.ts — `ks-flow store-switch`: a person moves this Mac to the store
// chosen for every Mac, in the foreground, in a terminal (docs/ks-flow-links-spec.md
// sections 25 and 26; the logic and its tests are lib/store-switch.ts).
//
//   ks-flow store-switch --go [--carry-this-store]
//       move this Mac to the store chosen on the board (Settings → Store);
//       needs a terminal; --carry-this-store carries the rows of a store this
//       Mac left; a move that stopped half way is cleaned up first
//   ks-flow store-switch --back
//       the last finished move the other way (the shared choice follows), or
//       put back a move that stopped half way
//   ks-flow store-switch --status [--json]
//       the choice, this Mac's store, a move running or stopped half way, the
//       last move, and one short store read (no terminal needed)
//
// This file gives lib/store-switch.ts the real world: ks-flow is stopped and
// started with the plugin's own `ks-flow stop` and `ks-flow start` (bin/ks-flow
// hands its path in KS_FLOW_BIN), the stores are opened as the daemon opens
// them but write straight to the store (Firestore without the outbox), a
// PocketBase server is started here for the move when none answers (its
// migrations refreshed from the plugin first) and stopped again before ks-flow
// starts, .env is written through a temp file, fsync and a rename, and SIGINT,
// SIGTERM and SIGHUP (and Ctrl-C at a prompt) undo the move. No key and no key
// path is printed.
//
// Exit: 0 done or nothing to do; 1 refused or failed (it says why and what to
// do); 2 usage; 129, 130, 143 stopped by SIGHUP, SIGINT, SIGTERM (undone).
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { readBuildFile } from './lib/build-info.js';
import { dataDir, loadConfig, readProjectConf, type Config } from './lib/config.js';
import { createFirestoreProvider } from './lib/db/providers/firestore.js';
import { createPocketbaseProvider } from './lib/db/providers/pocketbase.js';
import { outboxCount } from './lib/db/outbox.js';
import { deviceIdentity } from './lib/device.js';
import { ksPluginRoot } from './lib/ksroot.js';
import { processAlive } from './lib/move-lock.js';
import { pocketbaseForMove } from './lib/move-pocketbase.js';
import { POCKETBASE_BIN, POCKETBASE_DATA, POCKETBASE_MIGRATIONS } from './lib/paths.js';
import { startPocketbase } from './lib/pbserver.js';
import { portListening } from './lib/peer/door-publish.js';
import { DAEMON_LABEL, storeIdentity } from './lib/port-store.js';
import {
  ENV_FILE,
  isLink,
  moveSignals,
  parseLeft,
  runningPlace,
  runStoreSwitch,
  USAGE,
  within,
  writeKeepingMode,
  type MoveDeps,
  type MovePlace,
  type OpenedStore,
  type Outcome,
  type StatusDeps,
} from './lib/store-switch.js';
import { SCHEMA_VERSION } from './lib/versioning.js';

const DATA_DIR = dataDir();
const ENV_PATH = join(DATA_DIR, ENV_FILE);
const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..');

function fail(code: number, msg: string): never {
  console.error(`ks-flow: ${msg}`);
  process.exit(code);
}

/** The plugin's own `ks-flow` command: bin/ks-flow hands its path; else the plugin folder the daemon was built from. */
function ksFlowBin(): string | null {
  if (process.env.KS_FLOW_BIN && existsSync(process.env.KS_FLOW_BIN)) return process.env.KS_FLOW_BIN;
  const root = readBuildFile(daemonDir)?.pluginRoot || ksPluginRoot('ks-flow');
  const bin = root ? join(root, 'bin', 'ks-flow') : null;
  return bin && existsSync(bin) ? bin : null;
}

function launchdLoaded(): boolean {
  try {
    execFileSync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${DAEMON_LABEL}`], { stdio: 'ignore', timeout: 5_000 });
    return true;
  } catch {
    return false;
  }
}

async function pocketbaseUp(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Run `ks-flow <verb>` with this process's environment (the store comes from .env: lib/envfile.ts, bootstrap). */
function runKsFlow(verb: 'stop' | 'start'): { code: number; out: string } {
  const bin = ksFlowBin();
  if (!bin) return { code: 1, out: 'the ks-flow command of the plugin was not found' };
  const r = spawnSync(bin, [verb], { env: { ...process.env, KS_FLOW_DATA: DATA_DIR }, encoding: 'utf8', timeout: 20 * 60_000 });
  const out = `${r.stdout ?? ''}${r.stderr ?? ''}`.trim();
  if (out) for (const l of out.split('\n')) console.log(`   | ${l}`);
  return { code: r.status ?? 1, out };
}

/** The plugin folder the daemon was built from (its PocketBase migrations, its bootstrap). */
const pluginRoot = (): string | null => readBuildFile(daemonDir)?.pluginRoot || ksPluginRoot('ks-flow');

async function main(): Promise<number> {
  const argv = process.argv.slice(2);
  if (!argv.length) {
    for (const l of USAGE) console.error(l);
    return 2;
  }
  if (process.env.KS_FLOW_DRYRUN === '1') fail(2, 'KS_FLOW_DRYRUN=1 is set: it replaces the store with an empty one in memory. Unset it first.');
  const cfg = loadConfig();
  const self = deviceIdentity(DATA_DIR).deviceId;
  const conf = readProjectConf();
  const projectId = conf?.projectId ?? 'ks-flow';
  const statusOnly = argv.includes('--status');
  if (!conf && !statusOnly) fail(1, `there is no project.conf in ${DATA_DIR}: run "ks-flow start" once first.`);

  // The store this Mac's ks-flow runs on: this process's config (the data folder's .env wins for the store
  // names), as the daemon takes it. device.json's `store` is for display only: a daemon held on a store it
  // left wrote it, and an older daemon may have left another store there.
  const running: MovePlace = runningPlace(cfg);
  const idOpts = { deviceId: self, projectId, pocketbaseDir: POCKETBASE_DATA, emulatorHost: process.env.FIRESTORE_EMULATOR_HOST };

  const cfgFor = (place: MovePlace): Config => ({ ...cfg, dbProvider: place.kind, firestoreMode: place.mode ?? 'cloud', gcpProjectId: place.project ?? undefined });

  /** Null when PocketBase's program is on this Mac; else where to get it (the move downloads nothing). */
  const programMissing = (): string | null => {
    if (existsSync(POCKETBASE_BIN)) return null;
    let version = '';
    try {
      version = /^PB_VERSION=(\S+)/m.exec(readFileSync(join(pluginRoot() ?? '', 'scripts', 'bootstrap.sh'), 'utf8'))?.[1] ?? '';
    } catch {
      /* the version is only a hint */
    }
    return `the PocketBase program is not on this Mac (${POCKETBASE_BIN}): ks-flow fetches it only while PocketBase is its store. Put the pocketbase program${version ? ` of version ${version}` : ''} for this Mac (github.com/pocketbase/pocketbase/releases) there, then run this again`;
  };

  const open = async (place: MovePlace): Promise<OpenedStore> => {
    const c = cfgFor(place);
    const identity = storeIdentity(c, idOpts);
    if (place.kind === 'firestore') {
      // The move's own writes go straight to the store: one that fails, fails, and the move undoes (no outbox).
      const provider = createFirestoreProvider(c, { deviceId: self, direct: true });
      return { provider, identity, close: async () => undefined };
    }
    const root = pluginRoot();
    const pb = await pocketbaseForMove({
      url: c.pocketbaseUrl,
      port: c.pocketbasePort,
      up: pocketbaseUp,
      programMissing,
      migrations: { from: root ? join(root, 'pocketbase', 'pb_migrations') : null, to: POCKETBASE_MIGRATIONS },
      start: (port) => startPocketbase(port, () => {}),
    });
    const own = pb.started;
    return {
      provider: createPocketbaseProvider(c),
      identity,
      ...(own?.pid() ? { serverPid: own.pid() } : {}),
      close: async () => {
        if (!own) return;
        own.stop();
        // ks-flow's own PocketBase takes the same port when it starts: wait until this one is gone.
        for (let i = 0; i < 50 && (await pocketbaseUp(c.pocketbaseUrl)); i++) await sleep(200);
      },
    };
  };

  /** A PocketBase server a killed move left running: stopped when it is one (its command names pocketbase). */
  const stopServer = (pid: number): void => {
    if (!processAlive(pid)) return;
    try {
      const cmd = execFileSync('/bin/ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', timeout: 3_000 });
      if (/pocketbase/.test(cmd)) process.kill(pid, 'SIGTERM');
    } catch {
      /* gone */
    }
  };

  const stop = async (): Promise<Outcome & { wasRunning?: boolean }> => {
    // Was ks-flow running before this stop? The same looks as the check after it (and as `ks-flow status`): the
    // launchd agent loaded, or something answering on the door's or the board's port. An undo starts it again only then.
    const wasRunning = launchdLoaded() || (await portListening(cfg.doorPort)) || (await portListening(cfg.boardPort));
    const r = runKsFlow('stop');
    if (r.code !== 0) return { ok: false, why: `"ks-flow stop" ended with ${r.code}` };
    for (let i = 0; i < 40; i++) {
      const agent = launchdLoaded();
      const door = await portListening(cfg.doorPort);
      const board = await portListening(cfg.boardPort);
      if (!agent && !door && !board) return { ok: true, wasRunning };
      if (i === 39) {
        return {
          ok: false,
          why: agent
            ? `the launchd agent ${DAEMON_LABEL} is still loaded`
            : door
              ? `something still answers on the door's port ${cfg.doorPort}`
              : `something still answers on the board's port ${cfg.boardPort}`,
        };
      }
      await sleep(500);
    }
    return { ok: false, why: 'it did not stop' };
  };

  const start = async (): Promise<Outcome> => {
    const r = runKsFlow('start');
    if (r.code !== 0) return { ok: false, why: `"ks-flow start" ended with ${r.code}` };
    for (let i = 0; i < 20; i++) {
      if (launchdLoaded()) return { ok: true };
      await sleep(500);
    }
    return { ok: false, why: `the launchd agent ${DAEMON_LABEL} is not loaded` };
  };

  // SIGINT, SIGTERM and SIGHUP undo the move (lib/store-switch.ts); Ctrl-C at a prompt too.
  const signals = statusOnly ? null : moveSignals();
  const question = (q: string): Promise<string> =>
    new Promise((res) => {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.on('SIGINT', () => {
        rl.close();
        signals?.prompt();
      });
      rl.question(q, (a) => {
        rl.close();
        res(a);
      });
    });

  const outboxDir = join(DATA_DIR, 'outbox');
  const deps: MoveDeps = {
    dataDir: DATA_DIR,
    self,
    projectId,
    schemaVersion: SCHEMA_VERSION,
    running,
    envPath: ENV_PATH,
    readEnv: () => {
      try {
        return readFileSync(ENV_PATH, 'utf8');
      } catch {
        return null;
      }
    },
    writeEnv: (text) => writeKeepingMode(ENV_PATH, text),
    envIsLink: () => isLink(ENV_PATH),
    exists: existsSync,
    outboxWaiting: () => outboxCount(outboxDir),
    open,
    stop,
    start,
    stopServer,
    isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
    confirm: async (q) => /^y(es)?$/i.test((await question(q)).trim()),
    ask: question,
    now: () => new Date(),
    say: (l) => console.log(l),
    alive: processAlive,
    ...(signals ? { control: signals.control } : {}),
  };
  const status: StatusDeps = {
    dataDir: DATA_DIR,
    running,
    envPath: ENV_PATH,
    readEnv: deps.readEnv,
    alive: processAlive,
    // One short read, never a server started: on PocketBase only while ks-flow runs it.
    readStore: async () => {
      try {
        if (running.kind === 'pocketbase' && !(await pocketbaseUp(cfgFor(running).pocketbaseUrl))) return { error: 'PocketBase does not answer (ks-flow is not running)' };
        const s = await open(running);
        const dev = s.provider.devices();
        const [left, port] = await within(5_000, Promise.all([dev.getMeta('left'), dev.getMeta('port')]), 'the store');
        await s.close();
        return { left: parseLeft(left), port };
      } catch (e) {
        return { error: (e as Error)?.message ?? String(e) };
      }
    },
  };
  const r = await runStoreSwitch(argv, { ...deps, status });
  for (const l of r.out) console.log(l);
  for (const l of r.err) console.error(l);
  return r.code;
}

main().then(
  (code) => process.exit(code),
  (e) => {
    console.error(`ks-flow: ${(e as Error)?.message ?? e}`);
    process.exit(1);
  },
);
