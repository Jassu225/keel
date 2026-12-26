#!/usr/bin/env node
// data-cli.ts — `keel board data …`: a plugin's records in the board's shared store, so a plugin
// never holds the store's key (docs/keel-plugins.md "Data: `data`"; the command is lib/plugin-data.ts):
//
//   keel board data add <plugin>/<collection> --project <id> [--device <id>]   JSON object on stdin
//   keel board data update <plugin>/<collection> <uid> [--project <id>]        patch on stdin
//   keel board data get <plugin>/<collection> <uid> [--project <id>]
//   keel board data list <plugin>/<collection> [--project <id>] [--device <id>] [--since <iso>] [--limit <n>]
//
// All print JSON. Exit: 0 ok; 1 refused (bad input, the plugin is not switched on in the project or
// does not declare the collection, data too big); 2 the store can't answer (or writes are off here).
import { existsSync, readFileSync } from 'node:fs';
import { dataDir, loadConfig } from './lib/config.js';
import { createProvider } from './lib/db/index.js';
import { deviceIdentity } from './lib/device.js';
import { defaultLocations } from './lib/plugin-jobs.js';
import { runData, DATA_USAGE } from './lib/plugin-data.js';
import { collectionProblem } from './lib/plugin-records-check.js';
import { readTracked, resolveProjectArg, trackedProjects } from './lib/projects.js';
import { storeWriteBlock, storeWriteWaits } from './lib/versioning.js';

function fail(code: number, msg: string): never {
  console.error(`keel-board: ${msg}`);
  process.exit(code);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  if (!argv.length || argv[0] === '--help' || argv[0] === '-h') fail(1, DATA_USAGE);
  const cfg = loadConfig(); // <dataDir>/.env first: a pinned KEEL_DEVICE_ID must name this device
  const dir = dataDir();
  const self = deviceIdentity(dir);
  const tracked = readTracked(dir);
  const provider = createProvider(cfg);
  const loc = defaultLocations();
  const outbox = provider.outbox?.();
  const code = await (async () => {
    const r = await runData(argv, {
      store: provider.devices(),
      selfId: self.deviceId,
      stdin: () => {
        try {
          return readFileSync(0, 'utf8');
        } catch {
          return ''; // no stdin (a terminal that was closed): "nothing on stdin" says it
        }
      },
      project: (arg) => {
        const p = resolveProjectArg(arg, trackedProjects(tracked));
        const mine = p ? Object.values(tracked).filter((e) => e.id === p.id) : [];
        const root = (mine.find((e) => existsSync(e.root)) ?? mine[0])?.root;
        return p && root ? { id: p.id, root } : null;
      },
      collectionProblem: (plugin, collection, root) => collectionProblem(plugin, collection, root, loc),
      // A wait for the daemon's first settings read is not a block: the outbox queues what is written then.
      writeBlock: () => (storeWriteWaits(dir) ? null : storeWriteBlock(dir)),
      pending: () => outbox?.pending() ?? 0,
      now: () => new Date(),
    });
    if (r.out !== undefined) console.log(r.out);
    if (r.err) console.error(`keel-board: ${r.err}`);
    return r.code;
  })();
  process.exit(code);
}

main().catch((e) => fail(2, (e as Error).message));
