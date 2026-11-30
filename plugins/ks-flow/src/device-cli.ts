#!/usr/bin/env node
// device-cli.ts — this device, the devices it is linked with, and the cards'
// owners (one ks-flow board for several devices):
//
// No command here starts a PeerNet or reads another device's row from a store.
// They read this device's own store, the files the daemon keeps in the data
// folder (device.json, devices.json, links.json without its tokens, the mirror
// of each linked device in peers/<id>/, the away queue), and call a linked
// device's door with its token (lib/peer/cli-call.ts).
//
//   ks-flow device-id [--json]          this device's id (KS_DEVICE_ID, else the
//                                       stored ks.KS_DEVICE_ID, else the daemon's
//                                       device.json, else generated); --json:
//     { deviceId, defaultName, source: env | config | hardware | hostname | device.json,
//       hardwareMatches: the id is this machine's hardware id (null: none) }
//   ks-flow card-owner <unit> [--json]  which device a card is on:
//     { unitId, exists, deviceId, device, self, selfName, local,
//       ownerHasWorktree, ownerHasLiveSession, ownerLastSeenAt, ownerForgotten,
//       decision: none | refuse | move, message }
//   ks-flow card-move <unit> [--json]   move the card to this device, when its
//                                       owner no longer has its worktree or a
//                                       live session (else refuse): the owner is
//                                       asked to release it (queued while it is
//                                       away) and this device's daemon writes it
//   ks-flow devices [--json] [--live]   every device on the board (this device
//                                       first, then by label), from the daemon's
//                                       cache <dataDir>/devices.json (instant,
//                                       offline; built from the link files when it
//                                       is missing), or built from this device's
//                                       store row and the link files with --live;
//                                       --json:
//     { source: cache | store, updatedAt: the cache's last write (store: now),
//       self: <this deviceId>,
//       devices: [{ label, name, deviceId, lastSeenAt, self, master, forgotten,
//                   stale (not seen for 5 min, against now), sessions }] }
//   ks-flow peers [--md|--json]         every running Claude session on every
//                                       device (lib/peers.ts): device, peer name,
//                                       ticket and title, state (working, idle,
//                                       waiting on you, last seen …), address
//                                       (bridge:<Remote Control id>), tmux pane,
//                                       started; this device's row from its store
//                                       (the daemon's cache when the store can't
//                                       answer), the linked devices' from their
//                                       mirror files. --md: a Markdown table; --json:
//     { source: store | cache, updatedAt, self,
//       rows: [{ device: { deviceId, label, name, self, stale, lastSeenAt },
//                session: PeerSession | null (a device with none), state,
//                address, you (this is the asking session: $CLAUDE_PID) }] }
//   ks-flow device-run <device> <command> [<ticket|dir|unit>] [--from <who>]
//                      [--note <why>] [--wait [<seconds>]] [--json]
//                                       the message board (lib/device-commands.ts):
//                                       ask <device>'s daemon (its label A/B, name,
//                                       id, or "self") to run one command: ping,
//                                       start-ticket <KAR-123|URL>, new-session
//                                       <absolute dir on that device>,
//                                       restart-session <KAR-123>, backup [<unit>].
//                                       --from: who asks (your peer name;
//                                       default $KS_COMMAND_FROM, else "cli").
//                                       --wait: until it finishes (default 180 s)
//                                       and print the outcome. A device that is
//                                       away: the command is queued (15 min).
//   ks-flow commands [--limit <n>] [--json]   the newest commands: this device's
//                                       own and every linked device's
//   ks-flow link --offer | link <code> | link --list | unlink <device> [--forget]
//                                       link two devices (lib/link-cli.ts); the
//                                       three that change links need a terminal
//                                       (or --yes once a person agreed);
//                                       unlink also asks y/N first (not with --yes)
//
// Exit: 0 answered / moved / nothing to move / the command ran (or was posted);
// 1 card-move refused, or the command failed, was refused or expired, or a link
// request failed; 2 usage, or the store can't answer; 3 --wait ran out while it
// was still queued or running; 4 device-run: the device is away, the command is
// queued.
import { createInterface } from 'node:readline';
import { dataDir, loadConfig } from './lib/config.js';
import { createProvider } from './lib/db/index.js';
import { deviceIdentity, resolveDeviceId } from './lib/device.js';
import { cardMoveOverFiles, cardOwnerOverFiles, startDecision } from './lib/card-owner.js';
import { knownDevices } from './lib/device-list.js';
import { devicesText, devicesView, peersText, peersView } from './lib/device-views.js';
import { appendDaemonEvent } from './lib/events-append.js';
import { listCommands, runDeviceCommand } from './lib/device-run.js';
import { runLinkCommand, type CliResult } from './lib/link-cli.js';
import type { DeviceDoc } from './lib/db/types.js';

const READ_TIMEOUT_MS = 10_000;

function fail(code: number, msg: string): never {
  console.error(`ks-flow: ${msg}`);
  process.exit(code);
}

function timed<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer in ${READ_TIMEOUT_MS / 1000}s`)), READ_TIMEOUT_MS).unref()),
  ]);
}

/** A y/N question on the terminal (the prompt goes to stderr, so `--json` output stays clean). Only "y" or "yes" is yes. */
function askYesNo(question: string): Promise<boolean> {
  const rl = createInterface({ input: process.stdin, output: process.stderr });
  return new Promise((resolve) => {
    rl.question(question, (a) => {
      rl.close();
      resolve(/^\s*y(es)?\s*$/i.test(a));
    });
    rl.once('close', () => resolve(false));
  });
}

/** Print a command's lines and leave with its code (after stdout drained). */
function finish(r: CliResult): never {
  for (const l of r.out) console.log(l);
  for (const l of r.err) console.error(l.startsWith('usage:') ? l : `ks-flow: ${l}`);
  process.exit(r.code);
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const unit = rest.find((a) => !a.startsWith('-'));
  loadConfig(); // <dataDir>/.env first: a KS_DEVICE_ID pinned there must name this device
  const self = deviceIdentity(dataDir());
  const dir = dataDir();
  /** This device's own store, opened once and only by the commands that need it. */
  let opened: ReturnType<ReturnType<typeof createProvider>['devices']> | null = null;
  const store = () => (opened ??= createProvider(loadConfig(), { deviceId: self.deviceId }).devices());
  const ownRecord = (): Promise<DeviceDoc | null> => timed(store().getDevice(self.deviceId));

  if (cmd === 'device-id') {
    if (json) {
      const r = resolveDeviceId();
      const source = r.deviceId === self.deviceId ? r.source : 'device.json';
      const hardwareMatches = r.hardwareId ? r.hardwareId === self.deviceId : null;
      console.log(JSON.stringify({ ...self, source, hardwareMatches }));
    } else console.log(self.deviceId);
    process.exit(0);
  }
  if (cmd === 'devices') {
    const now = Date.now();
    const v = await devicesView({ dataDir: dir, self, readOwn: ownRecord, now, live: rest.includes('--live') });
    console.log(json ? JSON.stringify(v, null, 2) : devicesText(v, now));
    process.exit(0);
  }
  if (cmd === 'peers') {
    const now = Date.now();
    const pid = Number(process.env.CLAUDE_PID);
    const r = await peersView({ dataDir: dir, self, readOwn: ownRecord, now, callerPid: Number.isInteger(pid) && pid > 0 ? pid : null });
    if ('error' in r) fail(2, r.error);
    console.log(json ? JSON.stringify(r.view, null, 2) : peersText(r.view, rest.includes('--md') ? 'md' : 'text', now));
    process.exit(0);
  }
  if (cmd === 'link' || cmd === 'unlink') {
    finish(await runLinkCommand(cmd, rest, { dataDir: dir, self, isTTY: !!process.stdin.isTTY, readOwn: () => ownRecord().catch(() => null), confirm: askYesNo }));
  }
  if (cmd === 'device-run' || cmd === 'commands') {
    const devices = await knownDevices({ dataDir: dir, self, readOwn: () => ownRecord().catch(() => null) });
    const o = { dataDir: dir, self, devices, store: store() };
    if (cmd === 'commands') finish(await listCommands(rest, o));
    finish(await runDeviceCommand(rest, { ...o, event: (ev) => appendDaemonEvent(dir, ev), env: process.env }));
  }
  if (cmd !== 'card-owner' && cmd !== 'card-move') fail(2, 'usage: device-cli.js {device-id|devices|peers|device-run|commands|link|unlink|card-owner <unit>|card-move <unit>} [--json]');
  if (!unit) fail(2, `usage: ks-flow ${cmd} <unit> [--json]`);

  const cards = store();
  const base = async () => ({
    dataDir: dir,
    self,
    store: cards,
    devices: await knownDevices({ dataDir: dir, self, readOwn: () => ownRecord().catch(() => null) }),
    event: (ev: Parameters<typeof appendDaemonEvent>[1]) => appendDaemonEvent(dir, ev),
  });
  if (cmd === 'card-owner') {
    let info;
    try {
      info = (await timed(cardOwnerOverFiles(unit, await base()))).info;
    } catch (e) {
      fail(2, `can't read the store (${(e as Error).message})`);
    }
    const d = startDecision(info);
    if (json) console.log(JSON.stringify({ ...info, decision: d.action, message: d.message }, null, 2));
    else console.log(d.message);
    process.exit(0);
  }

  let res;
  try {
    res = await timed(cardMoveOverFiles(unit, await base()));
  } catch (e) {
    fail(2, `can't move the card (${(e as Error).message})`);
  }
  // Refused: the owner still works the card, or it did not release it (still in use there, not linked).
  const refused = !res.moved && startDecision(res.info).action !== 'none';
  if (json) console.log(JSON.stringify({ moved: res.moved, refused, message: res.message, ...res.info, ...(res.queued ? { queued: true } : {}) }, null, 2));
  else console.log(res.message);
  process.exit(refused ? 1 : 0);
}

main().catch((e) => fail(2, (e as Error).message));
