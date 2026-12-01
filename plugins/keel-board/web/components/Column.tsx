'use client';
import { useMemo, useRef } from 'react';
import type { InboxAddress, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { uidOf } from '@/lib/projects';
import { shouldVirtualize } from '@/lib/virtualCards';
import { WorkUnitCard } from './SessionCard';
import { VirtualCards } from './VirtualCards';

export function Column({
  number,
  name,
  done = false,
  units,
  sessions,
  reminders,
  now,
  inbox,
  onRefresh,
}: {
  /** The phase number; the Done column has none. */
  number?: number;
  name: string;
  /** The Done column: Linear says these units are finished. */
  done?: boolean;
  units: WorkUnitDoc[];
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
  now: number;
  inbox?: InboxAddress;
  onRefresh?: () => void | Promise<void>;
}) {
  // Worktree-backed units first (active dev); the rest sink + dim.
  const sorted = useMemo(
    () => [...units].sort((a, b) => (a.worktreeDir ? 0 : 1) - (b.worktreeDir ? 0 : 1)),
    [units],
  );
  const scrollRef = useRef<HTMLDivElement>(null);

  const card = (u: WorkUnitDoc) => (
    <WorkUnitCard
      key={uidOf(u)}
      unit={u}
      sessions={sessions}
      reminders={reminders}
      now={now}
      inbox={inbox}
      done={done}
      dimmed={!u.worktreeDir}
      onRemoved={onRefresh}
    />
  );

  return (
    // The column fills the height of its lane; only the cards scroll, the heading stays.
    <div className="flex h-full min-h-0 w-72 shrink-0 flex-col rounded-xl bg-slate-900/60">
      <div className="flex shrink-0 items-center justify-between px-3 py-2">
        <h2 className={`text-sm font-semibold ${done ? 'text-emerald-300' : 'text-slate-200'}`}>
          {number != null && <span className="mr-1.5 font-mono text-xs text-slate-500">{number}</span>}
          {done && <span className="mr-1.5">✓</span>}
          {name}
        </h2>
        <span className="rounded-full bg-slate-800 px-2 text-xs text-slate-400">
          {units.length}
        </span>
      </div>
      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto overflow-x-hidden px-2">
        {shouldVirtualize(sorted.length) ? (
          <VirtualCards
            count={sorted.length}
            keyOf={(i) => uidOf(sorted[i])}
            scrollRef={scrollRef}
          >
            {(i) => card(sorted[i])}
          </VirtualCards>
        ) : (
          <div className="flex flex-col gap-2 pb-3 pt-1">
            {sorted.map(card)}
            {sorted.length === 0 && (
              <div className="rounded-lg border border-dashed border-slate-800 p-4 text-center text-xs text-slate-600">
                empty
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
