// lib/codex-sessions.ts — the Codex sessions running right now, and the ones before, for
// the cards and `keel board peers`.
//
// Codex has no session files of its own like Claude Code's ~/.claude/sessions. keel's
// hook (plugins/keel/scripts/keel-hook) writes one live record per running session:
// <keel plugin data>/codex-sessions/<session id>.live.json
//   { sessionId, pid, procStart, cwd, startedAt, status: busy|idle, statusAt, name }
// and removes it at SessionEnd. A crash leaves the file, so a record counts only while
// its pid is alive AND that process started at procStart (the rule of claude-sessions.ts);
// a stale file is ignored here, never deleted (keel's own 30 day clean-up does that).
// Beside it, while the session waits on the person: <session id>.wait.json { tool, since, … }.
//
// The ones before come from Codex's own session files, `rollout-*.jsonl` under
// $CODEX_HOME/sessions (CodexHistory). OpenAI calls their format unstable, so only the first
// line is read (id, folder, start, branch, the parent of a subagent's), and the file's own
// time says when the session was last active. A format this can't read costs the card its
// earlier Codex sessions, never the running one.
import { closeSync, existsSync, openSync, readdirSync, readFileSync, readSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { alive, squash, startTimes } from './claude-sessions.js';
import type { LiveProcess } from './claude-sessions.js';
import { sameOrUnder } from './join.js';
import type { PeerApp, SessionDoc } from './db/types.js';
import { pluginDir } from './keel-home.mjs';

/** Where keel's hook writes the records. */
export function codexSessionsDir(): string {
  return join(pluginDir('keel', 'data'), 'codex-sessions');
}

export interface CodexReadDeps {
  dir?: string;
  /** pid → `ps lstart` (UTC, spaces squeezed); null when `ps` couldn't run (records are then trusted on the pid alone). */
  startOf?: (pids: number[]) => Map<number, string> | null;
  isAlive?: (pid: number) => boolean;
}

/** A live Codex session: `log` is its rollout file, `waiting` what it waits on the person for. */
export interface CodexProcess extends LiveProcess {
  log: string | null;
  waiting: { tool: string; since: string } | null;
}

/** The wait keel's hook left beside a session's live record, or null. */
function readWait(dir: string, sessionId: string): CodexProcess['waiting'] {
  try {
    const w = JSON.parse(readFileSync(join(dir, `${sessionId}.wait.json`), 'utf8')) as Record<string, unknown>;
    const since = isoOrNull(w.since);
    return typeof w.tool === 'string' && w.tool && since ? { tool: w.tool, since: new Date(since).toISOString() } : null;
  } catch {
    return null; // none, or mid-write: the next scan reads it
  }
}

const strOrNull = (v: unknown): string | null => (typeof v === 'string' && v ? v : null);
const isoOrNull = (v: unknown): string | null => (typeof v === 'string' && Number.isFinite(Date.parse(v)) ? v : null);

/**
 * Live Codex sessions as `LiveProcess`es, newest first. The status stays busy/idle (what
 * Claude uses), so `peerState` shows working/idle for both. No Remote Control, no tmux.
 */
export function readCodexProcesses(deps: CodexReadDeps = {}): CodexProcess[] {
  const dir = deps.dir ?? codexSessionsDir();
  const isAlive = deps.isAlive ?? alive;
  let files: string[];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.live.json'));
  } catch {
    return [];
  }
  const found: CodexProcess[] = [];
  for (const f of files) {
    let r: Record<string, unknown>;
    try {
      r = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    } catch {
      continue; // mid-write: the next scan picks it up
    }
    const pid = Number(r.pid);
    if (!pid || typeof r.sessionId !== 'string' || typeof r.cwd !== 'string' || typeof r.procStart !== 'string') continue;
    if (!isAlive(pid)) continue;
    const startedAt = isoOrNull(r.startedAt);
    found.push({
      pid,
      sessionId: r.sessionId,
      cwd: r.cwd,
      procStart: squash(r.procStart),
      startedAt: startedAt ? new Date(startedAt).toISOString() : new Date(0).toISOString(),
      tmuxPane: null,
      name: strOrNull(r.name),
      bridgeSessionId: null,
      status: r.status === 'busy' || r.status === 'idle' ? r.status : null,
      statusAt: isoOrNull(r.statusAt),
      log: strOrNull(r.log),
      waiting: readWait(dir, r.sessionId),
    });
  }
  const starts = found.length ? (deps.startOf ?? startTimes)(found.map((s) => s.pid)) : null;
  return found
    .filter((s) => !starts || starts.get(s.pid) === s.procStart)
    .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** What the stop reminders read of a running Codex session that has no doc yet (its file not found): where it runs and its name. */
export const codexStopDoc = (p: LiveProcess): SessionDoc =>
  ({ sessionId: p.sessionId, cwd: p.cwd, worktreePath: p.cwd, title: p.name, gitBranch: null, lastActivity: null }) as unknown as SessionDoc;

/** Whether a Codex session took up work again after it stopped at `stoppedMs`: a newer turn is running (the record's own stamp, whole seconds). */
export const codexResumed = (p: LiveProcess, stoppedMs: number): boolean =>
  p.status === 'busy' && !!p.statusAt && Date.parse(p.statusAt) > stoppedMs;

// ── the sessions before (Codex's own files) ─────────────────────────────────

/** One Codex session as its rollout file (or, without one that can be read, its live record) has it. */
export interface CodexSession {
  sessionId: string;
  file: string;
  cwd: string;
  startedAt: string | null;
  branch: string | null;
  version: string | null;
  title: string | null;
  /** The file's last write; null when there is none. */
  lastWriteMs: number | null;
  /** The newest write of its subagents' files. */
  subagentWriteMs: number | null;
}

interface Head {
  sessionId: string;
  cwd: string;
  startedAt: string | null;
  branch: string | null;
  version: string | null;
  /** The session that started it, for a subagent's file. */
  parent: string | null;
}

/** The first line is about 30 KB (it holds the instructions); one longer than this is not read. */
const HEAD_MAX = 1024 * 1024;

function firstLine(file: string): string | null {
  const fd = openSync(file, 'r');
  try {
    let text = Buffer.alloc(0);
    const chunk = Buffer.alloc(64 * 1024);
    while (text.length < HEAD_MAX) {
      const n = readSync(fd, chunk, 0, chunk.length, text.length);
      if (n === 0) return null; // no whole line yet
      const nl = chunk.subarray(0, n).indexOf(10);
      text = Buffer.concat([text, chunk.subarray(0, nl < 0 ? n : nl)]);
      if (nl >= 0) return text.toString('utf8');
    }
    return '';
  } finally {
    closeSync(fd);
  }
}

const obj = (v: unknown): Record<string, unknown> => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});

/** A rollout's first line, or null when it is not a session's (another format, junk). */
export function parseRolloutHead(line: string): Head | null {
  let rec: Record<string, unknown>;
  try {
    rec = obj(JSON.parse(line));
  } catch {
    return null;
  }
  const p = obj(rec.payload);
  const sessionId = strOrNull(p.id);
  const cwd = strOrNull(p.cwd);
  if (rec.type !== 'session_meta' || !sessionId || !cwd) return null;
  const sub = obj(p.source).subagent;
  const parent = strOrNull(p.parent_thread_id) ?? strOrNull(obj(obj(sub).thread_spawn).parent_thread_id);
  // A subagent whose parent isn't named belongs to no session shown: its own id keeps it out.
  const isSub = sub !== undefined || p.thread_source === 'subagent';
  const started = isoOrNull(p.timestamp);
  return {
    sessionId,
    cwd,
    startedAt: started ? new Date(started).toISOString() : null,
    branch: strOrNull(obj(p.git).branch),
    version: strOrNull(p.cli_version),
    parent: parent ?? (isSub ? sessionId : null),
  };
}

/** A rollout file as the backup knows it (lib/transcript-archive.ts). */
export interface CodexFile {
  /** `codex/<YYYY>/<MM>/<DD>/rollout-….jsonl`, the day from the name: the same wherever the file is now (Codex moves an archived one). */
  rel: string;
  abs: string;
}

const CODEX_REL = /^codex\/(\d{4}\/\d{2}\/\d{2}\/rollout-[^/]+\.jsonl)$/;

/** A file's `rel`, or null for a name without a day (Codex has none such today). */
export function codexRel(name: string): string | null {
  const m = name.match(/^rollout-(\d{4})-(\d{2})-(\d{2})T[^/]*\.jsonl$/);
  return m ? `codex/${m[1]}/${m[2]}/${m[3]}/${name}` : null;
}

export const isCodexRel = (rel: string): boolean => CODEX_REL.test(rel);

/** This Mac's rollout files, for one backup, status or restore. */
export interface CodexFiles {
  /** Whether Codex has a folder on this Mac: without one nothing of it is missing here, or restored. */
  here: boolean;
  /** The files of the sessions that began in `worktree` or below it, their subagents' included. */
  of(worktree: string): CodexFile[];
  /** The file, wherever Codex keeps it now; null: not on this Mac. */
  find(rel: string): string | null;
  /** Where a restored one goes. */
  dest(rel: string): string;
}

export class CodexHistory {
  /** file → its first line, read once (null: not a session's). */
  private heads = new Map<string, Head | null>();
  private titles = new Map<string, string>();
  private titlesKey = '';

  constructor(private readonly home: string = process.env.CODEX_HOME || join(homedir(), '.codex')) {}

  private files(): string[] {
    const out: string[] = [];
    for (const sub of ['sessions', 'archived_sessions']) {
      try {
        for (const f of readdirSync(join(this.home, sub), { recursive: true, encoding: 'utf8' })) {
          if (/(^|\/)rollout-[^/]*\.jsonl$/.test(f)) out.push(join(this.home, sub, f));
        }
      } catch {
        /* no Codex here, or none archived */
      }
    }
    return out;
  }

  /** Thread names (session_index.jsonl; the last line of an id wins), read again when the file changed. */
  private readTitles(): void {
    const file = join(this.home, 'session_index.jsonl');
    try {
      const st = statSync(file);
      const key = `${st.mtimeMs}:${st.size}`;
      if (key === this.titlesKey) return;
      const titles = new Map<string, string>();
      for (const line of readFileSync(file, 'utf8').split('\n')) {
        try {
          const r = obj(JSON.parse(line));
          if (typeof r.id === 'string' && typeof r.thread_name === 'string') titles.set(r.id, r.thread_name);
        } catch {
          /* a blank or half-written line */
        }
      }
      this.titles = titles;
      this.titlesKey = key;
    } catch {
      /* none yet */
    }
  }

  /**
   * The person's Codex sessions (not their subagents) whose folder `wanted` takes. A
   * running one whose file can't be found or read comes from its live record.
   */
  scan(live: readonly CodexProcess[], wanted: (cwd: string) => boolean): CodexSession[] {
    this.readHeads();
    this.readTitles();
    const rootOf = this.roots();
    const out = new Map<string, CodexSession>();
    const subs = new Map<string, number>();
    for (const [file, h] of this.heads) {
      if (!h || !wanted(h.cwd)) continue;
      let at: number;
      try {
        at = statSync(file).mtimeMs;
      } catch {
        continue;
      }
      if (h.parent) {
        const root = rootOf(h.sessionId);
        if (at > (subs.get(root) ?? 0)) subs.set(root, at);
        continue;
      }
      if ((out.get(h.sessionId)?.lastWriteMs ?? -1) >= at) continue;
      const { parent: _p, ...head } = h;
      out.set(h.sessionId, { ...head, file, title: this.titles.get(h.sessionId) ?? null, lastWriteMs: at, subagentWriteMs: null });
    }
    for (const p of live) {
      if (out.has(p.sessionId) || !wanted(p.cwd)) continue;
      out.set(p.sessionId, { sessionId: p.sessionId, file: p.log ?? '', cwd: p.cwd, startedAt: p.startedAt, branch: null, version: null, title: p.name, lastWriteMs: null, subagentWriteMs: null });
    }
    for (const [id, at] of subs) {
      const s = out.get(id);
      if (s) s.subagentWriteMs = at;
    }
    return [...out.values()];
  }

  /** The files on this Mac, for the backup: one listing, first lines read once. */
  backupFiles(): CodexFiles {
    const byRel = new Map<string, string>();
    for (const file of this.readHeads()) {
      const rel = codexRel(basename(file));
      if (rel) byRel.set(rel, file);
    }
    const rootOf = this.roots();
    const cwdOf = new Map<string, string>();
    for (const h of this.heads.values()) if (h) cwdOf.set(h.sessionId, h.cwd);
    const at = (rel: string): string => join(this.home, 'sessions', rel.slice('codex/'.length));
    return {
      here: existsSync(this.home),
      of: (worktree) => {
        if (!worktree) return [];
        const out: CodexFile[] = [];
        for (const [file, h] of this.heads) {
          const rel = h && codexRel(basename(file));
          if (!h || !rel) continue;
          if (sameOrUnder(h.cwd, worktree) || sameOrUnder(cwdOf.get(rootOf(h.sessionId)) ?? h.cwd, worktree)) out.push({ rel, abs: file });
        }
        return out;
      },
      // One Codex compressed (`.jsonl.zst`, a setting it has switched off so far) is here too.
      find: (rel) => byRel.get(rel) ?? [at(rel), join(this.home, 'archived_sessions', basename(rel))].map((f) => `${f}.zst`).find((f) => existsSync(f)) ?? null,
      dest: at,
    };
  }

  /** Reads the first line of every file not read yet, and forgets the ones that are gone. → every file. */
  private readHeads(): string[] {
    const files = this.files();
    const there = new Set(files);
    for (const f of this.heads.keys()) if (!there.has(f)) this.heads.delete(f);
    for (const f of files) {
      if (this.heads.has(f)) continue;
      try {
        const line = firstLine(f);
        if (line !== null) this.heads.set(f, parseRolloutHead(line));
      } catch {
        /* gone or unreadable: tried again by the next scan */
      }
    }
    return files;
  }

  /** A session's id → the one a person started: itself, or a subagent's outermost parent. */
  private roots(): (id: string) => string {
    const parents = new Map<string, string>();
    for (const h of this.heads.values()) if (h?.parent) parents.set(h.sessionId, h.parent);
    return (id: string): string => {
      let at = id;
      for (let n = 0; n < 10; n++) {
        const up = parents.get(at);
        if (!up || up === at) break;
        at = up;
      }
      return at;
    };
  }
}

const isoOf = (ms: number | null): string | null => (ms === null ? null : new Date(ms).toISOString());

/** A Codex session (or `o.app`'s: lib/grok-sessions.ts) as the store keeps it, in the shape of a Claude Code one with its `app`. `p`: its live record, while it runs. */
export function codexSessionDoc(
  s: CodexSession,
  p: CodexProcess | undefined,
  o: { app?: PeerApp; projectId: string; deviceId: string; worktreePath: string | null; nowIso: string },
): SessionDoc {
  return {
    sessionId: s.sessionId,
    app: o.app ?? 'codex',
    projectId: o.projectId,
    deviceId: o.deviceId,
    unitId: null,
    title: p?.name ?? s.title,
    cwd: s.cwd,
    gitBranch: s.branch,
    worktreePath: o.worktreePath,
    projectDir: s.file ? dirname(s.file) : '',
    filePath: s.file,
    firstActivity: s.startedAt,
    lastActivity: isoOf(s.lastWriteMs) ?? p?.statusAt ?? s.startedAt,
    subagentActivity: isoOf(s.subagentWriteMs),
    userMsgs: 0,
    assistantMsgs: 0,
    version: s.version,
    entrypoint: null,
    // Keel's own record of the turn, not a guess from the file's time.
    activity: p?.status === 'busy' ? 'active' : 'idle',
    waitingSince: p?.waiting?.since ?? null,
    waitingTool: p?.waiting?.tool ?? null,
    pr: null,
    openAsks: [],
    overlayWaits: [],
    inProject: true,
    archived: false,
    updatedAt: o.nowIso,
  };
}
