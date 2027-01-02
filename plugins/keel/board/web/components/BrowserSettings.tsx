'use client';
// Settings → "Browser tests": a clean browser, or one of Keel's test profiles, which the person signed in to
// for this, for this project's tests with keel-browser. This Mac's own choice (`keel project browser`, through
// /api/browser-profiles). Shown only where keel-browser is on, or a choice is still set.
import { useCallback, useEffect, useState } from 'react';
import { LayerBadge } from '@/components/LayerBadge';
import { isProfileName, type BrowserChoice } from '@/lib/browserProfiles';

const FIELD =
  'mt-1 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-60';
const BUTTON = 'mt-1 rounded-sm border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm text-slate-100 hover:bg-slate-700 disabled:opacity-60';

/** One project's choice; the page gives it a key per project, so its state is never another project's. */
export function BrowserSettings({ projectId }: { projectId: string }) {
  const [choice, setChoice] = useState<BrowserChoice | null>(null);
  const [name, setName] = useState('');
  const [browser, setBrowser] = useState('');
  const [isBusy, setIsBusy] = useState(false);
  const [note, setNote] = useState('');
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch(`/api/browser-profiles?project=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
      const d = (await r.json().catch(() => ({}))) as Partial<BrowserChoice> & { local?: boolean; error?: string };
      if (!r.ok) setError(d.error ?? "Could not load this Mac's test profiles.");
      else if (d.local) setChoice({ chosen: d.chosen ?? null, isOn: d.isOn === true, profiles: d.profiles ?? [], browsers: d.browsers ?? [] });
    } catch {
      setError('Could not reach the board server.');
    }
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);

  const send = async (body: Record<string, string>, done: string): Promise<void> => {
    setIsBusy(true);
    setNote('');
    setError(null);
    try {
      const r = await fetch('/api/browser-profiles', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, ...body }),
      });
      const d = (await r.json().catch(() => ({}))) as { error?: string };
      if (!r.ok) throw new Error(d.error ?? `it failed (${r.status})`);
      setNote(done);
      if (body.browser) setName('');
    } catch (e) {
      setError((e as Error).message);
    }
    // Read again after a failure too: a new profile is chosen even when its window didn't open.
    await load();
    setIsBusy(false);
  };

  if (!error && !(choice && (choice.isOn || choice.chosen))) return null;
  const isMissing = !!choice?.chosen && !choice.profiles.some((p) => p.name === choice.chosen);
  const opened = 'A window opened. Sign in there to the sites the tests need, not to the browser itself (no sync), then quit that browser (Cmd-Q).';
  const isNameNew = !choice?.profiles.some((p) => p.name === name);
  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="browser-settings" id="browser">
      <h2 id="browser-settings" className="text-sm font-semibold text-slate-200">
        Browser tests <LayerBadge layer="device" />
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        When an agent tests this project in a browser, it can use a test profile: a browser profile Keel keeps only for tests, which you sign in to once. Your own browser profiles are never used.
      </p>
      {choice && (
        <>
          <label htmlFor="browser-profile" className="mt-3 block text-xs text-slate-400">
            Test profile
          </label>
          <div className="flex items-center gap-3">
            <select
              id="browser-profile"
              value={choice.chosen ?? ''}
              disabled={isBusy}
              onChange={(e) => void send({ action: 'choose', profile: e.target.value }, 'Saved. It counts from the next session.')}
              className={FIELD}
            >
              <option value="">None (a clean browser)</option>
              {choice.profiles.map((p) => (
                <option key={p.name} value={p.name}>
                  {p.browser ? `${p.name} (${p.browser})` : p.name}
                </option>
              ))}
              {isMissing && <option value={choice.chosen ?? ''}>{choice.chosen} (not on this Mac any more)</option>}
            </select>
            {choice.chosen && !isMissing && (
              <button type="button" disabled={isBusy} onClick={() => void send({ action: 'sign-in' }, opened)} className={BUTTON}>
                Sign in again
              </button>
            )}
          </div>
          <form
            className="mt-3 flex flex-wrap items-end gap-3"
            onSubmit={(e) => {
              e.preventDefault();
              void send({ action: 'choose', profile: name, browser: browser || choice.browsers[0].id }, opened);
            }}
          >
            <label className="block text-xs text-slate-400">
              New test profile
              <input value={name} onChange={(e) => setName(e.target.value.toLowerCase())} placeholder="personal" disabled={isBusy} className={`${FIELD} block`} />
            </label>
            <label className="block text-xs text-slate-400">
              Browser
              <select value={browser || choice.browsers[0]?.id || ''} onChange={(e) => setBrowser(e.target.value)} disabled={isBusy} className={`${FIELD} block`}>
                {choice.browsers.map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.app}
                  </option>
                ))}
              </select>
            </label>
            <button type="submit" disabled={isBusy || !isProfileName(name) || !isNameNew || choice.browsers.length === 0} className={BUTTON}>
              Create and sign in
            </button>
          </form>
          <p className="mt-1 text-[11px] text-slate-500">A name has lowercase letters, digits and dashes. One session at a time can test with a profile.</p>
          {choice.chosen && (
            <p className="mt-2 text-xs text-amber-400">
              An agent testing here can use every account you signed in to in this profile, its mail included. Sign in only to what the tests need.
            </p>
          )}
        </>
      )}
      <p className="mt-2 text-xs text-slate-300" aria-live="polite">
        {isBusy ? 'Working…' : note}
      </p>
      {error && (
        <p role="alert" className="mt-2 text-xs text-red-400">
          {error}
        </p>
      )}
    </section>
  );
}
