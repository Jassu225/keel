// lib/link-cli.ts — `ks-flow link --offer | link <code> | link --list |
// unlink <device> [--forget]`, the core behind device-cli.ts.
//
// A CLI never starts a PeerNet: the daemon holds the open offers and is the only
// writer of links.json. The CLI asks through a file and waits for the answer:
//   <dataDir>/link-request.json  { v: 1, id, kind: 'offer' | 'accept' | 'unlink',
//                                  code?, deviceId?, forget?, at }
//   <dataDir>/link-result.json   { id, ok, code?, expiresAt?, link?: { deviceId, name }, error? }
//                                (mode 0600; deleted by the CLI once it has read its answer)
// (lib/peer/net.ts). `--list` only reads files. The three commands that change
// links refuse when there is no terminal, unless `--yes` is given: a person
// links devices, an agent does not (the same rule as `ks-project add`).
// `unlink` also asks y/N before it acts (in both forms), unless `--yes`.
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { DeviceDoc } from './db/types.js';
import { findDevice, knownDevices } from './device-list.js';
import { LINK_REQUEST_FILE, LINK_RESULT_FILE, writeJsonAtomic } from './peer/layout.js';
import { ONLINE_MAX_AGE_MS, type PeersFiles, readPeers } from './peer/files.js';
import type { LinkRequest, LinkResult } from './peer/net.js';

/** What a command prints and how it ends. */
export interface CliResult {
  code: number;
  out: string[];
  err: string[];
}

/** How long the CLI waits for the daemon to answer. */
export const ANSWER_WAIT_MS = 15_000;

export interface AskOptions {
  timeoutMs?: number;
  pollMs?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type Asked = { answered: true; result: LinkResult } | { answered: false; requestTaken: boolean };

function readResult(dataDir: string, id: string): LinkResult | null {
  try {
    const j = JSON.parse(readFileSync(join(dataDir, LINK_RESULT_FILE), 'utf8')) as LinkResult;
    return j && j.id === id ? j : null;
  } catch {
    return null;
  }
}

/**
 * Write the request and wait for the daemon's answer with the same id. When
 * nothing answers in time the request is taken back (a daemon that starts later
 * must not act on a request whose person is gone) and `requestTaken` tells
 * whether the daemon had already picked it up.
 */
export async function askDaemon(dataDir: string, ask: Pick<LinkRequest, 'kind'> & Partial<Pick<LinkRequest, 'code' | 'deviceId' | 'forget'>>, o: AskOptions = {}): Promise<Asked> {
  const now = o.now ?? Date.now;
  const sleep = o.sleep ?? ((ms) => new Promise<void>((r) => setTimeout(r, ms)));
  const req: LinkRequest = { v: 1, id: randomUUID(), at: new Date(now()).toISOString(), ...ask };
  const file = join(dataDir, LINK_REQUEST_FILE);
  writeJsonAtomic(file, req);
  const end = now() + (o.timeoutMs ?? ANSWER_WAIT_MS);
  for (;;) {
    const r = readResult(dataDir, req.id);
    if (r) {
      // An offer's answer holds the code: it is deleted as soon as it is read.
      rmSync(join(dataDir, LINK_RESULT_FILE), { force: true });
      return { answered: true, result: r };
    }
    if (now() >= end) break;
    await sleep(o.pollMs ?? 100);
  }
  const stillThere = existsSync(file);
  if (stillThere) rmSync(file, { force: true });
  return { answered: false, requestTaken: !stillThere };
}

const done = (code: number, out: string[] = [], err: string[] = []): CliResult => ({ code, out, err });

/** The sentence when the daemon did not answer. */
export function silentMessage(requestTaken: boolean): string {
  return requestTaken
    ? 'the ks-flow daemon took the request but has not answered yet. Look at "ks-flow link --list" in a minute.'
    : 'the ks-flow daemon did not answer: it is not running. Start it with "ks-flow start", then try again.';
}

/** The refusal when no person is at the keyboard, or null. */
export function terminalRefusal(isTTY: boolean, yes: boolean): string | null {
  if (yes || isTTY) return null;
  return 'this links Macs, and a person does that. Run it in a terminal, or pass --yes after the person agreed.';
}

function clock(ms: number): string {
  return new Date(ms).toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
}

/** What `link --offer` prints: the code, when it stops working and the line to type on the other Mac. */
export function offerLines(r: LinkResult, now: number): string[] {
  const until = r.expiresAt ? Date.parse(r.expiresAt) : NaN;
  const mins = Number.isFinite(until) ? Math.max(1, Math.round((until - now) / 60_000)) : 10;
  return [
    `Link code: ${r.code}`,
    `It works once, for ${mins} minutes${Number.isFinite(until) ? ` (until ${clock(until)})` : ''}.`,
    'On the other Mac, type:',
    `  ks-flow link ${r.code}`,
  ];
}

/** "14:05" for a time today, "28 Nov 14:05" for an earlier day (local time). */
export function sinceText(iso: string, now: number): string {
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return iso;
  const time = t.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit', hour12: false });
  return t.toDateString() === new Date(now).toDateString() ? time : `${t.toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })} ${time}`;
}

/** The name and label to show for a device. */
function deviceText(d: Pick<DeviceDoc, 'deviceId' | 'label' | 'name' | 'defaultName'> | undefined, id: string, fallback = ''): string {
  const name = d?.name?.trim() || d?.defaultName || fallback || id;
  return d?.label ? `${d.label} · ${name}` : name;
}

export interface LinkRow {
  deviceId: string;
  label: string | null;
  name: string;
  /** online | away | unlinked | forgotten | new */
  state: 'online' | 'away' | 'unlinked' | 'forgotten' | 'new';
  stateText: string;
  address: string;
  seenAt: string | null;
  linkedAt: string | null;
  calls: number;
}

/** One row per linked device, and per forgotten one whose last copy is kept. */
export function linkRows(files: PeersFiles, now: number): LinkRow[] {
  const rows: LinkRow[] = [];
  const seen = new Set<string>();
  for (const l of files.links) {
    seen.add(l.deviceId);
    const p = files.peers.find((v) => v.deviceId === l.deviceId);
    const st = p?.state ?? null;
    const seenMs = st?.seenAt ? Date.parse(st.seenAt) : NaN;
    const online = !!st?.online && (Number.isNaN(seenMs) || now - seenMs <= ONLINE_MAX_AGE_MS);
    let state: LinkRow['state'];
    let stateText: string;
    if (!st) {
      state = 'new';
      stateText = 'not connected yet';
    } else if (st.unlinked) {
      state = 'unlinked';
      stateText = 'unlinked there (it removed the link: run "ks-flow unlink" here too)';
    } else if (online) {
      state = 'online';
      stateText = 'online';
    } else {
      state = 'away';
      stateText = st.seenAt ? `away since ${sinceText(st.seenAt, now)}` : 'away (never connected)';
    }
    rows.push({
      deviceId: l.deviceId,
      label: p?.device?.label ?? null,
      name: deviceText(p?.device ?? undefined, l.deviceId, l.name),
      state,
      stateText,
      address: l.address,
      seenAt: st?.seenAt ?? null,
      linkedAt: l.linkedAt || null,
      calls: p?.queue.length ?? 0,
    });
  }
  for (const p of files.peers) {
    if (seen.has(p.deviceId) || !p.state?.forgotten) continue;
    rows.push({
      deviceId: p.deviceId,
      label: p.device?.label ?? null,
      name: deviceText(p.device ?? undefined, p.deviceId, p.state.name),
      state: 'forgotten',
      stateText: 'forgotten (its last copy is kept)',
      address: p.state.address,
      seenAt: p.state.seenAt,
      linkedAt: null,
      calls: 0,
    });
  }
  return rows;
}

/** The line about this device's door: where other devices reach it, or why they cannot. */
export function doorLine(files: PeersFiles): string {
  const d = files.door;
  if (!d) return "This device's door: none yet. The ks-flow daemon opens it: is it running? (ks-flow start)";
  if (d.address && d.published) return `This device's door: ${d.address}`;
  if (d.address) return `This device's door: ${d.address} (not reachable from other Macs yet${d.error ? `: ${d.error}` : ''})`;
  return `This device's door: no address. ${d.error ?? 'Other Macs cannot reach this one yet.'}`;
}

export function formatLinkList(files: PeersFiles, now: number): string {
  const rows = linkRows(files, now);
  const out = [doorLine(files), ''];
  if (!rows.length) {
    out.push('No linked device.', 'To link two Macs: run "ks-flow link --offer" on one, then type the line it prints on the other.');
    return out.join('\n');
  }
  const head = ['DEVICE', 'STATE', 'ADDRESS', 'CALLS WAITING'];
  const body = rows.map((r) => [r.name, r.stateText, r.address || '-', String(r.calls)]);
  const all = [head, ...body];
  const widths = head.map((_, i) => Math.max(...all.map((row) => row[i].length)));
  const line = (row: string[]): string => row.map((c, i) => (i === row.length - 1 ? c : c.padEnd(widths[i]))).join('  ').trimEnd();
  out.push(line(head), ...body.map(line));
  return out.join('\n');
}

export interface LinkCliOptions {
  dataDir: string;
  self: { deviceId: string; defaultName: string };
  isTTY: boolean;
  now?: () => number;
  ask?: AskOptions;
  /** This device's own record (for the device matching): `devices/<self>`. */
  readOwn?: () => Promise<DeviceDoc | null>;
  /** Asks the person a y/N question (`unlink`, unless `--yes`); true = yes. */
  confirm: (question: string) => Promise<boolean>;
}

/** `ks-flow link …` and `ks-flow unlink …` (`cmd` is the first word; `args` the rest). */
export async function runLinkCommand(cmd: 'link' | 'unlink', args: string[], o: LinkCliOptions): Promise<CliResult> {
  const now = o.now ?? Date.now;
  const json = args.includes('--json');
  const yes = args.includes('--yes');
  const flags = args.filter((a) => a.startsWith('--'));
  const pos = args.filter((a) => !a.startsWith('--'));

  if (cmd === 'link' && flags.includes('--list')) {
    const files = readPeers(o.dataDir, now());
    if (json) return done(0, [JSON.stringify({ self: o.self.deviceId, door: files.door, links: linkRows(files, now()) }, null, 2)]);
    return done(0, [formatLinkList(files, now())]);
  }

  if (cmd === 'link') {
    const offer = flags.includes('--offer');
    if (offer === (pos.length > 0)) return done(2, [], ['usage: ks-flow link --offer | link <code> | link --list']);
    const refusal = terminalRefusal(o.isTTY, yes);
    if (refusal) return done(2, [], [refusal]);
    const asked = await askDaemon(o.dataDir, offer ? { kind: 'offer' } : { kind: 'accept', code: pos[0] }, { now: o.now, ...o.ask });
    if (!asked.answered) return done(1, [], [silentMessage(asked.requestTaken)]);
    const r = asked.result;
    if (!r.ok) return done(1, [], [r.error ?? 'the daemon could not do that']);
    if (offer) return done(0, offerLines(r, now()));
    return done(0, [`Linked with ${r.link?.name || r.link?.deviceId}. The two Macs now follow each other.`]);
  }

  // unlink
  const key = pos[0];
  if (!key) return done(2, [], ['usage: ks-flow unlink <device> [--forget]']);
  const refusal = terminalRefusal(o.isTTY, yes);
  if (refusal) return done(2, [], [refusal]);
  const files = readPeers(o.dataDir, now());
  const devices = await knownDevices({ dataDir: o.dataDir, self: o.self, readOwn: o.readOwn, now: now() });
  // A link whose copy is not on disk yet is still a device to unlink.
  for (const l of files.links) {
    if (!devices.some((d) => d.deviceId === l.deviceId)) {
      devices.push({ deviceId: l.deviceId, name: l.name, defaultName: l.name, platform: '', daemonVersion: '', lastSeenAt: '', projectPath: '', commonDir: '', worktreePaths: [], inboxUrl: null, inboxRunning: false, linearCheckedAt: null });
    }
  }
  const linked = new Set(files.links.map((l) => l.deviceId));
  const target = findDevice(devices.filter((d) => linked.has(d.deviceId)), key, o.self.deviceId);
  if (!target) {
    const names = devices.filter((d) => linked.has(d.deviceId)).map((d) => deviceText(d, d.deviceId));
    return done(2, [], [`no linked device "${key}"${names.length ? ` (linked: ${names.join(', ')})` : ' (no device is linked)'}`]);
  }
  const forget = flags.includes('--forget');
  const name = deviceText(target, target.deviceId);
  if (!yes) {
    const waiting = files.peers.find((p) => p.deviceId === target.deviceId)?.queue.length ?? 0;
    const q = forget
      ? `Unlink from ${name}? Its last copy stays on the board, marked forgotten. The calls waiting for it are deleted. [y/N] `
      : `Unlink from ${name}? Its copy on the board and the calls waiting for it${waiting ? ` (${waiting})` : ''} are deleted. [y/N] `;
    if (!(await o.confirm(q))) return done(1, ['Nothing was changed.']);
  }
  const asked = await askDaemon(o.dataDir, { kind: 'unlink', deviceId: target.deviceId, forget }, { now: o.now, ...o.ask });
  if (!asked.answered) return done(1, [], [silentMessage(asked.requestTaken)]);
  if (!asked.result.ok) return done(1, [], [asked.result.error ?? 'the daemon could not do that']);
  return done(0, [forget ? `Unlinked from ${name}. Its last copy stays on the board, marked forgotten.` : `Unlinked from ${name}. Its copy and the calls waiting for it are deleted.`]);
}
