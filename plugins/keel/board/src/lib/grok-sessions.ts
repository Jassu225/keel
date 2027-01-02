// lib/grok-sessions.ts — the Grok Build sessions running right now, and the ones before, for the
// cards and `keel board peers`.
//
// The running ones come from keel's own records, `<keel plugin data>/grok-sessions/<session id>.live.json`
// (and `.wait.json`), written by keel-hook in the format of Codex's and read by the same code
// (lib/codex-sessions.ts). Grok's own list, ~/.grok/active_sessions.json, has no busy or idle and no wait.
//
// The ones before come from Grok's `agent-host/sessions/<id>/meta.json` under $GROK_HOME:
// { sessionId, title, createdAtMs, updatedAtMs, workspacePaths }. xAI documents no such file, so
// one this can't read costs the card its earlier Grok sessions, never the running one. A
// subagent's has no title, and keel-hook notes its parent in `grok-sessions/parents/<id>`.
//
// Only where Grok was set up for Keel (`grok.on` in apps.json): on any other Mac nothing of Grok's is read.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { CodexProcess, CodexSession } from './codex-sessions.js';
import { configDir, pluginDir } from './keel-home.mjs';

/** Where keel's hook writes the records. */
export const grokSessionsDir = (): string => join(pluginDir('keel', 'data'), 'grok-sessions');

/** Whether `keel setup grok` was run on this Mac. */
export function isGrokSetUp(): boolean {
  try {
    return JSON.parse(readFileSync(join(configDir(), 'apps.json'), 'utf8'))?.grok?.on === true;
  } catch {
    return false;
  }
}

interface Meta {
  sessionId: string;
  cwd: string;
  title: string | null;
  startedAt: string | null;
  updatedMs: number | null;
}

const ms = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null);

/** A session's meta.json, or null when it is not one this knows. */
export function parseGrokMeta(text: string): Meta | null {
  let m: Record<string, unknown>;
  try {
    m = JSON.parse(text);
  } catch {
    return null;
  }
  const cwd = Array.isArray(m?.workspacePaths) ? m.workspacePaths[0] : null;
  if (typeof m?.sessionId !== 'string' || !m.sessionId || typeof cwd !== 'string' || !cwd) return null;
  const created = ms(m.createdAtMs);
  return {
    sessionId: m.sessionId,
    cwd,
    title: typeof m.title === 'string' && m.title ? m.title : null,
    startedAt: created === null ? null : new Date(created).toISOString(),
    updatedMs: ms(m.updatedAtMs),
  };
}

export class GrokHistory {
  /** session folder → its meta.json as last read. */
  private metas = new Map<string, { stamp: string; meta: Meta | null }>();
  /** Sessions seen running: the person's, with a title or not. */
  private seen = new Set<string>();

  constructor(
    private readonly home: string = process.env.GROK_HOME || join(homedir(), '.grok'),
    private readonly records: string = grokSessionsDir(),
  ) {}

  /** The person's Grok sessions (not their subagents) whose folder `wanted` takes; a running one Grok has no file of comes from its live record. */
  scan(live: readonly CodexProcess[], wanted: (cwd: string) => boolean): CodexSession[] {
    for (const p of live) this.seen.add(p.sessionId);
    const out = new Map<string, CodexSession>();
    const subs = new Map<string, number>();
    for (const m of this.read()) {
      const parent = this.parentOf(m.sessionId);
      if (parent) {
        if ((m.updatedMs ?? 0) > (subs.get(parent) ?? 0)) subs.set(parent, m.updatedMs!);
        continue;
      }
      if ((!m.title && !this.seen.has(m.sessionId)) || !wanted(m.cwd)) continue;
      out.set(m.sessionId, { sessionId: m.sessionId, file: '', cwd: m.cwd, startedAt: m.startedAt, branch: null, version: null, title: m.title, lastWriteMs: m.updatedMs, subagentWriteMs: null });
    }
    for (const p of live) {
      if (out.has(p.sessionId) || !wanted(p.cwd)) continue;
      out.set(p.sessionId, { sessionId: p.sessionId, file: '', cwd: p.cwd, startedAt: p.startedAt, branch: null, version: null, title: p.name, lastWriteMs: null, subagentWriteMs: null });
    }
    for (const [id, at] of subs) {
      const s = out.get(id);
      if (s) s.subagentWriteMs = at;
    }
    return [...out.values()];
  }

  /** The top session of a subagent's (keel-hook writes that one, also for a subagent's subagent), or null. */
  private parentOf(id: string): string | null {
    if (!/^[A-Za-z0-9_-]+$/.test(id)) return null;
    try {
      return readFileSync(join(this.records, 'parents', id), 'utf8').trim() || null;
    } catch {
      return null;
    }
  }

  /** Every session's meta.json, read again only when it changed. */
  private read(): Meta[] {
    const root = join(this.home, 'agent-host', 'sessions');
    let ids: string[];
    try {
      ids = readdirSync(root);
    } catch {
      ids = [];
    }
    const there = new Set(ids);
    for (const id of this.metas.keys()) if (!there.has(id)) this.metas.delete(id);
    const out: Meta[] = [];
    for (const id of ids) {
      const file = join(root, id, 'meta.json');
      try {
        const st = statSync(file);
        const stamp = `${st.size}:${st.mtimeMs}`;
        const had = this.metas.get(id);
        const got = had?.stamp === stamp ? had : { stamp, meta: parseGrokMeta(readFileSync(file, 'utf8')) };
        this.metas.set(id, got);
        if (got.meta) out.push(got.meta);
      } catch {
        /* none yet, or gone */
      }
    }
    return out;
  }
}
