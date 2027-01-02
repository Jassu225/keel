'use client';
// Settings — the projects this Mac follows (name, colour, stop showing one), the
// worktree-removal command, the archive, reminders, devices, each project's
// master (device, stop / start), its default agent (components/AgentSettings.tsx), its plugins on every Mac (components/PluginsSettings.tsx), its profile and this Mac's overrides
// (components/ProfileSettings.tsx) and briefing. Each setting carries the badge of
// the layer it lives in: profile, store or device (components/LayerBadge.tsx).
import Link from 'next/link';
import { useEffect, useRef, useState } from 'react';
import { AppHeader, masterLabel } from '@/components/AppHeader';
import {
  DeviceChip,
  MASTER_STALE_WARN_MS,
  agoText,
  deviceLabel,
  isDeviceStale,
} from '@/components/DeviceChip';
import { useShared } from '@/lib/boardData';
import { LayerBadge } from '@/components/LayerBadge';
import { AgentSettings } from '@/components/AgentSettings';
import { BrowserSettings } from '@/components/BrowserSettings';
import { PluginsSettings } from '@/components/PluginsSettings';
import { ProfileSettings } from '@/components/ProfileSettings';
import { ProjectsSettings } from '@/components/ProjectsSettings';
import { agentInfo } from '@/lib/agents';
import { setMasterApp, setMasterDevice, setMasterStopped } from '@/lib/masterActions';
import { followsProject, masterView } from '@/lib/masterView';
import { colourOf, masterApps } from '@/lib/projects';
import { BRIEFING_SOURCES, DEFAULT_READ_FROM, parseReadFrom } from '@/lib/desk';
import { useSelectedProject } from '@/lib/selectedProject';
import { projectBlock } from '@/lib/projectSettings';
import { LABEL_MAX, isValidLabel, labelFormatError, normalizeLabel } from '@/lib/device-label';
import type { DeviceDoc } from '@/lib/types';
import { compareSemver } from '@/lib/versioning';

/** board-settings.json `briefing` (docs/briefing.md). */
interface BriefingSettingsForm {
  enabled: boolean;
  schedule: string[];
  names: string[];
  halfTime: string[];
  /** "Read from"; null: never saved (Slack). */
  sources?: string[] | null;
}

type DevicesChange =
  | { action: 'rename'; deviceId: string; name: string | null }
  | { action: 'label'; deviceId: string; label: string | null }
  | { action: 'forget'; deviceId: string; forgotten: boolean };

async function postDevices(changes: DevicesChange[]): Promise<void> {
  const r = await fetch('/api/devices', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ changes }),
  });
  if (!r.ok) {
    const d: { error?: string } = await r.json().catch(() => ({}));
    throw new Error(d.error ?? `save failed (${r.status})`);
  }
}

/** The one-off device backfill, run once on the device that has used keel-board so far. */
const BACKFILL_CMD = 'npx tsx ../scripts/one-off/backfill-devices.ts --dry-run';

/** Moves a board from this Mac's own store to Firestore online (src/store-switch.ts). */
const STORE_SWITCH_CMD = 'keel board store-switch --go --project <gcp project id> --credentials <key.json>';

/**
 * Settings → Devices: every device that runs keel-board on this store (any
 * number), live from the board's subscription. Names and labels are a
 * draft until saved; Forget (stale devices only) and taking a device back
 * write at once. Store-only (/api/devices): nothing goes to board-settings.json.
 */
/** A device's Keel version (amber when behind the store's), and "dev build". */
function DeviceVersion({ device: d, storeVersion }: { device: DeviceDoc; storeVersion: string | null }) {
  const behind = !!storeVersion && compareSemver(storeVersion, d.daemonVersion) > 0;
  return (
    <>
      <span
        className={`font-mono text-[11px] ${behind ? 'text-amber-300' : 'text-slate-400'}`}
        title={
          behind
            ? `Keel ${d.daemonVersion || 'unknown'} is behind the store's ${storeVersion}: it updates itself`
            : `Keel ${d.daemonVersion || 'unknown'}${typeof d.schemaVersion === 'number' ? ` (data format ${d.schemaVersion})` : ''}`
        }
      >
        v{d.daemonVersion || '?'}
        {behind && ` → ${storeVersion}`}
      </span>
      {d.devBuild && (
        <span
          className="rounded-sm border border-slate-700 px-1 text-[10px] text-slate-400"
          title={`dev build${d.devReason ? `: ${d.devReason}` : ''} — it never raises the store's version and never updates itself`}
        >
          dev build
        </span>
      )}
    </>
  );
}

function DevicesSection() {
  const { board, now, config, tryMode } = useShared();
  const { devices, settings, self } = board;
  const [names, setNames] = useState<Record<string, string>>({});
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  // Devices that run some project's master (Settings → Masters): they cannot be forgotten.
  const masterDevices = new Set<string>(
    settings?.masters
      ? Object.values(settings.masters).flatMap((m) => (m?.deviceId ? [m.deviceId] : []))
      : settings?.masterDeviceId
        ? [settings.masterDeviceId]
        : [],
  );

  // This device first, then by name; forgotten devices last.
  const rows = [...devices].sort(
    (a, b) =>
      Number(a.forgotten === true) - Number(b.forgotten === true) ||
      Number(b.deviceId === self) - Number(a.deviceId === self) ||
      deviceLabel(a, a.deviceId).localeCompare(deviceLabel(b, b.deviceId)),
  );

  const nameOf = (d: DeviceDoc): string => names[d.deviceId] ?? d.name ?? '';
  const labelOf = (d: DeviceDoc): string => labels[d.deviceId] ?? d.label ?? '';
  // Why each drafted label is refused (format, or another live device holds it).
  const labelErrors: Record<string, string> = {};
  for (const d of devices) {
    if (labels[d.deviceId] === undefined || d.forgotten === true) continue;
    const l = normalizeLabel(labelOf(d));
    const bad = labelFormatError(l);
    if (bad) {
      labelErrors[d.deviceId] = bad;
      continue;
    }
    const other = isValidLabel(l)
      ? devices.find((o) => o.deviceId !== d.deviceId && o.forgotten !== true && normalizeLabel(labelOf(o)) === l)
      : undefined;
    if (other) labelErrors[d.deviceId] = `${l} is taken by ${deviceLabel(other, other.deviceId)}.`;
  }
  const labelsOk = Object.keys(labelErrors).length === 0;
  const changes = (): DevicesChange[] => {
    const out: DevicesChange[] = [];
    for (const d of devices) {
      const draft = names[d.deviceId];
      if (draft !== undefined && draft.trim() !== (d.name ?? '').trim()) {
        out.push({ action: 'rename', deviceId: d.deviceId, name: draft.trim() || null });
      }
      const label = labels[d.deviceId];
      if (label !== undefined && normalizeLabel(label) !== (d.label ?? '')) {
        out.push({ action: 'label', deviceId: d.deviceId, label: normalizeLabel(label) || null });
      }
    }
    return out;
  };
  const dirty = changes().length > 0;

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const list = changes();
    if (list.length === 0 || !labelsOk) return;
    setSaving(true);
    setSaved(false);
    setError(null);
    try {
      await postDevices(list);
      // The live subscription brings the new values; drop the drafts.
      setNames({});
      setLabels({});
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError((err as Error).message || 'Save failed — is the board server still running?');
    }
    setSaving(false);
  };

  const setForgotten = async (d: DeviceDoc, forgotten: boolean): Promise<void> => {
    const label = deviceLabel(d, d.deviceId);
    if (
      forgotten &&
      !window.confirm(
        `Forget ${label}? Its cards stay in the store, tagged to it, and show as removed cards ` +
          `(Done, behind "show removed"). You can take it back later.`,
      )
    ) {
      return;
    }
    setBusyId(d.deviceId);
    setError(null);
    try {
      await postDevices([{ action: 'forget', deviceId: d.deviceId, forgotten }]);
    } catch (err) {
      setError((err as Error).message);
    }
    setBusyId(null);
  };

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="devices-settings">
      <h2 id="devices-settings" className="text-sm font-semibold text-slate-200">
        Devices
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        Every device whose keel-board writes to this store. Each card belongs to the device its worktree is on;
        only that device backs it up, refreshes or removes it. Your name for a device shows on its chips, after
        its label (A, B, …: each device gets a free one, and you can change it here), which also names its Claude
        sessions (B:KAR-123). Which device runs a project&apos;s master session is set under Masters, below.
      </p>

      {!settings ? (
        <div className="mt-4 rounded-sm border border-amber-900 bg-amber-950/50 px-3 py-2 text-xs text-amber-200">
          <div className="font-medium">This store is not set up for devices yet: run the device backfill</div>
          <p className="mt-1 text-amber-300/90">
            Run it once, on the device that has used keel-board so far, from <code>plugins/keel/board/src</code>: it
            tags the existing records to that device and makes it the first project&apos;s master device. Check the counts with{' '}
            <code>--dry-run</code> first, then run it without. Then restart the daemon and the board.
          </p>
          <pre className="mt-2 overflow-x-auto font-mono text-[11px] text-amber-200">{BACKFILL_CMD}</pre>
        </div>
      ) : (
        <>
          <form onSubmit={save} className="mt-4 space-y-3">
            {rows.length === 0 && <p className="text-xs text-slate-500">No device has checked in yet.</p>}
            <ul className="space-y-2">
              {rows.map((d) => {
                const isSelf = d.deviceId === self;
                const forgotten = d.forgotten === true;
                const stale = isDeviceStale(d, now);
                const canForget = !forgotten && !isSelf && stale && !masterDevices.has(d.deviceId);
                const worktrees = d.worktreePaths?.length ?? 0;
                return (
                  <li
                    key={d.deviceId}
                    className={`rounded-sm border border-slate-800 bg-slate-950/40 p-3 ${forgotten ? 'opacity-60' : ''}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <DeviceChip deviceId={d.deviceId} always />
                      <code className="font-mono text-[11px] text-slate-500" title={d.deviceId}>
                        {d.deviceId.slice(0, 8)}
                      </code>
                      {isSelf && <span className="text-[11px] font-medium text-emerald-400">this device</span>}
                      {forgotten && <span className="text-[11px] text-slate-500">removed device</span>}
                      <DeviceVersion device={d} storeVersion={settings.version ?? null} />
                    </div>
                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <label htmlFor={`device-label-${d.deviceId}`} className="sr-only">
                        Label for {d.defaultName}
                      </label>
                      <input
                        id={`device-label-${d.deviceId}`}
                        type="text"
                        value={labelOf(d)}
                        maxLength={LABEL_MAX}
                        disabled={forgotten}
                        onChange={(e) => {
                          const v = e.target.value.toUpperCase().replace(/\s/g, '');
                          setLabels((l) => ({ ...l, [d.deviceId]: v }));
                          setSaved(false);
                        }}
                        placeholder="auto"
                        spellCheck={false}
                        autoCapitalize="characters"
                        aria-invalid={!!labelErrors[d.deviceId]}
                        title="Label: 1–3 letters or digits, a letter first, unique among the devices (empty: one is assigned)"
                        className={`w-16 rounded border bg-slate-800 px-2 py-1 text-center font-mono text-sm font-semibold text-slate-100 placeholder-slate-500 focus:outline-hidden disabled:opacity-50 ${
                          labelErrors[d.deviceId]
                            ? 'border-red-600 focus:border-red-500'
                            : 'border-slate-700 focus:border-indigo-500'
                        }`}
                      />
                      <label htmlFor={`device-name-${d.deviceId}`} className="sr-only">
                        Name for {d.defaultName}
                      </label>
                      <input
                        id={`device-name-${d.deviceId}`}
                        type="text"
                        value={nameOf(d)}
                        maxLength={40}
                        disabled={forgotten}
                        onChange={(e) => {
                          const v = e.target.value;
                          setNames((n) => ({ ...n, [d.deviceId]: v }));
                          setSaved(false);
                        }}
                        placeholder={d.defaultName || 'name'}
                        spellCheck={false}
                        className="min-w-0 flex-1 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden disabled:opacity-50"
                      />
                      {canForget && (
                        <button
                          type="button"
                          onClick={() => void setForgotten(d, true)}
                          disabled={busyId === d.deviceId}
                          title="A stale device (a replaced Mac, a new device id): its cards become removed cards"
                          className="rounded-sm bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-red-950 hover:text-red-300 disabled:opacity-50"
                        >
                          Forget
                        </button>
                      )}
                      {forgotten && (
                        <button
                          type="button"
                          onClick={() => void setForgotten(d, false)}
                          disabled={busyId === d.deviceId}
                          title="Take this device back: its cards show again wherever its worktrees are"
                          className="rounded-sm bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-slate-700 disabled:opacity-50"
                        >
                          Take back
                        </button>
                      )}
                    </div>
                    {labelErrors[d.deviceId] && (
                      <p role="alert" className="mt-1 text-[11px] text-red-400">
                        {labelErrors[d.deviceId]}
                      </p>
                    )}
                    <p className="mt-1.5 text-[11px] text-slate-500">
                      <span className={stale && !forgotten ? 'text-amber-400/80' : ''}>
                        last seen {agoText(d.lastSeenAt, now)}
                      </span>
                      {d.lastSeenAt && ` (${new Date(d.lastSeenAt).toLocaleString()})`}
                      {d.platform && ` · ${d.platform}`}
                      {d.daemonVersion && ` · daemon ${d.daemonVersion}`}
                      {` · ${worktrees} worktree${worktrees === 1 ? '' : 's'}`}
                    </p>
                  </li>
                );
              })}
            </ul>
            {error && (
              <p role="alert" className="text-xs text-red-400">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={saving || !dirty || !labelsOk}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? 'Saving…' : saved ? 'Saved ✓' : 'Save devices'}
            </button>
            <p className="text-[11px] text-slate-500">
              An empty name goes back to the device&apos;s own name; an empty label gets a free one from its
              device within a minute.
            </p>
          </form>
          {config.storeMode === 'local' && !tryMode && <AddAnotherMac />}
        </>
      )}
    </section>
  );
}

/**
 * Settings → Devices, on a board whose data is on this Mac (the default): how to
 * share it with a second Mac. Shown here only, where a person looks for it; one
 * Mac needs nothing online. The move itself is typed in a terminal (store-switch asks).
 */
function AddAnotherMac() {
  return (
    <details className="mt-4 rounded-sm border border-slate-800 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
      <summary className="cursor-pointer font-medium text-slate-300">Adding another Mac?</summary>
      <p className="mt-2">
        This board&apos;s data is on this Mac, which is all one Mac needs. To see two or more Macs on one board, move it
        to an online Firestore database:
      </p>
      <ol className="mt-2 list-decimal space-y-2 pl-5">
        <li>
          In Google Cloud, make a project with a Firestore database, and a service account with the role Cloud Datastore
          User. Download its key file.
        </li>
        <li>
          On this Mac, in a terminal. It shows what it will copy and asks first:
          <pre className="mt-1 overflow-x-auto font-mono text-[11px] text-slate-200">{STORE_SWITCH_CMD}</pre>
        </li>
        <li>
          On the other Mac, set up Keel and answer yes to &quot;Do you already use Keel on another Mac?&quot;. If Keel is
          already there, run the command of step 2 on it too.
        </li>
      </ol>
    </details>
  );
}

/**
 * Settings → Masters: one row per project on the board — the device that runs
 * its master session (None, or any device that is not forgotten; an asleep one
 * is marked), the master's status, and a Stop / Start switch. A change is
 * written at once to meta/settings.masters (POST /api/settings); the live
 * subscription brings it back. Stopped: the master's device ends the session
 * and nothing restarts it, and no scheduled run happens, until it is started
 * again (then one Briefing run if a scheduled one was missed).
 */
function MastersSection({ projectId }: { projectId: string }) {
  const { board, now } = useShared();
  const { masterOf } = useSelectedProject();
  const { devices, settings, self, projects } = board;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const rows = projects.filter((p) => p.uid === projectId);
  const choices = devices
    .filter((d) => d.forgotten !== true)
    .sort(
      (a, b) =>
        Number(b.deviceId === self) - Number(a.deviceId === self) || deviceLabel(a, a.deviceId).localeCompare(deviceLabel(b, b.deviceId)),
    );

  const act = async (projectId: string, fn: () => Promise<void>): Promise<void> => {
    setBusy(projectId);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError((err as Error).message || 'Save failed — is the board server still running?');
    }
    setBusy(null);
  };

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="masters-settings" id="masters">
      <h2 id="masters-settings" className="text-sm font-semibold text-slate-200">
        Master <LayerBadge layer="store" />
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        The project&apos;s master: a long-running agent session in its checkout that does
        what you ask of it (start a ticket, plan and split a job into sessions, on any device) and, where{' '}
        <a href="#briefing-settings" className="text-indigo-400 hover:text-indigo-300">
          Briefing
        </a>{' '}
        applies, reads the project&apos;s sources into the{' '}
        <Link href="/desk" className="text-indigo-400 hover:text-indigo-300">
          Desk
        </Link>
        . Pick the device that runs it (one that follows the project). Stop keeps the master stopped: no
        restarts, no scheduled runs, until you start it again.
      </p>
      {!settings ? (
        <p className="mt-4 text-xs text-amber-300">
          This store is not set up for devices yet (see Devices above): masters are picked once it is.
        </p>
      ) : rows.length === 0 ? (
        <p className="mt-4 text-xs text-slate-500">This project has no row in the store yet.</p>
      ) : (
        <ul className="mt-4 space-y-2">
          {rows.map((p) => {
            const setting = masterOf(p.uid);
            const view = masterView({
              setting,
              projectId: p.uid,
              self,
              devices,
              served: null,
              now,
              settingsBriefing: projectBlock(settings as unknown as Record<string, unknown>, p.uid, 'briefing') ?? null,
            });
            const shownState = view.shown;
            const l = masterLabel(view.status, shownState);
            const current = setting.deviceId ? devices.find((d) => d.deviceId === setting.deviceId) : undefined;
            // A daemon runs a master only for a project it follows (the current device stays listed, so the row reads true).
            const offered = choices.filter((d) => followsProject(d, p.uid) || d.deviceId === setting.deviceId);
            const currentGone = !!setting.deviceId && (!current || current.forgotten === true);
            const masterStale = !!current && isDeviceStale(current, now, MASTER_STALE_WARN_MS);
            const rowBusy = busy === p.uid;
            const apps = masterApps(current, setting.app);
            const running = shownState === 'live' || shownState === 'busy' || shownState === 'starting' || shownState === 'stale';
            // The app of the master running now (its published record; absent: Claude Code), which a change here doesn't touch.
            const runningApp = running ? agentInfo(view.status?.session?.app).id : null;
            return (
              <li key={p.uid} className="rounded-sm border border-slate-800 bg-slate-950/40 p-3">
                <div className="flex flex-wrap items-center gap-3">
                  <span className="flex min-w-32 items-center gap-2 text-sm font-medium text-slate-100">
                    <span className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: colourOf(p) }} aria-hidden="true" />
                    {p.name}
                  </span>
                  <label htmlFor={`master-device-${p.uid}`} className="sr-only">
                    Master device for {p.name}
                  </label>
                  <select
                    id={`master-device-${p.uid}`}
                    value={setting.deviceId ?? ''}
                    disabled={rowBusy}
                    onChange={(e) => void act(p.uid, () => setMasterDevice(p.uid, e.target.value || null))}
                    className="rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-50"
                  >
                    <option value="">None</option>
                    {currentGone && setting.deviceId && (
                      <option value={setting.deviceId} disabled>
                        {current ? `${deviceLabel(current, current.deviceId)} (forgotten)` : `${setting.deviceId.slice(0, 8)} (unknown device)`}
                      </option>
                    )}
                    {offered.map((d) => (
                      <option key={d.deviceId} value={d.deviceId}>
                        {deviceLabel(d, d.deviceId)}
                        {d.deviceId === self ? ' (this device)' : ''}
                        {isDeviceStale(d, now) ? ' (not checking in)' : ''}
                      </option>
                    ))}
                  </select>
                  {setting.deviceId && (
                    <select
                      aria-label={`App the ${p.name} master runs in`}
                      value={apps.next}
                      disabled={rowBusy || apps.offered.length < 2}
                      title={apps.offered.length < 2 ? `The only app a master can run in on ${deviceLabel(current, setting.deviceId)}` : 'The app it runs in, from its next start on'}
                      onChange={(e) => {
                        const app = e.target.value;
                        void act(p.uid, () => setMasterApp(p.uid, app));
                      }}
                      className="rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-50"
                    >
                      {apps.offered.map((id) => (
                        <option key={id} value={id}>
                          {agentInfo(id).name}
                        </option>
                      ))}
                    </select>
                  )}
                  <span className={`flex items-center gap-1.5 text-xs ${l.cls.split(' ').find((c) => c.startsWith('text-')) ?? ''}`}>
                    <span className={`h-2 w-2 rounded-full ${l.dot}`} aria-hidden="true" />
                    {shownState === 'live' ? 'live · idle' : shownState === 'busy' ? 'live · busy' : l.text}
                  </span>
                  <div className="grow" />
                  <button
                    type="button"
                    role="switch"
                    aria-checked={!!setting.deviceId && !setting.stopped}
                    aria-label={`${p.name} master running`}
                    disabled={!setting.deviceId || rowBusy}
                    onClick={() => void act(p.uid, () => setMasterStopped(p.uid, !setting.stopped))}
                    title={
                      !setting.deviceId
                        ? 'Pick a device first'
                        : setting.stopped
                          ? 'Start the master: it launches again, with one Briefing run if a scheduled one was missed'
                          : 'Stop the master: no restarts and no scheduled runs until you start it'
                    }
                    className="flex items-center gap-2 text-xs text-slate-300 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    <span
                      className={`relative h-5 w-9 rounded-full transition-colors ${
                        setting.deviceId && !setting.stopped ? 'bg-emerald-600' : 'bg-slate-700'
                      }`}
                    >
                      <span
                        className={`absolute top-0.5 h-4 w-4 rounded-full bg-white transition-all ${
                          setting.deviceId && !setting.stopped ? 'left-[18px]' : 'left-0.5'
                        }`}
                      />
                    </span>
                    {setting.stopped ? 'Start' : 'Stop'}
                  </button>
                </div>
                {apps.next === 'codex' && (
                  <p className="mt-2 text-[11px] text-slate-500">
                    In Codex the master has no Remote Control: you can&apos;t reach it from your phone, and other sessions
                    reach it only with keel-messaging on in this project.
                  </p>
                )}
                {runningApp && runningApp !== apps.next && (
                  <p role="status" className="mt-2 text-[11px] text-amber-300">
                    The master running now is in {agentInfo(runningApp).name}: restart it to change to {agentInfo(apps.next).name}.
                  </p>
                )}
                {masterStale && !setting.stopped && (
                  <p role="alert" className="mt-2 text-[11px] text-amber-300">
                    {deviceLabel(current, current!.deviceId)} was last seen {agoText(current?.lastSeenAt, now)}: this
                    master does not run until it is back. Pick another device to move it.
                  </p>
                )}
                {setting.stopped && (
                  <p className="mt-1.5 text-[11px] text-slate-500">
                    Stopped{setting.stoppedAt ? ` ${agoText(setting.stoppedAt, now)}` : ''}: no restarts and no scheduled
                    runs.
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {error && (
        <p role="alert" className="mt-3 text-xs text-red-400">
          {error}
        </p>
      )}
      <p className="mt-3 text-[11px] text-slate-500">
        A new device takes a master over within a minute; the old one stops supervising it, and a session left running
        there is yours to close. A master starts sessions only when you ask it.
      </p>
    </section>
  );
}

/** /api/settings' `warning` for a shared block: saved here, not yet in the store. */
function SaveWarning({ text }: { text?: string }) {
  if (!text) return null;
  return <p className="mt-2 text-xs text-amber-400">{text}</p>;
}

export default function Settings() {
  // The project whose settings the Project section shows: the board's selected one.
  const { id: projectId, project, choices, select } = useSelectedProject();
  // The project whose values the forms hold: until they are in, the forms are off,
  // so a save never writes one project's values into another.
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  // The project shown now, for a save's answer that lands after a switch.
  const shownProject = useRef(projectId);
  shownProject.current = projectId;
  // The global names: loaded on their own (no project needed); their form is off until then.
  const [namesLoaded, setNamesLoaded] = useState(false);
  // Worktree-removal command (run by a card's Remove).
  const [removeCommand, setRemoveCommand] = useState('');
  const [cmdSaving, setCmdSaving] = useState(false);
  const [cmdSaved, setCmdSaved] = useState(false);

  // GCS archive-on-removal.
  const [gcsEnabled, setGcsEnabled] = useState(false);
  const [gcsBucket, setGcsBucket] = useState('');
  // Non-empty when GCS_BUCKET is set in .env — it wins, so the field goes read-only.
  const [gcsBucketEnv, setGcsBucketEnv] = useState('');
  const [gcsPrefix, setGcsPrefix] = useState('');
  const [gcsSaving, setGcsSaving] = useState(false);
  const [gcsSaved, setGcsSaved] = useState(false);
  const [missingPkgs, setMissingPkgs] = useState<{ name: string; installHint: string }[]>([]);

  // Reminders.
  const [remEnabled, setRemEnabled] = useState(true);
  const [remInterval, setRemInterval] = useState(5);
  const [remCap, setRemCap] = useState(12);
  const [remDebounce, setRemDebounce] = useState(60);
  const [remSaving, setRemSaving] = useState(false);
  const [remSaved, setRemSaved] = useState(false);
  const [remMissing, setRemMissing] = useState<{ name: string; installHint: string }[]>([]);
  const [remInstalling, setRemInstalling] = useState(false);
  const [remInstallMsg, setRemInstallMsg] = useState<string | null>(null);

  // Daily transcript backup (src/lib/boardsettings.ts backupSettings()).
  const [bkEnabled, setBkEnabled] = useState(true);
  const [bkTime, setBkTime] = useState('23:45');
  const [bkSaving, setBkSaving] = useState(false);
  const [bkSaved, setBkSaved] = useState(false);

  // Briefing (the master session's scheduled Slack passes). Defaults mirror
  // src/lib/boardsettings.ts briefingSettings(). On/off and the schedule are the
  // project's; names and half-time senders are global.
  const [brEnabled, setBrEnabled] = useState(false);
  const [brSchedule, setBrSchedule] = useState<string[]>(['00:00', '06:00', '12:00', '18:00']);
  const [brSources, setBrSources] = useState<string[]>(DEFAULT_READ_FROM);
  const [brSlot, setBrSlot] = useState('09:00');
  const [brNames, setBrNames] = useState('Jaswanth');
  const [brHalfTime, setBrHalfTime] = useState('');
  const [brSaving, setBrSaving] = useState(false);
  const [brSaved, setBrSaved] = useState(false);
  const [brError, setBrError] = useState<string | null>(null);
  const [nmSaving, setNmSaving] = useState(false);
  const [nmSaved, setNmSaved] = useState(false);
  const [nmError, setNmError] = useState<string | null>(null);

  /** POST one save to /api/settings, for the shown project. */
  const post = (body: Record<string, unknown>): Promise<Response> =>
    fetch('/api/settings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId, ...body }),
    });

  // A shared block's save (briefing, reminders, gcsArchive) that reached
  // this device's file but not the store: /api/settings answers with `warning`
  // (the daemon pushes it to meta/settings shortly). Shown under that Save button.
  const [saveWarn, setSaveWarn] = useState<Record<string, string>>({});
  const noteWarning = async (section: string, r: Response): Promise<void> => {
    const d = (await r.json().catch(() => null)) as { warning?: unknown } | null;
    setSaveWarn((w) => {
      const next = { ...w };
      if (typeof d?.warning === 'string' && d.warning) next[section] = d.warning;
      else delete next[section];
      return next;
    });
  };

  const splitList = (s: string): string[] =>
    [...new Set(s.split(/[,\n]/).map((x) => x.trim()).filter(Boolean))];

  const addSlot = (): void => {
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(brSlot)) return;
    setBrSchedule((s) => [...new Set([...s, brSlot])].sort());
    setBrSaved(false);
  };

  const saveBriefing = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setBrSaving(true);
    setBrSaved(false);
    setBrError(null);
    try {
      const r = await post({ briefing: { enabled: brEnabled, schedule: brSchedule, sources: brSources } });
      if (!r.ok) throw new Error();
      const d: { briefing?: BriefingSettingsForm; warning?: string } = await r.json();
      // A switch meanwhile: the answer is the other project's, not the one shown.
      if (shownProject.current !== projectId) return;
      if (d.briefing) applyProjectBriefing(d.briefing);
      setSaveWarn((w) => {
        const next = { ...w };
        if (d.warning) next.briefing = d.warning;
        else delete next.briefing;
        return next;
      });
      setBrSaved(true);
      setTimeout(() => setBrSaved(false), 2000);
    } catch {
      setBrError('Save failed — is the board server still running?');
    }
    setBrSaving(false);
  };

  // Global: the names and half-time senders, the same for every project.
  const saveNames = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setNmSaving(true);
    setNmSaved(false);
    setNmError(null);
    try {
      const r = await post({ briefing: { names: splitList(brNames), halfTime: splitList(brHalfTime) } });
      if (!r.ok) throw new Error();
      await noteWarning('names', r);
      setNmSaved(true);
      setTimeout(() => setNmSaved(false), 2000);
    } catch {
      setNmError('Save failed — is the board server still running?');
    }
    setNmSaving(false);
  };

  const saveBackup = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    const m = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(bkTime);
    if (!m) return;
    setBkSaving(true);
    setBkSaved(false);
    try {
      const r = await post({ transcriptBackup: { enabled: bkEnabled, hour: Number(m[1]), minute: Number(m[2]) } });
      if (!r.ok) throw new Error();
      await noteWarning('transcriptBackup', r);
      setBkSaved(true);
      setTimeout(() => setBkSaved(false), 2000);
    } catch {
      // best-effort — surfaced via the lack of the saved tick
    }
    setBkSaving(false);
  };

  /** The project's part of Briefing (on/off, schedule, Read from); names are global and loaded on their own. */
  const applyProjectBriefing = (b: Partial<BriefingSettingsForm>): void => {
    setBrEnabled(b.enabled === true);
    if (Array.isArray(b.schedule)) setBrSchedule(b.schedule);
    setBrSources(parseReadFrom(b.sources) ?? DEFAULT_READ_FROM);
  };

  // Global: Briefing's names and half-time senders (GET with no project).
  useEffect(() => {
    let current = true;
    fetch('/api/settings')
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then((s: { briefing?: Partial<BriefingSettingsForm> }) => {
        if (!current) return;
        if (Array.isArray(s.briefing?.names)) setBrNames(s.briefing.names.join(', '));
        if (Array.isArray(s.briefing?.halfTime)) setBrHalfTime(s.briefing.halfTime.join(', '));
        setNamesLoaded(true);
      })
      .catch(() => current && setNmError('Could not load these settings — reload the page.'));
    return () => {
      current = false;
    };
  }, []);


  const checkReminderPreflight = async (): Promise<void> => {
    try {
      const r = await fetch('/api/reminders-preflight');
      const d: { ok: boolean; missing: { name: string; installHint: string }[] } = await r.json();
      setRemMissing(d.ok ? [] : d.missing);
    } catch {
      setRemMissing([]);
    }
  };

  const installNotifier = async (): Promise<void> => {
    setRemInstalling(true);
    setRemInstallMsg(null);
    try {
      const r = await fetch('/api/reminders-preflight', { method: 'POST' });
      const d: { ok: boolean; output: string } = await r.json();
      setRemInstallMsg(d.ok ? 'Installed ✓' : `Install failed — run "brew install terminal-notifier" manually.`);
      if (d.ok) setRemMissing([]);
    } catch {
      setRemInstallMsg('Install request failed.');
    }
    setRemInstalling(false);
  };

  const checkPreflight = async (): Promise<void> => {
    try {
      const r = await fetch('/api/archive-preflight');
      const d: { ok: boolean; missing: { name: string; installHint: string }[] } = await r.json();
      setMissingPkgs(d.ok ? [] : d.missing);
    } catch {
      setMissingPkgs([]);
    }
  };

  useEffect(() => {
    if (!projectId) return;
    let current = true;
    setLoadedFor(null);
    setLoadError(null);
    fetch(`/api/settings?project=${encodeURIComponent(projectId)}`)
      .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
      .then(
        (s: {
          removeCommand?: string;
          gcsArchive?: { enabled?: boolean; bucket?: string; prefix?: string };
          gcsBucketEnv?: string;
          reminders?: {
            enabled?: boolean;
            stopIntervalMin?: number;
            capCount?: number;
            debounceSec?: number;
          };
          briefing?: Partial<BriefingSettingsForm>;
          transcriptBackup?: { enabled?: boolean; hour?: number; minute?: number };
        }) => {
          if (!current) return; // another project was picked meanwhile
          setSaveWarn({});
          setRemoveCommand(s.removeCommand ?? '');
          setGcsEnabled(s.gcsArchive?.enabled === true);
          setGcsBucket(s.gcsArchive?.bucket ?? '');
          setGcsBucketEnv(s.gcsBucketEnv ?? '');
          setGcsPrefix(s.gcsArchive?.prefix ?? '');
          if (s.gcsArchive?.enabled) void checkPreflight();
          const remOn = s.reminders?.enabled !== false;
          setRemEnabled(remOn);
          if (typeof s.reminders?.stopIntervalMin === 'number') setRemInterval(s.reminders.stopIntervalMin);
          if (typeof s.reminders?.capCount === 'number') setRemCap(s.reminders.capCount);
          if (typeof s.reminders?.debounceSec === 'number') setRemDebounce(s.reminders.debounceSec);
          if (remOn) void checkReminderPreflight();
          if (s.briefing) applyProjectBriefing(s.briefing);
          setBkEnabled(s.transcriptBackup?.enabled !== false);
          const hh = String(s.transcriptBackup?.hour ?? 23).padStart(2, '0');
          const mm = String(s.transcriptBackup?.minute ?? 45).padStart(2, '0');
          setBkTime(`${hh}:${mm}`);
          setLoadedFor(projectId);
        },
      )
      .catch(() => current && setLoadError('Could not load this project\'s settings — reload the page.'));
    return () => {
      current = false;
    };
  }, [projectId]);

  const saveReminders = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setRemSaving(true);
    setRemSaved(false);
    try {
      const r = await post({
        reminders: {
          enabled: remEnabled,
          stopIntervalMin: remInterval,
          capCount: remCap,
          debounceSec: remDebounce,
        },
      });
      if (!r.ok) throw new Error();
      await noteWarning('reminders', r);
      setRemSaved(true);
      setTimeout(() => setRemSaved(false), 2000);
    } catch {
      // best-effort
    }
    setRemSaving(false);
  };

  // Open $CLAUDE_PLUGIN_DATA/.env in the OS default text editor. The file is
  // never read or sent over HTTP — the server just hands the path to `open -t`.
  const editEnv = async (): Promise<void> => {
    try {
      await fetch('/api/open-env', { method: 'POST' });
    } catch {
      // best-effort — nothing to surface; the editor either opened or didn't
    }
  };

  const toggleGcs = (next: boolean): void => {
    setGcsEnabled(next);
    setGcsSaved(false);
    if (next) void checkPreflight();
    else setMissingPkgs([]);
  };

  const saveGcs = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setGcsSaving(true);
    setGcsSaved(false);
    try {
      const r = await post({ gcsArchive: { enabled: gcsEnabled, bucket: gcsBucket, prefix: gcsPrefix } });
      if (!r.ok) throw new Error();
      await noteWarning('gcsArchive', r);
      setGcsSaved(true);
      setTimeout(() => setGcsSaved(false), 2000);
      if (gcsEnabled) void checkPreflight();
    } catch {
      // best-effort — surfaced via the lack of the saved tick
    }
    setGcsSaving(false);
  };

  const saveCommand = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setCmdSaving(true);
    setCmdSaved(false);
    try {
      const r = await post({ removeCommand });
      if (!r.ok) throw new Error();
      setCmdSaved(true);
      setTimeout(() => setCmdSaved(false), 2000);
    } catch {
      // best-effort — surfaced via the lack of the saved tick
    }
    setCmdSaving(false);
  };

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100">
      <AppHeader
        toolbar={
          <>
            <h1 className="text-sm font-semibold text-slate-200">Settings</h1>
            <div className="grow" />
            <button
              type="button"
              onClick={() => void editEnv()}
              title="Open $CLAUDE_PLUGIN_DATA/.env in your default text editor (not read or sent over the network)"
              className="rounded-sm bg-slate-800 px-2 py-1 font-medium text-slate-200 hover:bg-slate-700"
            >
              Edit .env
            </button>
          </>
        }
      />

      <main className="mx-auto max-w-2xl px-5 py-8">
        <div className="mt-10 border-b border-slate-800 pb-2 first:mt-0">
          <h2 className="text-base font-semibold text-slate-100">Global settings</h2>
          <p className="mt-0.5 text-xs text-slate-400">The same for every project, on every device.</p>
        </div>

        <ProjectsSettings />

        <DevicesSection />

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="names-settings">
          <h2 id="names-settings" className="text-sm font-semibold text-slate-200">
            Briefing: you <LayerBadge layer="store" />
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Who you are to every project&apos;s Briefing: the names people write you by, and whose asks get a shorter window.
          </p>
          <form onSubmit={saveNames} className="mt-4">
            <fieldset disabled={!namesLoaded} className="min-w-0 space-y-4 disabled:opacity-60">
            <div>
              <label htmlFor="br-names" className="block text-xs text-slate-400">
                Your names
              </label>
              <input
                id="br-names"
                type="text"
                value={brNames}
                onChange={(e) => {
                  setBrNames(e.target.value);
                  setNmSaved(false);
                }}
                placeholder="Jaswanth"
                className="mt-1 w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Comma-separated. A message that writes one of these anywhere counts as written to you.
              </p>
            </div>

            <div>
              <label htmlFor="br-halftime" className="block text-xs text-slate-400">
                Half-time senders (Slack user ids)
              </label>
              <input
                id="br-halftime"
                type="text"
                value={brHalfTime}
                onChange={(e) => {
                  setBrHalfTime(e.target.value);
                  setNmSaved(false);
                }}
                placeholder="U012ABCDEF, U034GHIJKL"
                className="mt-1 w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Asks from these people get half the usual window (a DM is due in 2h, not 4h). Empty by default.
              </p>
              {splitList(brHalfTime).some((id) => !/^[UW][A-Z0-9]+$/.test(id)) && (
                <p className="mt-1 text-[11px] text-amber-400">
                  Slack user ids look like U012ABCDEF (not names).
                </p>
              )}
            </div>

            {nmError && (
              <p role="alert" className="text-xs text-red-400">
                {nmError}
              </p>
            )}
            <button
              type="submit"
              disabled={nmSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {nmSaving ? 'Saving…' : nmSaved ? 'Saved ✓' : 'Save'}
            </button>
            <SaveWarning text={saveWarn.names} />
            </fieldset>
          </form>
        </section>

        <div className="mt-10 border-b border-slate-800 pb-2 first:mt-0">
          <h2 className="text-base font-semibold text-slate-100">{project ? `Project settings: ${project.name}` : 'Project settings'}</h2>
          <p className="mt-0.5 text-xs text-slate-400">Only this project&apos;s; each project has its own. Each setting is badged by where it lives: profile (shared by every Mac), store (shared) or device (this Mac only).</p>
          {choices.length > 1 && (
            <div className="mt-2 flex items-center gap-2">
              <label htmlFor="settings-project" className="text-xs text-slate-400">
                Project
              </label>
              <select
                id="settings-project"
                value={projectId ?? ''}
                onChange={(e) => select(e.target.value)}
                className="rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
              >
                {choices.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {projectId ? (
          <>
            <MastersSection projectId={projectId} />

            <AgentSettings projectId={projectId} />

            <BrowserSettings key={`browser-${projectId}`} projectId={projectId} />

            <PluginsSettings key={projectId} projectId={projectId} />

            <ProfileSettings projectId={projectId} />

            {loadError && (
              <p role="alert" className="mt-4 text-xs text-red-400">
                {loadError}
              </p>
            )}
            <fieldset disabled={loadedFor !== projectId} className="min-w-0 disabled:opacity-60">

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">
            Worktree removal command <LayerBadge layer="device" />
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Run when you click one of this project&apos;s cards&apos; <span className="text-slate-300">Remove</span> on this
            device. Each device keeps its own (worktrees need not be in the same place on every device), and it never
            leaves this device. Executed with{' '}
            <code className="text-slate-300">zsh -c</code> from the card&apos;s project root. Use{' '}
            <code className="text-slate-300">{'{{path}}'}</code>,{' '}
            <code className="text-slate-300">{'{{identifier}}'}</code>, or{' '}
            <code className="text-slate-300">{'{{title}}'}</code> as placeholders: each becomes a quoted reference to{' '}
            <code className="text-slate-300">$KEEL_WORKTREE</code>,{' '}
            <code className="text-slate-300">$KEEL_IDENTIFIER</code> or{' '}
            <code className="text-slate-300">$KEEL_TITLE</code> (the values are never pasted into the command, so a title cannot run shell).
          </p>

          <form onSubmit={saveCommand} className="mt-4 space-y-3">
            <input
              type="text"
              value={removeCommand}
              onChange={(e) => setRemoveCommand(e.target.value)}
              placeholder="keel worktree remove -D {{path}}  (default)"
              spellCheck={false}
              className="w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden"
            />
            <button
              type="submit"
              disabled={cmdSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {cmdSaving ? 'Saving…' : cmdSaved ? 'Saved ✓' : 'Save command'}
            </button>
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">
            Archive to Google Cloud Storage <LayerBadge layer="store" />
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            When enabled, removing a worktree first compresses its{' '}
            <span className="text-slate-300">transcript</span> and{' '}
            <span className="text-slate-300">workflow</span> folders into two{' '}
            <code className="text-slate-300">.tar.zst</code> archives (zstd <code>--ultra -22</code>)
            and uploads them to GCS. If archiving fails, the removal is{' '}
            <span className="text-slate-300">aborted</span> so nothing is deleted un-archived.
            Credentials are read from <code className="text-slate-300">$CLAUDE_PLUGIN_DATA/.env</code>{' '}
            (<code>GCS_CREDENTIALS</code>, or <code>GCS_CLIENT_EMAIL</code> +{' '}
            <code>GCS_PRIVATE_KEY</code>; optional <code>GCS_PROJECT_ID</code> /{' '}
            <code>GCS_BUCKET</code>) — never stored here.
          </p>

          {gcsEnabled && missingPkgs.length > 0 && (
            <div className="mt-4 rounded-sm border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-200">
              <div className="font-medium">Missing required package{missingPkgs.length > 1 ? 's' : ''}</div>
              <p className="mt-1 text-xs text-amber-300/90">
                Archiving needs these installed. Run:
              </p>
              <ul className="mt-1 space-y-1 font-mono text-[11px] text-amber-200">
                {missingPkgs.map((p) => (
                  <li key={p.name}>$ {p.installHint}</li>
                ))}
              </ul>
            </div>
          )}

          <form onSubmit={saveGcs} className="mt-4 space-y-3">
            <label className="flex items-center gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={gcsEnabled}
                onChange={(e) => toggleGcs(e.target.checked)}
                className="h-4 w-4 rounded-sm border-slate-600 bg-slate-800"
              />
              Enable GCS archive on worktree removal
            </label>
            <div>
              <label className="block text-xs text-slate-400">Bucket</label>
              {gcsBucketEnv ? (
                <>
                  <input
                    type="text"
                    value={gcsBucketEnv}
                    readOnly
                    disabled
                    spellCheck={false}
                    className="mt-1 w-full cursor-not-allowed rounded-sm border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-sm text-slate-400"
                  />
                  <p className="mt-1 text-[11px] text-slate-500">
                    Set via <code>GCS_BUCKET</code> in <code>.env</code> — it overrides this field.
                    Unset it there to edit the bucket here.
                  </p>
                </>
              ) : (
                <input
                  type="text"
                  value={gcsBucket}
                  onChange={(e) => setGcsBucket(e.target.value)}
                  placeholder="my-ks-flow-archives"
                  spellCheck={false}
                  className="mt-1 w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden"
                />
              )}
            </div>
            <div>
              <label className="block text-xs text-slate-400">Object prefix (optional)</label>
              <input
                type="text"
                value={gcsPrefix}
                onChange={(e) => setGcsPrefix(e.target.value)}
                placeholder="keel-board"
                spellCheck={false}
                className="mt-1 w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden"
              />
              <p className="mt-1 text-[11px] text-slate-500">
                Objects land at{' '}
                <code>
                  gs://&lt;bucket&gt;/{gcsPrefix ? `${gcsPrefix}/` : ''}&lt;identifier&gt;/{'{transcript,workflow}'}.tar.zst
                </code>
              </p>
            </div>
            <button
              type="submit"
              disabled={gcsSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {gcsSaving ? 'Saving…' : gcsSaved ? 'Saved ✓' : 'Save archive settings'}
            </button>
            <SaveWarning text={saveWarn.gcsArchive} />
          </form>

          <form onSubmit={saveBackup} className="mt-5 space-y-3 border-t border-slate-800 pt-4">
            <label className="flex items-center gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={bkEnabled}
                onChange={(e) => {
                  setBkEnabled(e.target.checked);
                  setBkSaved(false);
                }}
                className="h-4 w-4 rounded-sm border-slate-600 bg-slate-800"
              />
              Daily transcript backup
            </label>
            <p className="pl-6 text-[11px] text-slate-500">
              Each device uploads this project&apos;s sessions, workflow and time logs once a day (and catches up
              after sleeping through it). Needs the archive above on.
            </p>
            <div className="pl-6">
              <label htmlFor="bk-time" className="block text-xs text-slate-400">
                Time (local)
              </label>
              <input
                id="bk-time"
                type="time"
                value={bkTime}
                onChange={(e) => {
                  setBkTime(e.target.value);
                  setBkSaved(false);
                }}
                className="mt-1 rounded-sm border border-slate-700 bg-slate-800 px-3 py-1.5 font-mono text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
              />
            </div>
            <button
              type="submit"
              disabled={bkSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {bkSaving ? 'Saving…' : bkSaved ? 'Saved ✓' : 'Save backup settings'}
            </button>
            <SaveWarning text={saveWarn.transcriptBackup} />
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">
            Reminders <LayerBadge layer="store" />
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            When a session stops (idle awaiting you), notify immediately then repeat every N minutes
            until it resumes, ends, or hits the cap. Pause a session's nudge from its card; set
            per-card reminders with the <span className="text-slate-300">⏰</span> control. On by
            default. <span className="text-slate-300">Enable reminders</span> is the master switch —
            turning it off silences <em>everything</em> of this project: stop-nudges and per-card reminders.
          </p>

          <div className="mt-3 rounded-sm border border-slate-800 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
            Notifications auto-dismiss after a few seconds by default. To make them stay until you
            dismiss them, set the notifier to <span className="text-slate-300">Alerts</span>:
            System Settings → Notifications → <span className="text-slate-300">terminal-notifier</span> →
            Alert style: Alerts.
            <button
              type="button"
              onClick={() => void fetch('/api/open-notification-settings', { method: 'POST' })}
              className="ml-2 rounded-sm bg-slate-700 px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-slate-600"
            >
              Open Notification Settings
            </button>
          </div>

          {remEnabled && remMissing.length > 0 && (
            <div className="mt-4 rounded-sm border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-200">
              <div className="font-medium">terminal-notifier is required for notifications</div>
              <p className="mt-1 text-xs text-amber-300/90">
                Without it, reminders (and waiting/permission alerts) are silent. Install it now:
              </p>
              <button
                type="button"
                onClick={installNotifier}
                disabled={remInstalling}
                className="mt-2 rounded-sm bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
              >
                {remInstalling ? 'Installing…' : 'Install terminal-notifier'}
              </button>
              <span className="ml-2 font-mono text-[11px] text-amber-300/80">brew install terminal-notifier</span>
              {remInstallMsg && <p className="mt-1 text-xs text-amber-200">{remInstallMsg}</p>}
            </div>
          )}

          <form onSubmit={saveReminders} className="mt-4 space-y-3">
            <label className="flex items-center gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={remEnabled}
                onChange={(e) => {
                  setRemEnabled(e.target.checked);
                  if (e.target.checked) void checkReminderPreflight();
                  else setRemMissing([]);
                }}
                className="h-4 w-4 rounded-sm border-slate-600 bg-slate-800"
              />
              Enable reminders
            </label>
            <div className="flex gap-4">
              <div>
                <label className="block text-xs text-slate-400">Idle debounce (sec)</label>
                <input
                  type="number"
                  min={0}
                  value={remDebounce}
                  onChange={(e) => setRemDebounce(Math.max(0, Number(e.target.value) || 0))}
                  className="mt-1 w-28 rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
                />
                <p className="mt-1 text-[11px] text-slate-500">
                  Quiet (incl. teammates) before the first notice.
                </p>
              </div>
              <div>
                <label className="block text-xs text-slate-400">Stop-nudge interval (min)</label>
                <input
                  type="number"
                  min={1}
                  value={remInterval}
                  onChange={(e) => setRemInterval(Math.max(1, Number(e.target.value) || 1))}
                  className="mt-1 w-28 rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400">Max nudges (cap)</label>
                <input
                  type="number"
                  min={1}
                  value={remCap}
                  onChange={(e) => setRemCap(Math.max(1, Number(e.target.value) || 1))}
                  className="mt-1 w-28 rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={remSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {remSaving ? 'Saving…' : remSaved ? 'Saved ✓' : 'Save reminder settings'}
            </button>
            <SaveWarning text={saveWarn.reminders} />
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="briefing-settings">
          <h2 id="briefing-settings" className="text-sm font-semibold text-slate-200">
            Briefing <LayerBadge layer="store" />
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            Each project&apos;s master Claude session (see Masters) reads the sources checked under Read from (Slack:
            DMs, @mentions, your name, your own promises; Grain: the action items of your calls) and puts what needs
            you on the{' '}
            <Link href="/desk" className="text-indigo-400 hover:text-indigo-300">
              Desk
            </Link>{' '}
            page with a due time. Briefing runs for this project when it is on here and a source it can read is
            checked. Your names and half-time senders are global (above). Only you archive items there.
          </p>

          <form onSubmit={saveBriefing} className="mt-4 space-y-4">
            <div>
              <label className="flex items-center gap-2 text-sm text-slate-200">
                <input
                  type="checkbox"
                  checked={brEnabled}
                  onChange={(e) => {
                    setBrEnabled(e.target.checked);
                    setBrSaved(false);
                  }}
                  className="h-4 w-4 rounded-sm border-slate-600 bg-slate-800"
                />
                Enable scheduled briefings
              </label>
              <p className="mt-1 pl-6 text-[11px] text-slate-500">
                When on, the daemon asks this project&apos;s master for a pass at each time below (when a source it
                can read is checked). The master is started and stopped under Master. Off: nothing is
                scheduled, and “Brief me now” is not offered on the Desk (masters still run, for the work you ask of them).
              </p>
            </div>

            <fieldset className="border-t border-slate-800 pt-3">
              <legend className="text-xs text-slate-400">Read from</legend>
              <div className="mt-2 flex flex-wrap gap-x-6 gap-y-2">
                {BRIEFING_SOURCES.map((src) => {
                  // The slack and grain commands refuse a source the project's profile does not name.
                  const named = !!project?.sources?.includes(src);
                  const label = src === 'slack' ? 'Slack' : 'Grain';
                  return (
                    <label
                      key={src}
                      className={`flex items-center gap-2 text-sm ${named ? 'text-slate-200' : 'text-slate-500'}`}
                      title={named ? undefined : `This project's profile does not name ${label} as a source, so Briefing can't read it here.`}
                    >
                      <input
                        type="checkbox"
                        checked={named && brSources.includes(src)}
                        disabled={!named}
                        onChange={(e) => {
                          setBrSources((cur) => BRIEFING_SOURCES.filter((x) => (x === src ? e.target.checked : cur.includes(x))));
                          setBrSaved(false);
                        }}
                        className="h-4 w-4 rounded-sm border-slate-600 bg-slate-800"
                      />
                      {label}
                      {!named && <span className="text-[11px] text-slate-500">(not in the project&apos;s profile)</span>}
                    </label>
                  );
                })}
              </div>
              <p className="mt-1 text-[11px] text-slate-500">
                Slack: DMs, @mentions, your name, your own promises. Grain: action items of the calls you were on that
                are yours, one card per call. A source the project&apos;s profile doesn&apos;t name is greyed out: Briefing
                can&apos;t read it here.
              </p>
            </fieldset>

            <fieldset className="border-t border-slate-800 pt-3">
              <legend className="text-xs text-slate-400">Schedule (local time)</legend>
              <div className="mt-2 flex flex-wrap items-center gap-2">
                {brSchedule.length === 0 && (
                  <span className="text-[11px] text-amber-400">No times: nothing will be scheduled.</span>
                )}
                {brSchedule.map((slot) => (
                  <span
                    key={slot}
                    className="inline-flex items-center gap-1 rounded-full border border-slate-700 bg-slate-800 py-0.5 pl-2.5 pr-1 font-mono text-xs text-slate-200"
                  >
                    {slot}
                    <button
                      type="button"
                      aria-label={`Remove ${slot}`}
                      onClick={() => {
                        setBrSchedule((s) => s.filter((x) => x !== slot));
                        setBrSaved(false);
                      }}
                      className="rounded-full px-1.5 text-slate-400 hover:bg-slate-700 hover:text-slate-100"
                    >
                      ×
                    </button>
                  </span>
                ))}
              </div>
              <div className="mt-2 flex items-center gap-2">
                <label htmlFor="br-slot" className="sr-only">
                  Add a time
                </label>
                <input
                  id="br-slot"
                  type="time"
                  value={brSlot}
                  onChange={(e) => setBrSlot(e.target.value)}
                  className="rounded-sm border border-slate-700 bg-slate-800 px-3 py-1.5 font-mono text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden"
                />
                <button
                  type="button"
                  onClick={addSlot}
                  disabled={brSchedule.includes(brSlot)}
                  className="rounded-sm bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  Add time
                </button>
              </div>
            </fieldset>

            {brError && (
              <p role="alert" className="text-xs text-red-400">
                {brError}
              </p>
            )}
            <button
              type="submit"
              disabled={brSaving}
              className="rounded-sm bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {brSaving ? 'Saving…' : brSaved ? 'Saved ✓' : 'Save briefing settings'}
            </button>
            <SaveWarning text={saveWarn.briefing} />
          </form>
        </section>
            </fieldset>
          </>
        ) : (
          <p className="mt-4 text-xs text-slate-500">No project on this board yet: add one under Projects.</p>
        )}
      </main>
    </div>
  );
}
