'use client';
import { useEffect, useState } from 'react';
import type { InboxAddress, InboxThreadRef, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { AutoSwitch } from '@/components/AutoSwitch';
import { AgentLogo } from '@/components/icons';
import { agentOf } from '@/lib/agents';
import { RemoveWorktree } from '@/components/RemoveWorktree';
import { TranscriptBackup } from '@/components/TranscriptBackup';
import { useBackupStatus } from '@/lib/backupStatus';
import { useShared } from '@/lib/boardData';
import { DeviceChip, agoText, deviceLabel, isDeviceStale, showDeviceChips } from '@/components/DeviceChip';
import { hasOverdueReminder } from '@/lib/needsYou';
import { uidOf } from '@/lib/projects';
import { useCardDetails } from '@/components/CardDetails';
import { VersionLabel } from '@/components/VersionLabel';

// A session counts as "active" (glowing border) if it wrote within this window.
// Derived client-side off a ticking clock (passed down from the board) so the
// glow self-expires, instead of trusting the daemon's snapshot 'activity' flag
// (which never re-evaluates on a timer and can stay stuck on).
const ACTIVE_WINDOW_MS = 5 * 60_000;

/**
 * Copy a path to the clipboard with brief feedback. On a card it reads "⧉ path"
 * (the path itself isn't shown); where the path is shown beside it, as in the
 * details panel, pass `label="⧉ copy"`.
 */
export function CopyPath({
  path,
  on,
  label = '⧉ path',
  what = 'worktree path',
}: {
  path: string;
  /** Another device's name: the path is there, not here. */
  on?: string;
  label?: string;
  /** What the path is, for the tooltip. */
  what?: string;
}) {
  const [copied, setCopied] = useState(false);
  const onCopy = async (e: React.MouseEvent): Promise<void> => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(path);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // clipboard blocked (no https / no permission) — path still shown on hover
    }
  };
  return (
    <button
      type="button"
      onClick={onCopy}
      title={on ? `Copy the ${what} (path on ${on}):\n${path}` : `Copy the ${what}:\n${path}`}
      className="rounded-sm bg-slate-800 px-1.5 py-0.5 font-medium text-slate-400 hover:bg-slate-700 hover:text-slate-200"
    >
      {copied ? 'copied' : label}
    </button>
  );
}

export function relTime(iso: string | null): string {
  if (!iso) return '—';
  const ms = Date.now() - Date.parse(iso);
  const m = Math.floor(ms / 60000);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ago`;
  return `${Math.floor(h / 24)}d ago`;
}

export function absTime(iso: string | null): string {
  return iso ? new Date(iso).toLocaleString() : 'no activity recorded';
}

/** ⏰ control: set / list / clear per-card custom reminders. Writes go to the
 * board server (/api/reminders); the live subscription re-renders. */
export function ReminderControls({ unitId, projectId, reminders }: { unitId: string; projectId: string; reminders: ReminderDoc[] }) {
  const [open, setOpen] = useState(false);
  const [val, setVal] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const mine = reminders
    .filter((r) => r.kind === 'custom' && !r.cleared && r.unitId === unitId && r.projectId === projectId)
    .sort((a, b) => (a.dueAt ?? '').localeCompare(b.dueAt ?? ''));

  const add = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    e.stopPropagation();
    const v = val.trim();
    if (!v) return;
    setBusy(true);
    const isRel = /^\d+\s*[mhd]$/i.test(v);
    try {
      await fetch('/api/reminders', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(isRel ? { unitId, projectId, relative: v, note } : { unitId, projectId, dueAt: v, note }),
      });
      setVal('');
      setNote('');
      setOpen(false);
    } catch {
      // surfaced by the lack of a new chip
    }
    setBusy(false);
  };
  const clear = async (uid: string): Promise<void> => {
    await fetch('/api/reminders', {
      method: 'DELETE',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid }),
    }).catch(() => {});
  };

  return (
    <>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          setOpen((o) => !o);
        }}
        title="Set a reminder"
        className="rounded-sm bg-slate-800 px-1.5 py-0.5 font-medium text-slate-400 hover:bg-slate-700 hover:text-slate-200"
      >
        ⏰{mine.length ? ` ${mine.length}` : ''}
      </button>
      {open && (
        <form
          onSubmit={add}
          onClick={(e) => e.stopPropagation()}
          className="mt-1 w-full space-y-1 rounded-sm border border-slate-700 bg-slate-800 p-2"
        >
          <input
            value={val}
            onChange={(e) => setVal(e.target.value)}
            placeholder="30m · 2h · 1d · or 2026-06-20T15:00"
            spellCheck={false}
            className="w-full rounded-sm border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-100 placeholder-slate-500"
          />
          <input
            value={note}
            onChange={(e) => setNote(e.target.value)}
            placeholder="note (optional)"
            className="w-full rounded-sm border border-slate-700 bg-slate-900 px-2 py-1 text-[11px] text-slate-100 placeholder-slate-500"
          />
          <button
            type="submit"
            disabled={busy}
            className="rounded-sm bg-indigo-600 px-2 py-0.5 text-[11px] font-medium text-white disabled:opacity-50"
          >
            {busy ? 'setting…' : 'set reminder'}
          </button>
          {mine.map((r) => (
            <div key={r.uid} className="flex items-center justify-between gap-2 text-[10px] text-slate-400">
              <span className="truncate" title={r.note}>
                {r.dueAt ? new Date(r.dueAt).toLocaleString() : ''}
                {r.note ? ` · ${r.note}` : ''}
              </span>
              <button
                type="button"
                onClick={() => clear(r.uid)}
                className="shrink-0 text-slate-500 hover:text-red-400"
                title="Clear reminder"
              >
                ✕
              </button>
            </div>
          ))}
        </form>
      )}
    </>
  );
}

const PRIORITY_COLOR: Record<string, string> = {
  Urgent: 'bg-red-950 text-red-300',
  High: 'bg-orange-950 text-orange-300',
  Medium: 'bg-yellow-950 text-yellow-300',
  Low: 'bg-slate-800 text-slate-400',
};

/**
 * Linear's default colours by workflow state type, for a card the daemon has
 * not read live yet (its state.yaml has only the status name). Once synced the
 * card uses the exact colour Linear reports for that state.
 */
const STATUS_TYPE_COLOR: Record<string, string> = {
  triage: '#fc7840',
  backlog: '#bec2c8',
  unstarted: '#e2e2e2',
  started: '#f2c94c',
  completed: '#5e6ad2',
  canceled: '#95a2b3',
};
const STATUS_NAME_TYPE: Record<string, string> = {
  triage: 'triage',
  backlog: 'backlog',
  todo: 'unstarted',
  'in progress': 'started',
  'in review': 'started',
  done: 'completed',
  canceled: 'canceled',
  cancelled: 'canceled',
  duplicate: 'canceled',
};
export function statusColor(unit: WorkUnitDoc): string {
  if (unit.linearStatusColor) return unit.linearStatusColor;
  const type = unit.linearStatusType ?? STATUS_NAME_TYPE[(unit.linearStatus ?? '').trim().toLowerCase()];
  return (type && STATUS_TYPE_COLOR[type]) || '#64748b';
}

/** A unit's ribbon (work that did not come from a tracker): one plain neutral grey, no label, no Linear. */
const UNIT_RIBBON_COLOR = '#64748b';

/** How long a Refresh waits for the daemon's answer before giving up. */
const CARD_REFRESH_TIMEOUT_MS = 60_000;

/**
 * The card's header ribbon: the ticket's Linear status in Linear's own colour,
 * and a ↻ that refreshes the whole card now — the daemon re-checks the worktree
 * list, re-reads the card's state.yaml, its Linear fields and its session
 * transcripts (the per-card form of each clock job), and the board re-reads its
 * backup status. The spinner stops when the card's cardRefreshedAt moves.
 */
function StatusRibbon({
  unit,
  ribbonSpace = false,
  elsewhere,
}: {
  unit: WorkUnitDoc;
  ribbonSpace?: boolean;
  /** Another device's card: its name. Only the owner's daemon refreshes a card, so no ↻. */
  elsewhere?: string;
}) {
  const { refresh: refreshBackups } = useBackupStatus();
  const details = useCardDetails();
  const [askedAt, setAskedAt] = useState<string | null | undefined>(undefined); // cardRefreshedAt when clicked
  const [timedOut, setTimedOut] = useState(false);
  const refreshing = askedAt !== undefined;
  const refreshedAt = unit.cardRefreshedAt ?? null;
  const failed = timedOut || (!refreshing && !!unit.cardRefreshError);

  useEffect(() => {
    if (refreshing && refreshedAt !== askedAt) setAskedAt(undefined);
  }, [refreshing, refreshedAt, askedAt]);
  useEffect(() => {
    if (!refreshing) return;
    const t = setTimeout(() => {
      setAskedAt(undefined);
      setTimedOut(true);
    }, CARD_REFRESH_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [refreshing]);

  const refresh = async (e: React.MouseEvent): Promise<void> => {
    e.stopPropagation();
    if (refreshing) return;
    setTimedOut(false);
    setAskedAt(refreshedAt);
    void refreshBackups();
    const res = await fetch('/api/card-refresh', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ uid: uidOf(unit) }),
    }).catch(() => null);
    if (!res?.ok) {
      setAskedAt(undefined);
      setTimedOut(true);
    }
  };

  // A unit has no Linear status: a plain grey band, no label, no colouring by status.
  const isUnit = unit.type === 'unit';
  const color = isUnit ? UNIT_RIBBON_COLOR : statusColor(unit);
  // A live ticket is read from Linear by its owner device's daemon with the
  // rest of that device's cards: the device records that read once
  // (devices/{id}.linearCheckedAt); a card only stamps its own time when its
  // Linear values changed. Removed cards aren't polled: theirs stands.
  const { board } = useShared();
  const owner = board.devices.find((d) => d.deviceId === (unit.deviceId ?? board.self));
  const checked = unit.worktreeDir ? (owner?.linearCheckedAt ?? null) : null;
  const own = unit.linearSyncedAt ?? null;
  const synced = checked && (!own || checked > own) ? checked : own;
  const title = timedOut
    ? 'The daemon did not answer — see its log (keel-board status). Click to retry.'
    : unit.cardRefreshError && !refreshing
      ? `Last refresh hit a problem: ${unit.cardRefreshError}. Click to retry.`
      : isUnit
        ? 'Refresh this card: worktree, state.yaml, sessions, backup status'
        : `Refresh this card: worktree, state.yaml, Linear, sessions, backup status` +
          (synced ? ` (Linear last read ${relTime(synced)})` : ' (Linear not read live yet)');

  return (
    <div
      className={`-mx-3 -mt-3 mb-2 flex items-center justify-between gap-2 rounded-t-lg border-b py-1 pl-3 ${
        ribbonSpace ? 'pr-14' : 'pr-3'
      }`}
      style={{ backgroundColor: `${color}26`, borderColor: `${color}55` }}
    >
      <span
        className="mr-auto flex min-w-0 items-center gap-1.5 text-[11px] font-medium"
        style={{ color }}
        title={
          elsewhere
            ? `On ${elsewhere}: only its daemon refreshes this card` +
              (isUnit ? '' : synced ? ` (Linear last read ${relTime(synced)})` : ' (Linear not read live yet)')
            : undefined
        }
      >
        {!isUnit && (
          <>
            <span className="inline-block h-2 w-2 shrink-0 rounded-full" style={{ backgroundColor: color }} />
            <span className="truncate">{unit.linearStatus ?? 'No status'}</span>
          </>
        )}
        {/* The ticket's agent (state.yaml's `app`; none = Claude Code), after the status text, which is what truncates. */}
        <AgentLogo agent={agentOf(unit).id} size={11} className="shrink-0" />
      </span>
      {!elsewhere && (
        <button
          type="button"
          onClick={refresh}
          disabled={refreshing}
          title={title}
          aria-label="Refresh this card"
          className={`shrink-0 rounded px-1 text-[11px] leading-4 hover:bg-black/30 ${
            failed ? 'text-red-400' : 'text-slate-400 hover:text-slate-200'
          }`}
        >
          <span className={`inline-block ${refreshing ? 'animate-spin' : ''}`}>{failed ? '!' : '↻'}</span>
        </button>
      )}
      {details && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            details.open(uidOf(unit));
          }}
          title="Details"
          aria-label={`Details of ${unit.identifier}`}
          aria-pressed={details.openUid === uidOf(unit)}
          className={`shrink-0 rounded px-1 leading-4 ${
            details.openUid === uidOf(unit) ? 'bg-indigo-600 text-white' : 'text-slate-400 hover:bg-black/30 hover:text-slate-200'
          }`}
        >
          <svg width="12" height="12" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" aria-hidden="true" className="inline-block">
            <path d="M3 4.5h10M3 8h10M3 11.5h10" />
          </svg>
        </button>
      )}
    </div>
  );
}

/** A thread in the Inbox web app: `#thread=<root>&msg=<message>` (the url ends in "/"). */
export function threadLink(inbox: InboxAddress | undefined, t: InboxThreadRef): string | null {
  if (!inbox?.url) return null;
  return `${inbox.url}#thread=${encodeURIComponent(t.threadId)}${
    t.linkMessageId ? `&msg=${encodeURIComponent(t.linkMessageId)}` : ''
  }`;
}

/**
 * The diagonal "Needs you" sash across the card's top-right corner: an Inbox
 * question, action item or unsent answer waits on you. Red when the agent has
 * stopped until you answer. Clicking it opens the first such thread.
 */
function NeedsYouRibbon({
  unit,
  inbox,
  elsewhere,
  linked = false,
}: {
  unit: WorkUnitDoc;
  inbox?: InboxAddress;
  elsewhere?: string;
  /** Another device's card whose Inbox is linked with this device's: this Inbox shows its threads. */
  linked?: boolean;
}) {
  const state = unit.inbox;
  if (!state?.needsYou) return null;
  const first = state.threads.find((t) => t.questions.length > 0) ?? state.threads[0];
  // Another device's Inbox answers on its own localhost: no link from here,
  // unless the two Inboxes are linked (then this one shows its threads).
  const href = first && (!elsewhere || linked) ? threadLink(inbox, first) : null;
  const waiting = state.threads.reduce((n, t) => n + t.open + t.picked, 0);
  const title =
    `${state.stopped ? 'Stopped on you: ' : ''}${waiting} Inbox item${waiting === 1 ? '' : 's'} waiting on you` +
    (state.since ? ` since ${relTime(state.since)}` : '') +
    (elsewhere && !linked
      ? ` — open the Inbox on ${elsewhere}, or link the two Inboxes (keel setup doctor: plannotator:linked)`
      : href
        ? inbox?.running
          ? ' — open the thread'
          : ' — the Inbox is closed: run `plannotator inbox`'
        : '');
  const cls = `needs-you-ribbon pointer-events-auto ${state.stopped ? 'needs-you-stopped' : ''}`;
  return (
    // Its own clipping box, so the card itself keeps overflow visible for its menus.
    <div className="pointer-events-none absolute inset-0 overflow-hidden rounded-lg">
      {href ? (
        <a href={href} target="_blank" rel="noreferrer" className={cls} title={title} onClick={(e) => e.stopPropagation()}>
          Needs you
        </a>
      ) : (
        <span className={cls} title={title}>
          Needs you
        </span>
      )}
    </div>
  );
}

/** The card's Inbox threads: what waits on you in each, linked to the thread. */
export function InboxThreads({
  unit,
  inbox,
  elsewhere,
  elsewhereTag,
  linked = false,
}: {
  unit: WorkUnitDoc;
  inbox?: InboxAddress;
  /** The owning device's name (tooltips) and its short label for the row (`A`, else the name). */
  elsewhere?: string;
  elsewhereTag?: string;
  /** Another device's card whose Inbox is linked with this device's: its threads open here. */
  linked?: boolean;
}) {
  const threads = unit.inbox?.threads ?? [];
  if (threads.length === 0) return null;
  const local = !elsewhere || linked;
  const closed = local && !!inbox?.url && !inbox.running;
  return (
    <div className="mt-2 space-y-1 border-t border-slate-800 pt-2 text-[11px]">
      {threads.map((t) => {
        const href = local ? threadLink(inbox, t) : null;
        const questions = t.open - Math.min(t.actions, t.open);
        const parts = [
          questions > 0 && `${questions} open question${questions === 1 ? '' : 's'}`,
          t.actions > 0 && `${t.actions} action item${t.actions === 1 ? '' : 's'}`,
          t.picked > 0 && `${t.picked} answer${t.picked === 1 ? '' : 's'} to send`,
          t.questions.length === 0 && t.unseen > 0 && `${t.unseen} new message${t.unseen === 1 ? '' : 's'}`,
        ].filter(Boolean);
        const waits = t.questions.length > 0;
        const tip = [
          t.subject,
          ...t.questions.map((q) => `${q.kind === 'action' ? 'Action' : 'Q'}: ${q.prompt}`),
          closed ? 'The Inbox is closed: run `plannotator inbox`' : null,
          elsewhere && linked ? `On ${elsewhere}: opens in this Mac's Inbox, linked with it` : null,
          elsewhere && !linked ? `Open the Inbox on ${elsewhere}, or link the two Inboxes (keel setup doctor: plannotator:linked)` : null,
        ]
          .filter(Boolean)
          .join('\n');
        const body = (
          <>
            <span className="shrink-0">{t.stopped ? '⛔' : waits ? '✋' : '✉'}</span>
            {/* flex-1: the text takes the row's width, the label at the right only what is left. */}
            <span className="min-w-0 flex-1">
              {t.stopped && <span className="font-semibold text-red-300">Stopped on you · </span>}
              <span className={waits ? 'text-slate-200' : 'text-slate-400'}>{parts.join(' · ')}</span>
              {t.holdsUp.length > 0 && (
                <span className="text-slate-500"> · holds up: {t.holdsUp.join('; ')}</span>
              )}
              {t.subject && <span className="block truncate text-slate-500">{t.subject}</span>}
            </span>
            {href && (
              <span className="ml-auto shrink-0 text-slate-500">
                {closed ? 'Inbox (closed)' : 'Inbox ↗'}
                {elsewhere && ` · ${elsewhereTag ?? elsewhere}`}
              </span>
            )}
            {/* Short (the device's label) and allowed to shrink: a long device name never widens the card. */}
            {elsewhere && !href && (
              <span className="ml-auto min-w-0 max-w-[40%] truncate text-right text-slate-600" title={`Inbox on ${elsewhere}`}>
                Inbox on {elsewhereTag ?? elsewhere}
              </span>
            )}
          </>
        );
        const cls = `flex items-start gap-1.5 rounded px-1.5 py-1 ${
          t.stopped ? 'bg-red-950/60' : waits ? 'bg-orange-950/50' : 'bg-slate-800/60'
        }`;
        return href ? (
          <a
            key={t.threadId}
            href={href}
            target="_blank"
            rel="noreferrer"
            title={tip}
            onClick={(e) => e.stopPropagation()}
            className={`${cls} hover:brightness-125`}
          >
            {body}
          </a>
        ) : (
          <div key={t.threadId} title={tip} className={cls}>
            {body}
          </div>
        );
      })}
    </div>
  );
}

export function WorkUnitCard({
  unit,
  sessions,
  reminders,
  now,
  inbox,
  done = false,
  dimmed = false,
  onRemoved,
}: {
  unit: WorkUnitDoc;
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
  now: number;
  /** The Plannotator Inbox's address, for the thread links. */
  inbox?: InboxAddress;
  /** In the Done column: Linear says the work is finished. */
  done?: boolean;
  /** No live worktree (a Done unit already cleaned up). */
  dimmed?: boolean;
  /** After its worktree is removed: refresh the board so the card goes. */
  onRemoved?: () => void | Promise<void>;
}) {
  // The card whose details are open (components/CardDetails.tsx) is outlined.
  const details = useCardDetails();
  // Whose card: one device owns it (its daemon alone writes it). A card from
  // before the device backfill has no deviceId and counts as this device's.
  const { board } = useShared();
  const ownerId = unit.deviceId ?? board.self;
  const isMine = ownerId === board.self;
  const ownerDoc = board.devices.find((d) => d.deviceId === ownerId) ?? null;
  const ownerName = deviceLabel(ownerDoc, ownerId);
  const elsewhere = isMine ? undefined : ownerName;
  // Plannotator's linked machines: this device's Inbox linked with the owner's
  // shows the owner's threads too, so the card's Inbox links open here.
  const selfDoc = board.devices.find((d) => d.deviceId === board.self) ?? null;
  const inboxLinked = !isMine && !!ownerDoc?.inboxId && !!selfDoc?.inboxLinks?.includes(ownerDoc.inboxId);
  // The card's Inbox thread to open: the first that waits on you, else the newest
  // (the chips below). This device's own Inbox, or a linked one's thread through it.
  const inboxThreads = unit.inbox?.threads ?? [];
  const inboxThread = inboxThreads.find((t) => t.questions.length > 0) ?? inboxThreads[0];
  const inboxHref = inboxThread && (isMine || inboxLinked) ? threadLink(inbox, inboxThread) : null;
  const inboxTip = inboxThread
    ? `${inboxThread.subject || 'Inbox thread'}${elsewhere ? ` (on ${elsewhere})` : ''}${
        inboxHref && inbox && !inbox.running ? ' — the Inbox is closed: run `plannotator inbox`' : ''
      }`
    : '';
  // Another device asleep or offline: the card keeps its place, but what its
  // daemon last wrote about live sessions is no longer news.
  const ownerAsleep = !isMine && !!board.settings && isDeviceStale(ownerDoc, now);

  const live = sessions.filter((s) => unit.sessionIds.includes(s.sessionId));
  // Recency-based, not the daemon's snapshot flag → glow self-expires.
  // A subagent at work counts too (the main agent may sit idle meanwhile).
  const active = ownerAsleep ? 0 : live.filter((s) =>
    [s.lastActivity, s.subagentActivity].some((t) => t && now - Date.parse(t) < ACTIVE_WINDOW_MS),
  ).length;
  const waiting = unit.waiting?.active;
  const needsYou = !!unit.inbox?.needsYou;

  // Overdue: any uncleared custom reminder on this card whose due time has passed
  // → red travelling-border glow (takes precedence over the active-session glow).
  const overdue = hasOverdueReminder(unit, reminders, now);

  // Stop-nudge pause: paused if any of the unit's sessions has a pause record.
  const pauseRec = reminders.find(
    (r) => r.kind === 'pause' && r.sessionId && unit.sessionIds.includes(r.sessionId) && r.projectId === unit.projectId,
  );
  // Pause the most-recently-active live session (fallback: first session id).
  const pauseTarget =
    pauseRec?.sessionId ??
    [...live].sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))[0]
      ?.sessionId ??
    unit.sessionIds[0];
  const togglePause = async (e: React.MouseEvent): Promise<void> => {
    e.stopPropagation();
    if (!pauseTarget) return;
    await fetch('/api/pause', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sessionId: pauseTarget, unitId: unit.unitId, projectId: unit.projectId, paused: !pauseRec }),
    }).catch(() => {});
  };

  return (
    <div
      className={`relative rounded-lg border bg-slate-900 p-3 shadow-xs transition ${
        waiting ? 'border-amber-500 ring-2 ring-amber-500/30' : 'border-slate-800'
      } ${active > 0 ? 'session-glow' : overdue && !pauseRec ? 'overdue-glow' : ''} ${
        dimmed ? 'opacity-50' : ''
      } ${details?.openUid === uidOf(unit) ? 'outline-2 outline-offset-1 outline-indigo-400' : ''}`}
    >
      <NeedsYouRibbon unit={unit} inbox={inbox} elsewhere={elsewhere} linked={inboxLinked} />
      <StatusRibbon unit={unit} ribbonSpace={needsYou} elsewhere={elsewhere} />
      <div className={`flex items-start justify-between gap-2 ${needsYou ? 'pr-8' : ''}`}>
        <span className="font-mono text-xs font-semibold text-slate-400">
          {unit.identifier}
        </span>
        <div className="flex flex-wrap items-center gap-1">
          {unit.priority?.name && (
            <span
              className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                PRIORITY_COLOR[unit.priority.name] ?? 'bg-slate-800 text-slate-400'
              }`}
            >
              {unit.priority.name}
            </span>
          )}
          {unit.estimate != null && (
            <span className="rounded-sm bg-slate-800 px-1.5 py-0.5 text-[10px] text-slate-400">
              {unit.estimate} pt
            </span>
          )}
          <VersionLabel unit={unit} />
        </div>
      </div>

      <p className="mt-1 line-clamp-2 text-sm font-medium text-slate-100">
        {unit.title}
      </p>

      <div className="mt-2 flex flex-wrap items-center gap-1.5 text-[11px]">
        {unit.linearUrl &&
          (unit.type === 'unit' ? (
            // A unit's own link (its source's page): a plain link, nothing of Linear.
            <a
              href={unit.linearUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-sm bg-slate-800 px-1.5 py-0.5 font-medium text-slate-300 hover:bg-slate-700"
              title="Open the link of this unit"
            >
              Link ↗
            </a>
          ) : (
            <a
              href={unit.linearUrl}
              target="_blank"
              rel="noreferrer"
              className="rounded-sm bg-indigo-950 px-1.5 py-0.5 font-medium text-indigo-300 hover:bg-indigo-900"
              title="Open in Linear"
            >
              Linear ↗
            </a>
          ))}
        {unit.slackThreadUrl && (
          <a
            href={unit.slackThreadUrl}
            target="_blank"
            rel="noreferrer"
            className="rounded-sm bg-fuchsia-950 px-1.5 py-0.5 font-medium text-fuchsia-300 hover:bg-fuchsia-900"
            title="Open the source Slack thread"
          >
            Slack ↗
          </a>
        )}
        {unit.pr && (
          <a
            href={unit.pr.url}
            target="_blank"
            rel="noreferrer"
            className="rounded-sm bg-violet-950 px-1.5 py-0.5 font-medium text-violet-300 hover:bg-violet-900"
          >
            PR{unit.pr.number ? ` #${unit.pr.number}` : ''}
          </a>
        )}
        {inboxHref && (
          <a
            href={inboxHref}
            target="_blank"
            rel="noreferrer"
            title={inboxTip}
            onClick={(e) => e.stopPropagation()}
            className="rounded-sm bg-orange-950 px-1.5 py-0.5 font-medium text-orange-200 hover:bg-orange-900"
          >
            Inbox ↗
          </a>
        )}
        {waiting &&
          (unit.waiting?.tool === 'Inbox' && inboxHref ? (
            <a
              href={inboxHref}
              target="_blank"
              rel="noreferrer"
              title={`Open the thread: ${inboxTip}`}
              onClick={(e) => e.stopPropagation()}
              className="rounded-sm bg-amber-400 px-1.5 py-0.5 font-semibold text-amber-950 hover:bg-amber-300"
            >
              ⏳ waiting: Inbox ↗
            </a>
          ) : (
            <span className="rounded-sm bg-amber-400 px-1.5 py-0.5 font-semibold text-amber-950">
              ⏳ waiting: {unit.waiting?.tool}
            </span>
          ))}
        <AutoSwitch unit={unit} isMine={isMine} ownerId={ownerId} ownerName={ownerName} canSwitch={!done && !dimmed} />
        {unit.worktreeDir && <CopyPath path={unit.worktreeDir} on={elsewhere} />}
        {live.length > 0 && (
          <button
            type="button"
            onClick={togglePause}
            title={pauseRec ? 'Reminders paused — click to resume' : 'Pause stop-reminders for this session'}
            className={`rounded px-1.5 py-0.5 font-medium ${
              pauseRec
                ? 'bg-amber-950 text-amber-300 hover:bg-amber-900'
                : 'bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
            }`}
          >
            {pauseRec ? '⏸ paused' : '▶ active'}
          </button>
        )}
        {/* No worktree left: the sweep has nothing to back up, only Restore applies.
            Another device's card: only its own device backs it up; Restore is
            offered here once its worktree is gone (a removed card). */}
        {(isMine || !unit.worktreeDir) && (
          <TranscriptBackup unit={unit} restoreOnly={!unit.worktreeDir || !isMine} />
        )}
        <ReminderControls unitId={unit.unitId} projectId={unit.projectId ?? ''} reminders={reminders} />
        {/* An open ticket's dialog warns before removing. Only the owner device removes its worktree. */}
        {isMine && <RemoveWorktree unit={unit} completed={done} onRemoved={onRemoved} />}
      </div>

      <InboxThreads unit={unit} inbox={inbox} elsewhere={elsewhere} elsewhereTag={isMine ? undefined : ownerDoc?.label || ownerName} linked={inboxLinked} />

      <div className="mt-2 flex items-center justify-between gap-2 text-[11px] text-slate-500">
        <span className="flex min-w-0 items-center gap-1.5">
          {ownerAsleep ? (
            <span className="shrink-0 whitespace-nowrap" title={`${ownerName}: last seen ${agoText(ownerDoc?.lastSeenAt, now)}`}>
              sessions unknown
            </span>
          ) : (
            <span className="shrink-0 whitespace-nowrap">
              {live.length > 0
                ? `${live.length} session${live.length > 1 ? 's' : ''}${active ? ` · ${active} active` : ''}`
                : 'no live session'}
            </span>
          )}
        </span>
        <span className="shrink-0 whitespace-nowrap" title={`Session last active: ${absTime(unit.lastActivity)}`}>
          ⟳ active {relTime(unit.lastActivity)}
        </span>
      </div>

      {/* Which device owns the card: its own last row, as wide as the card, truncated only beyond that. */}
      {showDeviceChips(board.devices) && (
        <div className="mt-1.5 flex min-w-0">
          <DeviceChip deviceId={ownerId} selfLabel="This device" shrink className="max-w-full!" />
        </div>
      )}
    </div>
  );
}
