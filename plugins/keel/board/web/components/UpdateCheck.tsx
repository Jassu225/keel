'use client';
// UpdateCheck — the toolbar's "Check for updates" (README "Check for updates").
//
// Pressing it asks POST /api/update/check, which runs `keel update --check`
// on this Mac, and a small popover says: up to date, or which plugins have a new
// release. With one out, "Update now" runs `keel board update` (POST
// /api/update/run) into a bottom-right log panel, like the backups. When board/
// changed, that update restarts this board at its end: the panel then reads
// "Board restarting…" and this page polls until the board answers again, then
// reloads. Otherwise the board keeps running and the panel just ends.
import { useCallback, useEffect, useRef, useState } from 'react';
import { boardCameBack, newerPlugins, type BoardIdentity, type UpdateCheckResult } from '@/lib/updateCheck';
import { useStreams } from './StreamPanel';
import { UpdateIcon } from './icons';

/** The stream key of the update's log panel (components/StreamPanel.tsx). */
export const UPDATE_STREAM = 'update:run';

const POLL_MS = 500;
/** How long to wait for the board to come back before saying it did not. */
const COMEBACK_MS = 5 * 60_000;

/** Which board process answers (GET /api/version `instance` and `build`); undefined when it does not answer. */
async function boardIdentity(): Promise<BoardIdentity> {
  try {
    const r = await fetch('/api/version', { cache: 'no-store' });
    if (!r.ok) return undefined;
    const j = (await r.json()) as { instance?: string | null; build?: string | null };
    return { instance: j.instance ?? null, build: j.build ?? null };
  } catch {
    return undefined; // not answering
  }
}

export function UpdateCheck() {
  const streams = useStreams();
  const [open, setOpen] = useState(false);
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<UpdateCheckResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const box = useRef<HTMLDivElement>(null);
  const updating = streams.anyRunning(UPDATE_STREAM);

  const check = useCallback(async (): Promise<void> => {
    setLoading(true);
    setError(null);
    try {
      const r = await fetch('/api/update/check', { method: 'POST', cache: 'no-store' });
      if (!r.ok) throw new Error(`the check answered ${r.status}`);
      setResult((await r.json()) as UpdateCheckResult);
    } catch (e) {
      setResult(null);
      setError((e as Error).message || 'the check failed — is the board server still running?');
    }
    setLoading(false);
  }, []);

  // A click outside, or Escape, closes the popover.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (box.current && !box.current.contains(e.target as Node)) setOpen(false);
    };
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setOpen(false);
    };
    document.addEventListener('mousedown', onDown);
    document.addEventListener('keydown', onKey);
    return () => {
      document.removeEventListener('mousedown', onDown);
      document.removeEventListener('keydown', onKey);
    };
  }, [open]);

  const toggle = (): void => {
    const next = !open;
    setOpen(next);
    if (next) void check();
  };

  const updateNow = async (): Promise<void> => {
    setOpen(false);
    const before = await boardIdentity();
    await streams.run(UPDATE_STREAM, {
      title: 'Updating Keel',
      url: '/api/update/run',
      initial: '',
      // The update restarted this board: wait for it to answer again as another process (or after being down), then reload.
      onDisconnect: async () => {
        const until = Date.now() + COMEBACK_MS;
        let wasDown = false;
        let answered = false;
        while (Date.now() < until) {
          await new Promise((r) => setTimeout(r, POLL_MS));
          const now = await boardIdentity();
          if (!now) {
            wasDown = true;
            continue;
          }
          answered = true;
          if (boardCameBack(before, now, wasDown)) {
            window.location.reload();
            return;
          }
        }
        streams.show(UPDATE_STREAM, {
          kind: 'err',
          title: 'Updating Keel',
          output: answered
            ? 'The board is still the one that started the update and did not restart: run `keel board restart` in a terminal, then reload this page.\n'
            : 'The board did not come back within 5 minutes: run `keel board open` in a terminal, then reload this page.\n',
        });
      },
    });
  };

  const newer = result ? newerPlugins(result.plugins) : [];
  const dot = result?.ok && !result.upToDate && newer.length > 0;
  return (
    <div ref={box} className="relative">
      <button
        type="button"
        onClick={toggle}
        aria-haspopup="dialog"
        aria-expanded={open}
        disabled={updating}
        title={updating ? 'An update is running' : 'Check for a new Keel release'}
        className={`relative flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[13px] hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-60 ${
          dot ? 'border-amber-800 text-amber-300' : 'border-slate-700 text-slate-300'
        }`}
      >
        <UpdateIcon size={14} className={loading || updating ? 'animate-spin' : ''} />
        Check for updates
      </button>
      {open && (
        <div
          role="dialog"
          aria-label="Keel updates"
          className="absolute right-0 top-full z-30 mt-2 w-80 rounded-lg border border-slate-700 bg-slate-900 p-3 text-xs text-slate-300 shadow-xl"
        >
          {loading ? (
            <p className="m-0 text-slate-400">Checking for a new release…</p>
          ) : error ? (
            <p role="alert" className="m-0 text-red-300">
              {error}
            </p>
          ) : result && !result.ok ? (
            <>
              <p role="alert" className="m-0 text-amber-300">
                Could not check: {result.reason ?? 'the check failed'}
              </p>
              {result.raw && (
                <pre className="mt-2 max-h-32 overflow-auto whitespace-pre-wrap wrap-break-word rounded-sm bg-slate-950 p-2 font-mono text-[10.5px] text-slate-400">
                  {result.raw}
                </pre>
              )}
            </>
          ) : result && newer.length === 0 ? (
            <>
              <p className="m-0 font-medium text-emerald-300">Every Keel plugin is the newest release.</p>
              <VersionList plugins={result.plugins} />
            </>
          ) : result ? (
            <>
              <p className="m-0 font-medium text-amber-200">
                {newer.length === 1 ? 'A new release is out:' : `${newer.length} new releases are out:`}
              </p>
              <ul className="m-0 mt-2 list-none space-y-1 p-0">
                {newer.map((p) => (
                  <li key={p.name} className="flex items-baseline gap-2">
                    <span className="font-medium text-slate-100">{p.name}</span>
                    <span className="font-mono text-slate-400">
                      {p.installed ?? '?'} → <span className="text-amber-200">{p.latest}</span>
                    </span>
                  </li>
                ))}
              </ul>
              <p className="mt-2 text-[11px] text-slate-500">
                Update now runs <code>keel board update</code> on this Mac. Where the board changed, it restarts at the
                end and reloads itself.
              </p>
              <button
                type="button"
                onClick={() => void updateNow()}
                className="mt-2 rounded-md border border-indigo-600 bg-indigo-600 px-3 py-1.5 font-semibold text-white hover:bg-indigo-500 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-300"
              >
                Update now
              </button>
            </>
          ) : null}
          {!loading && (
            <button
              type="button"
              onClick={() => void check()}
              className="mt-2 block text-[11px] text-slate-500 hover:text-slate-300"
            >
              Check again
            </button>
          )}
        </div>
      )}
    </div>
  );
}

function VersionList({ plugins }: { plugins: UpdateCheckResult['plugins'] }) {
  if (plugins.length === 0) return null;
  return (
    <ul className="m-0 mt-2 list-none space-y-0.5 p-0 font-mono text-[11px] text-slate-400">
      {plugins.map((p) => (
        <li key={p.name}>
          {p.name} {p.installed ?? '?'}
        </li>
      ))}
    </ul>
  );
}
