// /api/processes — what Keel runs on this Mac, for the Processes page: every
// keel-board process (daemon, board, this Mac's own store, the daemon's sleep helper, an
// update in progress, and whatever the daemon or the board started and is still
// running), the Claude sessions the daemon published for this device, the
// daemon's and the board's store listeners, and every Keel plugin's version.
// A stray/duplicate daemon (an old manual `node dist/daemon.js` left running
// alongside the launchd one) shows at a glance.
//
// GET  → { processes: Array<{ name, pid, startedAt, startedAtRaw, port, command, versions, detail?, parentPid? }>,
//          daemonCount, daemon: { status, stale } | null, boardStreams, plugins }
//        daemon: <dataDir>/daemon-status.json (listeners, sleep pause, sleep helper);
//        stale when older than a minute or its pid is not a running daemon.
//        boardStreams: the board's own listeners, one set per open browser stream.
//        plugins: <dataDir>/version-status.json (the daemon's last release check, update state);
//        installed: every plugin Claude Code installed (installed_plugins.json), with each version and where.
//        versions: what each process runs, e.g. [{name:'Keel', version:'2.54.0'},
//        {name:'Node', version:'24.21.0'}] — the daemon's Keel version from the
//        version-status.json it writes, the board's from the version `keel board open`
//        recorded when it built it (.keel-board-version), Next.js from its package,
//        Node and the store from their binaries.
// POST → { pid } kills that process (SIGTERM). The pid is re-validated against a
//        fresh `ps` scan: ONLY a process that classifies as a keel-board daemon may
//        be killed, so a crafted request can't terminate an arbitrary pid.
//
// Gathered from `ps` (pid + start time + command) joined to `lsof` (pid →
// listening TCP port). Classifies the daemon, its store, and the board itself.
import { execFileSync } from 'node:child_process';
import { readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, sep } from 'node:path';
import { NextResponse } from 'next/server';
import { readVersionStatus } from '@/lib/readonly';
import { agentInfo } from '@/lib/agents';
import { DAEMON_STATUS_FRESH_MS, readDaemonStatusFile, selfSessions } from '@/lib/daemonFiles';
import { boardStreams } from '@/lib/liveRegistry';
import { installedPlugins } from '@/lib/installedPlugins';
import { boardDataDir } from '@/lib/boardConfig';
import { isKeelCopy } from '@/lib/keel-home.mjs';
import { belongsHere, tryBoardPort } from '@/lib/tryMode';

export const dynamic = 'force-dynamic';

interface Version {
  name: string;
  version: string;
}

/** Where a keel-board process was built from: `dev` when that folder is not an installed copy (a clone, e.g. `kb-switch dev`). */
interface Build {
  dev: boolean;
  pluginRoot: string;
}

interface ProcInfo {
  name: string;
  pid: number;
  startedAt: string | null; // ISO, if parseable
  startedAtRaw: string; // raw `ps lstart`
  port: number | null;
  command: string;
  versions: Version[];
  /** Daemon: its <dataDir>/daemon/build.json (bootstrap); board: the .keel-board-build.json `keel board open` wrote. Absent when not recorded. */
  build?: Build;
  /** A Claude session's name and state; a child process's parent. */
  detail?: string;
  /** For a process the daemon or the board started: that parent's pid. */
  parentPid?: number;
}

/** This Mac's own store (src/lib/localstore.ts). */
const STORE = 'store';
const DAEMON = 'keel-board daemon';
const BOARD = 'board (web)';

/** The plugin folder a build file names, as a Build (twin of src/lib/build-info.ts: an installed copy lives under ~/.claude/plugins/cache/, Keel's own under ~/.keel/plugins/<plugin>/code/; neither is a dev build). */
function buildFrom(path: string): Build | undefined {
  try {
    const root = JSON.parse(readFileSync(path, 'utf8'))?.pluginRoot;
    if (typeof root !== 'string' || !root) return undefined;
    return { dev: !isKeelCopy(root, homedir()) && !root.startsWith(join(homedir(), '.claude', 'plugins', 'cache') + sep), pluginRoot: root };
  } catch {
    return undefined;
  }
}

function buildOf(name: string): Build | undefined {
  if (name === 'keel-board daemon') return buildFrom(join(boardDataDir(), 'daemon', 'build.json'));
  if (name === 'board (web)') return buildFrom(join(process.cwd(), '.keel-board-build.json'));
  return undefined;
}

// `<binary> --version`, cached per path and mtime (a binary replaced in place
// by an update gets asked again).
const binVersions = new Map<string, string | null>();
function binaryVersion(bin: string): string | null {
  let key: string;
  try {
    key = `${bin}@${statSync(bin).mtimeMs}`;
  } catch {
    return null;
  }
  if (!binVersions.has(key)) {
    let v: string | null = null;
    try {
      const out = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 3000 });
      v = out.match(/\d+\.\d+\.\d+[\w.+-]*/)?.[0] ?? null;
    } catch {
      /* unknown */
    }
    binVersions.set(key, v);
  }
  return binVersions.get(key) ?? null;
}

function readTrimmed(path: string): string | null {
  try {
    return readFileSync(path, 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/** The program a command line runs: its first word when that is a path. */
function program(command: string): string | null {
  const first = command.split(/\s+/)[0] ?? '';
  return first.startsWith('/') ? first : null;
}

function versionsOf(name: string, pid: number, command: string): Version[] {
  const out: Version[] = [];
  const add = (n: string, v: string | null | undefined): void => {
    if (v) out.push({ name: n, version: v.replace(/^v/, '') });
  };
  if (name === 'keel-board daemon') {
    add('Keel', readVersionStatus()?.version);
    const bin = program(command);
    add('Node', bin && /\/node$/.test(bin) ? binaryVersion(bin) : null);
  } else if (name === 'board (web)') {
    // The board serves from its own folder ($DATA_DIR/web): the version `open` built.
    add('Keel', readTrimmed(join(process.cwd(), '.keel-board-version')));
    try {
      add('Next.js', JSON.parse(readFileSync(join(process.cwd(), 'node_modules', 'next', 'package.json'), 'utf8')).version);
    } catch {
      /* unknown */
    }
    if (pid === process.pid) add('Node', process.versions.node);
    else {
      const bin = program(command);
      add('Node', bin && /\/node$/.test(bin) ? binaryVersion(bin) : null);
    }
  } else if (name === STORE) {
    const bin = program(command);
    add('Firenook', bin ? binaryVersion(bin) : null);
  }
  return out;
}

// pid → first listening TCP port.
function listeningPorts(): Map<number, number> {
  const map = new Map<number, number>();
  try {
    const out = execFileSync('/usr/sbin/lsof', ['-nP', '-iTCP', '-sTCP:LISTEN'], {
      encoding: 'utf8',
      timeout: 4000,
    });
    for (const line of out.split('\n').slice(1)) {
      const cols = line.trim().split(/\s+/);
      if (cols.length < 9) continue;
      const pid = Number(cols[1]);
      // The NAME column is e.g. "*:4317" or "127.0.0.1:8090", followed by a
      // state like "(LISTEN)" — so scan for the address token, not the last one.
      let port: number | null = null;
      for (const c of cols) {
        const m = c.match(/:(\d+)$/);
        if (m) port = Number(m[1]);
      }
      if (pid && port !== null && !map.has(pid)) map.set(pid, port);
    }
  } catch {
    /* lsof unavailable — ports just stay null */
  }
  return map;
}

function classify(command: string, port: number | null, boardPort: number): string | null {
  if (/dist\/daemon\.js\b/.test(command) || /\bdaemon\.(js|ts)\b/.test(command))
    return DAEMON;
  if (/\bfirenook firestore\b/.test(command)) return STORE;
  if (port === boardPort && /\b(next|node)\b/.test(command)) return BOARD;
  // The daemon's sleep helper (src/lib/power.ts), built into <dataDir>/cache.
  if (/\/cache\/power-watch-[0-9a-f]{12}\b/.test(command)) return 'sleep watcher';
  // `keel board update` (src/update.ts), started by the daemon or by hand.
  if (/\/dist\/update\.js\b|\bbin\/keel-board update\b/.test(command)) return 'keel board update';
  return null;
}

/** A child process's name: what it runs, without its path. */
function childName(command: string): string {
  const words = command.split(/\s+/);
  const base = (w: string): string => w.split('/').pop() ?? w;
  const first = base(words[0] ?? '');
  // An interpreter or shell: name what it runs.
  if (/^(node|zsh|bash|sh|tsx|npx)$/.test(first)) {
    const script = words.slice(1).find((w) => !w.startsWith('-'));
    if (script) return `${first} ${base(script)}`;
  }
  return first;
}

// Scan `ps`/`lsof` and return the classified keel-board processes. Throws if `ps`
// itself fails so callers can distinguish "no matches" from "couldn't scan".
function collectProcesses(): ProcInfo[] {
  // Try mode (KEEL_TRY=1): its own board port, and only its own processes (the live daemon is not listed, so it can't be killed from here).
  const boardPort = tryBoardPort() ?? (Number(process.env.PORT) || 4317);
  const here = boardDataDir();
  const ports = listeningPorts();

  const out = execFileSync('/bin/ps', ['-ax', '-o', 'pid=,ppid=,lstart=,command='], {
    encoding: 'utf8',
    timeout: 4000,
    maxBuffer: 8 * 1024 * 1024,
  });

  type Row = { pid: number; ppid: number; startedAtRaw: string; command: string };
  const rows: Row[] = [];
  for (const line of out.split('\n')) {
    const t = line.trim();
    if (!t) continue;
    const parts = t.split(/\s+/);
    if (parts.length < 8) continue;
    const pid = Number(parts[0]);
    if (!pid) continue;
    const command = parts.slice(7).join(' ');
    if (/[/ ]ps -ax|lsof -nP/.test(command)) continue; // skip our own probes
    rows.push({ pid, ppid: Number(parts[1]), startedAtRaw: parts.slice(2, 7).join(' '), command }); // lstart: DOW MON DD HH:MM:SS YYYY
  }

  const startedOf = (raw: string): string | null => {
    const d = new Date(raw);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const processes: ProcInfo[] = [];
  const listed = new Set<number>();
  const push = (r: Row, name: string, extra: Partial<ProcInfo> = {}): void => {
    const port = ports.get(r.pid) ?? null;
    const build = buildOf(name);
    processes.push({
      name,
      pid: r.pid,
      startedAt: startedOf(r.startedAtRaw),
      startedAtRaw: r.startedAtRaw,
      port,
      command: r.command,
      versions: versionsOf(name, r.pid, r.command),
      ...(build ? { build } : {}),
      ...extra,
    });
    listed.add(r.pid);
  };

  // 1. keel-board's own processes.
  for (const r of rows) {
    const name = classify(r.command, ports.get(r.pid) ?? null, boardPort);
    if (!name) continue;
    if (name !== BOARD && !belongsHere(r.command, here)) continue;
    push(r, name);
  }

  // 2. Whatever the daemon or the board started and is still running (a job's
  //    git or linear call, a backup, a board action), each under its parent.
  const children = new Map<number, Row[]>();
  for (const r of rows) children.set(r.ppid, [...(children.get(r.ppid) ?? []), r]);
  const roots = processes.filter((p) => p.name === DAEMON || p.name === BOARD);
  for (const root of roots) {
    const walk = (pid: number): void => {
      for (const c of children.get(pid) ?? []) {
        if (!listed.has(c.pid)) push(c, childName(c.command), { parentPid: pid, detail: `started by the ${root.name === DAEMON ? 'daemon' : 'board'}` });
        walk(c.pid);
      }
    };
    walk(root.pid);
  }

  // 3. The Claude sessions the daemon published for this device, still running.
  const byPid = new Map(rows.map((r) => [r.pid, r]));
  for (const s of selfSessions()) {
    const r = byPid.get(s.pid);
    if (!r || listed.has(r.pid)) continue;
    const what = [s.name, s.status].filter(Boolean).join(' · ');
    push(r, s.app && s.app !== 'claude' ? `${agentInfo(s.app).name} session` : 'Claude session', what ? { detail: what } : {});
  }

  // daemons first (so duplicates are obvious), then keel-board's, then children under their parent, then sessions.
  const rank = (p: ProcInfo): number =>
    p.name === DAEMON ? 0 : p.parentPid ? 2 : p.name.endsWith(' session') ? 3 : 1;
  processes.sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name) || a.pid - b.pid);
  return processes;
}

export async function GET(): Promise<NextResponse> {
  let processes: ProcInfo[];
  try {
    processes = collectProcesses();
  } catch {
    return NextResponse.json({ processes: [], daemonCount: 0, error: 'ps failed' });
  }
  const daemonCount = processes.filter((p) => p.name === DAEMON).length;
  const status = readDaemonStatusFile();
  const daemon = status
    ? {
        status,
        stale:
          Date.now() - Date.parse(status.updatedAt) > DAEMON_STATUS_FRESH_MS ||
          !processes.some((p) => p.name === DAEMON && p.pid === status.pid),
      }
    : null;
  const v = readVersionStatus();
  const plugins = v
    ? { version: v.version, mode: v.mode, dev: v.dev, devReason: v.devReason, update: v.update, release: v.release ?? null }
    : null;
  return NextResponse.json({ processes, daemonCount, daemon, boardStreams: boardStreams(), plugins, installed: installedPlugins() });
}

export async function POST(req: Request): Promise<NextResponse> {
  let pid: number;
  try {
    const body = (await req.json()) as { pid?: unknown };
    pid = Number(body?.pid);
  } catch {
    return NextResponse.json({ ok: false, error: 'bad request' }, { status: 400 });
  }
  if (!Number.isInteger(pid) || pid <= 1) {
    return NextResponse.json({ ok: false, error: 'invalid pid' }, { status: 400 });
  }

  // Re-validate against a live scan: only a *currently-running keel-board daemon*
  // may be killed. This is the security boundary — never trust the pid alone.
  let processes: ProcInfo[];
  try {
    processes = collectProcesses();
  } catch {
    return NextResponse.json({ ok: false, error: 'ps failed' }, { status: 500 });
  }
  const target = processes.find((p) => p.pid === pid);
  if (!target || target.name !== DAEMON) {
    return NextResponse.json(
      { ok: false, error: 'pid is not a running keel-board daemon' },
      { status: 409 },
    );
  }

  try {
    process.kill(pid, 'SIGTERM');
  } catch (e) {
    return NextResponse.json(
      { ok: false, error: (e as { message?: string })?.message ?? 'kill failed' },
      { status: 500 },
    );
  }
  return NextResponse.json({ ok: true, pid });
}
