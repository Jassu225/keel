// lib/peers.ts — `keel board peers`: every running Claude session on every device
// that shares the board, with what it works on and how to message it.
//
// Each daemon reads its own ~/.claude/sessions/<pid>.json records every 15 s
// (lib/claude-sessions.ts readLiveProcesses) and keel's live records of the Codex
// sessions (lib/codex-sessions.ts), and publishes them as
// `devices/{self}.sessions` (PeerSession[]) when anything changed: the peer
// name, Remote Control's id, the card it works on (matched by folder, as the
// card's live sessions are) with the card's title, Claude's busy/idle and
// whether it waits on the person. `keel board peers` reads every device and
// prints one table, grouped by device (this one first). A device not seen for
// 5 min is shown with its last-known sessions and "last seen …".
import { basename } from 'node:path';
import { appName } from './db/types.js';
import type { DeviceDoc, PeerApp, PeerSession, SessionDoc, WorkUnitDoc } from './db/types.js';
import type { LiveProcess } from './claude-sessions.js';
import { sameOrUnder } from './join.js';
import { DEVICE_STALE_MS, agoText, cleanSessions } from './device-list.js';

/**
 * This device's sessions as published: one per live process, oldest first.
 * `projectOf` names the followed project a folder is in, for a session off
 * any card (the card's own project wins). `codexProcs` are the Codex sessions
 * (lib/codex-sessions.ts), `grokProcs` Grok Build's (lib/grok-sessions.ts): their `app`, no account, no Remote Control.
 * `pluginsOf` gives a session's switched-on plugins; without it none are published.
 */
export function peerSessions(
  procs: readonly LiveProcess[],
  cards: readonly Pick<WorkUnitDoc, 'unitId' | 'title' | 'worktreeDir' | 'projectId'>[],
  sessionDoc: (sessionId: string) => Pick<SessionDoc, 'waitingTool' | 'waitingSince'> | undefined,
  projectOf: (cwd: string) => string | null = () => null,
  account: string | null = null,
  codexProcs: readonly LiveProcess[] = [],
  pluginsOf?: (cwd: string, app: PeerApp) => string[],
  grokProcs: readonly LiveProcess[] = [],
): PeerSession[] {
  const of = (app: PeerApp, list: readonly LiveProcess[]): { p: LiveProcess; app: PeerApp }[] => list.map((p) => ({ p, app }));
  return [...of('claude', procs), ...of('codex', codexProcs), ...of('grok', grokProcs)]
    .map(({ p, app }): PeerSession => {
      // The longest matching worktree wins (a worktree nested in the checkout).
      const card = cards
        .filter((c) => sameOrUnder(p.cwd, c.worktreeDir ?? null))
        .sort((a, b) => (b.worktreeDir?.length ?? 0) - (a.worktreeDir?.length ?? 0))[0];
      const doc = sessionDoc(p.sessionId);
      return {
        name: p.name?.trim() || null,
        sessionId: p.sessionId,
        bridgeSessionId: app === 'claude' ? p.bridgeSessionId : null,
        pid: p.pid,
        unitId: card?.unitId ?? null,
        projectId: card?.projectId ?? projectOf(p.cwd) ?? null,
        title: card?.title || null,
        folder: basename(p.cwd) || p.cwd,
        tmuxPane: app === 'claude' ? p.tmuxPane : null,
        startedAt: p.startedAt,
        status: p.status,
        statusAt: p.statusAt,
        waiting: doc?.waitingTool && doc.waitingSince ? { tool: doc.waitingTool, since: doc.waitingSince } : null,
        app,
        account: app === 'claude' ? account : null,
        ...(pluginsOf ? { plugins: pluginsOf(p.cwd, app) } : {}),
      };
    })
    .sort((a, b) => a.startedAt.localeCompare(b.startedAt) || a.pid - b.pid);
}

/** One comparable string for "did anything change" (the order is already fixed). */
export function peerSessionsSig(s: readonly PeerSession[] | null | undefined): string {
  return JSON.stringify(s ?? []);
}

export interface PeerDevice {
  deviceId: string;
  label: string | null;
  name: string;
  self: boolean;
  stale: boolean;
  lastSeenAt: string | null;
}

export interface PeerRow {
  device: PeerDevice;
  /** Null: a device with no running session (one row so it still shows). */
  session: PeerSession | null;
  /** working | idle | waiting on you | <Claude's status> | running | last seen … | no sessions */
  state: string;
  /** What to message: `bridge:<id>`; on this device the name works too; null: not reachable. */
  address: string | null;
  /** Why there is no address (no Remote Control, another Claude account, …); null when there is one or no session. */
  unreachable: string | null;
  /** This is the session asking (its pid is $CLAUDE_PID on this device, or its session id $CODEX_THREAD_ID or Grok Build's). */
  you: boolean;
}

/** What the session is doing, in words. */
export function peerState(s: PeerSession, device: PeerDevice, now: number): string {
  if (device.stale) return `last seen ${agoText(device.lastSeenAt, now)}`;
  if (s.waiting) return 'waiting on you';
  if (s.status === 'busy') return 'working';
  if (s.status === 'idle') return 'idle';
  return s.status ?? 'running';
}

/** A device as the store has it, or as the daemon's devices.json cache keeps it. */
export interface PeerSource {
  deviceId: string;
  label?: string | null;
  name?: string | null;
  defaultName?: string;
  lastSeenAt?: string | null;
  forgotten?: boolean;
  sessions?: PeerSession[];
  agentSessions?: PeerSession[];
}

/** What a device publishes: Claude Code's and Codex's in `sessions`, every later app's in `agentSessions` (why: db/types.ts DeviceDoc). */
export function splitSessions(all: readonly PeerSession[]): { sessions: PeerSession[]; agentSessions: PeerSession[] } {
  const isFirst = (s: PeerSession): boolean => !s.app || s.app === 'claude' || s.app === 'codex';
  return { sessions: all.filter(isFirst), agentSessions: all.filter((s) => !isFirst(s)) };
}

/** Rows for every device that isn't forgotten: this one first, then by label, then by id. */
export function peerRows(
  devices: readonly (PeerSource | DeviceDoc)[],
  selfId: string,
  now: number,
  callerPid: number | null = null,
  /** The asking Mac's Claude account hash (lib/claude-account.ts); null: unknown, so not compared. */
  selfAccount: string | null = null,
  /** The asking session's id when it is not a Claude process: Codex's $CODEX_THREAD_ID, matched on this device. */
  callerSessionId: string | null = null,
): PeerRow[] {
  const devs = devices
    .filter((d) => d.forgotten !== true)
    .map((d) => {
      const seen = d.lastSeenAt ? Date.parse(d.lastSeenAt) : NaN;
      const device: PeerDevice = {
        deviceId: d.deviceId,
        label: d.label || null,
        name: d.name?.trim() || d.defaultName || d.deviceId.slice(0, 8),
        self: d.deviceId === selfId,
        stale: !Number.isFinite(seen) || now - seen > DEVICE_STALE_MS,
        lastSeenAt: d.lastSeenAt || null,
      };
      return { device, sessions: [...cleanSessions(d.sessions), ...cleanSessions(d.agentSessions)] };
    })
    .sort(
      (a, b) =>
        Number(b.device.self) - Number(a.device.self) ||
        Number(a.device.label === null) - Number(b.device.label === null) ||
        (a.device.label ?? '').localeCompare(b.device.label ?? '', 'en', { numeric: true }) ||
        a.device.deviceId.localeCompare(b.device.deviceId),
    );
  const rows: PeerRow[] = [];
  for (const { device, sessions } of devs) {
    if (sessions.length === 0) {
      rows.push({
        device,
        session: null,
        state: device.stale ? `last seen ${agoText(device.lastSeenAt, now)}` : 'no sessions',
        address: null,
        unreachable: null,
        you: false,
      });
      continue;
    }
    for (const s of sessions) {
      const { address, unreachable } = peerAddress(s, device, selfAccount);
      rows.push({
        device,
        session: s,
        state: peerState(s, device, now),
        address,
        unreachable,
        you: device.self && ((callerPid !== null && s.pid === callerPid) || (callerSessionId !== null && s.sessionId === callerSessionId)),
      });
    }
  }
  return rows;
}

/**
 * How a Claude Code session reaches this one. On the same Mac: its name, or Remote
 * Control's id. On another Mac: Remote Control only, and only within one account, so a
 * session on another account has none (both hashes must be known to tell; an older
 * daemon publishes none). Codex and Grok Build sessions have no address here.
 */
export function peerAddress(
  s: PeerSession,
  device: Pick<PeerDevice, 'self'>,
  selfAccount: string | null,
): { address: string | null; unreachable: string | null } {
  if ((s.app ?? 'claude') !== 'claude') return { address: null, unreachable: 'other app' };
  if (device.self) {
    const address = s.bridgeSessionId ? `bridge:${s.bridgeSessionId}` : s.name ? s.name : null;
    return { address, unreachable: address ? null : 'unnamed' };
  }
  if (!s.bridgeSessionId) return { address: null, unreachable: 'no Remote Control' };
  if (s.account && selfAccount && s.account !== selfAccount) return { address: null, unreachable: 'other account' };
  return { address: `bridge:${s.bridgeSessionId}`, unreachable: null };
}

/** The legacy name of the one master there was before each project had its own. */
export const LEGACY_MASTER_PEER = 'keel-master';

export interface MasterAddress {
  /** The project's master session as the peers table has it; null when no such session is running. */
  master: {
    peer: string;
    /** `<label> · <name>` of the device it runs on. */
    device: string;
    /** `bridge:<Remote Control id>` (or the name, on this device); null when it has none. */
    address: string | null;
    /** The peers table's State column (working, idle, `last seen …`). */
    state: string;
    /** Its device's daemon is current (the state is not `last seen …`). */
    fresh: boolean;
  } | null;
  /**
   * The asking session (its pid is $CLAUDE_PID on this device, or its id $CODEX_THREAD_ID); peer null when none is marked.
   * `address` is its Remote Control id only (`bridge:session_…`): null without Remote Control,
   * even though the name would reach it on this Mac. `app`: its app (`claude` | `codex`), null when
   * the asker is not known.
   */
  self: { peer: string | null; address: string | null; app: PeerApp | null };
  /** The master can be reached from the asking session over Remote Control, which is the address in `master`. Same as `why === null`. */
  reachable: boolean;
  /**
   * One line saying why the master can't be reached from the asker (no row, no Remote Control address,
   * device not fresh, the asker's app or session has no Remote Control); null when it can.
   */
  why: string | null;
  /**
   * A restart of the asking session with Remote Control would make the master reachable: a Claude Code
   * session with no address of its own (or not found among the sessions), the master being current. Never for Codex.
   */
  restartHelps: boolean;
  /**
   * What the asking session does now, one instruction per line: the route to the master and the
   * 20-minute timer, or the Plannotator Inbox. An auto-mode session follows it (keel's auto-mode page).
   */
  next: string[];
}

const MESSAGING = 'keel-messaging';
const SEND = 'keel-messaging send master --text-file <file> --wait-reply 20m';
const INBOX = "Ask in the Plannotator Inbox, in this ticket's thread, and wait there. Start no timer.";

/** `next`, from the verdict and whether keel-messaging is on for both sessions (`plugins`; an older daemon publishes none: then no route). */
function nextSteps(a: Omit<MasterAddress, 'next'>, you: PeerRow | undefined, best: PeerRow | null): string[] {
  if (a.reachable)
    return [
      `Send your text to the master's address: ${a.master!.address}`,
      'Then start a 20-minute timer that wakes this session: `sleep 1200`, run in the background. A reply that comes first makes it moot.',
    ];
  const lines = [`Not reachable over Remote Control: ${a.why}.`];
  const masterHas = a.master?.fresh && best?.session?.plugins?.includes(MESSAGING);
  if (masterHas && you?.session?.plugins?.includes(MESSAGING))
    lines.push(`Send your text with this command, bare and alone: ${SEND}`, 'That wait is the 20-minute timer: start no other. Its note means no reply came. A `note` goes without --wait-reply.');
  else if (masterHas && !you?.session)
    lines.push(`If your instructions name keel-messaging, send your text with this command, bare and alone: ${SEND}`, `That wait is the 20-minute timer: start no other. A \`note\` goes without --wait-reply. If your instructions don't name it: ${INBOX}`);
  else lines.push(INBOX);
  if (a.restartHelps) lines.push('A restart of this session with Remote Control would reach the master. The auto-mode page says when that restart is allowed.');
  return lines;
}

const deviceName = (d: PeerDevice): string => `${d.label ? `${d.label} · ` : ''}${d.name}`;

/** What decides whether a legacy `keel-master` row with no project is this project's. */
export interface LegacyMasterContext {
  /** The asking session's app when its row isn't found (its environment says: $CODEX_THREAD_ID without $CLAUDE_PID is Codex). */
  askerApp?: PeerApp | null;
  /** How many projects this Mac follows. */
  followedCount?: number;
  /** The store's legacy master project (settings.masterProjectId), when known. */
  legacyProjectId?: string | null;
}

/**
 * The project's master in the peers rows: the session named `<project name>-master`
 * (case ignored). The legacy `keel-master` counts when its row names this project, or
 * names none and this Mac follows exactly one project (or the store's legacy master
 * project is this one); otherwise it may be another project's.
 * Several matches: one that can be reached (an address, a current device) first.
 * `why` is set unless the master has an Address and its device is current.
 */
export function masterAddress(rows: readonly PeerRow[], project: { id: string; name: string }, legacy: LegacyMasterContext = {}): MasterAddress {
  const want = `${project.name}-master`.toLowerCase();
  const legacyIsMine = (pid: string | null | undefined): boolean =>
    pid ? pid === project.id : legacy.followedCount === 1 || legacy.legacyProjectId === project.id;
  const matches = rows.filter((r) => {
    const n = r.session?.name?.trim().toLowerCase();
    if (!n) return false;
    return n === want || (n === LEGACY_MASTER_PEER && legacyIsMine(r.session?.projectId));
  });
  // A master under the project's own name wins outright: a legacy `keel-master` left
  // running from before masters were per project (pre-0.15) is never chosen beside it.
  const named = matches.filter((r) => r.session?.name?.trim().toLowerCase() === want);
  const pool = named.length ? named : matches;
  const reachable = (r: PeerRow): number => Number(!!r.address && !r.device.stale) * 2 + Number(!r.device.stale);
  const best = [...pool].sort((a, b) => reachable(b) - reachable(a))[0] ?? null;
  const you = rows.find((r) => r.you && r.session);
  const askerApp: PeerApp | null = you?.session ? you.session.app ?? 'claude' : legacy.askerApp ?? null;
  const self = { peer: you?.session?.name?.trim() || null, address: you?.session?.bridgeSessionId ? `bridge:${you.session.bridgeSessionId}` : null, app: askerApp };
  const answer = (a: Omit<MasterAddress, 'next'>): MasterAddress => ({ ...a, next: nextSteps(a, you, best) });
  if (!best?.session)
    return answer({ master: null, self, reachable: false, why: `no master session is running for ${project.name} (looked for ${project.name}-master)`, restartHelps: false });
  const master = {
    peer: best.session.name!.trim(),
    device: deviceName(best.device),
    address: best.address,
    state: best.state,
    fresh: !best.device.stale,
  };
  let why: string | null = null;
  if (!master.address && best.unreachable === 'other account')
    why = `${master.peer} on ${master.device} is signed in to another Claude account, which Remote Control can't reach`;
  else if (!master.address && best.unreachable === 'other app')
    why = `${master.peer} on ${master.device} runs in ${appName(best.session.app)}, which has no Remote Control`;
  else if (!master.address) why = `${master.peer} on ${master.device} has no Remote Control address`;
  else if (!master.fresh) why = `${master.peer} is on ${master.device}, which is not current (${master.state})`;
  // The asker's own side. Codex has no Remote Control. A Claude Code session needs a Remote Control address of its own
  // (the master answers to it), whichever Mac the master is on: without one it asks in the Inbox, and a restart with
  // Remote Control (which `keel session restart` adds in auto-mode) gives it one. This is the rule as it was before
  // `reachable` existed (`self.address` null: Inbox, restart at Phase 4). A session whose row is not found has no address
  // we know of, so it is not reachable either, never judged on the master alone.
  let restartHelps = false;
  if (!why) {
    if (askerApp && askerApp !== 'claude') why = 'no Remote Control in this app';
    else if (!self.address) {
      why = you?.session
        ? 'this session has no Remote Control address of its own'
        : `this session is not among the board's running sessions, so it has no Remote Control address of its own that is known (${master.peer} is on ${master.device})`;
      restartHelps = true;
    }
  }
  return answer({ master, self, reachable: why === null, why, restartHelps });
}

/**
 * The Project column's text per row, or null when the rows hold at most one
 * project (the column is shown only with two or more). `names` maps a project
 * id to its name (contexts, tracked.json or the store's projects rows); an
 * unknown id shows as itself.
 */
export function projectColumn(rows: readonly PeerRow[], names: ReadonlyMap<string, string> = new Map()): string[] | null {
  const ids = new Set(rows.map((r) => r.session?.projectId).filter((x): x is string => !!x));
  if (ids.size < 2) return null;
  return rows.map((r) => {
    const id = r.session?.projectId;
    return id ? names.get(id) ?? id : r.session ? '—' : '';
  });
}

const appText = (s: PeerSession): string => appName(s.app);
const deviceText = (d: PeerDevice): string => `${d.label ? `${d.label} · ` : ''}${d.name}${d.self ? ' (this Mac)' : ''}`;
const cut = (s: string, n: number): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const peerName = (r: PeerRow): string => (r.session ? `${r.session.name ?? `(unnamed, ${r.session.folder})`}${r.you ? ' (you)' : ''}` : '—');
const titleText = (s: PeerSession | null): string =>
  !s ? '' : s.title ?? (s.name === 'keel-master' || s.name?.endsWith('-master') ? 'master session' : `folder ${s.folder}`);

/** The table as Markdown: what an agent shows the person as is. A Project column only with two or more projects. */
export function formatPeersMarkdown(rows: readonly PeerRow[], now: number, projectNames: ReadonlyMap<string, string> = new Map()): string {
  if (rows.length === 0) return 'No device on the board yet.';
  const esc = (s: string): string => s.replace(/\|/g, '\\|');
  const proj = projectColumn(rows, projectNames);
  const out = proj
    ? ['| Device | Peer | App | Project | Ticket | Title | State | Address | Pane | Started |', '|---|---|---|---|---|---|---|---|---|---|']
    : ['| Device | Peer | App | Ticket | Title | State | Address | Pane | Started |', '|---|---|---|---|---|---|---|---|---|'];
  let last = '';
  for (const [i, r] of rows.entries()) {
    const dev = r.device.deviceId === last ? '' : deviceText(r.device);
    last = r.device.deviceId;
    const s = r.session;
    out.push(
      `| ${[
        esc(dev),
        s ? `\`${esc(peerName(r))}\`` : '—',
        s ? appText(s) : '',
        ...(proj ? [esc(proj[i]) || '—'] : []),
        s?.unitId ?? '—',
        esc(cut(titleText(s), 60)),
        r.state,
        r.address ? `\`${r.address}\`` : s ? `— (${r.unreachable ?? 'none'})` : '',
        s?.tmuxPane ?? '—',
        s ? agoText(s.startedAt, now) : '',
      ].join(' | ')} |`,
    );
  }
  return out.join('\n');
}

/** The table as aligned text, for a terminal. A PROJECT column only with two or more projects. */
export function formatPeers(
  rows: readonly PeerRow[],
  now: number,
  asOf: string | null = null,
  projectNames: ReadonlyMap<string, string> = new Map(),
): string {
  const footer = asOf ? `\nas of ${agoText(asOf, now)} (the daemon's cache: the store could not be read)` : '';
  if (rows.length === 0) return `No device on the board yet.${footer}`;
  const proj = projectColumn(rows, projectNames);
  const head = ['DEVICE', 'PEER', 'APP', ...(proj ? ['PROJECT'] : []), 'TICKET', 'TITLE', 'STATE', 'ADDRESS', 'PANE', 'STARTED'];
  let last = '';
  const body = rows.map((r, i) => {
    const dev = r.device.deviceId === last ? '' : deviceText(r.device);
    last = r.device.deviceId;
    const s = r.session;
    return [
      dev,
      peerName(r),
      s ? appText(s) : '',
      ...(proj ? [proj[i] === '—' ? '-' : proj[i]] : []),
      s?.unitId ?? (s ? '-' : ''),
      cut(titleText(s), 40),
      r.state,
      r.address ?? (s ? `- (${r.unreachable ?? 'none'})` : ''),
      s?.tmuxPane ?? (s ? '-' : ''),
      s ? agoText(s.startedAt, now) : '',
    ];
  });
  const all = [head, ...body];
  const widths = head.map((_, i) => Math.max(...all.map((row) => row[i].length)));
  const line = (row: string[]): string => row.map((c, i) => c.padEnd(widths[i])).join('  ').trimEnd();
  return [line(head), ...body.map(line)].join('\n') + footer;
}
