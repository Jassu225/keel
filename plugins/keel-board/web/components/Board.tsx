'use client';
import { CardDetailsProvider } from '@/components/CardDetails';
import { useMemo, useState } from 'react';
import { BackupStatusProvider, useBackupStatus } from '@/lib/backupStatus';
import { SeeLogs, useStreams } from '@/components/StreamPanel';
import { BACKUP_ALL, backupRunAliases } from '@/lib/backupStreams';
import { useShared } from '@/lib/boardData';
import { isDone, laneOf } from '@/lib/units';
import { derivePhaseModel, headingNumber } from '@/lib/phasemodel';
import { liveCardTest } from '@/lib/liveunits';
import { cardsOfProject, remindersOfProject, sessionsOfProject, uidOf } from '@/lib/projects';
import { useSelectedProject } from '@/lib/selectedProject';
import type { BoardConfig, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { AppHeader } from './AppHeader';
import { Column } from './Column';
import { CloudIcon, PowerIcon, RefreshIcon } from './icons';

// Ticket workflow runs only a subset of phases (init + context/research +
// plan/implement), so the ticket lane shows just these columns (units, work
// that did not come from a tracker, run the same phases and sit in that lane).
// Mirrors TICKET_TEMPLATE in src/lib/phasemodel.ts.
const TICKET_PHASES = new Set([0, 1, 2, 9, 10]);



/**
 * Manual "back up now" for the selected project — transcript + workflow for every
 * unit whose sessions changed in the last 24h, the same window and the same rule
 * as the daemon's end-of-day sweep. Exists because the sweep runs on a clock: if
 * you are about to shut the machine down, or want a checkpoint before leaving a
 * session for a month, you should not have to wait for 23:45.
 */
function BackupNowButton({ projectId }: { projectId: string | null }) {
  const { lastSweepAt, refresh } = useBackupStatus();
  const { run, anyRunning } = useStreams();
  // Any backup running (this one or a card's) holds the bucket: the CLI would refuse a second.
  const busy = anyRunning('backup:');

  return (
    <span className="inline-flex items-center gap-1">
    <button
      type="button"
      onClick={() =>
        void run(BACKUP_ALL, {
          title: 'Backing up all worktrees',
          url: '/api/transcript-backup',
          body: { projectId },
          successNote: '✓ backup complete',
          onSuccess: refresh,
          aliasesFrom: backupRunAliases,
        })
      }
      disabled={busy || !projectId}
      title={
        'Back up now (this device, this project): transcript + workflow for every unit of this device whose sessions changed in the last 24h' +
        (lastSweepAt ? ` — last sweep ${new Date(lastSweepAt).toLocaleString()}` : ' — no sweep yet')
      }
      className="inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-slate-400 hover:text-slate-200 disabled:opacity-50"
    >
      <CloudIcon size={14} className={busy ? 'animate-pulse' : ''} />
      <span>{busy ? 'backing up…' : 'backup'}</span>
    </button>
    <SeeLogs streamKey={BACKUP_ALL} />
    </span>
  );
}

export function Board({ config }: { config: BoardConfig }) {
  // The one live subscription and shared clock, from the layout's provider
  // (lib/boardData.tsx) — the header and the other pages read the same.
  const { board, now } = useShared();
  const { devices, settings, self, connected, refresh } = board;
  // The selected project's rows only: the stream carries every project's, each with its `projectId`.
  const { id: projectId, project } = useSelectedProject();
  const workUnits = useMemo(() => cardsOfProject(board.workUnits, projectId), [board.workUnits, projectId]);
  const sessions = useMemo(() => sessionsOfProject(board.sessions, projectId), [board.sessions, projectId]);
  const reminders = useMemo(() => remindersOfProject(board.reminders, projectId), [board.reminders, projectId]);
  const me = useMemo(() => devices.find((d) => d.deviceId === self) ?? null, [devices, self]);
  const [swimlanes, setSwimlanes] = useState(true);
  const [showRemoved, setShowRemoved] = useState(false);
  const [refreshing, setRefreshing] = useState(false);

  const onRefresh = async (): Promise<void> => {
    setRefreshing(true);
    try {
      await refresh();
    } finally {
      setRefreshing(false);
    }
  };

  // Kill switch: stops the daemon + PocketBase (POST /api/kill). Two-step so a
  // stray click can't take down the backend. It auto-restarts + re-backfills on
  // the next Claude session, so this is reversible.
  const [killState, setKillState] = useState<'idle' | 'armed' | 'killing' | 'killed'>('idle');
  const onKill = async (): Promise<void> => {
    if (killState === 'idle') {
      setKillState('armed');
      setTimeout(() => setKillState((s) => (s === 'armed' ? 'idle' : s)), 4000);
      return;
    }
    if (killState !== 'armed') return;
    setKillState('killing');
    try {
      await fetch('/api/kill', { method: 'POST' });
    } catch {
      // best-effort — the daemon/PB may already be gone
    }
    setKillState('killed');
  };

  // Columns: derived from every card in the store, whichever device wrote it
  // (lib/phasemodel.ts), never a hard-coded enum. Each card sits in the column
  // matching its currentPhase.
  const columns = useMemo(() => derivePhaseModel(workUnits), [workUnits]);
  // This device's Plannotator Inbox, for the cards' thread links.
  const inboxAddress = useMemo(
    () => ({ url: me?.inboxUrl ?? null, running: me?.inboxRunning ?? false }),
    [me?.inboxUrl, me?.inboxRunning],
  );

  // Hide the stale backlog: an open card shows only if its worktree is a CURRENT
  // git worktree on its owner device (PocketBase keeps old records forever, so
  // worktreeDir alone isn't enough). A forgotten device's cards are removed cards.
  const isLive = useMemo(() => liveCardTest(devices, !!settings, self), [devices, settings, self]);
  const visibleUnits = useMemo(
    () => workUnits.filter((u) => isLive(u) && !isDone(u)),
    [workUnits, isLive],
  );
  // A forgotten device's cards (Settings → Devices) are removed cards, done or
  // not: they join the Done column behind "show removed", never vanish.
  const onForgotten = useMemo(() => {
    const gone = new Set(devices.filter((d) => d.forgotten === true).map((d) => d.deviceId));
    return (u: WorkUnitDoc): boolean => !!u.deviceId && gone.has(u.deviceId);
  }, [devices]);

  // The Done column, newest first: finished work whose worktree still exists
  // (cleanup candidates, with Remove), plus — behind "show removed" — finished
  // work whose worktree is gone. Those get worktreeDir nulled so the card dims
  // and offers only Restore: a stale path must not reach Remove or Copy path.
  const doneUnits = useMemo(
    () =>
      workUnits
        .filter((u) => isDone(u) || onForgotten(u))
        .map((u) => (isLive(u) ? u : { ...u, worktreeDir: null }))
        .filter((u) => showRemoved || u.worktreeDir)
        .sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? '')),
    [workUnits, isLive, onForgotten, showRemoved],
  );

  const byPhase = useMemo(() => {
    const map = new Map<number, WorkUnitDoc[]>();
    for (const c of columns) map.set(c.number, []);
    for (const u of visibleUnits) {
      const n = u.currentPhase?.number;
      if (n == null) continue;
      if (!map.has(n)) map.set(n, []);
      map.get(n)!.push(u);
    }
    return map;
  }, [columns, visibleUnits]);

  // Collapse to the latest session per worktree path — a path accrues many
  // sessions over time, but only the most recent one is shown. Sessions with no
  // path are kept individually (keyed by id).
  const latestSessions = useMemo(() => {
    const byPath = new Map<string, SessionDoc>();
    for (const s of sessions) {
      const key = s.worktreePath ?? s.sessionId;
      const cur = byPath.get(key);
      if (!cur || (s.lastActivity ?? '') > (cur.lastActivity ?? '')) byPath.set(key, s);
    }
    return [...byPath.values()];
  }, [sessions]);

  const types = swimlanes ? (['ticket', 'project'] as const) : ([null] as const);

  return (
    // Provider spans header + cards: the header's "back up now" and each card's
    // restore badge read the same single status poll. (The action streams live
    // above every page, in app/providers.tsx.)
    <BackupStatusProvider>
    <CardDetailsProvider sessions={latestSessions} reminders={reminders} inbox={inboxAddress} onRemoved={onRefresh}>
    <div className="flex h-screen flex-col bg-slate-950 text-slate-100">
      <AppHeader
        toolbar={
        <>
          <div className="grow" />
          <span
            className="rounded-sm bg-slate-800 px-2 py-0.5 font-mono text-[11px] text-slate-400"
            title="Active backing store (set by the daemon's db_provider)"
          >
            {config.dbProvider === 'firestore'
              ? `firestore · ${config.firestoreMode}`
              : 'pocketbase'}
          </span>
          <label className="flex items-center gap-1.5 text-slate-400">
            <input
              type="checkbox"
              checked={swimlanes}
              onChange={(e) => setSwimlanes(e.target.checked)}
              className="accent-indigo-500"
            />
            swimlanes
          </label>
          <label
            className="flex items-center gap-1.5 text-slate-400"
            title="Also show, in the Done column, finished work whose worktree is already removed, and the cards of forgotten devices"
          >
            <input
              type="checkbox"
              checked={showRemoved}
              onChange={(e) => setShowRemoved(e.target.checked)}
              className="accent-indigo-500"
            />
            show removed
          </label>
          <span
            className={`flex items-center gap-1 ${connected ? 'text-emerald-400' : 'text-slate-500'}`}
          >
            <span
              className={`inline-block h-2 w-2 rounded-full ${
                connected ? 'bg-emerald-400' : 'bg-slate-600'
              }`}
            />
            {connected ? 'live' : 'connecting…'}
          </span>
          <button
            type="button"
            onClick={onRefresh}
            disabled={refreshing}
            title="Refresh the board from the store"
            aria-label="Refresh the board"
            className="inline-flex items-center gap-1 rounded-sm px-2 py-0.5 text-slate-400 hover:text-slate-200 disabled:opacity-50"
          >
            <RefreshIcon size={14} className={refreshing ? 'animate-spin' : ''} />
            refresh
          </button>
          <BackupNowButton projectId={projectId} />
          <button
            type="button"
            onClick={onKill}
            disabled={killState === 'killing' || killState === 'killed'}
            title="Stop this device's daemon (and PocketBase, when it is the store). It restarts and re-backfills on the next Claude session."
            className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] font-medium transition-colors ${
              killState === 'armed'
                ? 'bg-red-600 text-white'
                : killState === 'killed'
                  ? 'bg-slate-800 text-slate-500'
                  : 'bg-red-950/50 text-red-400 hover:bg-red-900/60'
            }`}
          >
            <PowerIcon size={12} />
            {killState === 'idle' && 'kill'}
            {killState === 'armed' && 'confirm?'}
            {killState === 'killing' && 'killing…'}
            {killState === 'killed' && 'stopped'}
          </button>
        </>
        }
      />

      {/* The lanes: each as tall as this area (columns scroll their own cards), the page scrolls between lanes. */}
      <main className="flex min-h-0 flex-1 flex-col gap-6 overflow-y-auto overflow-x-hidden p-4">
        {!projectId ? (
          <div className="grid flex-1 place-items-center text-center text-sm text-slate-500">
            <div className="max-w-md">
              <p>No project yet.</p>
              <p className="mt-1 text-xs">
                Add one in the project&apos;s folder with <code className="rounded-sm bg-slate-800 px-1">keel project add</code>; the daemon then
                follows it and it shows up here.
              </p>
            </div>
          </div>
        ) : columns.length === 0 ? (
          <div className="grid flex-1 place-items-center text-sm text-slate-500">
            No phases yet — the daemon hasn’t ingested a state.yaml for {project?.name ?? 'this project'}.
          </div>
        ) : (
          types.map((t) => {
            // A unit sits in the Tickets lane: laneOf maps it there.
            const unitsForLane = t ? visibleUnits.filter((u) => laneOf(u) === t) : visibleUnits;
            const doneForLane = t ? doneUnits.filter((u) => laneOf(u) === t) : doneUnits;
            // Hide an empty lane so a ticket-only (or project-only) repo doesn't
            // render a wide band of empty columns for the other type.
            if (t && unitsForLane.length === 0 && doneForLane.length === 0) return null;
            const laneSet = new Set(unitsForLane.map(uidOf));
            // Ticket lane shows only ticket phases; project lane (and the
            // combined view) shows the full phase model.
            const laneColumns =
              t === 'ticket' ? columns.filter((c) => TICKET_PHASES.has(c.number)) : columns;
            return (
              <section key={t ?? 'all'} className="flex h-full min-h-80 shrink-0 flex-col">
                {t && (
                  <h3 className="mb-2 shrink-0 text-xs font-semibold uppercase tracking-wide text-slate-500">
                    {t}s
                  </h3>
                )}
                <div className="flex min-h-0 flex-1 gap-3 overflow-x-auto">
                  {laneColumns.map((c) => (
                    <Column
                      key={c.number}
                      number={headingNumber(c.number, laneColumns)}
                      name={c.name}
                      units={(byPhase.get(c.number) ?? []).filter((u) => laneSet.has(uidOf(u)))}
                      sessions={latestSessions}
                      reminders={reminders}
                      now={now}
                      inbox={inboxAddress}
                      onRefresh={onRefresh}
                    />
                  ))}
                  {/* After the last phase: finished work, in the same card form. */}
                  <Column
                    name="Done"
                    done
                    units={doneForLane}
                    sessions={latestSessions}
                    reminders={reminders}
                    now={now}
                    inbox={inboxAddress}
                    onRefresh={onRefresh}
                  />
                </div>
              </section>
            );
          })
        )}
      </main>
    </div>
    </CardDetailsProvider>
    </BackupStatusProvider>
  );
}
