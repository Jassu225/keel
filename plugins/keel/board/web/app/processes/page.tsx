'use client';

import { useCallback, useEffect, useState } from 'react';
import { AppHeader } from '@/components/AppHeader';
import { RefreshIcon } from '@/components/icons';
import { useShared } from '@/lib/boardData';
import { agoText } from '@/components/DeviceChip';
import type { DaemonJob, DaemonStatus } from '@/lib/daemonFiles';
import type { BoardStream } from '@/lib/liveRegistry';
import type { InstalledPlugin } from '@/lib/installedPlugins';
import type { ReleaseStatus, VersionStatus } from '@/lib/types';

interface ProcInfo {
  name: string;
  pid: number;
  startedAt: string | null;
  startedAtRaw: string;
  port: number | null;
  command: string;
  versions?: { name: string; version: string }[];
  /** Where it was built from; `dev`: not an installed copy (a clone). */
  build?: { dev: boolean; pluginRoot: string };
  /** A Claude session's name and state; a child process's parent. */
  detail?: string;
  /** Started by the daemon or the board (that parent's pid). */
  parentPid?: number;
}

interface Plugins {
  version: string;
  mode: VersionStatus['mode'];
  dev: boolean;
  devReason: string | null;
  update: VersionStatus['update'];
  release: ReleaseStatus | null;
}

interface ProcessesResponse {
  processes?: ProcInfo[];
  daemonCount?: number;
  daemon?: { status: DaemonStatus; stale: boolean } | null;
  boardStreams?: BoardStream[];
  plugins?: Plugins | null;
  installed?: InstalledPlugin[];
  error?: string;
}

const HOME_RE = /^\/Users\/[^/]+/;
/** Where an install applies: its project folder (~/…) or its scope. */
const whereOf = (i: InstalledPlugin['installs'][number]): string =>
  i.projectPath ? `${i.scope}: ${i.projectPath.replace(HOME_RE, '~')}` : i.scope;

/** Each version installed, with where (hover). */
function Versions({ p }: { p: InstalledPlugin }) {
  const by = new Map<string, string[]>();
  for (const i of p.installs) by.set(i.version, [...(by.get(i.version) ?? []), whereOf(i)]);
  if (by.size === 0) return <span className="text-slate-600">—</span>;
  return (
    <span className="flex flex-wrap gap-x-2">
      {[...by.entries()].map(([v, where]) => (
        <span key={v} title={where.join('\n')} className={by.size > 1 ? 'text-amber-300' : ''}>
          {v}
          {by.size > 1 && <span className="font-sans text-[11px] text-slate-500"> ({where.length})</span>}
        </span>
      ))}
    </span>
  );
}

const msIso = (ms: number | null): string | null => (ms ? new Date(ms).toISOString() : null);

const STATE_TONE: Record<string, string> = {
  live: 'border-emerald-800 bg-emerald-950/50 text-emerald-300',
  running: 'border-emerald-800 bg-emerald-950/50 text-emerald-300',
  idle: 'border-slate-700 bg-slate-900 text-slate-300',
  waiting: 'border-sky-800 bg-sky-950/50 text-sky-300',
  refused: 'border-rose-800 bg-rose-950/50 text-rose-300',
  'not-armed': 'border-amber-800 bg-amber-950/50 text-amber-300',
  connecting: 'border-sky-800 bg-sky-950/50 text-sky-300',
  building: 'border-sky-800 bg-sky-950/50 text-sky-300',
  paused: 'border-slate-700 bg-slate-900 text-slate-300',
  off: 'border-slate-700 bg-slate-900 text-slate-400',
  restarting: 'border-amber-800 bg-amber-950/50 text-amber-300',
  failed: 'border-rose-800 bg-rose-950/50 text-rose-300',
  stale: 'border-amber-800 bg-amber-950/50 text-amber-300',
};

function StateBadge({ state, title }: { state: string; title?: string }) {
  return (
    <span
      title={title}
      className={`whitespace-nowrap rounded-sm border px-1.5 py-px text-[11px] ${STATE_TONE[state] ?? STATE_TONE.off}`}
    >
      {state}
    </span>
  );
}

function Section({ title, note, children }: { title: string; note?: React.ReactNode; children: React.ReactNode }) {
  return (
    <section className="mt-8">
      <h2 className="text-xs font-semibold uppercase tracking-wide text-slate-400">{title}</h2>
      {note && <p className="mt-1 text-xs text-slate-500">{note}</p>}
      <div className="mt-2">{children}</div>
    </section>
  );
}

const TH = 'px-4 py-2 font-medium';
const TABLE_HEAD = 'bg-slate-900 text-xs uppercase tracking-wide text-slate-400';

function fmtStarted(p: ProcInfo): string {
  if (!p.startedAt) return p.startedAtRaw;
  try {
    return new Date(p.startedAt).toLocaleString();
  } catch {
    return p.startedAtRaw;
  }
}

export default function ProcessesPage() {
  const { boardVersion, version } = useShared();
  const daemonVersion = version?.version ?? null;
  const [procs, setProcs] = useState<ProcInfo[]>([]);
  const [daemonCount, setDaemonCount] = useState(0);
  const [daemon, setDaemon] = useState<ProcessesResponse['daemon']>(null);
  const [streams, setStreams] = useState<BoardStream[]>([]);
  const [plugins, setPlugins] = useState<Plugins | null>(null);
  const [installed, setInstalled] = useState<InstalledPlugin[]>([]);
  const [now, setNow] = useState(() => Date.now());
  const [loading, setLoading] = useState(true);
  const [killing, setKilling] = useState<number | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [err, setErr] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    setLoading(true);
    try {
      const r = await fetch('/api/processes', { cache: 'no-store' });
      const d: ProcessesResponse = await r.json();
      setProcs(Array.isArray(d.processes) ? d.processes : []);
      setDaemonCount(d.daemonCount ?? 0);
      setDaemon(d.daemon ?? null);
      setStreams(Array.isArray(d.boardStreams) ? d.boardStreams : []);
      setPlugins(d.plugins ?? null);
      setInstalled(Array.isArray(d.installed) ? d.installed : []);
      setErr(d.error ?? null);
      setNow(Date.now());
    } catch {
      setErr('Could not read processes.');
    }
    setLoading(false);
  }, []);

  const kill = useCallback(
    async (pid: number): Promise<void> => {
      if (!window.confirm(`Kill keel-board daemon (pid ${pid})?`)) return;
      setKilling(pid);
      setErr(null);
      try {
        const r = await fetch('/api/processes', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ pid }),
        });
        const d: { ok?: boolean; error?: string } = await r.json();
        if (!d.ok) setErr(d.error ?? 'kill failed');
      } catch {
        setErr('kill failed');
      }
      setKilling(null);
      await load();
    },
    [load],
  );

  const runJob = useCallback(
    async (j: DaemonJob): Promise<void> => {
      const key = `${j.id}|${j.projectId}`;
      setStarting(key);
      setErr(null);
      try {
        const r = await fetch('/api/jobs/run', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ job: j.id, projectId: j.projectId }),
        });
        const d: { ok?: boolean; error?: string } = await r.json();
        if (!d.ok) setErr(`${j.id}: ${d.error ?? 'could not start'}`);
      } catch {
        setErr(`${j.id}: could not start`);
      }
      setTimeout(() => setStarting(null), 1500);
      setTimeout(() => void load(), 1500);
    },
    [load],
  );

  // With duplicates, keep the most-recently-started daemon and offer to kill the
  // older ones (a stray manual daemon is invariably the older PID).
  const daemons = procs.filter((p) => p.name === 'keel-board daemon');
  const st = daemon?.status ?? null;
  const release = plugins?.release ?? null;
  const update = plugins?.update ?? null;
  // Keel's plugins: what is installed from the keel marketplace, and what the release check names (keel-master is never installed).
  const keelNames = [
    ...new Set([
      ...installed.filter((p) => p.marketplace === 'keel').map((p) => p.plugin),
      ...(release?.plugins ?? []).map((p) => p.plugin),
    ]),
  ].sort((x, y) => (x === 'keel' ? -1 : y === 'keel' ? 1 : x.localeCompare(y)));
  const keelRows = keelNames.map((plugin) => ({
    plugin,
    inst: installed.find((p) => p.marketplace === 'keel' && p.plugin === plugin),
    latest: release?.plugins.find((p) => p.plugin === plugin)?.latest ?? null,
  }));
  const others = installed.filter((p) => p.marketplace !== 'keel');
  const keeperPid =
    daemons.length > 1
      ? daemons.reduce((newest, p) => {
          const tp = p.startedAt ? Date.parse(p.startedAt) : -Infinity;
          const tn = newest.startedAt ? Date.parse(newest.startedAt) : -Infinity;
          return tp > tn ? p : newest;
        }).pid
      : null;

  useEffect(() => {
    void load();
    const t = setInterval(() => void load(), 5000); // light auto-refresh
    return () => clearInterval(t);
  }, [load]);

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <AppHeader
        toolbar={
          <>
            <h1 className="text-sm font-semibold text-slate-200">Processes</h1>
            <div className="grow" />
            <button
              type="button"
              onClick={() => void load()}
              disabled={loading}
              className="inline-flex items-center gap-1 text-slate-400 hover:text-slate-200 disabled:opacity-50"
            >
              <RefreshIcon size={14} className={loading ? 'animate-spin' : ''} />
              {loading ? 'refreshing…' : 'refresh'}
            </button>
          </>
        }
      />

      <main className="mx-auto max-w-5xl px-5 py-8">
        <p className="text-xs text-slate-400">
          What Keel runs on this Mac: the Keel plugins&apos; versions, the keel-board daemon and its
          store listeners, the board&apos;s own listeners, and every process (keel-board&apos;s, what
          the daemon or the board started, and the Claude sessions). Refreshed every 5 s.
        </p>

        {err && <p className="mt-3 text-sm text-rose-400">{err}</p>}

        <Section
          title="Plugins"
          note={
            release ? (
              <>
                Installed and newest, from the daemon&apos;s release check {agoText(release.checkedAt, now)}
                {release.state === 'failed' || release.state === 'refused' ? ` (${release.state}${release.reason ? `: ${release.reason}` : ''})` : ''}.
              </>
            ) : plugins?.dev ? (
              <>A dev build checks for no release ({plugins.devReason ?? 'not a release'}): newest versions unknown.</>
            ) : (
              <>No release check yet: newest versions unknown.</>
            )
          }
        >
          <div className="overflow-hidden rounded-lg border border-slate-800">
            <table className="w-full text-left text-sm">
              <thead className={TABLE_HEAD}>
                <tr>
                  <th className={TH}>Plugin</th>
                  <th className={TH}>Installed</th>
                  <th className={TH}>Newest</th>
                  <th className={TH} />
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800 font-mono text-[13px]">
                {keelRows.map(({ plugin, inst, latest }) => {
                  const versions = new Set(inst?.installs.map((i) => i.version) ?? []);
                  const behind = !!latest && versions.size > 0 && [...versions].some((v) => v !== latest);
                  return (
                    <tr key={plugin}>
                      <td className="px-4 py-2 text-slate-200">{plugin}</td>
                      <td className="px-4 py-2 text-slate-300">
                        {inst ? <Versions p={inst} /> : <span className="font-sans text-xs text-slate-500">not installed</span>}
                      </td>
                      <td className="px-4 py-2 text-slate-400">{latest ?? '—'}</td>
                      <td className="px-4 py-2 font-sans text-xs">
                        {behind ? (
                          <span className="text-amber-300">update available</span>
                        ) : versions.size > 1 ? (
                          <span className="text-amber-300">versions differ by folder</span>
                        ) : latest && inst ? (
                          <span className="text-slate-500">current</span>
                        ) : null}
                      </td>
                    </tr>
                  );
                })}
                <tr>
                  <td className="px-4 py-2 text-slate-200">
                    board <span className="font-sans text-xs text-slate-500">running</span>
                  </td>
                  <td className="px-4 py-2 text-slate-300" colSpan={3}>
                    daemon {daemonVersion ?? '—'} · board {boardVersion ?? '—'}
                    {boardVersion && daemonVersion && boardVersion !== daemonVersion && (
                      <span className="font-sans text-xs text-amber-400"> (board and daemon differ: keel board restart)</span>
                    )}
                    <span className="font-sans text-xs text-slate-500">
                      {' '}
                      · {plugins?.dev ? `dev build: ${plugins.devReason ?? 'a clone'}` : plugins?.mode === 'keel' ? "Keel's copy" : plugins?.mode === 'marketplace' ? 'installed copy' : plugins?.mode ?? ''}
                    </span>
                  </td>
                </tr>
              </tbody>
            </table>
          </div>
          {update && (
            <p className="mt-2 text-xs text-slate-500">
              Last update: {update.from ?? '?'} → {update.to ?? '?'},{' '}
              <span className={update.state === 'failed' ? 'text-rose-400' : update.state === 'ok' ? 'text-slate-400' : 'text-sky-300'}>{update.state}</span>
              {update.endedAt ? ` ${agoText(update.endedAt, now)}` : update.startedAt ? ` (started ${agoText(update.startedAt, now)})` : ''}
              {update.reason ? ` — ${update.reason}` : ''}
            </p>
          )}
          {others.length > 0 && (
            <details className="mt-3">
              <summary className="cursor-pointer text-xs text-slate-400 hover:text-slate-200">
                Other plugins installed in Claude Code ({others.length})
              </summary>
              <div className="mt-2 overflow-hidden rounded-lg border border-slate-800">
                <table className="w-full text-left text-sm">
                  <thead className={TABLE_HEAD}>
                    <tr>
                      <th className={TH}>Plugin</th>
                      <th className={TH}>Marketplace</th>
                      <th className={TH}>Installed</th>
                      <th className={TH}>Where</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800">
                    {others.map((p) => (
                      <tr key={`${p.plugin}@${p.marketplace}`}>
                        <td className="px-4 py-1.5 text-slate-200">{p.plugin}</td>
                        <td className="px-4 py-1.5 text-slate-400">{p.marketplace}</td>
                        <td className="px-4 py-1.5 font-mono text-[13px] text-slate-300">
                          <Versions p={p} />
                        </td>
                        <td className="px-4 py-1.5 text-xs text-slate-500">{[...new Set(p.installs.map(whereOf))].join(', ')}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </details>
          )}
        </Section>

        <Section title="Daemon">
          {!daemon ? (
            <p className="text-sm text-slate-500">
              No daemon status yet (daemon-status.json): the daemon is not running, or is older than keel-board 0.23.0.
            </p>
          ) : (
            <div className="rounded-lg border border-slate-800 px-4 py-3 text-sm text-slate-300">
              <div className="flex flex-wrap items-center gap-x-4 gap-y-1">
                <span>
                  {daemon.stale ? (
                    <StateBadge state="stale" title={`Last written ${agoText(st!.updatedAt, now)} by pid ${st!.pid}`} />
                  ) : st!.paused ? (
                    <StateBadge state="paused" />
                  ) : (
                    <StateBadge state="running" />
                  )}
                </span>
                {daemon.stale ? (
                  <span className="text-amber-300">
                    Not current: last written {agoText(st!.updatedAt, now)} by pid {st!.pid}, which is not running. What follows is from then.
                  </span>
                ) : st!.paused ? (
                  <span>
                    The Mac is asleep{st!.pausedSince ? ` since ${new Date(st!.pausedSince).toLocaleTimeString()}` : ''}: listeners stopped, jobs wait for the wake.
                  </span>
                ) : (
                  <span>Awake: listeners attached, jobs run.</span>
                )}
              </div>
              <div className="mt-2 flex flex-wrap gap-x-6 gap-y-1 text-xs text-slate-400">
                <span>
                  pid <span className="font-mono text-slate-300">{st!.pid}</span>, started {agoText(st!.startedAt, now)}
                </span>
                <span>
                  store <span className="text-slate-300">{st!.store === 'firestore' ? 'Firestore' : 'PocketBase'}</span>
                </span>
                <span className="inline-flex items-center gap-1.5">
                  sleep watcher{' '}
                  {st!.power ? (
                    <>
                      <StateBadge state={st!.power.state} />
                      {st!.power.pid && <span className="font-mono text-slate-300">pid {st!.power.pid}</span>}
                      {st!.power.note && <span className="text-slate-500">{st!.power.note}</span>}
                    </>
                  ) : (
                    <span className="text-slate-500">none</span>
                  )}
                </span>
              </div>
            </div>
          )}
        </Section>

        <Section
          title="Jobs"
          note="The jobs plugins declare (keel-plugin.json) for each project this Mac follows. Whether one runs is its enabled setting in the plugin; this page only shows it."
        >
          {!st ? (
            <p className="text-sm text-slate-500">No daemon status yet.</p>
          ) : !st.jobs ? (
            <p className="text-sm text-slate-500">This daemon is older than the job runner: it reports no jobs.</p>
          ) : st.jobs.length === 0 ? (
            <p className="text-sm text-slate-500">No plugin switched on in a followed project declares a job.</p>
          ) : (
            <div className="overflow-hidden rounded-lg border border-slate-800">
              <table className="w-full text-left text-sm">
                <thead className={TABLE_HEAD}>
                  <tr>
                    <th className={TH}>Job</th>
                    <th className={TH}>Project</th>
                    <th className={TH}>Enabled</th>
                    <th className={TH}>State</th>
                    <th className={TH}>Last run</th>
                    <th className={TH}>Summary</th>
                    <th className={TH} />
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {st.jobs.map((j) => {
                    const key = `${j.id}|${j.projectId}`;
                    const canRun = !daemon?.stale && j.enabled && (j.state === 'idle' || j.state === 'waiting');
                    return (
                      <tr key={key}>
                        <td className="px-4 py-2 font-mono text-[13px] text-slate-200" title={`on: ${j.triggers.join(', ') || '—'}`}>
                          {j.id}
                        </td>
                        <td className="px-4 py-2 text-slate-400">{j.projectName}</td>
                        <td className="px-4 py-2 text-xs">
                          {j.enabled ? <span className="text-emerald-300">on</span> : <span className="text-slate-500">off</span>}
                        </td>
                        <td className="px-4 py-2">
                          {j.enabled || j.state === 'refused' ? <StateBadge state={j.state} title={j.note ?? undefined} /> : <span className="text-slate-600">—</span>}
                          {j.failures > 0 && <span className="ml-2 text-xs text-rose-300">{j.failures} failed in a row</span>}
                        </td>
                        <td className="px-4 py-2 text-slate-400">{j.lastRun ? agoText(j.lastRun, now) : '—'}</td>
                        <td className="max-w-xs px-4 py-2 text-xs text-slate-400">
                          {j.lastError ? (
                            <span className="text-rose-300" title={j.lastError}>
                              {j.lastError.slice(0, 120)}
                            </span>
                          ) : (
                            j.lastSummary ?? j.note ?? '—'
                          )}
                        </td>
                        <td className="px-4 py-2 text-right">
                          {canRun && (
                            <button
                              type="button"
                              onClick={() => void runJob(j)}
                              disabled={starting === key}
                              className="rounded-sm border border-slate-700 bg-slate-900 px-2 py-1 text-xs text-slate-200 hover:bg-slate-800 disabled:opacity-50"
                            >
                              {starting === key ? 'asked…' : 'Run now'}
                            </button>
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          )}
        </Section>

        <Section
          title="Listeners"
          note="Each collection the daemon follows (one snapshot listener each), then what each open board tab reads (the board has one listener per query, shared by all tabs and kept 5 minutes after the last one closes)."
        >
          {st && st.store === 'pocketbase' ? (
            <p className="text-sm text-slate-500">PocketBase: the daemon reads the store directly, no listeners.</p>
          ) : st && st.listeners.length > 0 ? (
            <div className="overflow-hidden rounded-lg border border-slate-800">
              <table className="w-full text-left text-sm">
                <thead className={TABLE_HEAD}>
                  <tr>
                    <th className={TH}>Daemon listener</th>
                    <th className={TH}>State</th>
                    <th className={TH}>Last data</th>
                    <th className={TH}>Problem</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800">
                  {st.listeners.map((l) => {
                    const state = st.paused && l.state === 'off' ? 'paused' : l.state;
                    return (
                      <tr key={l.name}>
                        <td className="px-4 py-2 text-slate-200" title={l.name}>
                          {l.label}
                        </td>
                        <td className="px-4 py-2">
                          <StateBadge state={state} />
                        </td>
                        <td className="px-4 py-2 text-slate-400">{agoText(msIso(l.dataAt), now)}</td>
                        <td className="px-4 py-2 text-xs text-slate-400">
                          {l.error ? (
                            <span className="text-rose-300">
                              {l.error}
                              {l.failures > 1 ? ` (${l.failures} in a row)` : ''}
                              {l.retryAt ? `; again at ${new Date(l.retryAt).toLocaleTimeString()}` : ''}
                            </span>
                          ) : (
                            '—'
                          )}
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          ) : (
            <p className="text-sm text-slate-500">No daemon listeners reported.</p>
          )}

          {streams.length === 0 ? (
            <p className="mt-3 text-sm text-slate-500">The board has no live stream open (no board tab is reading the store).</p>
          ) : (
            <div className="mt-3 space-y-2">
              {streams.map((s) => (
                <div key={s.id} className="rounded-lg border border-slate-800 px-4 py-2">
                  <div className="text-xs text-slate-400">
                    Board stream #{s.id} · {s.scopes.join(', ')} · opened {agoText(msIso(s.openedAt), now)}
                  </div>
                  <div className="mt-1.5 flex flex-wrap gap-1.5">
                    {s.listeners.map((l) => (
                      <span
                        key={l.key}
                        title={l.error ?? (l.dataAt ? `last data ${agoText(msIso(l.dataAt), now)}` : 'no data yet')}
                        className={`rounded-sm border px-1.5 py-px font-mono text-[11px] ${STATE_TONE[l.state]}`}
                      >
                        {l.key}
                      </span>
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </Section>

        <Section
          title="Processes"
          note={
            <>
              More than one <span className="text-slate-300">keel-board daemon</span> means a stray instance (notices fire
              twice): use <span className="text-slate-300">Kill</span> on the older one.
            </>
          }
        >
          {daemonCount > 1 && (
            <div className="mb-3 rounded-sm border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-200">
              ⚠ {daemonCount} keel-board daemons running — expected 1. Kill the older one(s); the
              newest (kept) is the live daemon.
            </div>
          )}
        <div className="overflow-hidden rounded-lg border border-slate-800">
          <table className="w-full text-left text-sm">
            <thead className={TABLE_HEAD}>
              <tr>
                <th className="px-4 py-2 font-medium">Process</th>
                <th className="px-4 py-2 font-medium">Version</th>
                <th className="px-4 py-2 font-medium">PID</th>
                <th className="px-4 py-2 font-medium">Started</th>
                <th className="px-4 py-2 font-medium">Port</th>
                <th className="px-4 py-2 font-medium" />
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {procs.length === 0 && !loading && (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center text-slate-500">
                    No Keel processes found.
                  </td>
                </tr>
              )}
              {procs.map((p) => {
                const dup = p.name === 'keel-board daemon' && daemonCount > 1;
                const killable = dup && p.pid !== keeperPid;
                return (
                  <tr key={p.pid} className={killable ? 'bg-amber-950/30' : ''}>
                    <td className={`py-2 pr-4 text-slate-200 ${p.parentPid ? 'pl-9' : 'pl-4'}`} title={p.command}>
                      {p.parentPid && <span className="mr-1 text-slate-600">↳</span>}
                      {p.name}
                      {p.build?.dev && (
                        <span
                          className="ml-2 rounded-sm border border-amber-700 bg-amber-950/50 px-1 py-px text-[10px] uppercase tracking-wide text-amber-300"
                          title={`Dev build: built from ${p.build.pluginRoot}, not an installed release`}
                        >
                          dev
                        </span>
                      )}
                      {dup && p.pid === keeperPid && (
                        <span className="ml-2 text-[10px] uppercase tracking-wide text-emerald-400">
                          kept
                        </span>
                      )}
                      {p.detail && <div className="mt-0.5 truncate text-xs text-slate-500">{p.detail}</div>}
                    </td>
                    <td className="px-4 py-2">
                      {p.versions && p.versions.length > 0 ? (
                        <span className="flex flex-wrap gap-1">
                          {p.versions.map((v) => (
                            <span
                              key={v.name}
                              className="whitespace-nowrap rounded-sm border border-slate-700 bg-slate-900 px-1.5 py-0.5 font-mono text-[11px] text-slate-300"
                            >
                              <span className="text-slate-500">{v.name}</span> {v.version}
                            </span>
                          ))}
                        </span>
                      ) : (
                        <span className="text-slate-600">—</span>
                      )}
                    </td>
                    <td className="px-4 py-2 font-mono text-slate-300">{p.pid}</td>
                    <td className="px-4 py-2 text-slate-400">{fmtStarted(p)}</td>
                    <td className="px-4 py-2 font-mono text-slate-300">{p.port ?? '—'}</td>
                    <td className="px-4 py-2 text-right">
                      {killable && (
                        <button
                          type="button"
                          onClick={() => void kill(p.pid)}
                          disabled={killing === p.pid}
                          className="rounded-sm border border-rose-800 bg-rose-950/50 px-2 py-1 text-xs text-rose-300 hover:bg-rose-900/60 disabled:opacity-50"
                        >
                          {killing === p.pid ? 'killing…' : 'Kill'}
                        </button>
                      )}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
        </Section>
      </main>
    </div>
  );
}
