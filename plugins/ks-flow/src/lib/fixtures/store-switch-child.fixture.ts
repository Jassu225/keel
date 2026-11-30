// lib/fixtures/store-switch-child.fixture.ts — a store move in a process of its
// own, for the tests that stop it with a signal or kill it (lib/store-move.test.ts).
// It is never built (tsconfig.json leaves *.fixture.ts out) and never run by
// anything but those tests. Stop and start are fakes that only write a line into
// <data>/calls.log: nothing here touches launchd, a real store, a real data
// folder or a real .env. The stores are files in MOVE_STORES (lib/fixtures/move-kit.test.ts
// FileDocDb), so what the process wrote before it died is still there after.
//
// Environment:
//   MOVE_DATA      the data folder (its .env, store-switch.json, the lock)
//   MOVE_STORES    the folder of plain.json and part.json
//   MOVE_PAUSE     "<act>:<about|done>" or "prompt:confirm" / "prompt:ask": the
//                  process prints "PAUSED <that>" and waits there for ever
//   MOVE_RUNNING   "pocketbase" (default) or "firestore": the store it runs on
// Arguments: what `ks-flow store-switch` takes (--go, --back, --carry-this-store).
// Last line on stdout: "RESULT <json of the CliResult>".
import { appendFileSync } from 'node:fs';
import { join } from 'node:path';
import { moveSignals, runStoreSwitch, type MoveDeps } from '../store-switch.js';
import { FS, mac, PB, stores } from './move-kit.test.js';

const data = process.env.MOVE_DATA!;
const pause = process.env.MOVE_PAUSE ?? '';
const m = mac({ dir: data, s: stores(process.env.MOVE_STORES!), running: process.env.MOVE_RUNNING === 'firestore' ? FS : PB, fresh: false });
const calls = join(data, 'calls.log');
/** Wait here for ever (a timer keeps the process alive): the test sends the signal. */
const hold = (what: string): Promise<never> => {
  process.stdout.write(`PAUSED ${what}\n`);
  setInterval(() => undefined, 60_000);
  return new Promise<never>(() => undefined);
};
const signals = moveSignals(process, (l) => process.stderr.write(`${l}\n`));
const deps: MoveDeps = {
  ...m.deps,
  stop: async () => {
    appendFileSync(calls, 'stop\n');
    return { ok: true };
  },
  start: async () => {
    appendFileSync(calls, 'start\n');
    return { ok: true };
  },
  say: (l) => process.stdout.write(`${l}\n`),
  now: () => new Date(),
  confirm: async () => (pause === 'prompt:confirm' ? hold(pause) : true),
  ask: async () => (pause === 'prompt:ask' ? hold(pause) : 'yes'),
  alive: undefined,
  control: signals.control,
  checkpoint: async (act, state) => {
    if (`${act}:${state}` === pause) await hold(pause);
  },
};
const status = { dataDir: data, running: deps.running, envPath: deps.envPath, readEnv: deps.readEnv, readStore: async () => ({ left: null, port: null }) };
runStoreSwitch(process.argv.slice(2), { ...deps, status }).then(
  (r) => {
    process.stdout.write(`RESULT ${JSON.stringify(r)}\n`);
    process.exit(r.code);
  },
  (e) => {
    process.stdout.write(`RESULT ${JSON.stringify({ code: 99, out: [], err: [String((e as Error)?.stack ?? e)] })}\n`);
    process.exit(99);
  },
);
