#!/usr/bin/env node
// device-cli.ts — this device and the cards' owners (one keel-board board for
// several devices):
//
//   keel board device-id [--json]          this device's id (KEEL_DEVICE_ID, else the
//                                       stored keel.KEEL_DEVICE_ID, else the daemon's
//                                       device.json, else generated); --json:
//     { deviceId, defaultName, source: env | config | hardware | hostname | device.json,
//       hardwareMatches: the id is this machine's hardware id (null: none) }
//   keel board card-owner <unit> [--project <id|name>] [--json]
//                                       which device a card is on:
//     { uid, projectId, unitId, exists, deviceId, device, self, selfName, local,
//       ownerHasWorktree, ownerHasLiveSession, ownerLastSeenAt, ownerForgotten,
//       decision: none | refuse | move, message }
//   keel board card-move <unit> [--project <id|name>] [--json]
//                                       move the card to this device, when its
//                                       owner no longer has its worktree or a
//                                       live session (else refuse)
//     The card is `<project>~<unit>` (docs/ks-flow-multi-project-spec.md D6):
//     the project from --project, else the current folder's (the daemon's
//     <dataDir>/tracked.json), else the only project this Mac follows.
//   keel board projects find --remote <r> [--remote <r>…] [--json]
//                                       the store's projects/<id> row that shares
//                                       a git remote with these (keel project add
//                                       joins its id); --json: the row, or {}
//   keel board devices [--json] [--live|--cache]   every device on the board (this device
//                                       first, then by label), from the daemon's
//                                       cache <dataDir>/devices.json (instant,
//                                       offline; the store when it is missing),
//                                       or from the store with --live; --cache
//                                       never touches the store (exit 2 when there
//                                       is no cache yet), for callers that poll; --json:
//     { source: cache | store, updatedAt: the cache's last store read (store: now),
//       self: <this deviceId>,
//       devices: [{ label, name, deviceId, lastSeenAt, self, master (runs a project's
//                   master), masterProjects, masters (each one's status, by project id),
//                   forgotten, stale (not seen for 5 min, against now), sessions (each: app, unitId,
//                   name, sessionId, plugins, status, projectId, …: lib/db/types.ts PeerSession),
//                   projectPlugins (the Keel plugins switched on in each project on that
//                   Mac, { <projectId>: [names] }; absent until its daemon publishes it) }] }
//   keel board peers [--md|--json]         every running Claude session on every
//                                       device (lib/peers.ts): device, peer name,
//                                       ticket and title, state (working, idle,
//                                       waiting on you, last seen …), address
//                                       (bridge:<Remote Control id>), tmux pane,
//                                       started; from the store, the daemon's
//                                       cache when the store can't answer.
//                                       --md: a Markdown table; --json:
//     { source: store | cache, updatedAt, self,
//       rows: [{ device: { deviceId, label, name, self, stale, lastSeenAt },
//                session: PeerSession | null (a device with none), state,
//                address, you (this is the asking session: $CLAUDE_PID) }] }
//   keel board master-address [--project <id|name>] [--json]
//                                       where to message a project's master (the peers
//                                       data: the row named <project name>-master, else the
//                                       legacy keel-master where it is
//                                       this project's). Exit 1, one line of why, when
//                                       it has no Remote Control address or its device is
//                                       not current ("last seen …"). --json (printed also
//                                       on exit 1):
//     { project, master: { peer, device, address, state, fresh } | null,
//       self: { peer | null, address | null, app: claude | codex | null } (the asking
//               session, $CLAUDE_PID or Codex's $CODEX_THREAD_ID; address = its Remote
//               Control id only),
//       reachable: boolean (the asker can reach the master over Remote Control; = why is null),
//       why: string | null (a Codex asker: "no Remote Control in this app"),
//       restartHelps: boolean (a Claude Code session without its own address, or not found
//               among the sessions, the master current: a restart with Remote Control would
//               make it reachable) }
//                                       Project: --project, else $KEEL_MASTER_PROJECT,
//                                       else the current folder's.
//   keel board device-run <device> <command> [<ticket|dir|unit>] [--project <id|name>]
//                      [--from <who>] [--note <why>] [--wait [<seconds>]] [--auto] [--app claude|codex] [--json]
//                                       the message board (lib/device-commands.ts):
//                                       ask <device>'s daemon (its label A/B, name,
//                                       id, or "self") to run one command: ping,
//                                       start-ticket <KAR-123|URL>, new-session
//                                       <absolute dir on that device>,
//                                       restart-session <KAR-123|unit> [--session <Codex
//                                       thread id>] (--session: replace that Codex session; an
//                                       older daemon refuses it), backup [<unit>],
//                                       auto <unit> on|off (auto-mode for a ticket or
//                                       unit); start-ticket also takes --auto and
//                                       --app claude|codex (the agent to open it in;
//                                       without it the project's default; an older
//                                       daemon refuses the command).
//                                       --project: which project (an id, or a name
//                                       resolved through the store's projects rows);
//                                       needed when that device follows several.
//                                       --from: who asks (your peer name;
//                                       default $KEEL_COMMAND_FROM, else "cli").
//                                       --wait: until it finishes (default 180 s)
//                                       and print the outcome. Firestore only.
//   keel board commands [--limit <n>] [--json]   the newest commands on the board
//   keel board master stop|start [--project <id|name>] [--json]
//                                       keep a project's master stopped (no restarts,
//                                       no scheduled runs), or start it again: writes
//                                       meta/settings.masters[<project>].stopped as the
//                                       board's Settings → Masters does; the project's
//                                       master device's daemon then acts (a stop request
//                                       for the running master; a start plus one catch-up
//                                       Briefing run if a scheduled one was missed).
//                                       Project: --project, else $KEEL_MASTER_PROJECT,
//                                       else the current folder's. Refused when the
//                                       project has no master.
//
// Exit: 0 answered / moved / nothing to move / the command ran (or was posted);
// 1 card-move refused, or the command failed, was refused or expired; 2 usage,
// or the store can't answer; 3 --wait ran out while it was still queued or running.
import { dataDir, loadConfig } from './lib/config.js';
import { createProvider } from './lib/db/index.js';
import { deviceIdentity, resolveDeviceId } from './lib/device.js';
import { cardOwner, moveCard, startDecision } from './lib/card-owner.js';
import { agoText, formatDevices, listDevices, readDevicesCache, refreshRows } from './lib/device-list.js';
import { unitIdsCommand } from './lib/unit-ids.js';
import { masterStopChange } from './lib/master-device.js';
import { formatPeers, formatPeersMarkdown, masterAddress, peerRows, type PeerRow } from './lib/peers.js';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APPS, COMMANDS, isCommandName } from './lib/device-commands.js';
import { grokSessionsDir } from './lib/grok-sessions.js';
import { readClaudeAccount } from './lib/claude-account.js';
import type { DeviceCommandDoc, DeviceDoc, DeviceStore, PeerApp, ProjectDoc } from './lib/db/types.js';
import {
  gitCommonDirOf,
  projectForCli,
  readTracked,
  resolveProjectArg,
  findProjectByRemotes,
  safeCardUid,
  trackedProjects,
  type NamedProject,
} from './lib/projects.js';

const READ_TIMEOUT_MS = 10_000;

function fail(code: number, msg: string): never {
  console.error(`keel-board: ${msg}`);
  process.exit(code);
}

function timed<T>(p: Promise<T>): Promise<T> {
  return Promise.race([
    p,
    new Promise<never>((_, rej) => setTimeout(() => rej(new Error(`no answer in ${READ_TIMEOUT_MS / 1000}s`)), READ_TIMEOUT_MS).unref()),
  ]);
}

/**
 * Who is asking: a Claude Code session ($CLAUDE_PID, set only in Claude's own shells) or a Codex
 * session ($CODEX_THREAD_ID, its session id), or a Grok Build one ($GROK_SESSION_ID; a subagent's is its
 * own, and keel-hook noted the session it works for). Claude's wins, then Codex's: either can be started inside Grok.
 */
function askerIds(): { callerPid: number | null; callerSessionId: string | null; app: PeerApp | null } {
  const pid = Number(process.env.CLAUDE_PID);
  if (Number.isInteger(pid) && pid > 0) return { callerPid: pid, callerSessionId: null, app: 'claude' };
  const thread = process.env.CODEX_THREAD_ID?.trim();
  if (thread) return { callerPid: null, callerSessionId: thread, app: 'codex' };
  const grok = process.env.GROK_AGENT ? process.env.GROK_SESSION_ID?.trim() : undefined;
  if (grok && /^[A-Za-z0-9_-]+$/.test(grok)) {
    let id = grok;
    try {
      id = readFileSync(join(grokSessionsDir(), 'parents', grok), 'utf8').trim() || grok;
    } catch {
      // not a subagent
    }
    return { callerPid: null, callerSessionId: id, app: 'grok' };
  }
  return { callerPid: null, callerSessionId: null, app: null };
}

/**
 * The rows of `keel board peers`: from the store, else the daemon's devices cache
 * (exit 2 when neither answers). `names`: project id → name for the Project column.
 */
async function readPeers(selfId: string, now: number): Promise<{ source: 'store' | 'cache'; updatedAt: string; rows: PeerRow[]; names: Map<string, string> }> {
  const { callerPid, callerSessionId } = askerIds();
  let names = projectNames();
  try {
    const store = createProvider(loadConfig()).devices();
    const devices = await timed(store.getDevices());
    const rows = peerRows(devices, selfId, now, callerPid, readClaudeAccount(), callerSessionId);
    // Names for the Project column, only needed with two or more projects in the rows.
    if (new Set(rows.map((r) => r.session?.projectId).filter(Boolean)).size > 1) names = projectNames(await projectRows(store));
    return { source: 'store', updatedAt: new Date(now).toISOString(), rows, names };
  } catch (e) {
    const cache = readDevicesCache(dataDir());
    if (!cache) fail(2, `can't read the store (${(e as Error).message}) and the daemon has no devices cache yet`);
    return { source: 'cache', updatedAt: cache.updatedAt, rows: peerRows(cache.devices, selfId, now, callerPid, readClaudeAccount(), callerSessionId), names };
  }
}

/**
 * `keel board master-address [--project <id|name>] [--json]`: where to message a
 * project's master (lib/peers.ts masterAddress). Exit 0 when the asking session can
 * reach it (it has an address, its device is current, and the asker has Remote Control
 * where the master is on another Mac), 1 (one line of why) when not, 2 usage / no store.
 */
async function masterAddressCmd(rest: string[], selfId: string, json: boolean): Promise<void> {
  if (rest.includes('--project') && flag(rest, '--project') === undefined) fail(2, '--project needs a project id or name');
  const arg = flag(rest, '--project') ?? (process.env.KEEL_MASTER_PROJECT || undefined);
  const tracked = readTracked(dataDir());
  let rows: NamedProject[] = [];
  if (arg && !resolveProjectArg(arg, trackedProjects(tracked))) {
    try {
      rows = (await projectRows(createProvider(loadConfig()).devices())).map((r) => ({ id: r.uid, name: r.name }));
    } catch {
      rows = [];
    }
  }
  const p = projectForCli({ arg, cwdCommonDir: gitCommonDirOf(process.cwd()), tracked, rows });
  if ('error' in p) fail(2, p.error);
  const peers = await readPeers(selfId, Date.now());
  // A legacy `keel-master` with no project is this one's when this Mac follows only it, or the store's old master project is.
  let legacyProjectId: string | null = null;
  try {
    legacyProjectId = peers.source === 'store' ? ((await timed(createProvider(loadConfig()).devices().getSettings()))?.masterProjectId ?? null) : null;
  } catch {
    legacyProjectId = null;
  }
  const found = masterAddress(peers.rows, p, { followedCount: trackedProjects(tracked).length, legacyProjectId, askerApp: askerIds().app });
  if (json) console.log(JSON.stringify({ project: p.id, ...found }, null, 2));
  else if (!found.why) console.log(`${found.master!.peer}\t${found.master!.address}\t${found.master!.device}\t${found.master!.state}`);
  if (!json && found.why && found.restartHelps) console.error('keel-board: a restart with Remote Control would reach it (restartHelps)');
  if (found.why) {
    console.error(`keel-board: ${found.why}`);
    process.exit(1);
  }
  process.exit(0);
}

/** The store's projects rows, or [] when it can't answer (in time). */
async function projectRows(store: DeviceStore): Promise<ProjectDoc[]> {
  try {
    return await timed(store.getProjects());
  } catch {
    return [];
  }
}

/** Project id → name: this Mac's tracked.json, then the store's rows (when given). */
function projectNames(rows: readonly ProjectDoc[] = []): Map<string, string> {
  const out = new Map<string, string>();
  for (const r of rows) out.set(r.uid, r.name);
  for (const p of trackedProjects(readTracked(dataDir()))) out.set(p.id, p.name);
  return out;
}

async function main(): Promise<void> {
  const [cmd, ...rest] = process.argv.slice(2);
  const json = rest.includes('--json');
  const unit = positional(rest, ['--project'])[0];
  loadConfig(); // <dataDir>/.env first: a KEEL_DEVICE_ID pinned there must name this device
  const self = deviceIdentity(dataDir());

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
    // --cache: the daemon's devices.json and nothing else (never the store, however old the file; no file = exit 2).
    // For callers that run often (a message waiting is checked every minute). Without it: the cache, the store only
    // when there is none; --live: the store.
    if (rest.includes('--cache') && rest.includes('--live')) fail(2, '--cache and --live exclude each other');
    const cache = rest.includes('--live') ? null : readDevicesCache(dataDir());
    if (!cache && rest.includes('--cache')) fail(2, "the daemon has no devices cache yet (<dataDir>/devices.json); it writes one at its next heartbeat");
    let out: { source: 'cache' | 'store'; updatedAt: string; self: string; devices: ReturnType<typeof listDevices> };
    if (cache) {
      out = { source: 'cache', updatedAt: cache.updatedAt, self: self.deviceId, devices: refreshRows(cache.devices, self.deviceId, now) };
    } else {
      const store = createProvider(loadConfig()).devices();
      try {
        const [devices, settings] = await timed(Promise.all([store.getDevices(), store.getSettings()]));
        const list = listDevices(devices, self.deviceId, settings?.masters ?? null, now);
        out = { source: 'store', updatedAt: new Date(now).toISOString(), self: self.deviceId, devices: list };
      } catch (e) {
        fail(2, `can't read the store (${(e as Error).message})`);
      }
    }
    if (json) console.log(JSON.stringify(out, null, 2));
    else console.log(formatDevices(out.devices, now, out.source === 'cache' ? out.updatedAt : null));
    process.exit(0);
  }
  if (cmd === 'peers') {
    const now = Date.now();
    const { source, updatedAt, rows, names } = await readPeers(self.deviceId, now);
    if (json) console.log(JSON.stringify({ source, updatedAt, self: self.deviceId, rows }, null, 2));
    else if (rest.includes('--md')) {
      console.log(formatPeersMarkdown(rows, now, names));
      if (source === 'cache') console.log(`\n(as of ${agoText(updatedAt, now)}: the daemon's cache, the store could not be read)`);
    } else console.log(formatPeers(rows, now, source === 'cache' ? updatedAt : null, names));
    process.exit(0);
  }
  if (cmd === 'master-address') return masterAddressCmd(rest, self.deviceId, json);
  if (cmd === 'device-run') return deviceRun(rest, self.deviceId, json);
  if (cmd === 'commands') return listCommands(rest, self.deviceId, json);
  if (cmd === 'master') return masterCmd(rest, json);
  if (cmd === 'projects') return projectsCmd(rest, json);
  if (cmd !== 'card-owner' && cmd !== 'card-move') fail(2, 'usage: device-cli.js {device-id|devices|peers|master-address|device-run|commands|master stop|start|projects find --remote <r>|card-owner <unit>|card-move <unit>} [--project <id|name>] [--json]');
  if (!unit) fail(2, `usage: keel board ${cmd} <unit> [--project <id|name>] [--json]`);

  const store = createProvider(loadConfig()).devices();
  const uid = await cardUidForCli(store, unit, flag(rest, '--project'));
  if (cmd === 'card-owner') {
    let info;
    try {
      info = await timed(cardOwner(store, self, uid));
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
    res = await timed(moveCard(store, self, uid));
  } catch (e) {
    fail(2, `can't move the card (${(e as Error).message})`);
  }
  const refused = !res.moved && startDecision(res.info).action === 'refuse';
  if (json) console.log(JSON.stringify({ moved: res.moved, refused, message: res.message, ...res.info }, null, 2));
  else console.log(res.message);
  process.exit(refused ? 1 : 0);
}

/**
 * The card a unit names here: `<project>~<unit>`, the project from --project
 * (tracked.json, then the store's rows), else the cwd's, else the only one.
 * Refuses (exit 2) when no project can be chosen.
 */
async function cardUidForCli(store: DeviceStore, unit: string, arg: string | undefined): Promise<string> {
  const tracked = readTracked(dataDir());
  let rows: NamedProject[] = [];
  if (arg && !resolveProjectArg(arg, trackedProjects(tracked))) rows = (await projectRows(store)).map((r) => ({ id: r.uid, name: r.name }));
  const p = projectForCli({ arg, cwdCommonDir: gitCommonDirOf(process.cwd()), tracked, rows });
  if ('error' in p) fail(2, p.error);
  const uid = safeCardUid(p.id, unit.trim());
  if (!uid) fail(2, `not a unit id: ${JSON.stringify(unit)}`);
  return uid;
}

/**
 * `keel board projects find --remote <r>…`: the store's project row sharing a
 * remote, or {} (exit 0); 2 when the store can't answer.
 * `projects list | set-prefix | next-unit | units`: the unit ids (lib/unit-ids.ts).
 */
async function projectsCmd(rest: string[], json: boolean): Promise<void> {
  const [sub, ...pos] = positional(rest, ['--remote', '--at-least']);
  if (sub === 'list' || sub === 'set-prefix' || sub === 'next-unit' || sub === 'units') {
    const atLeast = flag(rest, '--at-least');
    if (rest.includes('--at-least') && atLeast === undefined) fail(2, '--at-least needs a number');
    let store: DeviceStore;
    try {
      store = createProvider(loadConfig()).devices();
    } catch (e) {
      fail(2, `can't open the store (${(e as Error).message})`);
    }
    // timed: a store that never answers is "can't answer" (exit 2), not a hang.
    const res = await timed(unitIdsCommand(store, sub, pos, { json, atLeast })).catch((e: Error) => ({ code: 2, out: undefined, err: `can't reach the store (${e.message})` }));
    if (res.out !== undefined) console.log(res.out);
    if (res.err) console.error(`keel-board: ${res.err}`);
    process.exit(res.code);
  }
  const remotes: string[] = [];
  for (let i = 0; i < rest.length; i++) if (rest[i] === '--remote' && i + 1 < rest.length) remotes.push(rest[++i]);
  if (sub !== 'find' || remotes.length === 0) fail(2, 'usage: keel board projects find --remote <remote> [--remote <remote>…] [--json] | list | set-prefix <id> <PREFIX> | next-unit <id> [--at-least <n>]');
  let rows: ProjectDoc[];
  try {
    rows = await timed(createProvider(loadConfig()).devices().getProjects());
  } catch (e) {
    fail(2, `can't read the store (${(e as Error).message})`);
  }
  const found = findProjectByRemotes(rows, remotes);
  if (json) console.log(JSON.stringify(found ?? {}, null, 2));
  else if (found) console.log(`${found.uid}\t${found.name}`);
  else console.log('no project in the store shares these remotes');
  process.exit(0);
}

/**
 * `keel board master stop|start [--project <id|name>]`: writes the project's
 * `masters[id].stopped` (lib/master-device masterStopChange), in one transaction
 * where the store has them. Exit 0 written or already so; 1 refused (no master);
 * 2 usage or the store can't answer.
 */
async function masterCmd(rest: string[], json: boolean): Promise<void> {
  const sub = positional(rest, ['--project'])[0];
  if (sub !== 'stop' && sub !== 'start') fail(2, 'usage: keel board master stop|start [--project <id|name>] [--json]');
  const stopped = sub === 'stop';
  const store = createProvider(loadConfig()).devices();
  const tracked = readTracked(dataDir());
  const arg = flag(rest, '--project') ?? (process.env.KEEL_MASTER_PROJECT || undefined);
  let rows: NamedProject[] = [];
  if (arg && !resolveProjectArg(arg, trackedProjects(tracked))) rows = (await projectRows(store)).map((r) => ({ id: r.uid, name: r.name }));
  const p = projectForCli({ arg, cwdCommonDir: gitCommonDirOf(process.cwd()), tracked, rows });
  if ('error' in p) fail(2, p.error);
  let result: ReturnType<typeof masterStopChange> | null = null;
  try {
    if (store.raiseVersion) {
      await timed(
        store.raiseVersion((cur) => {
          result = masterStopChange(cur, p.id, stopped, new Date());
          return 'patch' in result ? result.patch : null;
        }),
      );
    } else {
      result = masterStopChange(await timed(store.getSettings()), p.id, stopped, new Date());
      if ('patch' in result) await timed(store.mergeSettings(result.patch));
    }
  } catch (e) {
    fail(2, `can't write the store (${(e as Error).message})`);
  }
  const r = result as ReturnType<typeof masterStopChange> | null;
  if (!r) fail(2, 'the store has no meta/settings yet (is the daemon running? `keel board start`)');
  if ('error' in r) {
    if (json) console.log(JSON.stringify({ project: p.id, ok: false, error: r.error }));
    else console.error(`keel-board: ${r.error}`);
    process.exit(1);
  }
  const message = 'unchanged' in r ? `${p.name}'s master is already ${stopped ? 'stopped' : 'started'}` : `${p.name}'s master is ${stopped ? 'stopped' : 'started'}: its device's daemon acts on it within a minute`;
  if (json) console.log(JSON.stringify({ project: p.id, ok: true, stopped, changed: !('unchanged' in r), message }));
  else console.log(message);
  process.exit(0);
}

/** The value after a flag, or undefined. */
function flag(args: string[], name: string): string | undefined {
  const i = args.indexOf(name);
  return i >= 0 && i + 1 < args.length && !args[i + 1].startsWith('--') ? args[i + 1] : undefined;
}

/** Positional arguments (flags and their values left out). */
function positional(args: string[], valued: string[]): string[] {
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

/** A device by its label (A), id (or 6+ leading characters), name, or "self". */
function findDevice(devices: DeviceDoc[], key: string, self: string): DeviceDoc | null {
  const k = key.trim().toLowerCase();
  if (k === 'self' || k === 'this' || k === 'here') return devices.find((d) => d.deviceId === self) ?? null;
  const live = devices.filter((d) => !d.forgotten);
  return (
    live.find((d) => (d.label ?? '').toLowerCase() === k) ??
    live.find((d) => d.deviceId === key || (k.length >= 6 && d.deviceId.startsWith(k))) ??
    live.find((d) => (d.name ?? '').toLowerCase() === k || (d.defaultName ?? '').toLowerCase() === k) ??
    null
  );
}

const TERMINAL = new Set(['ok', 'failed', 'refused', 'expired']);

function describe(c: DeviceCommandDoc, names: Map<string, string>): string {
  const arg = `${c.args?.ticket ?? c.args?.dir ?? c.args?.unit ?? ''}${c.args?.on !== undefined ? ` ${c.args.on ? 'on' : 'off'}` : ''}${c.args?.auto ? ' --auto' : ''}${c.args?.app ? ` --app ${c.args.app}` : ''}${c.args?.session ? ` --session ${c.args.session}` : ''}${c.args?.project ? ` (${c.args.project})` : ''}`.trim();
  const to = names.get(c.to) ?? c.to.slice(0, 8);
  return `${c.createdAt.slice(0, 16).replace('T', ' ')}  ${c.from?.by ?? '?'} → ${to}: ${c.command}${arg ? ` ${arg}` : ''}  [${c.status}]${c.message ? ` ${c.message}` : ''}`;
}

async function deviceRun(rest: string[], selfId: string, json: boolean): Promise<void> {
  const valued = ['--from', '--note', '--wait', '--project', '--app', '--session'];
  const [deviceKey, command, arg, arg2] = positional(rest, valued);
  if (!deviceKey || !command) {
    fail(2, `usage: keel board device-run <device> <command> [<ticket|dir|unit>] [--project <id|name>] [--from <who>] [--note <why>] [--wait [<s>]] [--auto] [--app claude|codex] [--json]\n  auto-mode: start-ticket <KAR-123> --auto | auto <unit> on|off\ncommands:\n${Object.entries(COMMANDS).map(([n, d]) => `  ${n.padEnd(16)} ${d}`).join('\n')}`);
  }
  if (!isCommandName(command)) fail(2, `unknown command "${command}" (one of: ${Object.keys(COMMANDS).join(', ')})`);
  const args: DeviceCommandDoc['args'] = {};
  if (rest.includes('--auto')) {
    if (command !== 'start-ticket') fail(2, `--auto goes with start-ticket only (${command} takes no auto flag); to turn auto-mode on or off for a ticket: device-run <device> auto <unit> on|off`);
    args.auto = true;
  }
  if (rest.includes('--app')) {
    const app = flag(rest, '--app');
    if (command !== 'start-ticket') fail(2, `--app goes with start-ticket only (${command} takes no app)`);
    if (app === undefined || !APPS.includes(app)) fail(2, `--app needs one of: ${APPS.join(', ')}`);
    args.app = app;
  }
  if (rest.includes('--session')) {
    const session = flag(rest, '--session');
    if (command !== 'restart-session') fail(2, `--session goes with restart-session only (${command} takes no session)`);
    if (session === undefined || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(session)) fail(2, '--session needs a Codex session id (letters, digits, - and _)');
    args.session = session;
  }
  if (command === 'auto') {
    if (!arg || (arg2 !== 'on' && arg2 !== 'off')) fail(2, 'usage: keel board device-run <device> auto <unit> on|off [--project <id|name>] [--from <who>]');
    args.unit = arg;
    args.on = arg2 === 'on';
  } else if (arg2 !== undefined) fail(2, `${command} takes one argument (got "${arg2}" too)`);
  if (command === 'start-ticket' || command === 'restart-session') {
    if (!arg) fail(2, `${command} needs a ticket (KAR-123)`);
    args.ticket = arg;
  } else if (command === 'new-session') {
    if (!arg) fail(2, 'new-session needs an absolute folder on that device');
    args.dir = arg;
  } else if (command === 'backup' && arg) args.unit = arg;
  const store = createProvider(loadConfig()).devices();
  if (!store.addDeviceCommand || !store.watchDeviceCommand) fail(2, 'the message board needs the Firestore store');
  let devices: DeviceDoc[];
  try {
    devices = await timed(store.getDevices());
  } catch (e) {
    fail(2, `can't read the store (${(e as Error).message})`);
  }
  const target = findDevice(devices, deviceKey, selfId);
  if (!target) fail(2, `no device "${deviceKey}" (devices: ${devices.filter((d) => !d.forgotten).map((d) => `${d.label ?? '?'} ${d.name || d.defaultName}`).join(', ')})`);
  const projectArg = flag(rest, '--project');
  if (projectArg !== undefined) {
    if (command === 'ping') fail(2, 'ping takes no --project');
    // A name goes through the store's projects rows (and this Mac's tracked.json); unknown: refused here.
    const rows = (await projectRows(store)).map((r) => ({ id: r.uid, name: r.name }));
    const known = [...rows, ...trackedProjects(readTracked(dataDir())).filter((t) => !rows.some((r) => r.id === t.id))];
    const p = resolveProjectArg(projectArg, known);
    if (!p) fail(2, `no project "${projectArg}" (known: ${known.map((k) => `${k.name} (${k.id})`).join(', ') || 'none'})`);
    args.project = p.id;
  } else if (rest.includes('--project')) fail(2, '--project needs a project id or name');
  const doc: DeviceCommandDoc = {
    uid: randomUUID(),
    to: target.deviceId,
    from: { deviceId: selfId, by: flag(rest, '--from') || process.env.KEEL_COMMAND_FROM || 'cli' },
    command,
    args,
    note: flag(rest, '--note') ?? null,
    createdAt: new Date().toISOString(),
    status: 'queued',
  };
  try {
    await timed(store.addDeviceCommand!(doc));
  } catch (e) {
    fail(2, `can't post the command (${(e as Error).message})`);
  }
  const name = `${target.label ? `${target.label} · ` : ''}${target.name || target.defaultName || target.deviceId}`;
  if (!rest.includes('--wait')) {
    if (json) console.log(JSON.stringify({ posted: true, ...doc }, null, 2));
    else console.log(`posted ${command}${arg ? ` ${arg}` : ''}${command === 'auto' ? ` ${arg2}` : ''}${args.auto ? ' --auto' : ''}${args.app ? ` --app ${args.app}` : ''} for ${name} (${doc.uid}); keel board commands shows its outcome`);
    process.exit(0);
  }
  const secs = Number(flag(rest, '--wait') ?? 180);
  const waitMs = (Number.isFinite(secs) && secs > 0 ? secs : 180) * 1000;
  let last: DeviceCommandDoc = doc;
  const done = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => {
      stop();
      resolve(false);
    }, waitMs);
    const stop = store.watchDeviceCommand!(
      doc.uid,
      (c) => {
        if (!c) return;
        last = c;
        if (TERMINAL.has(c.status)) {
          clearTimeout(timer);
          stop();
          resolve(true);
        }
      },
      () => {},
    );
  });
  if (json) console.log(JSON.stringify({ finished: done, ...last }, null, 2));
  else if (done) console.log(`${name}: ${command} ${last.status}: ${last.message ?? ''}`);
  else console.log(`${name}: ${command} still ${last.status} after ${waitMs / 1000}s (${doc.uid}); keel board commands shows it when it ends`);
  process.exit(!done ? 3 : last.status === 'ok' ? 0 : 1);
}

async function listCommands(rest: string[], selfId: string, json: boolean): Promise<void> {
  const limit = Math.max(1, Math.min(200, Number(flag(rest, '--limit') ?? 20) || 20));
  const cfg = loadConfig();
  const provider = createProvider(cfg);
  const db = provider.docDb?.();
  if (!db) fail(2, 'the message board needs the Firestore store');
  let cmds: DeviceCommandDoc[];
  let devices: DeviceDoc[];
  try {
    [cmds, devices] = await timed(
      Promise.all([
        db.list('deviceCommands').then((l) => l.map((d) => ({ ...(d.data as unknown as DeviceCommandDoc), uid: d.id }))),
        provider.devices().getDevices(),
      ]),
    );
  } catch (e) {
    fail(2, `can't read the store (${(e as Error).message})`);
  }
  cmds.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
  cmds = cmds.slice(0, limit);
  if (json) {
    console.log(JSON.stringify({ self: selfId, commands: cmds }, null, 2));
    process.exit(0);
  }
  const names = new Map(devices.map((d) => [d.deviceId, d.label ?? (d.name || d.defaultName || d.deviceId.slice(0, 8))]));
  console.log(cmds.length ? cmds.map((c) => describe(c, names)).join('\n') : 'no commands yet');
  process.exit(0);
}

main().catch((e) => fail(2, (e as Error).message));
