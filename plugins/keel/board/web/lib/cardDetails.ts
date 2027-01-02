// lib/cardDetails.ts — what a card's details panel shows from its state.yaml.
//
// The card carries the whole parsed state.yaml (`unit.state`), so the panel
// reads it here, the same way the keel plugin's `/keel-project` pane reads the
// file (plugins/keel/hooks/project/info.ts): leniently, a field the file lacks
// or holds in an older shape is left out rather than failing the panel. Time
// per phase comes from `phases[].engaged_minutes` and `time_spent`, which the
// keel plugin's time-log hook writes into state.yaml on every Stop, so another
// Mac's card has them too.

type Doc = Record<string, unknown>;

export interface ThreadLink {
  label: string;
  channel: string | null;
  url: string | null;
}

/** One session's work on a phase (`phases[].sessions`, written from the keel time log since keel 2.46.0). */
export interface DetailsSession {
  id: string;
  /** An agent's id (lib/agents.ts); null: worked before its app was logged. */
  app: string | null;
  startedAt: string | null;
  /** Null while it is still in the phase, or when its end was never seen. */
  endedAt: string | null;
}

export interface DetailsPhase {
  number: number;
  label: string;
  status: string;
  startedAt: string | null;
  endedAt: string | null;
  iterations: number;
  engagedMinutes: number | null;
  /** Oldest first; empty for a phase no session was recorded on. */
  sessions: DetailsSession[];
}

export interface DetailsPr {
  url: string;
  number: string;
  branch: string | null;
  createdAt: string | null;
  reviewThread: ThreadLink | null;
}

export interface CardDetails {
  kind: 'ticket' | 'project';
  owner: { role: 'Assignee' | 'Lead'; name: string } | null;
  dueDate: string | null;
  labels: string[];
  parentProject: { name: string; url: string | null } | null;
  initiatives: string[];
  relatedTickets: Array<{ label: string; identifier: string; url: string }>;
  phases: DetailsPhase[];
  /** Total engaged minutes (`time_spent.engaged_minutes`), when recorded. */
  engagedMinutes: number | null;
  threads: ThreadLink[];
  prs: DetailsPr[];
}

const RELATED_TICKETS: Record<string, string> = {
  prd_ticket_id: 'PRD',
  prototype_ticket_id: 'Prototype',
  tad_ticket_id: 'TAD',
  implementation_plan_ticket_id: 'Plan',
};

/** slack.* keys the schema names, in the order the panel lists them. */
const THREAD_LABELS: Record<string, string> = {
  project_thread: 'Project thread',
  release_thread: 'Release thread',
  pr_review_threads: 'PR review',
};

const PHASE_LABELS: Record<string, string> = {
  'context-creation': 'Context',
  'codebase-research': 'Research',
  'initial-prd-draft': 'PRD draft',
  'prd-creation': 'PRD draft',
  'prd-user-stories': 'Stories',
  'user-stories': 'Stories',
  'prototype-creation': 'Prototype',
  'complete-prd': 'PRD',
  'product-requirements': 'PRD',
  'tad-creation': 'TAD',
  'linear-tickets-creation': 'Tickets',
  'implementation-plan-creation': 'Plan',
  implementation: 'Implement',
};

function obj(v: unknown): Doc | null {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Doc) : null;
}
function str(v: unknown): string | null {
  return typeof v === 'string' && v !== '' ? v : null;
}
function num(v: unknown): number | null {
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}
function list(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function named(v: unknown): string | null {
  return str(obj(v)?.name);
}

function thread(label: string, v: unknown): ThreadLink | null {
  const t = obj(v);
  if (!t) return null;
  const channel = str(t.channel_name);
  const url = str(t.url);
  if (!channel && !url) return null;
  return { label, channel: channel && !channel.startsWith('#') ? `#${channel}` : channel, url };
}

function humanize(key: string): string {
  const words = key.replace(/_/g, ' ');
  return words.charAt(0).toUpperCase() + words.slice(1);
}

function threads(slack: Doc | null): ThreadLink[] {
  if (!slack) return [];
  const order = Object.keys(THREAD_LABELS);
  const rank = (k: string): number => (k in THREAD_LABELS ? order.indexOf(k) : 99);
  return Object.keys(slack)
    .sort((a, b) => rank(a) - rank(b))
    .flatMap((key) => {
      const label = THREAD_LABELS[key] ?? humanize(key);
      const v = slack[key];
      if (Array.isArray(v)) return v.flatMap((x, i) => thread(v.length > 1 ? `${label} ${i + 1}` : label, x) ?? []);
      return thread(label, v) ?? [];
    });
}

/** A bare ticket id as a link in the unit's Linear workspace. */
function issueUrl(unitUrl: string, identifier: string): string {
  const workspace = /linear\.app\/([^/]+)\//.exec(unitUrl)?.[1];
  return workspace ? `https://linear.app/${workspace}/issue/${identifier}` : unitUrl;
}

export function phaseLabel(name: string, number: number): string {
  return PHASE_LABELS[name] ?? (name || `Phase ${number}`);
}

/** The panel's view of a card's state.yaml; null when it is not a ticket, project or unit file. */
export function cardDetails(state: unknown): CardDetails | null {
  const root = obj(state);
  if (!root) return null;
  const block = obj(root.ticket) ? 'ticket' : obj(root.project) ? 'project' : obj(root.unit) ? 'unit' : null;
  if (!block) return null;
  const kind = block === 'project' ? 'project' : 'ticket';
  const unit = obj(root[block]) ?? {};
  const url = str(unit.url) ?? '';
  const owner = kind === 'ticket' ? named(unit.assignee) : named(unit.lead);
  return {
    kind,
    owner: owner ? { role: kind === 'ticket' ? 'Assignee' : 'Lead', name: owner } : null,
    dueDate: str(obj(unit.dates)?.due_date),
    labels: list(unit.labels).flatMap((l) => named(l) ?? []),
    parentProject: named(unit.parent_project)
      ? { name: named(unit.parent_project) ?? '', url: str(obj(unit.parent_project)?.url) }
      : null,
    initiatives: list(unit.initiatives).flatMap((i) => named(i) ?? []),
    relatedTickets: Object.entries(RELATED_TICKETS).flatMap(([key, label]) => {
      const identifier = str(unit[key]);
      return identifier ? [{ label, identifier, url: issueUrl(url, identifier) }] : [];
    }),
    phases: list(root.phases).flatMap((p) => {
      const phase = obj(p);
      if (!phase || typeof phase.number !== 'number' || phase.number === 0) return [];
      const runs = list(phase.iterations).map(obj).filter((i): i is Doc => i !== null);
      const first = runs[0];
      const last = runs[runs.length - 1];
      return [
        {
          number: phase.number,
          label: phaseLabel(str(phase.name) ?? '', phase.number),
          status: str(phase.status) ?? 'NOT_STARTED',
          startedAt: str(phase.started_at) ?? str(first?.started_at),
          endedAt: str(phase.ended_at) ?? str(last?.ended_at),
          iterations: runs.length,
          engagedMinutes: num(phase.engaged_minutes),
          sessions: list(phase.sessions).flatMap((s) => {
            const session = obj(s);
            const id = str(session?.id);
            return session && id ? [{ id, app: str(session.app), startedAt: str(session.started_at), endedAt: str(session.ended_at) }] : [];
          }),
        },
      ];
    }),
    engagedMinutes: num(obj(root.time_spent)?.engaged_minutes),
    threads: threads(obj(root.slack)),
    prs: list(root.prs).flatMap((p) => {
      const pr = obj(p);
      const prUrl = str(pr?.url);
      if (!pr || !prUrl) return [];
      return [
        {
          url: prUrl,
          number: /\/pull\/(\d+)/.exec(prUrl)?.[1] ?? prUrl,
          branch: str(pr.branch),
          createdAt: str(pr.created_at),
          reviewThread: thread('Review', pr.review_thread),
        },
      ];
    }),
  };
}

/** What each app takes after `--` to go on with one of its sessions. */
const RESUME_ARGS: Record<string, (id: string) => string> = { claude: (id) => `--resume ${id}`, codex: (id) => `resume ${id}`, grok: (id) => `-r ${id}` };

/**
 * The card's latest session, in the last phase it worked on, and the line that goes on with it: in
 * its worktree and its app, through Keel, so it has Keel's plugins and rules. Null when there is none
 * to go on with: one is running, the worktree is gone, or its app wasn't recorded.
 * `lastActivity`: what the board knows of each session's last activity, by id.
 */
export function resumeLatest(
  phases: DetailsPhase[],
  o: { worktreeDir: string | null; isRunning: boolean; lastActivity: ReadonlyMap<string, string | null> },
): { phase: number; id: string; command: string } | null {
  if (o.isRunning || !o.worktreeDir) return null;
  const last = (s: DetailsSession): number =>
    Math.max(0, ...[s.startedAt, s.endedAt, o.lastActivity.get(s.id)].map((t) => Date.parse(t ?? '')).filter(Number.isFinite));
  const all = phases.flatMap((p) => p.sessions.map((s) => ({ phase: p.number, s })));
  // A session that worked on several phases ties with itself: its latest start there decides.
  const top = all.sort((a, b) => last(b.s) - last(a.s) || Date.parse(b.s.startedAt ?? '') - Date.parse(a.s.startedAt ?? '') || b.phase - a.phase)[0];
  const args = top?.s.app ? RESUME_ARGS[top.s.app] : undefined;
  // The id goes into a line a person pastes in a shell: only an id's own characters.
  if (!top || !args || !/^[\w-]+$/.test(top.s.id)) return null;
  const dir = o.worktreeDir.replaceAll("'", "'\\''");
  return { phase: top.phase, id: top.s.id, command: `cd '${dir}' && keel session start --app ${top.s.app} -- ${args(top.s.id)}` };
}

/** `2h 05m`, `38m`: engaged minutes as the pane shows them. */
export function formatMinutes(min: number): string {
  if (min < 60) return `${min}m`;
  return `${Math.floor(min / 60)}h ${String(min % 60).padStart(2, '0')}m`;
}

/** A workflow folder from `workflow/` on (`workflow/me/tickets/kar-123`), else as given. */
export function workflowLabel(dir: string): string {
  const at = dir.lastIndexOf('/workflow/');
  return at >= 0 ? dir.slice(at + 1) : dir;
}
