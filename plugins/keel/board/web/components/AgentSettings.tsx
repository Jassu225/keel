'use client';
// Settings → "Agent": which agent a start uses by default in this project.
//
//   Default agent  the project's, the same on every Mac: meta/settings.projectSettings[<id>].agent
//                  (the store layer; saved through /api/settings, lib/agents.ts lists the agents).
//   On this Mac    this Mac's own choice, `overrides.agent` in projects.json (the device layer; never
//                  shared). Edited like the profile's other overrides, with `keel project override
//                  set|unset` through /api/profile, and shown only where this Mac follows the project.
// A choice of an agent this Mac doesn't have is allowed; the page says it isn't installed.
import { useEffect, useRef, useState } from 'react';
import { LayerBadge } from '@/components/LayerBadge';
import { AGENTS, DEFAULT_AGENT, agentId, offeredAgents } from '@/lib/agents';

const SELECT =
  'mt-1 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-60';

export function AgentSettings({ projectId }: { projectId: string }) {
  // The project whose values are in the state: a save's answer after a switch is dropped.
  const shown = useRef(projectId);
  shown.current = projectId;
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [agent, setAgent] = useState(DEFAULT_AGENT);
  const [installed, setInstalled] = useState<Record<string, boolean>>({});
  // This Mac's override: null = none; undefined = this Mac does not follow the project (no row shown).
  const [override, setOverride] = useState<string | null | undefined>(undefined);
  const [busy, setBusy] = useState<'agent' | 'override' | null>(null);
  const [saved, setSaved] = useState<'agent' | 'override' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [warning, setWarning] = useState<string | null>(null);

  const load = async (): Promise<void> => {
    const q = encodeURIComponent(projectId);
    try {
      const [s, p] = await Promise.all([
        fetch(`/api/settings?project=${q}`, { cache: 'no-store' }),
        fetch(`/api/profile?project=${q}`, { cache: 'no-store' }),
      ]);
      if (!s.ok) throw new Error(String(s.status));
      const sd = (await s.json()) as { agent?: string; agentsInstalled?: Record<string, boolean> };
      const pd = (await p.json().catch(() => ({}))) as { local?: boolean; overrides?: Record<string, string> };
      if (shown.current !== projectId) return;
      setAgent(agentId(sd.agent));
      setInstalled(sd.agentsInstalled ?? {});
      // The override is edited with `keel project override`, which works wherever this Mac follows the project (the legacy shape too).
      setOverride(p.ok && pd.local === true ? (pd.overrides?.agent ?? null) : undefined);
      setLoadError(null);
      setLoaded(true);
    } catch {
      if (shown.current === projectId) setLoadError("Could not load this project's agent — reload the page.");
    }
  };
  useEffect(() => {
    setLoaded(false);
    setError(null);
    setWarning(null);
    void load();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [projectId]);

  const flash = (which: 'agent' | 'override'): void => {
    setSaved(which);
    setTimeout(() => setSaved((s) => (s === which ? null : s)), 2000);
  };

  const saveAgent = async (next: string): Promise<void> => {
    setBusy('agent');
    setError(null);
    setWarning(null);
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, agent: next }),
      });
      const d = (await r.json().catch(() => ({}))) as { error?: string; warning?: string; agent?: string };
      if (shown.current !== projectId) return;
      if (!r.ok) throw new Error(d.error ?? `the save failed (${r.status})`);
      setAgent(agentId(d.agent ?? next));
      if (d.warning) setWarning(d.warning);
      flash('agent');
    } catch (e) {
      setError((e as Error).message || 'Save failed — is the board server still running?');
    }
    setBusy(null);
  };

  const saveOverride = async (next: string): Promise<void> => {
    setBusy('override');
    setError(null);
    try {
      const r = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, ...(next ? { action: 'override-set', key: 'agent', value: next } : { action: 'override-unset', key: 'agent' }) }),
      });
      const d = (await r.json().catch(() => ({}))) as { error?: string; message?: string };
      if (shown.current !== projectId) return;
      if (!r.ok) throw new Error(d.message ?? d.error ?? `the edit failed (${r.status})`);
      setOverride(next || null);
      flash('override');
    } catch (e) {
      setError((e as Error).message || 'Could not reach the board server.');
    }
    setBusy(null);
  };

  const offered = offeredAgents(installed, agent, override);
  // Agents on offer that this Mac lacks (an unknown answer counts as installed: no false alarm).
  const missing = offered.filter((a) => installed[a.id] === false);
  const notInstalled =
    missing.length > 0 ? (
      <p className="mt-1 text-[11px] text-amber-400" data-testid="agent-missing">
        {missing.map((a) => a.name).join(' and ')} {missing.length > 1 ? "aren't" : "isn't"} installed on this Mac (no{' '}
        {missing.map((a, i) => (
          <span key={a.id}>
            {i > 0 && ' or '}
            <code>{a.binary}</code>
          </span>
        ))}{' '}
        on the PATH or in <code>~/.local/bin</code>). You can still choose {missing.length > 1 ? 'them' : 'it'}.
      </p>
    ) : null;
  const overrideKnown = override == null || AGENTS.some((a) => a.id === override);

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="agent-settings" id="agent">
      <h2 id="agent-settings" className="text-sm font-semibold text-slate-200">
        Default agent <LayerBadge layer="store" />
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        Which agent a start opens in this project. The default counts for what you type yourself (<code className="text-slate-300">keel start</code>,{' '}
        <code className="text-slate-300">keel session start</code>); tickets started by the master, the board or in auto-mode use Claude Code for now.
      </p>
      {loadError && (
        <p role="alert" className="mt-3 text-xs text-red-400">
          {loadError}
        </p>
      )}
      <fieldset disabled={!loaded} className="mt-3 min-w-0 space-y-4 disabled:opacity-60">
        <div>
          <label htmlFor="agent-default" className="block text-xs text-slate-400">
            Default agent
          </label>
          <div className="flex items-center gap-3">
            <select id="agent-default" value={agent} disabled={busy !== null} onChange={(e) => void saveAgent(e.target.value)} className={SELECT}>
              {offered.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
            <span className="mt-1 text-xs text-slate-400" aria-live="polite">
              {busy === 'agent' ? 'Saving…' : saved === 'agent' ? 'Saved ✓' : ''}
            </span>
          </div>
          {notInstalled}
          {warning && <p className="mt-1 text-[11px] text-amber-400">{warning}</p>}
        </div>

        {override !== undefined && (
          <div>
            <label htmlFor="agent-override" className="block text-xs text-slate-400">
              On this Mac <LayerBadge layer="device" />
            </label>
            <div className="flex items-center gap-3">
              <select id="agent-override" value={override ?? ''} disabled={busy !== null} onChange={(e) => void saveOverride(e.target.value)} className={SELECT}>
                <option value="">Same as the project</option>
                {offered.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
                {!overrideKnown && <option value={override ?? ''}>{override} (unknown)</option>}
              </select>
              <span className="mt-1 text-xs text-slate-400" aria-live="polite">
                {busy === 'override' ? 'Saving…' : saved === 'override' ? 'Saved ✓' : ''}
              </span>
            </div>
            <p className="mt-1 text-[11px] text-slate-500">This Mac&apos;s own choice for the project; it never leaves this Mac.</p>
          </div>
        )}
        {error && (
          <p role="alert" className="text-xs text-red-400">
            {error}
          </p>
        )}
      </fieldset>
    </section>
  );
}
