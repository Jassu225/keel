'use client';
// Settings — re-point the tracked project from the board. Enter an absolute
// repo path; the server validates it's a git repo, derives the git-common-dir
// + projectId, rewrites project.conf, and restarts the daemon.
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { AppHeader } from '@/components/AppHeader';
import {
  DeviceChip,
  MASTER_STALE_WARN_MS,
  agoText,
  deviceLabel,
  isDeviceStale,
} from '@/components/DeviceChip';
import { useShared } from '@/lib/boardData';
import { LABEL_MAX, isValidLabel, labelFormatError, normalizeLabel } from '@/lib/device-label';
import {
  MASTER_UNREACHABLE_HINT,
  PROJECT_ID,
  doorLineKind,
  masterUnreachable,
  newestVersions,
  storeLines,
  storePlaceText,
  takingOverSentence,
  type DoorView,
  type PeerStateView,
} from '@/lib/peerMerge';
import type { DeviceDoc, StoreKind } from '@/lib/types';
import { compareSemver } from '@/lib/versioning';

interface Conf {
  projectPath: string;
  commonDir: string;
  projectId: string;
}
interface SetResult extends Conf {
  ok: true;
  worktrees: number;
  daemon: string;
}

/** board-settings.json `briefing` (docs/briefing.md). */
interface BriefingSettingsForm {
  enabled: boolean;
  schedule: string[];
  names: string[];
  halfTime: string[];
}

type DevicesChange =
  | { action: 'rename'; deviceId: string; name: string | null }
  | { action: 'label'; deviceId: string; label: string | null }
  | { action: 'forget'; deviceId: string; forgotten: boolean }
  | { action: 'master'; deviceId: string };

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

/**
 * Settings → Devices: this device and every Mac linked with it
 * (docs/ks-flow-links-spec.md section 8). Each Mac keeps its own store; linked
 * Macs follow each other's doors over Tailscale. Linking is typed by a person
 * in a terminal (ks-flow link), never from here. Names, labels and the master
 * are a draft until saved: this device's name and label go to its own record,
 * another device's are sent to it (it must be awake), the master is saved in
 * the shared settings. Forget unlinks a device and keeps its last copy.
 */
/** A device's ks-flow version (amber when behind the newest among the devices), and "dev build". */
function DeviceVersion({ device: d, newest }: { device: DeviceDoc; newest: string | null }) {
  const behind = !!newest && compareSemver(newest, d.daemonVersion) > 0;
  return (
    <>
      <span
        className={`font-mono text-[11px] ${behind ? 'text-amber-300' : 'text-slate-400'}`}
        title={
          behind
            ? `ks-flow ${d.daemonVersion || 'unknown'} is older than ${newest} on another Mac: it updates itself`
            : `ks-flow ${d.daemonVersion || 'unknown'}${typeof d.schemaVersion === 'number' ? ` (data format ${d.schemaVersion})` : ''}`
        }
      >
        v{d.daemonVersion || '?'}
        {behind && ` → ${newest}`}
      </span>
      {d.devBuild && (
        <span
          className="rounded border border-slate-700 px-1 text-[10px] text-slate-400"
          title={`dev build${d.devReason ? `: ${d.devReason}` : ''} — it never updates itself`}
        >
          dev build
        </span>
      )}
    </>
  );
}

/** A linked device's state, in a few words, with its colour and an explanation. */
function linkBadge(l: PeerStateView | undefined, now: number): { text: string; cls: string; title: string } | null {
  if (!l) return null;
  if (l.forgotten) return { text: 'forgotten', cls: 'text-slate-500', title: 'Forgotten on this Mac. To use it again, link it again.' };
  if (!l.linked) return { text: 'not linked', cls: 'text-slate-500', title: 'Only its last copy is left on this Mac.' };
  if (l.unlinked) {
    return {
      text: 'unlinked there',
      cls: 'text-amber-300',
      title: 'That Mac does not know this one any more. Link the two Macs again.',
    };
  }
  if (l.needsUpdate === 'them') {
    return { text: 'needs update', cls: 'text-amber-300', title: 'It runs an older ks-flow. It updates itself, or run ks-flow update there.' };
  }
  if (l.needsUpdate === 'us') {
    return { text: 'this Mac needs update', cls: 'text-amber-300', title: 'That Mac runs a newer ks-flow. Run ks-flow update on this Mac.' };
  }
  if (l.online) return { text: 'online', cls: 'text-emerald-400', title: `Seen ${agoText(l.seenAt, now)}.` };
  return {
    text: l.seenAt ? `away since ${agoText(l.seenAt, now)}` : 'not reached yet',
    cls: 'text-amber-400/80',
    title: `${l.error ? `${l.error}. ` : ''}It shows its last copy until it is back.`,
  };
}

/** This device's door: where linked Macs reach it, or why they cannot. Amber only when a Mac is linked and the door has a problem. */
function DoorLine({ door, linked }: { door: DoorView | null; linked: boolean }) {
  switch (doorLineKind(door, linked)) {
    case 'restart':
      return (
        <p className="text-xs text-amber-300">
          Restart ks-flow (<code>ks-flow restart</code>): the ks-flow running on this Mac is older than this board.
        </p>
      );
    case 'daemon':
      return (
        <p className="text-xs text-amber-300">
          This Mac&apos;s door is not open yet. The ks-flow daemon opens it: is the daemon running? (
          <code>ks-flow status</code>)
        </p>
      );
    case 'no-link':
      return (
        <p className="text-xs text-slate-400">
          No Mac is linked. To link one: run <code className="font-mono text-slate-200">ks-flow link --offer</code> here,
          then <code className="font-mono text-slate-200">ks-flow link &lt;code&gt;</code> on the other Mac.
        </p>
      );
    case 'reachable':
      return (
        <p className="text-xs text-slate-300">
          Other Macs reach this one at <code className="font-mono text-slate-200">{door!.address}</code>.
        </p>
      );
    case 'unpublished':
      return (
        <p className="text-xs text-amber-300">
          This Mac&apos;s address is <code className="font-mono">{door!.address}</code>, but other Macs cannot reach it
          yet
          {door!.error ? `: ${door!.error}` : '.'}
        </p>
      );
    default:
      return (
        <p className="text-xs text-amber-300">
          Other Macs cannot reach this one yet: {door!.error ?? 'Tailscale is not set up on this Mac.'}
        </p>
      );
  }
}

/**
 * Settings → Store: the one store chosen for every linked Mac and every
 * project (docs/ks-flow-links-spec.md section 23). The choice is shared like
 * the master device (the newer save wins). A Mac never moves by itself: a
 * person runs `ks-flow store-switch --go` on it. One line per Mac below the
 * control says where it is and, when it is not on the choice, what to run.
 */
function StoreSection() {
  const { board } = useShared();
  const { devices, settings, self } = board;
  const choice = settings?.store ?? null;
  const own = devices.find((d) => d.deviceId === self)?.store ?? null;
  const [kind, setKind] = useState<StoreKind | null>(null);
  const [project, setProject] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const shownKind: StoreKind = kind ?? choice?.kind ?? own?.kind ?? 'pocketbase';
  const shownProject = project ?? choice?.project ?? (own?.kind === 'firestore' ? own.project ?? '' : '');
  const projectOk = shownKind === 'pocketbase' || PROJECT_ID.test(shownProject.trim());
  const changed = shownKind !== (choice?.kind ?? own?.kind ?? 'pocketbase') || (shownKind === 'firestore' && shownProject.trim() !== (choice?.project ?? own?.project ?? ''));
  const rows = [...devices]
    .filter((d) => d.forgotten !== true)
    .sort((a, b) => Number(b.deviceId === self) - Number(a.deviceId === self) || deviceLabel(a, a.deviceId).localeCompare(deviceLabel(b, b.deviceId)));

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!projectOk) return;
    const target = storePlaceText({ kind: shownKind, project: shownProject.trim() });
    if (!window.confirm(`Every Mac will be asked to move to ${target}. Each Mac moves when you run one command on it: ks-flow store-switch --go`)) {
      return;
    }
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const res = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ store: shownKind === 'firestore' ? { kind: 'firestore', project: shownProject.trim() } : { kind: 'pocketbase' } }),
      });
      const j = (await res.json().catch(() => ({}))) as { error?: string };
      if (!res.ok) throw new Error(j.error || `save failed (${res.status})`);
      setKind(null);
      setProject(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError((err as Error).message);
    }
    setSaving(false);
  };

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="store-settings">
      <h2 id="store-settings" className="text-sm font-semibold text-slate-200">
        Store
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        Where ks-flow keeps its data. This is one choice for every linked Mac and every project. PocketBase keeps the
        data on each Mac. Firestore keeps it in Google Cloud: each Mac needs the Firestore key in its own ks-flow .env
        (FIRESTORE_CREDENTIALS), so only the project id is asked here. Saving the choice moves no Mac: each Mac moves
        when you run <code>ks-flow store-switch --go</code> in a terminal on it. That copies its own data into the new
        store; the notes, reminders and Briefing move with the master device. The old store is kept as it is.
      </p>
      {!settings ? (
        <p className="mt-4 text-xs text-slate-500">Loading…</p>
      ) : (
        <form onSubmit={save} className="mt-4 space-y-3">
          {!choice && <p className="text-xs text-slate-500">No store is chosen yet: each Mac runs on what its .env names.</p>}
          <div className="flex flex-wrap items-center gap-4 text-sm text-slate-200">
            {(['pocketbase', 'firestore'] as const).map((k) => (
              <label key={k} className="flex items-center gap-2">
                <input type="radio" name="store-kind" checked={shownKind === k} onChange={() => setKind(k)} />
                {k === 'pocketbase' ? 'PocketBase (on each Mac)' : 'Firestore (Google Cloud)'}
              </label>
            ))}
          </div>
          {shownKind === 'firestore' && (
            <label className="block text-xs text-slate-400">
              Firestore project id
              <input
                type="text"
                value={shownProject}
                onChange={(e) => setProject(e.target.value)}
                placeholder="my-project-id"
                className="mt-1 block w-64 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-sm text-slate-100"
              />
              {!projectOk && shownProject.trim() !== '' && (
                <span className="mt-1 block text-amber-300">
                  A project id is 6 to 30 lower-case letters, digits and hyphens, and starts with a letter.
                </span>
              )}
            </label>
          )}
          <ul className="space-y-1 text-xs">
            {rows.map((d) => {
              const here = d.deviceId === self;
              const lines = storeLines({ state: d.store, choice, here: here ? settings.storeHere : null, left: here ? settings.storeLeft : null, recopy: here ? settings.storeRecopy : null, moving: here ? settings.storeMoving : null });
              return (
                <li key={d.deviceId} className="flex items-start gap-2 text-slate-300">
                  <DeviceChip deviceId={d.deviceId} always />
                  <span className="shrink-0">{deviceLabel(d, d.deviceId)}{here ? ' (this Mac)' : ''}:</span>
                  <span className="flex flex-col">
                    {lines.map((l, i) => (
                      <span key={i} className={l.warn ? 'text-amber-300' : 'text-slate-400'}>
                        {l.text}
                      </span>
                    ))}
                  </span>
                </li>
              );
            })}
          </ul>
          <button
            type="submit"
            disabled={saving || !changed || !projectOk}
            className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : saved ? 'Saved ✓' : 'Use this store'}
          </button>
          {error && <p className="text-xs text-red-400">{error}</p>}
        </form>
      )}
    </section>
  );
}

function DevicesSection() {
  const { board, peers, now } = useShared();
  const { devices, settings, self } = board;
  const [names, setNames] = useState<Record<string, string>>({});
  const [labels, setLabels] = useState<Record<string, string>>({});
  const [master, setMaster] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const links = new Map(peers.states.map((l) => [l.deviceId, l]));
  const newest = newestVersions(devices).version;
  const currentMaster = settings?.masterDeviceId ?? null;
  const shownMaster = master ?? currentMaster;
  const masterDoc = devices.find((d) => d.deviceId === currentMaster) ?? null;
  const masterStale = !!currentMaster && currentMaster !== self && !!masterDoc && isDeviceStale(masterDoc, now, MASTER_STALE_WARN_MS);
  // The named master is neither this Mac nor linked with it: reminders do not fire and notes are refused.
  const masterLost = masterUnreachable(currentMaster, self, peers.states);

  // This device first, then by name; forgotten devices last.
  const rows = [...devices].sort(
    (a, b) =>
      Number(a.forgotten === true) - Number(b.forgotten === true) ||
      Number(b.deviceId === self) - Number(a.deviceId === self) ||
      deviceLabel(a, a.deviceId).localeCompare(deviceLabel(b, b.deviceId)),
  );

  /** Another device's name and label are sent to it: only while it is linked and awake. */
  const editable = (d: DeviceDoc): boolean => {
    if (d.deviceId === self) return true;
    const l = links.get(d.deviceId);
    return !!l && l.linked && !l.forgotten && !l.unlinked && l.online;
  };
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
    if (master && master !== currentMaster) out.push({ action: 'master', deviceId: master });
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
      // The live feeds bring the new values; drop the drafts.
      setNames({});
      setLabels({});
      setMaster(null);
      setSaved(true);
      setTimeout(() => setSaved(false), 2000);
    } catch (err) {
      setError((err as Error).message || 'Save failed — is the board server still running?');
    }
    setSaving(false);
  };

  const forget = async (d: DeviceDoc): Promise<void> => {
    const label = deviceLabel(d, d.deviceId);
    if (
      !window.confirm(
        `Forget ${label}? This Mac stops following it and unlinks it. Its cards stay here as removed cards ` +
          `(Done, behind "show removed"). To use it again, link the two Macs again.`,
      )
    ) {
      return;
    }
    setBusyId(d.deviceId);
    setError(null);
    try {
      await postDevices([{ action: 'forget', deviceId: d.deviceId, forgotten: true }]);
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
        This Mac and the Macs linked with it. Each Mac keeps its own cards; linked Macs show each other&apos;s cards
        over Tailscale. A Mac that sleeps shows its last copy, marked away. Each card belongs to the Mac its worktree
        is on: only that Mac backs it up, refreshes or removes it. A device&apos;s label (A, B, …) and your name for it
        show on its chips; the label also names its Claude sessions (B:KAR-123). The master session runs on one
        device. Notes, reminders and the Briefing live there too: on the other Macs, a change waits while the master
        Mac sleeps.
      </p>

      <div className="mt-4 space-y-2 rounded border border-slate-800 bg-slate-950/40 p-3">
        <DoorLine door={peers.door} linked={peers.states.some((s) => s.linked)} />
        <div className="text-xs text-slate-400">
          <div className="font-medium text-slate-300">Link another Mac</div>
          <ol className="mt-1 list-decimal space-y-1 pl-5">
            <li>
              On one Mac, run <code className="font-mono text-slate-200">ks-flow link --offer</code>. It prints a code
              that works for 10 minutes, once.
            </li>
            <li>
              On the other Mac, run <code className="font-mono text-slate-200">ks-flow link &lt;code&gt;</code>.
            </li>
          </ol>
          <p className="mt-1 text-[11px] text-slate-500">
            Both Macs need Tailscale, signed in to the same account. Link each pair of Macs once.
          </p>
        </div>
      </div>

      {!settings ? (
        <p className="mt-4 text-xs text-slate-500">Loading…</p>
      ) : (
        <>
          {masterLost && (
            <div
              role="alert"
              className="mt-4 rounded border border-amber-900 bg-amber-950/50 px-3 py-2 text-xs text-amber-200"
            >
              The master device ({currentMaster!.slice(0, 8)}) is not linked with this Mac, so reminders do not fire
              and notes and Briefing changes are refused. {MASTER_UNREACHABLE_HINT}
            </div>
          )}
          {settings.takeover && settings.takeover.master === self && settings.takeover.state === 'taking' && (
            <div role="status" className="mt-4 rounded border border-amber-900 bg-amber-950/50 px-3 py-2 text-xs text-amber-200">
              {takingOverSentence(settings.takeover.fromName || settings.takeover.from || 'the old master device')}
              {settings.takeover.error ? ` It waits: ${settings.takeover.error}.` : ''}
            </div>
          )}
          {settings.takeover && settings.takeover.master === self && settings.takeover.state === 'none' && settings.takeover.note && (
            <div role="status" className="mt-4 rounded border border-slate-800 bg-slate-950/40 px-3 py-2 text-xs text-slate-300">
              {settings.takeover.note}
            </div>
          )}
          {masterStale && (
            <div
              role="alert"
              className="mt-4 rounded border border-amber-900 bg-amber-950/50 px-3 py-2 text-xs text-amber-200"
            >
              The master device {deviceLabel(masterDoc, masterDoc!.deviceId)} was last seen{' '}
              {agoText(masterDoc?.lastSeenAt, now)}: no Briefing runs until it is back. You can pick a new master device
              below and save (both Macs should be awake for that).
            </div>
          )}
          <form onSubmit={save} className="mt-4 space-y-3">
            {rows.length === 0 && <p className="text-xs text-slate-500">No device has checked in yet.</p>}
            <ul className="space-y-2">
              {rows.map((d) => {
                const isSelf = d.deviceId === self;
                const link = links.get(d.deviceId);
                const forgotten = d.forgotten === true || link?.forgotten === true;
                const badge = isSelf ? null : linkBadge(link, now);
                const canEdit = !forgotten && editable(d);
                const canForget = !isSelf && !forgotten && !!link?.linked && d.deviceId !== currentMaster;
                const canMaster = !forgotten && (isSelf || !!link?.linked);
                const worktrees = d.worktreePaths?.length ?? 0;
                const awayTip = `${deviceLabel(d, d.deviceId)} is away: its name and label can be changed when it is back.`;
                return (
                  <li
                    key={d.deviceId}
                    className={`rounded border border-slate-800 bg-slate-950/40 p-3 ${forgotten ? 'opacity-60' : ''}`}
                  >
                    <div className="flex flex-wrap items-center gap-2">
                      <DeviceChip deviceId={d.deviceId} always />
                      <code className="font-mono text-[11px] text-slate-500" title={d.deviceId}>
                        {d.deviceId.slice(0, 8)}
                      </code>
                      {isSelf && <span className="text-[11px] font-medium text-emerald-400">this device</span>}
                      {badge && (
                        <span className={`text-[11px] ${badge.cls}`} title={badge.title}>
                          {badge.text}
                        </span>
                      )}
                      {!!link?.queued && (
                        <span
                          className="text-[11px] text-amber-300"
                          title="Changes made on this Mac for that device. They are sent when it is back."
                        >
                          {link.queued} change{link.queued === 1 ? '' : 's'} waiting
                        </span>
                      )}
                      <DeviceVersion device={d} newest={newest} />
                      <div className="grow" />
                      <label
                        className={`flex items-center gap-1.5 text-xs ${canMaster ? 'text-slate-300' : 'text-slate-600'}`}
                        title={
                          !canMaster
                            ? 'Only this Mac or a linked Mac can run the master'
                            : isDeviceStale(d, now)
                              ? `${deviceLabel(d, d.deviceId)} is asleep or offline: the master starts when it is back`
                              : 'Run the master session on this device'
                        }
                      >
                        <input
                          type="radio"
                          name="master-device"
                          checked={shownMaster === d.deviceId}
                          disabled={!canMaster}
                          onChange={() => {
                            setMaster(d.deviceId);
                            setSaved(false);
                          }}
                          className="accent-indigo-500"
                        />
                        Master
                      </label>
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
                        disabled={!canEdit}
                        onChange={(e) => {
                          const v = e.target.value.toUpperCase().replace(/\s/g, '');
                          setLabels((l) => ({ ...l, [d.deviceId]: v }));
                          setSaved(false);
                        }}
                        placeholder="auto"
                        spellCheck={false}
                        autoCapitalize="characters"
                        aria-invalid={!!labelErrors[d.deviceId]}
                        title={
                          canEdit || forgotten
                            ? 'Label: 1–3 letters or digits, a letter first, unique among the devices (empty: one is assigned)'
                            : awayTip
                        }
                        className={`w-16 rounded border bg-slate-800 px-2 py-1 text-center font-mono text-sm font-semibold text-slate-100 placeholder-slate-500 focus:outline-none disabled:opacity-50 ${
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
                        disabled={!canEdit}
                        onChange={(e) => {
                          const v = e.target.value;
                          setNames((n) => ({ ...n, [d.deviceId]: v }));
                          setSaved(false);
                        }}
                        placeholder={d.defaultName || 'name'}
                        spellCheck={false}
                        title={canEdit || forgotten ? undefined : awayTip}
                        className="min-w-0 flex-1 rounded border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none disabled:opacity-50"
                      />
                      {canForget && (
                        <button
                          type="button"
                          onClick={() => void forget(d)}
                          disabled={busyId === d.deviceId}
                          title="Unlink this Mac and keep its last copy: its cards become removed cards"
                          className="rounded bg-slate-800 px-2 py-1 text-xs text-slate-300 hover:bg-red-950 hover:text-red-300 disabled:opacity-50"
                        >
                          Forget
                        </button>
                      )}
                    </div>
                    {labelErrors[d.deviceId] && (
                      <p role="alert" className="mt-1 text-[11px] text-red-400">
                        {labelErrors[d.deviceId]}
                      </p>
                    )}
                    <p className="mt-1.5 text-[11px] text-slate-500">
                      <span className={isDeviceStale(d, now) && !forgotten ? 'text-amber-400/80' : ''}>
                        last seen {agoText(d.lastSeenAt, now)}
                      </span>
                      {d.lastSeenAt && ` (${new Date(d.lastSeenAt).toLocaleString()})`}
                      {d.platform && ` · ${d.platform}`}
                      {` · ${worktrees} worktree${worktrees === 1 ? '' : 's'}`}
                      {!isSelf && link?.address && (
                        <>
                          {' · '}
                          <span className="font-mono">{link.address}</span>
                        </>
                      )}
                    </p>
                    {forgotten && (
                      <p className="mt-1 text-[11px] text-slate-500">
                        Forgotten. To use it again, link it again with <code>ks-flow link</code>.
                      </p>
                    )}
                  </li>
                );
              })}
            </ul>
            {currentMaster && !masterDoc && (
              <p className="text-[11px] text-amber-400">
                The master device ({currentMaster.slice(0, 8)}) is not linked with this Mac: pick a master above, or
                link that Mac.
              </p>
            )}
            {error && (
              <p role="alert" className="text-xs text-red-400">
                {error}
              </p>
            )}
            <button
              type="submit"
              disabled={saving || !dirty || !labelsOk}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? 'Saving…' : saved ? 'Saved ✓' : 'Save devices'}
            </button>
            <p className="text-[11px] text-slate-500">
              An empty name goes back to the device&apos;s own name; an empty label gets a free one from its device
              within a minute. Another Mac&apos;s name and label are sent to it, so it must be awake. A new master
              device takes over within a minute; the old one stops supervising the master.
            </p>
          </form>
        </>
      )}
    </section>
  );
}

/** /api/settings' `warning` for a shared block, when it sends one (a save it could not finish). */
function SaveWarning({ text }: { text?: string }) {
  if (!text) return null;
  return <p className="mt-2 text-xs text-amber-400">{text}</p>;
}

export default function Settings() {
  const [path, setPath] = useState('');
  const [current, setCurrent] = useState<Conf | null>(null);
  const [saving, setSaving] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<SetResult | null>(null);
  const router = useRouter();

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

  // Notes page.
  const [notesEnabled, setNotesEnabled] = useState(false);
  const [notesSlack, setNotesSlack] = useState(false);
  const [notesLinear, setNotesLinear] = useState(false);
  const [slackTokenPresent, setSlackTokenPresent] = useState(false);
  const [linearKeyPresent, setLinearKeyPresent] = useState(false);
  const [notesSaving, setNotesSaving] = useState(false);
  const [notesSaved, setNotesSaved] = useState(false);

  // Briefing (the master session's scheduled Slack passes). Defaults mirror
  // src/lib/boardsettings.ts briefingSettings().
  const [brEnabled, setBrEnabled] = useState(false);
  const [brSchedule, setBrSchedule] = useState<string[]>(['00:00', '06:00', '12:00', '18:00']);
  const [brSlot, setBrSlot] = useState('09:00');
  const [brNames, setBrNames] = useState('Jaswanth');
  const [brHalfTime, setBrHalfTime] = useState('');
  const [brSaving, setBrSaving] = useState(false);
  const [brSaved, setBrSaved] = useState(false);
  const [brError, setBrError] = useState<string | null>(null);

  // A shared block's save (briefing, notes, reminders, gcsArchive) goes to this
  // device's board-settings.json; the daemon shares it with the linked Macs.
  // Should /api/settings answer with a `warning`, it shows under that Save button.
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
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          briefing: {
            enabled: brEnabled,
            schedule: brSchedule,
            names: splitList(brNames),
            halfTime: splitList(brHalfTime),
          },
        }),
      });
      if (!r.ok) throw new Error();
      const d: { briefing?: BriefingSettingsForm; warning?: string } = await r.json();
      if (d.briefing) applyBriefing(d.briefing);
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

  const applyBriefing = (b: Partial<BriefingSettingsForm>): void => {
    setBrEnabled(b.enabled === true);
    if (Array.isArray(b.schedule)) setBrSchedule(b.schedule);
    if (Array.isArray(b.names)) setBrNames(b.names.join(', '));
    if (Array.isArray(b.halfTime)) setBrHalfTime(b.halfTime.join(', '));
  };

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

  const browse = async (): Promise<void> => {
    setPicking(true);
    setError(null);
    try {
      const res = await fetch('/api/pick-folder', { method: 'POST' });
      const data = await res.json();
      if (data.path) setPath(data.path);
      else if (data.error) setError(data.error);
    } catch {
      setError('Could not open the folder picker.');
    }
    setPicking(false);
  };

  useEffect(() => {
    fetch('/api/project')
      .then((r) => r.json())
      .then((c: Conf) => {
        setCurrent(c);
        if (c.projectPath) setPath(c.projectPath);
      })
      .catch(() => {});
    fetch('/api/settings')
      .then((r) => r.json())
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
          notes?: { enabled?: boolean; slack?: boolean; linear?: boolean };
          briefing?: Partial<BriefingSettingsForm>;
          slackTokenPresent?: boolean;
          linearKeyPresent?: boolean;
        }) => {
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
          setNotesEnabled(s.notes?.enabled === true);
          setNotesSlack(s.notes?.slack === true);
          setNotesLinear(s.notes?.linear === true);
          setSlackTokenPresent(s.slackTokenPresent === true);
          setLinearKeyPresent(s.linearKeyPresent === true);
          if (s.briefing) applyBriefing(s.briefing);
        },
      )
      .catch(() => {});
  }, []);

  const saveReminders = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setRemSaving(true);
    setRemSaved(false);
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          reminders: {
            enabled: remEnabled,
            stopIntervalMin: remInterval,
            capCount: remCap,
            debounceSec: remDebounce,
          },
        }),
      });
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

  const saveNotes = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setNotesSaving(true);
    setNotesSaved(false);
    try {
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          notes: { enabled: notesEnabled, slack: notesSlack, linear: notesLinear },
        }),
      });
      await noteWarning('notes', r);
      setNotesSaved(true);
      setTimeout(() => setNotesSaved(false), 2000);
    } catch {
      // best-effort
    }
    setNotesSaving(false);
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
      const r = await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          gcsArchive: { enabled: gcsEnabled, bucket: gcsBucket, prefix: gcsPrefix },
        }),
      });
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
      await fetch('/api/settings', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ removeCommand }),
      });
      setCmdSaved(true);
      setTimeout(() => setCmdSaved(false), 2000);
    } catch {
      // best-effort — surfaced via the lack of the saved tick
    }
    setCmdSaving(false);
  };

  const submit = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSaving(true);
    setError(null);
    setResult(null);
    try {
      const res = await fetch('/api/project', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ path }),
      });
      const data = await res.json();
      if (!res.ok) setError(data.error ?? 'Failed to set project.');
      else {
        setResult(data);
        // The layout read the old project.conf; re-render it so every page's
        // shared subscription follows the new project.
        router.refresh();
        setCurrent({ projectPath: data.projectPath, commonDir: data.commonDir, projectId: data.projectId });
      }
    } catch {
      setError('Request failed — is the board server still running?');
    }
    setSaving(false);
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
              className="rounded bg-slate-800 px-2 py-1 font-medium text-slate-200 hover:bg-slate-700"
            >
              Edit .env
            </button>
          </>
        }
      />

      <main className="mx-auto max-w-2xl px-5 py-8">
        <section className="rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">Tracked project</h2>
          <p className="mt-1 text-xs text-slate-400">
            Absolute path to the repo to track. All of its git worktrees are tracked too. The
            daemon re-points and re-backfills on save.
          </p>

          <form onSubmit={submit} className="mt-4 space-y-3">
            <div className="flex gap-2">
              <input
                type="text"
                value={path}
                onChange={(e) => setPath(e.target.value)}
                placeholder="/Users/you/code/your-repo"
                spellCheck={false}
                className="flex-1 rounded border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
              />
              <button
                type="button"
                onClick={browse}
                disabled={picking}
                className="shrink-0 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-50"
              >
                {picking ? 'Opening…' : 'Browse…'}
              </button>
            </div>
            <button
              type="submit"
              disabled={saving || !path.trim()}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {saving ? 'Validating…' : 'Set project'}
            </button>
          </form>

          {error && (
            <div className="mt-4 rounded border border-red-900 bg-red-950/60 px-3 py-2 text-sm text-red-300">
              {error}
            </div>
          )}

          {result && (
            <div className="mt-4 rounded border border-emerald-900 bg-emerald-950/50 px-3 py-2 text-sm text-emerald-200">
              <div className="font-medium">Project set ✓</div>
              <dl className="mt-2 space-y-1 font-mono text-[11px] text-emerald-300/90">
                <div>common-dir: {result.commonDir}</div>
                <div>projectId: {result.projectId}</div>
                <div>worktrees: {result.worktrees}</div>
                <div>daemon: {result.daemon}</div>
              </dl>
            </div>
          )}

          {!result && current?.commonDir && (
            <dl className="mt-4 space-y-1 border-t border-slate-800 pt-4 font-mono text-[11px] text-slate-400">
              <div>current common-dir: {current.commonDir}</div>
              <div>current projectId: {current.projectId}</div>
            </dl>
          )}
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">Worktree removal command</h2>
          <p className="mt-1 text-xs text-slate-400">
            Run when you click a card&apos;s <span className="text-slate-300">Remove</span>. Executed with{' '}
            <code className="text-slate-300">zsh -c</code> from the project root. Use{' '}
            <code className="text-slate-300">{'{{path}}'}</code>,{' '}
            <code className="text-slate-300">{'{{identifier}}'}</code>, or{' '}
            <code className="text-slate-300">{'{{title}}'}</code> as placeholders (also available as{' '}
            <code className="text-slate-300">$KS_WORKTREE</code>,{' '}
            <code className="text-slate-300">$KS_IDENTIFIER</code>,{' '}
            <code className="text-slate-300">$KS_TITLE</code>).
          </p>

          <form onSubmit={saveCommand} className="mt-4 space-y-3">
            <input
              type="text"
              value={removeCommand}
              onChange={(e) => setRemoveCommand(e.target.value)}
              placeholder="remove_worktree -D {{path}}  (default)"
              spellCheck={false}
              className="w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
            />
            <button
              type="submit"
              disabled={cmdSaving}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {cmdSaving ? 'Saving…' : cmdSaved ? 'Saved ✓' : 'Save command'}
            </button>
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">Archive to Google Cloud Storage</h2>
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
            <div className="mt-4 rounded border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-200">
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
                className="h-4 w-4 rounded border-slate-600 bg-slate-800"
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
                    className="mt-1 w-full cursor-not-allowed rounded border border-slate-700 bg-slate-900 px-3 py-2 font-mono text-sm text-slate-400"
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
                  className="mt-1 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
                />
              )}
            </div>
            <div>
              <label className="block text-xs text-slate-400">Object prefix (optional)</label>
              <input
                type="text"
                value={gcsPrefix}
                onChange={(e) => setGcsPrefix(e.target.value)}
                placeholder="ks-flow"
                spellCheck={false}
                className="mt-1 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-none"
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
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {gcsSaving ? 'Saving…' : gcsSaved ? 'Saved ✓' : 'Save archive settings'}
            </button>
            <SaveWarning text={saveWarn.gcsArchive} />
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">Reminders</h2>
          <p className="mt-1 text-xs text-slate-400">
            When a session stops (idle awaiting you), notify immediately then repeat every N minutes
            until it resumes, ends, or hits the cap. Pause a session's nudge from its card; set
            per-card reminders with the <span className="text-slate-300">⏰</span> control. On by
            default. <span className="text-slate-300">Enable reminders</span> is the master switch —
            turning it off silences <em>everything</em>: stop-nudges, per-card reminders, and
            Notes-page reminders.
          </p>

          <div className="mt-3 rounded border border-slate-800 bg-slate-950/40 px-3 py-2 text-xs text-slate-400">
            Notifications auto-dismiss after a few seconds by default. To make them stay until you
            dismiss them, set the notifier to <span className="text-slate-300">Alerts</span>:
            System Settings → Notifications → <span className="text-slate-300">terminal-notifier</span> →
            Alert style: Alerts.
            <button
              type="button"
              onClick={() => void fetch('/api/open-notification-settings', { method: 'POST' })}
              className="ml-2 rounded bg-slate-700 px-2 py-1 text-[11px] font-medium text-slate-100 hover:bg-slate-600"
            >
              Open Notification Settings
            </button>
          </div>

          {remEnabled && remMissing.length > 0 && (
            <div className="mt-4 rounded border border-amber-900 bg-amber-950/50 px-3 py-2 text-sm text-amber-200">
              <div className="font-medium">terminal-notifier is required for notifications</div>
              <p className="mt-1 text-xs text-amber-300/90">
                Without it, reminders (and waiting/permission alerts) are silent. Install it now:
              </p>
              <button
                type="button"
                onClick={installNotifier}
                disabled={remInstalling}
                className="mt-2 rounded bg-amber-600 px-3 py-1 text-xs font-medium text-white hover:bg-amber-500 disabled:opacity-50"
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
                className="h-4 w-4 rounded border-slate-600 bg-slate-800"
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
                  className="mt-1 w-28 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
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
                  className="mt-1 w-28 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-xs text-slate-400">Max nudges (cap)</label>
                <input
                  type="number"
                  min={1}
                  value={remCap}
                  onChange={(e) => setRemCap(Math.max(1, Number(e.target.value) || 1))}
                  className="mt-1 w-28 rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
              </div>
            </div>
            <button
              type="submit"
              disabled={remSaving}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {remSaving ? 'Saving…' : remSaved ? 'Saved ✓' : 'Save reminder settings'}
            </button>
            <SaveWarning text={saveWarn.reminders} />
          </form>
        </section>

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5">
          <h2 className="text-sm font-semibold text-slate-200">Notes</h2>
          <p className="mt-1 text-xs text-slate-400">
            A <Link href="/notes" className="text-indigo-400 hover:text-indigo-300">Notes</Link> page
            for saved notes & reminders, in three sections. The generic section shows whenever Notes
            is on. The <span className="text-slate-300">Slack</span> and{' '}
            <span className="text-slate-300">Linear</span> sections also need their token in{' '}
            <code className="text-slate-300">$CLAUDE_PLUGIN_DATA/.env</code> (
            <code className="text-slate-300">SLACK_TOKEN</code> /{' '}
            <code className="text-slate-300">LINEAR_API_KEY</code>; set with{' '}
            <span className="text-slate-300">Edit .env</span> in the header). In Slack you paste a
            message link and the text + date are fetched via the token (Slack can't list saved
            messages — that API was retired). A note reminder fires at its due time, then nags once a
            day until cleared.
          </p>

          <form onSubmit={saveNotes} className="mt-4 space-y-3">
            <label className="flex items-center gap-2 text-sm text-slate-200">
              <input
                type="checkbox"
                checked={notesEnabled}
                onChange={(e) => setNotesEnabled(e.target.checked)}
                className="h-4 w-4 rounded border-slate-600 bg-slate-800"
              />
              Enable Notes
            </label>

            <div className="space-y-2 border-t border-slate-800 pt-3">
              <label className="flex items-center gap-2 text-sm text-slate-200">
                <input
                  type="checkbox"
                  checked={notesSlack}
                  disabled={!notesEnabled}
                  onChange={(e) => setNotesSlack(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-800 disabled:opacity-40"
                />
                Slack
                {notesSlack &&
                  (slackTokenPresent ? (
                    <span className="text-[11px] text-emerald-400">SLACK_TOKEN detected ✓</span>
                  ) : (
                    <span className="text-[11px] text-amber-400">
                      no SLACK_TOKEN in .env — section stays hidden
                    </span>
                  ))}
              </label>
              <label className="flex items-center gap-2 text-sm text-slate-200">
                <input
                  type="checkbox"
                  checked={notesLinear}
                  disabled={!notesEnabled}
                  onChange={(e) => setNotesLinear(e.target.checked)}
                  className="h-4 w-4 rounded border-slate-600 bg-slate-800 disabled:opacity-40"
                />
                Linear <span className="text-[11px] text-slate-500">(placeholder for now)</span>
                {notesLinear &&
                  (linearKeyPresent ? (
                    <span className="text-[11px] text-emerald-400">LINEAR_API_KEY detected ✓</span>
                  ) : (
                    <span className="text-[11px] text-amber-400">
                      no LINEAR_API_KEY in .env — section stays hidden
                    </span>
                  ))}
              </label>
            </div>

            <button
              type="submit"
              disabled={notesSaving}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {notesSaving ? 'Saving…' : notesSaved ? 'Saved ✓' : 'Save notes settings'}
            </button>
            <SaveWarning text={saveWarn.notes} />
          </form>
        </section>

        <DevicesSection />

        <StoreSection />

        <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="briefing-settings">
          <h2 id="briefing-settings" className="text-sm font-semibold text-slate-200">
            Briefing
          </h2>
          <p className="mt-1 text-xs text-slate-400">
            A long-running master Claude session reads Slack (DMs, @mentions, your name, your own
            promises) and puts what needs you on the{' '}
            <Link href="/briefing" className="text-indigo-400 hover:text-indigo-300">
              Briefing
            </Link>{' '}
            page with a due time. Only you archive items there.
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
                  className="h-4 w-4 rounded border-slate-600 bg-slate-800"
                />
                Enable scheduled briefings
              </label>
              <p className="mt-1 pl-6 text-[11px] text-slate-500">
                When on, the daemon asks the master for a Slack pass at each time below, and starts
                the master (or restarts it) when it is down. Off: nothing is scheduled; “Brief me
                now” on the Briefing page still works while a master runs.
              </p>
            </div>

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
                  className="rounded border border-slate-700 bg-slate-800 px-3 py-1.5 font-mono text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={addSlot}
                  disabled={brSchedule.includes(brSlot)}
                  className="rounded bg-slate-800 px-3 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50"
                >
                  Add time
                </button>
              </div>
            </fieldset>

            <div className="border-t border-slate-800 pt-3">
              <label htmlFor="br-names" className="block text-xs text-slate-400">
                Your names
              </label>
              <input
                id="br-names"
                type="text"
                value={brNames}
                onChange={(e) => {
                  setBrNames(e.target.value);
                  setBrSaved(false);
                }}
                placeholder="Jaswanth"
                className="mt-1 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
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
                  setBrSaved(false);
                }}
                placeholder="U012ABCDEF, U034GHIJKL"
                className="mt-1 w-full rounded border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100 focus:border-indigo-500 focus:outline-none"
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

            {brError && (
              <p role="alert" className="text-xs text-red-400">
                {brError}
              </p>
            )}
            <button
              type="submit"
              disabled={brSaving}
              className="rounded bg-indigo-600 px-4 py-2 text-sm font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              {brSaving ? 'Saving…' : brSaved ? 'Saved ✓' : 'Save briefing settings'}
            </button>
            <SaveWarning text={saveWarn.briefing} />
          </form>
        </section>
      </main>
    </div>
  );
}
