'use client';
// /desk — what needs the person, per project: what the master found in Slack or Grain
// and what the person typed (or pasted from Slack), one card per groupKey, in
// SECTION_ORDER, escalating live (docs/briefing.md, "Screens"). Only the person
// archives; see Dialogs.tsx. Each card says Slack or Typed (lib/desk.ts tagOf).
import Link from 'next/link';
import { useMemo, useState } from 'react';
import {
  SECTION_ORDER,
  groupItems,
  groupStage,
  sectionOf,
  stageOf,
  type BoardSection,
} from '@/lib/briefing-escalation';
import { headingNumber } from '@/lib/phasemodel';
import { useShared } from '@/lib/boardData';
import { briefingRunsOfProject } from '@/lib/activity';
import { briefingApplies, isTyped, itemsOfProject, masterBriefingApplies, parseReadFrom, tagOf } from '@/lib/desk';
import { setMasterStopped } from '@/lib/masterActions';
import { cardsOfProject, sessionsOfProject } from '@/lib/projects';
import { projectBlock } from '@/lib/projectSettings';
import { useSelectedProject } from '@/lib/selectedProject';
import { runningSessions } from '@/lib/sessionState';
import { isDone } from '@/lib/units';
import { liveCardTest } from '@/lib/liveunits';
import type { BriefingItemDoc, BriefingRunDoc, BriefingStage, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { AppHeader, masterLabel } from '../AppHeader';
import { ChevronIcon, ExternalIcon } from '../icons';
import { AddDialog, EditDialog } from './AddDialogs';
import { ArchiveDialog, DueDialog, archiveNow } from './Dialogs';
import {
  CARD_CLS,
  CHIP_CLS,
  KIND_CLS,
  KIND_LABEL,
  PILL_LABEL,
  RESOLUTION_LABEL,
  SECTION_META,
  dueText,
  hhmm,
  leftText,
  localDate,
  longDay,
  sourceLabel,
  span,
  when,
} from './format';

interface Group {
  groupKey: string;
  items: BriefingItemDoc[];
  stage: BriefingStage;
  stages: BriefingStage[];
  section: BoardSection;
}

type DialogState = { kind: 'due'; uid: string } | { kind: 'edit'; uid: string } | { kind: 'add' } | { kind: 'archive'; uids: string[] } | null;

const btnSmall =
  'rounded-md border px-2.5 py-1 text-[12.5px] focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-400';

/** The small Slack / Typed tag on a card. */
function TagChip({ it }: { it: BriefingItemDoc }) {
  const slack = !isTyped(it);
  return (
    <span
      className={`rounded border px-1.5 py-px text-[10.5px] font-semibold uppercase tracking-wide ${
        slack ? 'border-sky-900 text-sky-300' : 'border-slate-700 text-slate-400'
      }`}
    >
      {tagOf(it)}
    </span>
  );
}

/** A Desk reference (KS-D7, KS-D7.2): click to copy it, to paste into any chat (`keel board desk show <ref>` reads it). */
function RefChip({ text }: { text?: string }) {
  const [copied, setCopied] = useState(false);
  if (!text) return null;
  const copy = async (): Promise<void> => {
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    } catch {
      // clipboard blocked: the reference stays selectable
    }
  };
  return (
    <button
      type="button"
      onClick={copy}
      title={`Copy ${text}: paste it into any chat; an agent reads it with keel board desk show ${text}`}
      className="rounded border border-slate-700 px-1.5 py-px font-mono text-[11px] text-slate-300 select-all hover:border-indigo-700 hover:text-indigo-200"
    >
      {copied ? 'copied ✓' : text}
    </button>
  );
}

// ── data shaping ──────────────────────────────────────────────────────────────
function buildGroups(items: BriefingItemDoc[], now: number): Group[] {
  const d = new Date(now);
  return groupItems(items).map((g) => {
    const stages = g.items.map((it) => stageOf(it, d));
    const stage = groupStage(stages);
    // A card is FYI only when every item in it is; quick only when every ask is.
    const asks = g.items.filter((it) => it.kind !== 'fyi');
    const rep = {
      kind: asks.length === 0 ? ('fyi' as const) : ('ask' as const),
      quick: asks.length > 0 && asks.every((it) => it.quick),
      dueAt: (asks[0] ?? g.items[0]).dueAt,
    };
    return { groupKey: g.groupKey, items: g.items, stage, stages, section: sectionOf(stage, rep, d) };
  });
}

function nextSlot(schedule: string[], now: number): string | null {
  if (schedule.length === 0) return null;
  const d = new Date(now);
  const cur = hhmm(d);
  return schedule.find((s) => s > cur) ?? `${schedule[0]} tomorrow`;
}

function runLine(run: BriefingRunDoc | undefined, now: number): string {
  if (!run) return 'no run yet';
  if (run.status === 'running') return `run in progress since ${when(run.startedAt, now)}`;
  if (run.status === 'failed') return `last run ${when(run.startedAt, now)} failed${run.error ? `: ${run.error}` : ''}`;
  return `last run ${when(run.startedAt, now)} added ${run.added}, updated ${run.updated}`;
}

const isToday = (iso: string | null | undefined, now: number): boolean => !!iso && localDate(iso) === localDate(now);

// ── item row ──────────────────────────────────────────────────────────────────
function tagsFor(it: BriefingItemDoc, nextUp: boolean): string[] {
  const t: string[] = [];
  if (nextUp) t.push('next up');
  if (it.pushedCount > 0) t.push(`pushed ${it.pushedCount}×`);
  else if (it.dueSetByYou) t.push('due set by you');
  if (it.dueRule === 'message') t.push('deadline in message');
  if (Date.parse(it.clockStart) > Date.parse(it.receivedAt) + 60_000) t.push('weekend: clock from Mon 09:00');
  if (it.unit) t.push(it.unit);
  if (it.linkedTo) t.push('follows up an archived item');
  return t;
}

function ItemRow({
  it,
  refText,
  stage,
  now,
  nextUp,
  onDue,
  onEdit,
  onArchive,
}: {
  it: BriefingItemDoc;
  /** The reference shown: the item's on a card of several, else the card's. */
  refText?: string;
  stage: BriefingStage;
  now: number;
  nextUp: boolean;
  onDue: () => void;
  onEdit: () => void;
  onArchive: () => void;
}) {
  const ev = it.evidence?.[it.evidence.length - 1];
  return (
    <div className="flex flex-wrap gap-x-5 gap-y-3">
      <div className="flex min-w-0 flex-[999_1_420px] flex-col gap-1.5">
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-slate-400">
          <span className={`rounded-sm px-2 py-0.5 text-[11px] font-bold tracking-wide ${KIND_CLS[it.kind]}`}>
            {KIND_LABEL[it.kind]}
          </span>
          <TagChip it={it} />
          <RefChip text={refText ?? it.ref} />
          {it.source && <span>{sourceLabel(it)}</span>}
          {it.source && <span className="text-slate-500">·</span>}
          <span title={it.source?.sentAt ? new Date(it.source.sentAt).toLocaleString() : undefined}>
            {when(it.source?.sentAt ?? it.receivedAt, now)}
          </span>
          {tagsFor(it, nextUp).map((t) => (
            <span key={t} className="rounded-sm bg-slate-800 px-1.5 py-px text-xs text-slate-300">
              {t}
            </span>
          ))}
          {(it.links ?? []).map((l) => (
            <a
              key={l.url}
              href={l.url}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 rounded-sm bg-slate-800 px-1.5 py-px text-xs text-indigo-300 hover:text-indigo-200"
            >
              {l.label}
              <ExternalIcon size={10} />
            </a>
          ))}
        </div>
        <p className="m-0 text-[15px] text-slate-100">{it.title}</p>
        {it.source?.text && it.source.text !== it.title && (
          <p className="m-0 line-clamp-2 text-[13px] text-slate-400" title={it.source.text}>
            “{it.source.text}”
          </p>
        )}
        {it.why && <p className="m-0 text-[12.5px] text-slate-500">{it.why}</p>}
        {ev && (
          <p className="m-0 font-mono text-[12.5px] text-green-300">
            looks done? {ev.text}. Check, then archive.
          </p>
        )}
      </div>
      <div className="flex flex-[1_0_220px] flex-col items-end gap-2">
        <span className={CHIP_CLS[stage]}>{leftText(it.dueAt, now)}</span>
        <span className="font-mono text-xs text-slate-400" title={new Date(it.dueAt).toLocaleString()}>
          {dueText(it, now)}
        </span>
        <div className="flex gap-1.5">
          {it.source?.messageUrl && (
            <a
              href={it.source.messageUrl}
              target="_blank"
              rel="noreferrer"
              className={`${btnSmall} inline-flex items-center gap-1 border-slate-700 text-slate-300 no-underline hover:bg-slate-800`}
            >
              {tagOf(it)}
              <ExternalIcon size={11} />
            </a>
          )}
          {isTyped(it) && (
            <button type="button" onClick={onEdit} className={`${btnSmall} border-slate-700 text-slate-300 hover:bg-slate-800`}>
              Edit…
            </button>
          )}
          <button type="button" onClick={onDue} className={`${btnSmall} border-slate-700 text-slate-300 hover:bg-slate-800`}>
            Due…
          </button>
          <button type="button" onClick={onArchive} className={`${btnSmall} border-red-700 text-red-400 hover:bg-red-950`}>
            Archive…
          </button>
        </div>
      </div>
    </div>
  );
}

// ── a card: one Slack thread ──────────────────────────────────────────────────
function GroupCard({
  g,
  now,
  nextUp,
  batch,
  setDialog,
}: {
  g: Group;
  now: number;
  nextUp: boolean;
  batch: boolean;
  setDialog: (d: DialogState) => void;
}) {
  const many = g.items.length > 1;
  const frame = batch
    ? 'border-b border-indigo-900 last:border-b-0 px-4 py-3'
    : `${CARD_CLS[g.stage]} rounded-[10px] px-4 py-3.5`;
  const head = g.items[0];
  return (
    <article className={`flex flex-col gap-3 ${frame}`} aria-label={head.title}>
      {many && (
        <div className="flex flex-wrap items-center gap-2 text-[12.5px] text-slate-400">
          <span className="font-mono text-[11px] uppercase tracking-widest text-slate-500">
            {head.source?.kind === 'grain' ? 'Call' : 'Thread'} · {g.items.length} items
          </span>
          <RefChip text={head.groupRef} />
          <span>{head.source?.channelName ?? ''}</span>
          {head.source?.threadUrl && (
            <a
              href={head.source.threadUrl}
              target="_blank"
              rel="noreferrer"
              className="inline-flex items-center gap-1 text-indigo-300 hover:text-indigo-200"
            >
              {head.source?.kind === 'grain' ? 'open call' : 'open thread'} <ExternalIcon size={11} />
            </a>
          )}
          <span className="grow" />
          <button
            type="button"
            onClick={() => setDialog({ kind: 'archive', uids: g.items.map((i) => i.uid) })}
            className={`${btnSmall} border-red-800 text-red-400 hover:bg-red-950`}
          >
            Archive all…
          </button>
        </div>
      )}
      {g.items.map((it, i) => (
        <div key={it.uid} className={i > 0 ? 'border-t border-slate-800/80 pt-3' : ''}>
          <ItemRow
            it={it}
            refText={many ? it.ref : (it.groupRef ?? it.ref)}
            stage={g.stages[i]}
            now={now}
            nextUp={nextUp && i === 0}
            onDue={() => setDialog({ kind: 'due', uid: it.uid })}
            onEdit={() => setDialog({ kind: 'edit', uid: it.uid })}
            onArchive={() => setDialog({ kind: 'archive', uids: [it.uid] })}
          />
        </div>
      ))}
    </article>
  );
}

function NextUp({ g, now, setDialog }: { g: Group; now: number; setDialog: (d: DialogState) => void }) {
  const it = g.items[0];
  const stage = g.stages[0];
  const hotFrame =
    stage === 'overdue'
      ? 'border-red-700 bg-[#2a0d12] shadow-[0_0_0_4px_rgba(248,113,113,0.12)]'
      : stage === 'hot'
        ? 'border-orange-700 bg-[#1c1208] shadow-[0_0_0_4px_rgba(251,146,60,0.10)]'
        : 'border-indigo-800 bg-slate-900 shadow-[0_0_0_4px_rgba(129,140,248,0.10)]';
  const accent = stage === 'overdue' ? 'text-red-300' : stage === 'hot' ? 'text-orange-300' : 'text-indigo-300';
  return (
    <section aria-label="Next up" className={`flex flex-col gap-2.5 rounded-[10px] border px-5 py-[18px] ${hotFrame}`}>
      <div className="flex flex-wrap items-center gap-2.5">
        <span className={`font-mono text-[11px] uppercase tracking-widest ${accent}`}>Next up</span>
        <span className={`rounded-sm px-2 py-0.5 text-[11px] font-bold tracking-wide ${KIND_CLS[it.kind]}`}>
          {KIND_LABEL[it.kind]}
        </span>
        <TagChip it={it} />
        <RefChip text={g.items.length > 1 ? it.ref : (it.groupRef ?? it.ref)} />
        <span className={`text-[13px] ${accent}`}>
          {it.source ? `${sourceLabel(it)} · ` : ''}
          {when(it.source?.sentAt ?? it.receivedAt, now)}
        </span>
        <span className="grow" />
        <span className={`${CHIP_CLS[stage]} text-[13px]`}>{leftText(it.dueAt, now)}</span>
      </div>
      <p className="m-0 text-lg font-semibold text-rose-50">{it.title}</p>
      {it.source?.text && it.source.text !== it.title && (
        <p className="m-0 line-clamp-3 text-sm text-slate-300">“{it.source.text}”</p>
      )}
      {it.why && <p className="m-0 text-[13px] text-rose-200/80">{it.why}</p>}
      <div className="flex flex-wrap gap-2">
        {it.source?.messageUrl && (
          <a
            href={it.source.messageUrl}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md bg-slate-200 px-3.5 py-1.5 font-semibold text-slate-900 no-underline hover:bg-white"
          >
            Open in {tagOf(it)} <ExternalIcon size={13} />
          </a>
        )}
        {isTyped(it) && (
          <button
            type="button"
            onClick={() => setDialog({ kind: 'edit', uid: it.uid })}
            className="rounded-md border border-red-900 px-3.5 py-1.5 text-red-200 hover:bg-red-950"
          >
            Edit…
          </button>
        )}
        <button
          type="button"
          onClick={() => setDialog({ kind: 'due', uid: it.uid })}
          className="rounded-md border border-red-900 px-3.5 py-1.5 text-red-200 hover:bg-red-950"
        >
          Change due…
        </button>
        <button
          type="button"
          onClick={() => setDialog({ kind: 'archive', uids: [it.uid] })}
          className="rounded-md border border-red-500 px-3.5 py-1.5 font-semibold text-red-400 hover:bg-red-950"
        >
          Archive…
        </button>
      </div>
    </section>
  );
}

// ── FYI (folded) ──────────────────────────────────────────────────────────────
function FyiSection({ groups, now }: { groups: Group[]; now: number }) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = groups.flatMap((g) => g.items.map((it, i) => ({ it, stage: g.stages[i] })));
  if (rows.length === 0) return null;
  const meta = SECTION_META.fyi;
  return (
    <section className="flex flex-col gap-2">
      <div className="flex flex-wrap items-baseline gap-2.5 pt-1.5">
        <button
          type="button"
          onClick={() => setOpen((o) => !o)}
          aria-expanded={open}
          className="inline-flex items-center gap-1.5 rounded-sm text-[15px] font-bold text-slate-300 hover:text-slate-100 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-400"
        >
          <ChevronIcon open={open} size={14} />
          {meta.title}
        </button>
        <span className="font-mono text-xs text-slate-400">{rows.length}</span>
        <span className="text-[13px] text-slate-400">{meta.hint}</span>
      </div>
      {error && (
        <p role="alert" className="m-0 text-[12.5px] text-red-400">
          {error}
        </p>
      )}
      {open && (
        <div className="rounded-[10px] border border-slate-800 bg-[#0b1222]">
          {rows.map(({ it, stage }) => (
            <div key={it.uid} className="flex flex-wrap items-center gap-3 border-b border-slate-800 px-4 py-2.5 last:border-b-0">
              <span className="flex w-32 items-center gap-1.5 truncate font-mono text-xs text-slate-400" title={sourceLabel(it)}>
                <TagChip it={it} />
                {it.source && <span className="truncate">{sourceLabel(it)}</span>}
              </span>
              <RefChip text={it.ref} />
              <span className="min-w-0 flex-[999_1_360px] text-slate-300">
                {it.source?.messageUrl ? (
                  <a href={it.source.messageUrl} target="_blank" rel="noreferrer" className="text-slate-300 hover:text-white">
                    {it.title}
                  </a>
                ) : (
                  it.title
                )}
              </span>
              <span className={`font-mono text-xs ${stage === 'warm' ? 'text-amber-300' : 'text-slate-400'}`}>
                {dueText(it, now)}
              </span>
              <button
                type="button"
                disabled={busy === it.uid}
                onClick={async () => {
                  setBusy(it.uid);
                  setError(await archiveNow([it.uid]));
                  setBusy(null);
                }}
                title="Archive as read (Done)"
                className="rounded-md border border-slate-700 px-2.5 py-0.5 text-xs text-slate-300 hover:bg-slate-800 disabled:opacity-50"
              >
                {busy === it.uid ? 'Archiving…' : 'Archive'}
              </button>
            </div>
          ))}
        </div>
      )}
    </section>
  );
}

// ── archived today ────────────────────────────────────────────────────────────
function ArchivedToday({ items, now }: { items: BriefingItemDoc[]; now: number }) {
  const [open, setOpen] = useState(false);
  if (items.length === 0) return null;
  return (
    <div className="flex flex-col gap-2">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        aria-expanded={open}
        className="self-start rounded-md border border-dashed border-slate-700 px-3 py-1.5 text-[13px] text-slate-400 hover:text-slate-200"
      >
        {open ? 'Hide' : 'Show'} {items.length} archived today
      </button>
      {open && (
        <ul className="m-0 flex list-none flex-col rounded-[10px] border border-slate-800 bg-[#0b1222] p-0">
          {items.map((it) => (
            <li key={it.uid} className="flex flex-wrap items-baseline gap-3 border-b border-slate-800 px-4 py-2.5 text-[13px] last:border-b-0">
              <span className="font-mono text-xs text-slate-500">{when(it.archivedAt, now)}</span>
              <span className="rounded-sm bg-slate-800 px-1.5 text-xs text-slate-300">
                {it.resolution ? RESOLUTION_LABEL[it.resolution] : 'archived'}
              </span>
              <RefChip text={it.ref} />
              <span className="min-w-0 flex-1 text-slate-300">{it.title}</span>
              {it.archiveNote && <span className="text-slate-500">“{it.archiveNote}”</span>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

// ── sidebar ───────────────────────────────────────────────────────────────────
/** The selected project's master (one master per project; Settings → Masters picks its device). Brief me only where Briefing applies. */
function MasterCard({ lastRun, now, briefingOn }: { lastRun?: BriefingRunDoc; now: number; briefingOn: boolean }) {
  const { id: projectId, project, master: view, refreshMaster } = useSelectedProject();
  const { status: master, remote: remoteMaster, offline: masterOffline, shown, setting } = view;
  // On another device the buttons go to that device's daemon (masterRequests);
  // while that device is asleep or offline (no heartbeat for 5 min) "Brief me now" waits.
  const masterName = view.device?.name?.trim() || view.device?.defaultName || view.deviceId || '';
  // A note describes the master as it was when its button was pressed, so it
  // shows only while the master's state is still that one: once "Starting…"
  // turns live (or a restart goes through), it disappears by itself.
  const [noteRaw, setNoteRaw] = useState<{ text: string; state: string | undefined } | null>(null);
  const setNote = (text: string | null): void => setNoteRaw(text ? { text, state: shown ?? undefined } : null);
  const note = noteRaw && noteRaw.state === (shown ?? undefined) ? noteRaw.text : null;
  const [armed, setArmed] = useState<'restart' | 'stop' | null>(null);
  const [busy, setBusy] = useState(false);
  const l = masterLabel(master, shown);
  const sched = master?.briefing;
  const next = sched ? (sched.enabled ? nextSlot(sched.schedule, now) : 'scheduled runs off') : '…';
  const stopped = setting.stopped;

  // Restart needs a running master; with none (or a dead one) the button
  // starts one instead, through the daemon.
  const running = !!master?.alive && !stopped;
  const starting = master?.state === 'starting';

  const arm = (what: 'restart' | 'stop', go: () => void): void => {
    if (armed !== what) {
      setArmed(what);
      setTimeout(() => setArmed((a) => (a === what ? null : a)), 4000);
      return;
    }
    setArmed(null);
    go();
  };

  const request = async (trigger: 'button' | 'restart' | 'start'): Promise<void> => {
    if (!projectId) return;
    setNote(null);
    try {
      const r = await fetch('/api/briefing/request', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ trigger, projectId }),
      });
      const j = (await r.json()) as { dropped?: boolean; error?: string; why?: string; remote?: boolean };
      if (!r.ok) setNote(j.error ?? 'request failed');
      else if (j.remote && !j.dropped) {
        setNote(
          trigger === 'start'
            ? `Asked ${masterName} to start the master.`
            : trigger === 'button'
              ? `Asked ${masterName}: its master runs it as soon as it is idle.`
              : `Asked ${masterName}: its master writes a handoff and restarts.`,
        );
      }
      else if (trigger === 'start') {
        setNote(j.dropped ? `Not started: ${j.why ?? 'a master is already up'}.` : 'Starting the master…');
      }
      else if (j.dropped) setNote(trigger === 'button' ? 'A run is already waiting.' : 'A restart is already waiting.');
      else
        setNote(
          trigger === 'button'
            ? 'Asked: the master runs it as soon as it is idle.'
            : 'Asked: the master writes a handoff and restarts.',
        );
      void refreshMaster();
    } catch {
      setNote('Request failed — is the board server still running?');
    }
  };

  /** Stop / Start: written to the shared settings; the master device's daemon acts on the change. */
  const setStopped = async (next: boolean): Promise<void> => {
    if (!projectId) return;
    setBusy(true);
    setNote(null);
    try {
      await setMasterStopped(projectId, next);
      setNote(
        next
          ? `Stopping: ${remoteMaster ? masterName : 'the master'} writes a handoff and ends the session; nothing restarts it until you start it.`
          : `Starting: ${remoteMaster ? masterName : 'the daemon'} launches the master${briefingOn ? ' (one Briefing run if a scheduled one was missed)' : ''}.`,
      );
    } catch (e) {
      setNote((e as Error).message || 'Save failed — is the board server still running?');
    }
    setBusy(false);
  };

  if (!view.deviceId) {
    return (
      <section className="flex flex-col gap-2 rounded-[10px] border border-slate-800 bg-slate-900 p-4">
        <div className="flex items-center gap-2">
          <span className={`h-[9px] w-[9px] rounded-full ${l.dot}`} aria-hidden="true" />
          <h2 className="m-0 text-sm font-bold">Master</h2>
          <span className="truncate text-[12px] text-slate-400">{project?.name ?? ''}</span>
        </div>
        <p className="m-0 text-[13px] text-slate-400">
          No master — pick a device in{' '}
          <Link href="/settings#masters" className="text-indigo-400 hover:text-indigo-300">
            Settings → Masters
          </Link>
        </p>
      </section>
    );
  }

  const s = master?.session;
  const handoff = s?.handoff ? s.handoff.split('/').pop() : null;
  return (
    <section className="flex flex-col gap-2.5 rounded-[10px] border border-slate-800 bg-slate-900 p-4">
      <div className="flex items-center gap-2">
        <span className={`h-[9px] w-[9px] rounded-full ${l.dot}`} aria-hidden="true" />
        <h2 className="m-0 text-sm font-bold">Master</h2>
        <span className={`text-[13px] ${l.cls.split(' ').find((c) => c.startsWith('text-')) ?? ''}`}>
          {shown === 'live' || shown === 'busy' ? `live · ${l.text}` : l.text}
        </span>
        {remoteMaster && (
          <span className="ml-auto truncate text-[12px] text-slate-400" title={`The master runs on ${masterName}`}>
            on {masterName}
          </span>
        )}
      </div>
      <dl className="m-0 grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-[13px]">
        <dt className="text-slate-400">Session</dt>
        <dd className="m-0 truncate font-mono text-xs" title={s?.sessionId}>
          {s ? `${project?.name ? `${project.name} · ` : ''}${s.tmuxPane ? `tmux ${s.tmuxPane}` : 'running'}` : 'not started'}
        </dd>
        {stopped && (
          <>
            <dt className="text-slate-400">Stopped</dt>
            <dd className="m-0">{setting.stoppedAt ? when(setting.stoppedAt, now) : 'yes'}</dd>
          </>
        )}
        {s?.startedAt && (
          <>
            <dt className="text-slate-400">Started</dt>
            <dd className="m-0">
              {when(s.startedAt, now)}
              {handoff ? `, from ${handoff}` : ''}
            </dd>
          </>
        )}
        {briefingOn && !stopped && (
          <>
            <dt className="text-slate-400">Last run</dt>
            <dd className="m-0">
              {lastRun
                ? `${when(lastRun.startedAt, now)} · ${lastRun.trigger}${lastRun.slot ? ` ${lastRun.slot}` : ''} · ${
                    lastRun.status === 'ok'
                      ? `${lastRun.added} new, ${lastRun.updated} updated`
                      : lastRun.status === 'running'
                        ? 'running'
                        : 'failed'
                  }`
                : 'none yet'}
            </dd>
            <dt className="text-slate-400">Next run</dt>
            <dd className="m-0">{next}</dd>
          </>
        )}
        {master && master.pending.length > 0 && (
          <>
            <dt className="text-slate-400">Waiting</dt>
            <dd className="m-0">
              {master.pending.length} request{master.pending.length === 1 ? '' : 's'}
            </dd>
          </>
        )}
        {master?.heartbeatAgeMs != null && !stopped && (
          <>
            <dt className="text-slate-400">Heartbeat</dt>
            <dd className="m-0">{span(master.heartbeatAgeMs)} ago</dd>
          </>
        )}
      </dl>
      <div className="flex flex-wrap gap-2">
        {briefingOn && !stopped && (
          <button
            type="button"
            disabled={!running || masterOffline}
            onClick={() => void request('button')}
            title={
              masterOffline
                ? `master device ${masterName} is offline`
                : running
                  ? 'Ask the master for a Slack pass now'
                  : 'No master is running: start one first'
            }
            className="rounded-md border border-indigo-600 bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-300 disabled:cursor-not-allowed disabled:border-slate-700 disabled:bg-slate-800 disabled:text-slate-500"
          >
            Brief me now
          </button>
        )}
        {running && (
          <button
            type="button"
            onClick={() => arm('restart', () => void request('restart'))}
            className={`rounded-md border px-3 py-1.5 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-400 ${
              armed === 'restart' ? 'border-amber-600 bg-amber-950 text-amber-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {armed === 'restart' ? 'Confirm restart?' : 'Restart master'}
          </button>
        )}
        {stopped ? (
          <button
            type="button"
            disabled={busy}
            onClick={() => void setStopped(false)}
            title="Start the master again: it restarts, and runs one Briefing if a scheduled run was missed while it was stopped"
            className="rounded-md border border-emerald-700 px-3 py-1.5 text-emerald-300 hover:bg-emerald-950 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:opacity-60"
          >
            Start
          </button>
        ) : !running ? (
          <>
            <button
              type="button"
              disabled={starting || masterOffline}
              onClick={() => void request('start')}
              title={starting ? 'A master was just launched and is still loading' : 'Ask the daemon to launch the master in a new window'}
              className="rounded-md border border-emerald-700 px-3 py-1.5 text-emerald-300 hover:bg-emerald-950 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-emerald-400 disabled:cursor-default disabled:opacity-60"
            >
              {starting ? 'Starting…' : 'Start'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => void setStopped(true)}
              title="Keep it stopped: no restarts and no scheduled runs until you start it"
              className="rounded-md border border-slate-700 px-3 py-1.5 text-slate-300 hover:bg-slate-800 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-60"
            >
              Stop
            </button>
          </>
        ) : (
          <button
            type="button"
            disabled={busy}
            onClick={() => arm('stop', () => void setStopped(true))}
            title="Stop the master: it writes a handoff and ends; nothing restarts it and no scheduled run happens until you start it"
            className={`rounded-md border px-3 py-1.5 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-400 disabled:opacity-60 ${
              armed === 'stop' ? 'border-amber-600 bg-amber-950 text-amber-200' : 'border-slate-700 text-slate-300 hover:bg-slate-800'
            }`}
          >
            {armed === 'stop' ? 'Confirm stop?' : 'Stop'}
          </button>
        )}
        {master?.bridgeSessionId && !stopped && (
          <a
            href={`https://claude.ai/code/${master.bridgeSessionId}`}
            target="_blank"
            rel="noreferrer"
            className="inline-flex items-center gap-1.5 rounded-md border border-slate-700 px-3 py-1.5 text-slate-300 no-underline hover:bg-slate-800"
          >
            Open in Claude <ExternalIcon size={12} />
          </a>
        )}
      </div>
      {masterOffline && (
        <p role="status" className="m-0 text-[12.5px] text-amber-300">
          master device {masterName} is offline
        </p>
      )}
      {note && (
        <p role="status" className="m-0 text-[12.5px] text-slate-400">
          {note}
        </p>
      )}
    </section>
  );
}

interface RollRow {
  id: string;
  phase: string;
  state: string;
  cls: string;
  note: string;
  rank: number;
}

function rollCall(
  units: WorkUnitDoc[],
  sessions: SessionDoc[],
  isLive: (u: WorkUnitDoc) => boolean,
  now: number,
): RollRow[] {
  const latest = new Map<string, SessionDoc>();
  for (const s of sessions) {
    if (!s.worktreePath) continue;
    const cur = latest.get(s.worktreePath);
    if (!cur || (s.lastActivity ?? '') > (cur.lastActivity ?? '')) latest.set(s.worktreePath, s);
  }
  const pill = 'rounded-full px-2 py-px text-xs';
  const rows: RollRow[] = [];
  for (const u of units) {
    const onDisk = isLive(u);
    if (!onDisk) continue;
    const phase = u.currentPhase ? `Phase ${headingNumber(u.currentPhase.number, u.phases ?? [])}` : '';
    if (isDone(u)) {
      // Done tickets whose worktree is still on disk: "Done" in the phase slot
      // says it's finished, so the pill shows idle time like any other row.
      const last = (u.worktreeDir ? latest.get(u.worktreeDir)?.lastActivity : null) ?? u.lastActivity;
      rows.push({
        id: u.identifier,
        phase: 'Done',
        state: last ? `idle ${span(now - Date.parse(last))}` : 'idle',
        cls: `${pill} bg-slate-800 text-slate-400`,
        note: u.title,
        rank: 4,
      });
      continue;
    }
    const live = runningSessions(u).length > 0;
    const inbox = u.inbox?.needsYou ? u.inbox : null;
    const waiting = u.waiting?.active ? u.waiting : null;
    if (!live && !inbox && !waiting) continue;
    const q = inbox?.threads.flatMap((t) => t.questions)[0];
    const s = u.worktreeDir ? latest.get(u.worktreeDir) : undefined;
    if (inbox) {
      rows.push({
        id: u.identifier,
        phase,
        state: 'Inbox question',
        cls: `${pill} bg-rose-950 text-rose-300`,
        note: `${inbox.stopped ? 'Stopped on you' : 'Waiting on you'}${q ? `: ${q.prompt}` : ''}`,
        rank: 0,
      });
    } else if (waiting) {
      rows.push({
        id: u.identifier,
        phase,
        state: 'waiting on you',
        cls: `${pill} bg-yellow-950 text-amber-300`,
        note: `${waiting.tool || 'Prompt'} for ${span(now - Date.parse(waiting.since))}`,
        rank: 1,
      });
    } else if (s?.activity === 'active') {
      rows.push({ id: u.identifier, phase, state: 'busy', cls: `${pill} bg-green-950 text-green-300`, note: u.title, rank: 2 });
    } else {
      const idle = s?.lastActivity ? ` ${span(now - Date.parse(s.lastActivity))}` : '';
      rows.push({ id: u.identifier, phase, state: `idle${idle}`, cls: `${pill} bg-slate-800 text-slate-300`, note: u.title, rank: 3 });
    }
  }
  return rows.sort((a, b) => a.rank - b.rank || a.id.localeCompare(b.id));
}

function SessionsCard({ rows }: { rows: RollRow[] }) {
  return (
    <section className="flex flex-col gap-2.5 rounded-[10px] border border-slate-800 bg-slate-900 p-4">
      <div className="flex items-baseline gap-2">
        <h2 className="m-0 text-sm font-bold">Sessions</h2>
        <span className="text-[12.5px] text-slate-400">roll call, live from the board</span>
      </div>
      {rows.length === 0 && <p className="m-0 text-[12.5px] text-slate-500">No live sessions.</p>}
      {rows.map((r) => (
        <div key={r.id} className="flex flex-col gap-0.5 border-t border-slate-800 py-2">
          <div className="flex items-center gap-2">
            <span className="font-mono text-[12.5px] font-semibold text-slate-200">{r.id}</span>
            <span className="text-[12.5px] text-slate-400">{r.phase}</span>
            <span className="grow" />
            <span className={r.cls}>{r.state}</span>
          </div>
          <span className="truncate text-[12.5px] text-slate-400" title={r.note}>
            {r.note}
          </span>
        </div>
      ))}
    </section>
  );
}

// ── the page ──────────────────────────────────────────────────────────────────
/** Desk: the selected project's items and its master (Brief me only where Briefing applies). */
export function DeskPage() {
  const { board, briefing, now } = useShared();
  const { id: projectId, project, master: masterView, legacyMasterProject } = useSelectedProject();
  const master = masterView.status;
  const [dialog, setDialog] = useState<DialogState>(null);

  // The project's Settings → Briefing (its own block in the shared settings, else this Mac's file through the master status).
  const ownBriefing = board.settings ? projectBlock(board.settings as unknown as Record<string, unknown>, projectId, 'briefing') : undefined;
  const enabled = ownBriefing ? ownBriefing.enabled === true : master?.briefing.enabled === true;
  // Pasting Slack links needs the project's profile to use Slack; the master's Briefing (Brief me, runs) needs a source to read.
  const slackOk = briefingApplies(enabled, project);
  const briefingRuns = masterBriefingApplies(enabled, project, parseReadFrom(ownBriefing?.sources));
  // The master card shows for every project; the Slack pass (Brief me, runs) only where Briefing applies and a master exists.
  const showMaster = !!projectId;
  const showBriefing = briefingRuns && !!masterView.deviceId;
  const items = useMemo(() => itemsOfProject(briefing.items, projectId), [briefing.items, projectId]);
  // The selected project's own Briefing runs (a run from before runs were per project is the old master project's).
  const projectRuns = useMemo(() => briefingRunsOfProject(briefing.runs, projectId, legacyMasterProject), [briefing.runs, projectId, legacyMasterProject]);

  const groups = useMemo(() => buildGroups(items, now), [items, now]);
  const bySection = useMemo(() => {
    const m = new Map<BoardSection, Group[]>();
    for (const s of SECTION_ORDER) m.set(s, []);
    for (const g of groups) m.get(g.section)!.push(g);
    // Overdue reads newest first: the most recently due ask is the one still
    // worth answering now; weeks-old ones sink to the bottom. Every other
    // section stays earliest due first (what comes due next is on top).
    m.get('overdue')!.reverse();
    return m;
  }, [groups]);
  const firstSection = SECTION_ORDER.find((s) => (bySection.get(s)?.length ?? 0) > 0);
  const nextUp = firstSection ? bySection.get(firstSection)![0] : null;

  const archivedToday = useMemo(
    () =>
      items
        .filter((i) => i.status === 'archived' && isToday(i.archivedAt, now))
        .sort((a, b) => (b.archivedAt ?? '').localeCompare(a.archivedAt ?? '')),
    [items, now],
  );

  // The board's live set (lib/liveunits.ts): the worktree is live on its owner device.
  const isLive = useMemo(() => liveCardTest(board.devices, !!board.settings, board.self), [board.devices, board.settings, board.self]);
  const roll = useMemo(
    () => rollCall(cardsOfProject(board.workUnits, projectId), sessionsOfProject(board.sessions, projectId), isLive, now),
    [board.workUnits, board.sessions, projectId, isLive, now],
  );

  const byUid = useMemo(() => new Map(items.map((i) => [i.uid, i])), [items]);
  const dueItem = dialog?.kind === 'due' ? byUid.get(dialog.uid) : undefined;
  const editItem = dialog?.kind === 'edit' ? byUid.get(dialog.uid) : undefined;
  const archiveItems =
    dialog?.kind === 'archive'
      ? dialog.uids.map((u) => byUid.get(u)).filter((i): i is BriefingItemDoc => !!i && i.status === 'open')
      : [];

  const pills = SECTION_ORDER.map((s) => ({
    s,
    n: (bySection.get(s) ?? []).reduce((n, g) => n + g.items.length, 0),
  })).filter((p) => p.n > 0);

  const sched = master?.briefing;
  const nextRun = sched?.enabled ? nextSlot(sched.schedule, now) : null;
  // The master's runs are about the Slack pass: said only where its controls show.
  const subtitle = [
    `${longDay(new Date(now))} · ${hhmm(new Date(now))}`,
    showBriefing ? runLine(projectRuns[0], now) : null,
    showBriefing ? (nextRun ? `next run ${nextRun}` : sched ? 'scheduled runs off' : null) : null,
  ]
    .filter(Boolean)
    .join(' · ');

  return (
    <div className="min-h-screen bg-slate-950 text-[14px] leading-normal text-slate-200">
      <AppHeader />
      <div className="mx-auto flex max-w-[1392px] flex-wrap items-start gap-6 p-6">
        <main className="flex min-w-0 flex-[999_1_720px] flex-col gap-5">
          <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
            <div className="flex flex-col gap-0.5">
              <h1 className="m-0 text-[22px] font-bold text-slate-50">Desk</h1>
              <span className="text-[13px] text-slate-400">{subtitle}</span>
            </div>
            <div className="grow" />
            <button
              type="button"
              onClick={() => setDialog({ kind: 'add' })}
              disabled={!projectId}
              className="rounded-md border border-indigo-600 bg-indigo-600 px-3 py-1.5 text-[13px] font-semibold text-white hover:bg-indigo-500 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-300 disabled:opacity-50"
            >
              + Add
            </button>
            <div className="flex flex-wrap gap-2 text-[13px]">
              {pills.map((p) => (
                <span key={p.s} className={`rounded-full px-2.5 py-1 ${SECTION_META[p.s].pill}`}>
                  {p.n} {PILL_LABEL[p.s]}
                </span>
              ))}
            </div>
          </div>

          {!briefing.loaded ? (
            <p className="text-sm text-slate-500">Loading…</p>
          ) : groups.length === 0 ? (
            <div className="rounded-[10px] border border-slate-800 bg-slate-900 p-5 text-sm text-slate-400">
              {showBriefing
                ? 'Nothing on your list. The master adds what Slack asks of you at each run; “Brief me now” runs one. “+ Add” puts something there yourself.'
                : 'Nothing on your list. “+ Add” puts something there.'}
            </div>
          ) : null}

          {nextUp && <NextUp g={nextUp} now={now} setDialog={setDialog} />}

          {SECTION_ORDER.filter((s) => s !== 'fyi').map((s) => {
            const gs = bySection.get(s) ?? [];
            if (gs.length === 0) return null;
            const meta = SECTION_META[s];
            const batch = s === 'quick';
            const n = gs.reduce((k, g) => k + g.items.length, 0);
            return (
              <section key={s} className="flex flex-col gap-2" aria-labelledby={`sec-${s}`}>
                <div className="flex flex-wrap items-baseline gap-2.5 pt-1.5">
                  <h2 id={`sec-${s}`} className={`m-0 text-[15px] font-bold ${meta.cls}`}>
                    {meta.title}
                  </h2>
                  <span className="font-mono text-xs text-slate-400">{n}</span>
                  <span className="text-[13px] text-slate-400">{meta.hint}</span>
                </div>
                <div
                  className={
                    batch
                      ? 'flex flex-col rounded-[10px] border border-indigo-800 bg-[#0d1030]'
                      : 'flex flex-col gap-2'
                  }
                >
                  {gs.map((g) => (
                    <GroupCard
                      key={g.groupKey}
                      g={g}
                      now={now}
                      nextUp={g === nextUp}
                      batch={batch}
                      setDialog={setDialog}
                    />
                  ))}
                </div>
              </section>
            );
          })}

          <FyiSection groups={bySection.get('fyi') ?? []} now={now} />
          <ArchivedToday items={archivedToday} now={now} />
        </main>

        <aside className="flex min-w-0 flex-[1_1_320px] flex-col gap-4">
          {showMaster && <MasterCard key={projectId} lastRun={projectRuns[0]} now={now} briefingOn={briefingRuns} />}
          <SessionsCard rows={roll} />
        </aside>
      </div>

      {dueItem && dueItem.status === 'open' && (
        <DueDialog key={dueItem.uid} item={dueItem} now={now} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'add' && projectId && (
        <AddDialog projectId={projectId} slackOk={slackOk} now={now} onClose={() => setDialog(null)} />
      )}
      {dialog?.kind === 'edit' && editItem && editItem.status === 'open' && (
        <EditDialog key={editItem.uid} item={editItem} onClose={() => setDialog(null)} />
      )}
      {archiveItems.length > 0 && <ArchiveDialog items={archiveItems} now={now} onClose={() => setDialog(null)} />}
    </div>
  );
}
