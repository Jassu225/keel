/**
 * codex-statusline.ts — Keel's status line in Codex: the session's name, the model,
 * the context and the branch on the first line; on the second the unit, its phase and AUTO, and at the far right the
 * usage limits.
 * The figures and colours are the mod's (hooks/statusline/), so both apps say the same.
 *
 * Codex runs it as a small MCP server over stdio and reads one resource from it about
 * once a second, with the session's state in the request (Codex's own skill
 * `create-statusline` has the protocol and the types). `keel-codex` gives
 * Codex the server and the choice of it when it starts a session, so only Keel's have it.
 *
 *   codex-statusline.ts          the server
 */
import { execFileSync } from 'node:child_process';
import { readFileSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';

// The mod's files, by path: see phase-guard.ts.
const load = async (file: string) => {
  const m = await import(new URL(`../hooks/${file}`, import.meta.url).href);
  return m.default ?? m;
};
const { limitViews, COLORS } = await load('statusline/usage.ts');
const { parseState, progress } = await load('statusline/workflow.ts');
const SCRIPTS = fileURLToPath(new URL('.', import.meta.url));
const INDEX = join(process.env.CODEX_HOME || join(homedir(), '.codex'), 'session_index.jsonl');

const URI = 'ui://keel/statusline';
const TOOL = {
  name: 'statusline',
  title: 'Keel',
  description: 'Draws the status line. Codex reads it by itself: never call it.',
  inputSchema: { type: 'object', properties: {} },
  annotations: { readOnlyHint: true },
  _meta: { ui: { visibility: ['app'] }, 'openai/ui': { entrypoints: [{ type: 'statusline', resourceUri: URI }] } },
};

type Node = string | { type: string; props?: Record<string, unknown>; children?: (Node | null)[] };
type Window = { used_percent: number; window_minutes: number | null; resets_at: number | null } | null;
type State = {
  account?: { rate_limits?: { limit_id?: string; primary_limit: Window; secondary_limit: Window }[] };
  thread?: {
    model?: { display_name?: string; reasoning_level?: string };
    workspace?: { cwd?: string };
    id?: string;
    name?: string | null;
    usage?: { context?: { context_window_size?: number; used_tokens?: number; used_percentage?: number } };
  };
};
export type Unit = { identifier: string | null; url: string; auto: { on: boolean } } & Record<string, unknown>;

const text = (color: string | null, ...children: Node[]): Node => ({ type: 'text', ...(color ? { props: { color } } : {}), children });
const row = (...children: (Node | null)[]): Node => ({ type: 'row', props: { gap: 2, rowGap: 0, wrap: 'wrap' }, children: children.filter(Boolean) });
const badge = (color: string, label: string): Node => ({ type: 'badge', props: { color }, children: [label] });
const k = (n: number) => `${Math.floor(n / 1000)}k`;

/** The account's own five-hour and weekly windows, under the names the mod's limitViews knows. */
function limits(state: State) {
  const all = state.account?.rate_limits ?? [];
  const own = all.find((l) => l.limit_id === 'codex') ?? all[0];
  return [own?.primary_limit, own?.secondary_limit].flatMap((w) => {
    const kind = w?.window_minutes === 300 ? 'five_hour' : w?.window_minutes === 10080 ? 'seven_day' : null;
    return w && kind ? [{ kind, percentUsed: w.used_percent, resetsAt: w.resets_at ? new Date(w.resets_at * 1000).toISOString() : undefined }] : [];
  });
}

/** The unit and where it stands: the mod's pills, in the badges Codex has. */
function workflow(unit: Unit): (Node | null)[] {
  const id = unit.identifier ?? 'PROJECT';
  const { active, next, isSessionBoundary } = progress(unit);
  const now = active ?? next;
  return [
    unit.url ? { type: 'link', props: { href: unit.url }, children: [{ type: 'bold', children: [id] }] } : badge('info', id),
    unit.auto.on ? badge('info', 'AUTO') : null,
    now ? text(null, `${now.label} phase`) : null,
    active ? badge('warning', active.status === 'REVISITING' ? 'REVISITING' : 'IN PROGRESS')
      : next ? badge('secondary', isSessionBoundary ? 'NEXT · NEW SESSION' : 'UP NEXT')
        : badge('success', 'DONE'),
  ];
}

export function render(state: State, branch: string | null, unit: Unit | null, nowMs: number, name?: string | null): Node {
  const { model, usage } = state.thread ?? {};
  const c = usage?.context ?? {};
  const used = c.used_tokens ?? 0, size = c.context_window_size;
  const pct = Math.round(c.used_percentage ?? (size ? (used * 100) / size : 0));
  const items = [
    name ? text('#00afff', `@${name}`) : null,
    model?.display_name ? text('status-model', [model.display_name, model.reasoning_level].filter(Boolean).join(' ')) : null,
    text('status-usage', size ? `${k(used)}/${k(size)} (${pct}%)` : `${pct}% context`),
    branch ? text('status-branch', branch) : null,
  ].filter((n): n is Node => n !== null);
  const first: Node = { type: 'row', props: { gap: 1, rowGap: 0, wrap: 'wrap' }, children: items.flatMap((n, i) => (i ? [text(COLORS.muted, '|'), n] : [n])) };
  const windows: Node[] = limitViews(limits(state), nowMs).map((l: { text: string; color: string; reset: string }) => text(null, text(l.color, l.text), l.reset ? text(COLORS.muted, l.reset) : ''));
  if (!unit && !windows.length) return first;
  // The spacer takes the free width, so what follows it sits at the right edge.
  const second = row(...(unit ? workflow(unit) : []), ...(windows.length ? [{ type: 'spacer' }, ...windows] : []));
  return { type: 'col', props: { gap: 0 }, children: [first, second] };
}

// ── what is read from the checkout: looked up again after a while, not at each read ──

const out = (cwd: string, cmd: string, ...args: string[]) => {
  try {
    return execFileSync(cmd, args, { cwd, encoding: 'utf8', timeout: 2000, stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
  } catch {
    return null;
  }
};
function every<T>(ms: number, look: (cwd: string) => T) {
  const seen = new Map<string, { at: number; value: T }>();
  return (cwd: string): T => {
    const was = seen.get(cwd);
    if (was && Date.now() - was.at < ms) return was.value;
    const value = look(cwd);
    seen.set(cwd, { at: Date.now(), value });
    return value;
  };
}
const branchOf = every(5_000, (cwd) => out(cwd, 'git', 'branch', '--show-current'));
const stateFileOf = every(30_000, (cwd) => out(cwd, `${SCRIPTS}workflow-unit`)?.split('\t')[0] ?? null);
/**
 * The session's name as Codex has it stored, which is what `codex queue` looks for: Keel's
 * (keel-hook), or the person's own (/rename). The newest line of a session counts. The
 * snapshot's own name misses one that another process gave.
 */
const nameOf = every(1_000, (id) => {
  try {
    const line = readFileSync(INDEX, 'utf8').split('\n').filter((l) => l.includes(`"id":"${id}"`)).at(-1);
    return (line && String(JSON.parse(line).thread_name ?? '').trim()) || null;
  } catch {
    return null;
  }
});
let parsed: { file: string; mtime: number; unit: Unit | null } | null = null;
function unitOf(cwd: string): Unit | null {
  const file = stateFileOf(cwd);
  if (!file) return null;
  try {
    const mtime = statSync(file).mtimeMs;
    if (parsed?.file !== file || parsed.mtime !== mtime) parsed = { file, mtime, unit: parseState(readFileSync(file, 'utf8')) };
    return parsed.unit;
  } catch {
    return null;
  }
}

// ── the server ──

type Params = { name?: string; uri?: string; _meta?: Record<string, unknown> };
const methods: Record<string, (p: Params) => unknown> = {
  initialize: () => ({ protocolVersion: '2025-06-18', capabilities: { tools: {}, resources: {} }, serverInfo: { name: 'keel-statusline', version: '1' } }),
  ping: () => ({}),
  'tools/list': () => ({ tools: [TOOL] }),
  'tools/call': () => ({ content: [{ type: 'text', text: 'Codex draws the status line by itself. Nothing to do here.' }] }),
  'resources/list': () => ({ resources: [{ name: 'statusline', uri: URI, mimeType: 'application/json' }] }),
  'resources/templates/list': () => ({ resourceTemplates: [] }),
  'resources/read': (p) => {
    if (p.uri !== URI) throw new Error('unknown resource');
    const state = (p._meta?.['com.openai/codex-statusline-state'] ?? {}) as State;
    const cwd = state.thread?.workspace?.cwd;
    const tree = render(state, cwd ? branchOf(cwd) : null, cwd ? unitOf(cwd) : null, Date.now(), state.thread?.id ? nameOf(state.thread.id) ?? state.thread.name ?? state.thread.id : null);
    return { contents: [{ uri: URI, mimeType: 'application/json', text: JSON.stringify(tree) }] };
  },
};

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  for await (const line of createInterface({ input: process.stdin })) {
    let id: unknown = null;
    try {
      const request = JSON.parse(line);
      if (request.id === undefined) continue;
      id = request.id;
      const method = methods[request.method];
      const reply = method ? { result: method(request.params ?? {}) } : { error: { code: -32601, message: 'Method not found' } };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, ...reply }));
    } catch (e) {
      console.log(JSON.stringify({ jsonrpc: '2.0', id, error: { code: -32603, message: String((e as Error).message) } }));
    }
  }
}
