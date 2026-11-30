#!/usr/bin/env node
// port-store.ts — `ks-flow port-store export | import | unmark | mark | recopy`: copy a store's
// rows into a bundle folder and from a bundle into the store this device is set
// up to use (docs/ks-flow-links-spec.md sections 10, 13 and 14; the logic and
// its tests are lib/port-store.ts and lib/first-copy.ts).
//
//   ks-flow port-store export [--own] [--out <dir>] [--orphans <deviceId>]
//   ks-flow port-store import <bundle> [--write] [--force] [--as <deviceId>]
//   ks-flow port-store unmark [--yes]
//   ks-flow port-store mark [--yes]
//   ks-flow port-store recopy [--yes | --keep-part]
//
// On Firestore: `export` without --own reads the flat layout at the database
// root (the old shared data 0.9 wrote); `export --own` reads this device's part
// (`ksFlowDevices/<deviceId>/…`); `import` writes this device's part; `unmark`
// puts the flat meta/settings data format and version back to what they were
// before the mark, so a Mac on 0.9 writes there again, and no 0.10 daemon marks
// it again; `mark` makes the mark by hand (both need a terminal or --yes);
// `recopy` copies the flat layout into this device's part again after this Mac
// ran 0.9 after its first copy (lib/recopy.ts: ks-flow stopped, a typed yes at
// a terminal; with --yes and no terminal only when it removes nothing and
// replaces no newer row); `recopy --keep-part` is the other way out of the same
// hold: it copies nothing, writes `meta/port.recopiedAt` after a typed yes at a
// terminal (never --yes), and says that what 0.9 wrote since the copy stays only
// in the old layout.
//
// Export never changes the store it reads. Import is a dry run unless --write,
// and --write needs this device's daemon stopped ("ks-flow stop"). The store is
// the one <dataDir>/.env names. PocketBase belongs to the daemon: when it is not
// running (the daemon is stopped), this command starts the same server on its own
// port for the length of the run and stops it again.
//
// Exit: 0 done, a dry run, or nothing to do; 1 refused, or rows not found
// after the write; 2 usage or the store cannot be opened.
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createInterface } from 'node:readline';
import { dataDir, loadConfig, readProjectConf } from './lib/config.js';
import { detectBuild } from './lib/build-info.js';
import { allowCopyWrites } from './lib/copy-gate.js';
import { createProvider } from './lib/db/index.js';
import { createFirestoreProvider } from './lib/db/providers/firestore.js';
import { deviceIdentity } from './lib/device.js';
import { ksPluginRoot } from './lib/ksroot.js';
import { POCKETBASE_DATA } from './lib/paths.js';
import { portListening } from './lib/peer/door-publish.js';
import { startPocketbase } from './lib/pbserver.js';
import { DAEMON_LABEL, daemonSign, runPortStore, storeIdentity, USAGE } from './lib/port-store.js';
import { runKeepPart, runRecopy, type RecopyDeps } from './lib/recopy.js';
import { SCHEMA_VERSION } from './lib/versioning.js';

function fail(code: number, msg: string): never {
  console.error(`ks-flow: ${msg}`);
  process.exit(code);
}

/** `launchctl print gui/<uid>/<label>`: its output, or null when the agent is not loaded. */
function launchctlPrint(): string | null {
  try {
    return execFileSync('launchctl', ['print', `gui/${process.getuid?.() ?? 0}/${DAEMON_LABEL}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5_000 });
  } catch {
    return null;
  }
}

async function pocketbaseUp(url: string): Promise<boolean> {
  try {
    return (await fetch(`${url}/api/health`, { signal: AbortSignal.timeout(2_000) })).ok;
  } catch {
    return false;
  }
}

/** This build's release, found the way the daemon finds it (build.json, the plugin folder, package.json). */
function buildVersion(): string | undefined {
  try {
    const daemonDir = join(dirname(fileURLToPath(import.meta.url)), '..');
    return detectBuild({ daemonDir, findRoot: () => ksPluginRoot('ks-flow'), fallbackVersion: '' }).version || undefined;
  } catch {
    return undefined;
  }
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (argv[0] !== 'export' && argv[0] !== 'import' && argv[0] !== 'unmark' && argv[0] !== 'mark' && argv[0] !== 'recopy') {
    for (const l of USAGE) console.error(l);
    process.exit(2);
  }
  if (process.env.KS_FLOW_DRYRUN === '1') fail(2, 'KS_FLOW_DRYRUN=1 is set: it replaces the store with an empty one in memory. Unset it first.');
  const cfg = loadConfig();
  const dir = dataDir();
  const self = deviceIdentity(dir).deviceId;
  const conf = readProjectConf();
  if (!conf && cfg.dbProvider === 'pocketbase') fail(2, `there is no project.conf in ${dir}: run "ks-flow start" once first.`);
  const projectId = conf?.projectId ?? 'ks-flow';

  // PocketBase is the daemon's child: with the daemon stopped, serve it here for this run.
  let stopPb: (() => void) | null = null;
  if (cfg.dbProvider === 'pocketbase' && !(await pocketbaseUp(cfg.pocketbaseUrl))) {
    const u = new URL(cfg.pocketbaseUrl);
    if (!['127.0.0.1', 'localhost'].includes(u.hostname) || Number(u.port) !== cfg.pocketbasePort) fail(2, `PocketBase is not answering at ${cfg.pocketbaseUrl}.`);
    try {
      stopPb = (await startPocketbase(cfg.pocketbasePort, () => {})).stop;
    } catch (e) {
      fail(2, `could not start PocketBase: ${(e as Error).message}`);
    }
  }

  let code = 2;
  try {
    const provider = createProvider(cfg, { deviceId: self });
    const idOpts = { deviceId: self, projectId, pocketbaseDir: POCKETBASE_DATA, emulatorHost: process.env.FIRESTORE_EMULATOR_HOST };
    const flat =
      cfg.dbProvider === 'firestore'
        ? { provider: createFirestoreProvider(cfg, { deviceId: self, layout: 'flat' }), identity: storeIdentity(cfg, { ...idOpts, layout: 'flat' }) }
        : undefined;
    const sign = () => daemonSign({ launchctl: launchctlPrint, doorPort: cfg.doorPort, listening: (p) => portListening(p) });
    if (argv[0] === 'recopy') {
      const rest = argv.slice(1);
      const keepPart = rest.includes('--keep-part');
      // `--keep-part` needs a typed yes at a terminal: it is not combined with --yes.
      if (rest.some((a) => a !== '--yes' && a !== '--keep-part') || (keepPart && rest.length > 1)) {
        for (const l of USAGE) console.error(l);
        process.exit(2);
      }
      // ks-flow is stopped (checked first): this process is the only writer, and the daemon's own hold must not stop it.
      allowCopyWrites(true);
      const recopyDeps: RecopyDeps = {
        dataDir: dir,
        self,
        projectId,
        provider,
        identity: storeIdentity(cfg, idOpts),
        flat,
        schemaVersion: SCHEMA_VERSION,
        outbox: provider.outbox?.() ?? null,
        isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
        ask: (q) =>
          new Promise((res) => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            rl.question(q, (a) => {
              rl.close();
              res(a);
            });
          }),
        daemonSign: sign,
        log: (l) => console.log(l),
      };
      const r = await (keepPart ? runKeepPart(recopyDeps) : runRecopy(recopyDeps, rest.includes('--yes')));
      for (const l of r.out) console.log(l);
      for (const l of r.err) console.error(l);
      code = r.code;
    } else {
      const r = await runPortStore(argv, {
        dataDir: dir,
        self,
        projectId,
        provider,
        identity: storeIdentity(cfg, idOpts),
        flat,
        isTTY: !!process.stdin.isTTY && !!process.stdout.isTTY,
        confirm: (q) =>
          new Promise((res) => {
            const rl = createInterface({ input: process.stdin, output: process.stdout });
            rl.question(q, (a) => {
              rl.close();
              res(/^y(es)?$/i.test(a.trim()));
            });
          }),
        schemaVersion: SCHEMA_VERSION,
        version: buildVersion(),
        daemonSign: sign,
        log: (l) => console.log(l),
      });
      for (const l of r.out) console.log(l);
      for (const l of r.err) console.error(l);
      code = r.code;
    }
  } catch (e) {
    console.error(`ks-flow: ${(e as Error).message}`);
  } finally {
    stopPb?.();
  }
  process.exit(code);
}

main().catch((e) => fail(2, (e as Error).message));
