// lib/device-run.ts — `ks-flow device-run` and `ks-flow commands`, the core
// behind device-cli.ts (the message board; lib/device-commands.ts).
//
// A command for a linked device is a call to that device's door
// (`command.post`; lib/peer/cli-call.ts). When the device does not answer, the
// call waits in the away queue (15 minutes, then it is dropped) and the CLI
// ends with exit 4. A command for this device itself cannot go to its own door:
// the door only accepts a linked device's token, and a device is not linked
// with itself. It goes into this device's own store, and an event in
// events.jsonl names its uid and tells the daemon to read it now (no timer reads
// the store): the daemon runs only a command that was handed to it this way or
// through its door. The event waits in the file while the daemon is down and is
// read when it starts.
//
// `--wait` follows the command: the target's `commands` topic in the mirror file
// peers/<id>/commands.json (the daemon's follower keeps it), or, for this
// device, its own store.
//
// Exit: 0 posted, or finished ok; 1 the command failed, was refused or expired;
// 2 usage, or it could not be posted; 3 `--wait` ran out; 4 queued: the device
// is away.
import { randomUUID } from 'node:crypto';
import type { DeviceCommandDoc, DeviceDoc, DeviceStore } from './db/types.js';
import { COMMANDS, commandDigest, isCommandName } from './device-commands.js';
import { findDevice } from './device-list.js';
import { type DaemonEvent } from './events-append.js';
import { COMMAND_TTL_MS } from './peer/away-queue.js';
import { callLinked } from './peer/cli-call.js';
import type { Fetch } from './peer/client.js';
import { readPeers, readTopic } from './peer/files.js';
import { PeerError } from './peer/protocol.js';
import type { CliResult } from './link-cli.js';

export const TERMINAL = new Set(['ok', 'failed', 'refused', 'expired']);

const done = (code: number, out: string[] = [], err: string[] = []): CliResult => ({ code, out, err });

/** The value after a flag, or undefined. */
export function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
}

/** Positional arguments (flags and their values left out). */
export function positional(args: string[], valued: string[]): string[] {
  const out: string[] = [];
  for (let i = 0; i < args.length; i++) {
    if (valued.includes(args[i])) {
      if (i + 1 < args.length && !args[i + 1].startsWith('--')) i++;
      continue;
    }
    if (!args[i].startsWith('--')) out.push(args[i]);
  }
  return out;
}

export function deviceTitle(d: Pick<DeviceDoc, 'deviceId' | 'label' | 'name' | 'defaultName'>): string {
  return `${d.label ? `${d.label} · ` : ''}${d.name || d.defaultName || d.deviceId}`;
}

export const RUN_USAGE = `usage: ks-flow device-run <device> <command> [<ticket|dir|unit>] [--from <who>] [--note <why>] [--wait [<s>]] [--json]\ncommands:\n${Object.entries(COMMANDS)
  .map(([n, d]) => `  ${n.padEnd(16)} ${d}`)
  .join('\n')}`;

export interface RunOptions {
  dataDir: string;
  self: { deviceId: string };
  /** This device and the linked ones (device-list.ts `knownDevices`). */
  devices: readonly DeviceDoc[];
  /** This device's own store: the target of a command for this device, and what `--wait` reads for it. */
  store: Pick<DeviceStore, 'addDeviceCommandOnce' | 'getDeviceCommands' | 'getDeviceCommand'>;
  /** Tell this device's daemon something (events.jsonl). */
  event: (ev: DaemonEvent) => void;
  env?: { KS_COMMAND_FROM?: string };
  fetch?: Fetch;
  /** How long one call to a door may take. */
  callTimeoutMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  /** How often `--wait` looks (default 500 ms for a mirror file, 1 s for the own store). */
  pollMs?: number;
}

/** Build the command document from the arguments, or an error sentence. */
function buildDoc(rest: string[], target: DeviceDoc, selfId: string, env: RunOptions['env'], now: number): { doc: DeviceCommandDoc; arg: string | undefined } | string {
  const [, command, arg] = positional(rest, ['--from', '--note', '--wait']);
  if (!isCommandName(command)) return `unknown command "${command}" (one of: ${Object.keys(COMMANDS).join(', ')})`;
  const args: DeviceCommandDoc['args'] = {};
  if (command === 'start-ticket' || command === 'restart-session') {
    if (!arg) return `${command} needs a ticket (KAR-123)`;
    args.ticket = arg;
  } else if (command === 'new-session') {
    if (!arg) return 'new-session needs an absolute folder on that device';
    args.dir = arg;
  } else if (command === 'backup' && arg) args.unit = arg;
  return {
    arg,
    doc: {
      uid: randomUUID(),
      to: target.deviceId,
      from: { deviceId: selfId, by: flag(rest, '--from') || env?.KS_COMMAND_FROM || 'cli' },
      command,
      args,
      note: flag(rest, '--note') ?? null,
      createdAt: new Date(now).toISOString(),
      status: 'queued',
    },
  };
}

/** `ks-flow device-run <device> <command> [<arg>] …`. */
export async function runDeviceCommand(rest: string[], o: RunOptions): Promise<CliResult> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const json = rest.includes('--json');
  const [deviceKey, command] = positional(rest, ['--from', '--note', '--wait']);
  if (!deviceKey || !command) return done(2, [], [RUN_USAGE]);
  if (!isCommandName(command)) return done(2, [], [`unknown command "${command}" (one of: ${Object.keys(COMMANDS).join(', ')})`]);
  const target = findDevice(o.devices, deviceKey, o.self.deviceId);
  if (!target) {
    const names = o.devices.filter((d) => !d.forgotten).map((d) => `${d.label ?? '?'} ${d.name || d.defaultName}`);
    return done(2, [], [`no device "${deviceKey}" (devices: ${names.join(', ')})`]);
  }
  const built = buildDoc(rest, target, o.self.deviceId, o.env, now());
  if (typeof built === 'string') return done(2, [], [built]);
  const { doc, arg } = built;
  const name = deviceTitle(target);
  const own = target.deviceId === o.self.deviceId;
  const what = `${command}${arg ? ` ${arg}` : ''}`;

  // Post it.
  if (own) {
    try {
      await o.store.addDeviceCommandOnce(doc);
    } catch (e) {
      return done(2, [], [`can't post the command (${(e as Error).message})`]);
    }
    try {
      o.event({ kind: 'Commands', uid: doc.uid, digest: commandDigest(doc) });
    } catch {
      /* without the event the daemon is not told: the row is refused as not handed over (an event only fails to be written when the data folder is not writable) */
    }
  } else {
    try {
      const sent = await callLinked({
        dataDir: o.dataDir,
        selfId: o.self.deviceId,
        deviceId: target.deviceId,
        op: 'command.post',
        args: { doc: doc as unknown as Record<string, unknown> },
        queue: true,
        expiresAt: new Date(Date.parse(doc.createdAt) + COMMAND_TTL_MS).toISOString(),
        fetch: o.fetch,
        timeoutMs: o.callTimeoutMs,
      });
      if (sent.queued) {
        if (json) return done(4, [JSON.stringify({ posted: false, queued: true, ...doc }, null, 2)]);
        return done(4, [`${name} is away: ${what} is queued (${doc.uid}). It goes out when the device is back, within 15 minutes; after that it is dropped.`]);
      }
    } catch (e) {
      const why = e instanceof PeerError && e.code === 'not_linked' ? `this device is not linked with ${name}: link the two Macs first (ks-flow link --offer)` : `${name} did not take the command: ${(e as Error).message}`;
      return done(2, [], [why]);
    }
  }

  if (!rest.includes('--wait')) {
    if (json) return done(0, [JSON.stringify({ posted: true, ...doc }, null, 2)]);
    return done(0, [`posted ${what} for ${name} (${doc.uid}); ks-flow commands shows its outcome`]);
  }

  // Follow it.
  const secs = Number(flag(rest, '--wait') ?? 180);
  const waitMs = (Number.isFinite(secs) && secs > 0 ? secs : 180) * 1000;
  const end = now() + waitMs;
  // Its own command is one document in the store: read that one, every two seconds. Another device's is a file on disk: look at it twice a second.
  const every = o.pollMs ?? (own ? 2_000 : 500);
  let last: DeviceCommandDoc = doc;
  let finished = false;
  for (;;) {
    let c: DeviceCommandDoc | undefined;
    if (own) c = (await o.store.getDeviceCommand(o.self.deviceId, doc.uid).catch(() => null)) ?? undefined;
    else c = readTopic(o.dataDir, target.deviceId, 'commands')[doc.uid] as unknown as DeviceCommandDoc | undefined;
    if (c) {
      last = { ...doc, ...c, uid: doc.uid };
      if (TERMINAL.has(last.status)) {
        finished = true;
        break;
      }
    }
    if (now() >= end) break;
    await sleep(every);
  }
  if (json) return done(!finished ? 3 : last.status === 'ok' ? 0 : 1, [JSON.stringify({ finished, ...last }, null, 2)]);
  if (finished) return done(last.status === 'ok' ? 0 : 1, [`${name}: ${command} ${last.status}: ${last.message ?? ''}`]);
  return done(3, [`${name}: ${command} still ${last.status} after ${waitMs / 1000}s (${doc.uid}); ks-flow commands shows it when it ends`]);
}

function describe(c: DeviceCommandDoc, names: Map<string, string>): string {
  const arg = c.args?.ticket ?? c.args?.dir ?? c.args?.unit ?? '';
  const to = names.get(c.to) ?? c.to.slice(0, 8);
  return `${c.createdAt.slice(0, 16).replace('T', ' ')}  ${c.from?.by ?? '?'} → ${to}: ${c.command}${arg ? ` ${arg}` : ''}  [${c.status}]${c.message ? ` ${c.message}` : ''}`;
}

/**
 * The newest commands: this device's own rows (`to == self`, from its store)
 * and every linked device's `commands` topic (the commands that device was asked
 * to run, from the mirror files), newest first.
 */
export async function listCommands(rest: string[], o: Pick<RunOptions, 'dataDir' | 'self' | 'devices' | 'store' | 'now'>): Promise<CliResult> {
  const limit = Math.max(1, Math.min(200, Number(flag(rest, '--limit') ?? 20) || 20));
  let cmds: DeviceCommandDoc[];
  try {
    cmds = await o.store.getDeviceCommands(o.self.deviceId);
  } catch (e) {
    return done(2, [], [`can't read the store (${(e as Error).message})`]);
  }
  const seen = new Set(cmds.map((c) => c.uid));
  for (const p of readPeers(o.dataDir, (o.now ?? Date.now)()).peers) {
    for (const [uid, d] of Object.entries(p.topics.commands ?? {})) {
      if (!seen.has(uid)) {
        seen.add(uid);
        cmds.push({ ...(d as unknown as DeviceCommandDoc), uid });
      }
    }
  }
  cmds.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  cmds = cmds.slice(0, limit);
  if (rest.includes('--json')) return done(0, [JSON.stringify({ self: o.self.deviceId, commands: cmds }, null, 2)]);
  const names = new Map(o.devices.map((d) => [d.deviceId, d.label ?? (d.name || d.defaultName || d.deviceId.slice(0, 8))]));
  return done(0, [cmds.length ? cmds.map((c) => describe(c, names)).join('\n') : 'no commands yet']);
}
