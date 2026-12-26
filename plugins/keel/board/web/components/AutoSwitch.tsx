'use client';
import { useEffect, useState } from 'react';
import { autoCommandFailure, autoControl, autoOf } from '@/lib/auto';
import { useShared } from '@/lib/boardData';
import type { WorkUnitDoc } from '@/lib/types';

/** How long a click waits for the card to show it (the daemon reads state.yaml every 15 s; another device's takes its command first). */
const WAIT_MS = 90_000;

/**
 * The AUTO badge and switch of a card (docs/auto-mode-plan.md): on, the card
 * shows AUTO (since when and by whom on hover); the chip turns auto-mode on or off.
 * This device's card: the board writes `auto` into the card's state.yaml itself (/api/auto). Another
 * device's: the board asks its daemon through the message board's `auto` command.
 * The switch follows state.yaml, so it shows the new value once the daemon has read it.
 * A refusal (a Codex ticket whose session can't reach the master, say) comes from the writer
 * (src/lib/auto-state.ts): on this device's card in the route's answer, on another device's from the
 * posted command's outcome, which the board already streams (`activity.deviceCommands`); the
 * reason shows as the switch's tooltip instead of the click silently reverting.
 */
export function AutoSwitch({
  unit,
  isMine,
  ownerId,
  ownerName,
  canSwitch,
}: {
  unit: WorkUnitDoc;
  isMine: boolean;
  ownerId: string;
  ownerName: string;
  /** Show the off switch too (not on a finished card: only an AUTO badge that is on stays). */
  canSwitch: boolean;
}) {
  const auto = autoOf(unit);
  // What a click asked for, until the card shows it.
  const [want, setWant] = useState<boolean | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Another device's card: the posted command, followed until it ends.
  const [cmdUid, setCmdUid] = useState<string | null>(null);
  const { activity } = useShared();
  const failure = autoCommandFailure(activity.deviceCommands, cmdUid);
  useEffect(() => {
    if (failure === null) return;
    setCmdUid(null);
    setWant(null);
    setNote(null);
    setError(failure);
  }, [failure]);
  useEffect(() => {
    if (want !== null && auto.on === want) {
      setWant(null);
      setNote(null);
    }
  }, [auto.on, want]);
  useEffect(() => {
    if (want === null) return;
    const t = setTimeout(() => setWant(null), WAIT_MS);
    return () => clearTimeout(t);
  }, [want]);

  const control = autoControl(auto.on, canSwitch);
  if (control === 'none') return null;
  // A finished card: the AUTO badge stays, but it is not a switch.
  if (control === 'badge') {
    const since = auto.since ? new Date(auto.since).toLocaleString() : null;
    return (
      <span
        title={`Auto-mode is on${since ? ` since ${since}` : ''}${auto.by ? ` (set by ${auto.by})` : ''}. This card is finished: it cannot be switched here.`}
        className="inline-flex items-center gap-1 rounded-sm bg-emerald-950 px-1.5 py-0.5 text-[11px] font-medium text-emerald-300 opacity-70"
      >
        <Dot on />
        Auto
      </span>
    );
  }
  const pending = want !== null;
  const shownOn = pending ? want : auto.on;

  const toggle = async (e: React.MouseEvent): Promise<void> => {
    e.stopPropagation();
    if (pending) return;
    const next = !auto.on;
    setError(null);
    setNote(null);
    setCmdUid(null);
    setWant(next);
    try {
      const res = await fetch('/api/auto', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: unit.projectId, unit: unit.unitId, on: next, ...(isMine ? {} : { deviceId: ownerId }) }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string; why?: string; uid?: string };
      if (!res.ok) {
        setWant(null);
        setError(j.error ?? `failed (${res.status})`);
      } else {
        if (j.uid) setCmdUid(j.uid);
        if (j.why) setNote(j.why);
      }
    } catch (err) {
      setWant(null);
      setError((err as Error).message);
    }
  };

  const since = auto.since ? new Date(auto.since).toLocaleString() : null;
  const title = error
    ? `Auto-mode could not be changed: ${error}`
    : pending
      ? note ?? `Waiting for ${isMine ? 'the board' : ownerName} to turn auto-mode ${want ? 'on' : 'off'}…`
      : auto.on
        ? `Auto-mode is on${since ? ` since ${since}` : ''}${auto.by ? ` (set by ${auto.by})` : ''}. The agent works on without waiting for you; questions go to the project's master. Click to turn it off${isMine ? '' : ` (asks ${ownerName})`}.`
        : `Auto-mode is off. Click to turn it on${isMine ? '' : ` (asks ${ownerName})`}: after the context phase the agent works on without waiting for you, and questions go to the project's master.`;

  const button = (
    <button
      type="button"
      role="switch"
      aria-checked={shownOn}
      onClick={toggle}
      title={title}
      className={`inline-flex items-center gap-1 rounded-sm px-1.5 py-0.5 text-[11px] font-medium ${pending ? 'opacity-60' : ''} ${
        error
          ? 'bg-red-950 text-red-300 hover:bg-red-900'
          : shownOn
            ? 'bg-emerald-950 text-emerald-300 hover:bg-emerald-900'
            : 'bg-slate-800 text-slate-400 hover:bg-slate-700 hover:text-slate-200'
      }`}
    >
      {error ? (
        'Auto ✕'
      ) : (
        <>
          <Dot on={!!shownOn} />
          Auto
        </>
      )}
    </button>
  );
  return button;
}

/** The switch's small state dot: filled when on, a ring when off. */
function Dot({ on }: { on: boolean }) {
  return <span aria-hidden className={`inline-block h-1.5 w-1.5 shrink-0 rounded-full ${on ? 'bg-current' : 'border border-current'}`} />;
}
