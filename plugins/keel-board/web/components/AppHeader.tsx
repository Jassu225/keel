'use client';
// The header every page shares: keel-board + the project switcher, the page tabs, then the
// bell (Desk items hot or overdue, every project), the Inbox button, the master chip, and
// the Processes / Settings icons. A page's own controls go in `toolbar`, a
// slim second row under it (the board's swimlanes, refresh, backup, kill…).
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useMemo, type ReactNode } from 'react';
import { inboxWaiting, useShared } from '@/lib/boardData';
import { PLUGIN_PAGES } from '@/plugin-pages/registry';
import { pluginsOnHere, pluginTabs } from '@/lib/pluginPages';
import { cardsOfProject } from '@/lib/projects';
import { useSelectedProject } from '@/lib/selectedProject';
import type { MasterShown } from '@/lib/masterView';
import type { MasterStatus } from '@/lib/types';
import { versionNotices } from '@/lib/versioning';
import { DeviceChip, agoText, deviceLabel } from './DeviceChip';
import { ProjectSwitcher } from './ProjectSwitcher';
import { UpdateCheck } from './UpdateCheck';
import { BellIcon, GearIcon, InboxIcon, ProcessesIcon, WarningIcon } from './icons';

const TABS: { href: string; label: string }[] = [
  { href: '/', label: 'Board' },
  { href: '/desk', label: 'Desk' },
  { href: '/activity', label: 'Activity Log' },
  { href: '/commands', label: 'Commands' },
];

function isActive(pathname: string, href: string): boolean {
  return href === '/' ? pathname === '/' : pathname === href || pathname.startsWith(`${href}/`);
}

export function masterLabel(m: MasterStatus | null, shown: MasterShown | null = m?.state ?? null): { text: string; dot: string; cls: string } {
  switch (shown) {
    case 'live':
      return { text: 'idle', dot: 'bg-green-500', cls: 'border-green-900 text-green-300' };
    case 'busy':
      return { text: 'busy', dot: 'bg-indigo-400 animate-pulse', cls: 'border-indigo-800 text-indigo-200' };
    case 'stale':
      return { text: 'no heartbeat', dot: 'bg-amber-400', cls: 'border-amber-900 text-amber-300' };
    case 'starting':
      return { text: 'starting', dot: 'bg-sky-400 animate-pulse', cls: 'border-sky-900 text-sky-300' };
    case 'down':
      return { text: 'down', dot: 'bg-red-500', cls: 'border-red-900 text-red-300' };
    case 'stopped':
      return { text: 'stopped', dot: 'bg-slate-500', cls: 'border-slate-700 text-slate-400' };
    case 'offline':
      return { text: 'device offline', dot: 'bg-slate-500', cls: 'border-slate-700 text-slate-400' };
    case 'none':
      return { text: m ? 'not started' : 'no master', dot: 'bg-slate-500', cls: 'border-slate-700 text-slate-400' };
    default:
      return { text: '…', dot: 'bg-slate-600', cls: 'border-slate-800 text-slate-500' };
  }
}

function masterTitle(m: MasterStatus | null): string {
  if (!m) return 'Master: checking…';
  if (m.state === 'none') return 'Master: no session yet — it runs once you press Start.';
  const lines = [`Master session ${m.session?.sessionId ?? '?'}`];
  if (m.session?.tmuxPane) lines.push(`tmux ${m.session.tmuxPane}`);
  if (m.heartbeatAgeMs != null) lines.push(`heartbeat ${Math.round(m.heartbeatAgeMs / 1000)}s ago`);
  if (m.state === 'starting') lines.push('starting up — Claude is still loading');
  else if (!m.alive) lines.push('process not running — its daemon marks it stopped; press Start to run it again');
  if (m.pending.length) lines.push(`${m.pending.length} request${m.pending.length === 1 ? '' : 's'} waiting`);
  return lines.join('\n');
}

/** The selected project's master: its state, and where it runs (one master per project; Settings → Masters). */
export function MasterChip() {
  const { now } = useShared();
  const { master: view, id: projectId, project } = useSelectedProject();
  const { status: master, remote, device: dev, offline, deviceId, shown } = view;
  const name = remote && deviceId ? deviceLabel(dev, deviceId) : null;
  const lastSeenAt = dev?.lastSeenAt ?? null;
  const l = masterLabel(master, shown);
  const published = remote && projectId ? dev?.masters?.[projectId] : undefined;
  const publishedAt = typeof published?.publishedAt === 'string' ? published.publishedAt : null;
  const pid = typeof published?.pid === 'number' ? published.pid : null;
  const lines = [
    `Master of ${project?.name ?? 'this project'}` + (name ? ` on ${name}` : ''),
    ...(name && offline ? [`${name} was last seen ${agoText(lastSeenAt, now)}`] : []),
    shown === 'none'
      ? 'No master: pick a device in Settings → Masters.'
      : shown === 'stopped'
        ? 'Stopped: nothing starts it and no scheduled run happens until you press Start (Desk or Settings → Masters).'
        : masterTitle(master),
  ];
  if (pid) lines.push(`pid ${pid}`);
  if (publishedAt) lines.push(`status published ${agoText(publishedAt, now)}`);
  return (
    <span className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-[13px] ${l.cls}`} title={lines.join('\n')}>
      <span className={`h-2 w-2 rounded-full ${l.dot}`} aria-hidden="true" />
      master · {l.text}
      {name && <span className="text-slate-500">on {name}</span>}
    </span>
  );
}

/** Firestore offline mode: shown only while the store can't be reached or
 * writes are waiting to sync (the daemon syncs them; see lib/outbox.ts). */
function StoreChip() {
  const { board } = useShared();
  const st = board.storeStatus;
  if (!st || (st.online && st.pending === 0)) return null;
  const waiting = st.pending ? `${st.pending} change${st.pending === 1 ? '' : 's'} waiting to sync` : '';
  const text = st.online ? `syncing · ${waiting}` : ['offline', waiting].filter(Boolean).join(' · ');
  return (
    <span
      className="flex items-center gap-1.5 rounded-md border border-amber-900 px-2.5 py-1.5 text-xs text-amber-300"
      title={
        st.online
          ? 'Back online: the daemon is syncing the changes made while offline.'
          : 'Firestore is unreachable: showing the last known state. Changes are kept on this Mac and synced once back online.'
      }
    >
      <span className="h-2 w-2 rounded-full bg-amber-500" aria-hidden="true" />
      {text}
    </span>
  );
}

/**
 * Versioning (README "Versioning"): a line per device behind the store's
 * release, by name, on every board; red when this board is read-only (behind on
 * the data format). Nothing while all are up to date.
 */
function VersionBanner() {
  const { board, version } = useShared();
  const notices = versionNotices({ devices: board.devices, settings: board.settings, self: board.self, local: version });
  if (notices.length === 0) return null;
  return (
    <div role="status" className="border-b border-slate-800 text-xs">
      {notices.map((n) => (
        <p
          key={n.key}
          className={`px-6 py-1.5 ${n.tone === 'red' ? 'bg-[#2a0d12] text-red-200' : 'bg-[#2a1d0a] text-amber-200'}`}
        >
          {n.text}
        </p>
      ))}
    </div>
  );
}

/** "dev build" beside this device's chip: a clone off main or with uncommitted changes. In dev mode (bin/keel-board-dev), an amber "DEV" naming the clone. */
function DevBuildChip() {
  const { version, devMode } = useShared();
  if (devMode) {
    return (
      <span
        className="rounded-sm border border-amber-700 bg-amber-950/60 px-1.5 py-0.5 text-[11px] font-semibold text-amber-200"
        title={`Dev mode: the daemon and board run from ${devMode.root}${devMode.since ? ` (since ${devMode.since})` : ''}, on the real store. No update checks or self-updates; \`keel-board-dev off\` goes back to the installed copy.`}
      >
        DEV
      </span>
    );
  }
  if (!version?.dev) return null;
  return (
    <span
      className="rounded-sm border border-slate-700 px-1.5 py-0.5 text-[11px] text-slate-400"
      title={`keel-board ${version.version} is a dev build (${version.devReason ?? 'not a release'}): it never raises the store's version and never updates itself`}
    >
      dev build
    </span>
  );
}

/** "TRY" beside the name: this board is the test setup (KEEL_TRY=1, stash/bin/keel-board-try), not the normal keel-board. */
export function TryChip() {
  const { tryMode } = useShared();
  if (!tryMode) return null;
  return (
    <span
      className="rounded-sm border border-amber-700 px-1.5 py-0.5 text-[11px] font-bold tracking-wide text-amber-300"
      title="Try mode: a separate test board; your normal keel-board is untouched"
    >
      TRY
    </span>
  );
}

export function AppHeader({ toolbar }: { toolbar?: ReactNode }) {
  const pathname = usePathname() ?? '/';
  const { board, bellCount, version, boardVersion, ksVersion, devMode, errorCount } = useShared();
  // The board's own version; amber when its daemon runs another one (the board
  // wasn't rebuilt: `keel-board open` does it).
  const daemonVersion = version?.version ?? null;
  const boardStale = !!boardVersion && !!daemonVersion && boardVersion !== daemonVersion;
  // This device's record: its own (localhost) Inbox.
  const me = board.devices.find((d) => d.deviceId === board.self);
  const inboxUrl = me?.inboxUrl ?? null;
  const inboxRunning = me?.inboxRunning ?? false;
  const hot = bellCount > 0;
  // The Inbox button counts what waits on you across the selected project's cards.
  const { id: projectId } = useSelectedProject();
  // The board's own tabs, then one per page of a plugin switched on in the selected project on this device.
  const projectPlugins = pluginsOnHere(board.devices, board.self, projectId);
  const tabs = useMemo(() => [...TABS, ...pluginTabs(PLUGIN_PAGES, projectPlugins)], [projectPlugins]);
  const inboxCount = useMemo(() => inboxWaiting(cardsOfProject(board.workUnits, projectId)), [board.workUnits, projectId]);

  const iconLink = (href: string, label: string, icon: ReactNode) => (
    <Link
      href={href}
      aria-label={label}
      title={label}
      aria-current={isActive(pathname, href) ? 'page' : undefined}
      className={`rounded-md p-1.5 hover:bg-slate-800 hover:text-slate-200 ${
        isActive(pathname, href) ? 'bg-indigo-950 text-indigo-200' : 'text-slate-400'
      }`}
    >
      {icon}
    </Link>
  );

  const inboxInner = (
    <>
      <InboxIcon />
      Inbox
      {inboxCount > 0 && (
        <span className="rounded-full bg-slate-700 px-[7px] text-xs text-slate-100">{inboxCount}</span>
      )}
    </>
  );
  const inboxCls =
    'flex items-center gap-1.5 rounded-md border border-slate-700 px-2.5 py-1.5 text-[13px] text-slate-300';

  return (
    <div className="sticky top-0 z-20">
      <header className="flex flex-wrap items-center gap-x-5 gap-y-3 border-b border-slate-800 bg-[#0b1222] px-6 py-3 text-sm">
        <div className="flex items-baseline gap-2.5">
          <Link href="/" className="text-[15px] font-bold text-slate-100 hover:text-white">
            keel-board
          </Link>
          {boardVersion && (
            <span
              className={`font-mono text-[11px] ${boardStale ? 'text-amber-400' : 'text-slate-500'}`}
              title={
                boardStale
                  ? `This board was built from keel-board ${boardVersion}; the daemon runs ${daemonVersion}. keel-board open rebuilds it.`
                  : `Board: keel-board ${boardVersion}${daemonVersion ? ` · daemon ${daemonVersion}` : ''}`
              }
            >
              v{boardVersion}
            </span>
          )}
          {ksVersion && (
            <span
              className="font-mono text-[11px] text-slate-500"
              title={`The keel plugin on this Mac (commands, launchers, rules, status line): ${ksVersion}`}
            >
              · keel {ksVersion}
            </span>
          )}
          <TryChip />
          <ProjectSwitcher />
        </div>
        <nav aria-label="Pages" className="flex flex-wrap gap-1">
          {tabs.map((t) => {
            const active = isActive(pathname, t.href);
            return (
              <Link
                key={t.href}
                href={t.href}
                aria-current={active ? 'page' : undefined}
                className={`rounded-md px-3 py-1.5 ${
                  active
                    ? 'bg-indigo-950 font-semibold text-indigo-200'
                    : 'text-slate-400 hover:bg-slate-800/60 hover:text-slate-200'
                }`}
              >
                {t.label}
              </Link>
            );
          })}
        </nav>
        <div className="grow" />
        <div className="flex flex-wrap items-center gap-2">
          <Link
            href="/desk"
            aria-label={`Desk: ${bellCount} hot or overdue`}
            title={hot ? `${bellCount} Desk item${bellCount === 1 ? '' : 's'} hot or overdue, across every project` : 'Nothing hot or overdue'}
            className={`flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 ${
              hot
                ? 'border-red-900 bg-[#2a0d12] text-red-200 hover:bg-red-950'
                : 'border-slate-700 text-slate-400 hover:text-slate-200'
            }`}
          >
            <BellIcon />
            <span className="font-bold">{bellCount}</span>
          </Link>
          {inboxUrl ? (
            <a
              href={inboxUrl}
              target="_blank"
              rel="noreferrer"
              className={`${inboxCls} hover:bg-slate-800`}
              title={
                (inboxCount ? `${inboxCount} waiting on you across the cards` : 'Plannotator Inbox') +
                (inboxRunning ? '' : ' — the Inbox is closed: run `plannotator inbox`')
              }
            >
              {inboxInner}
            </a>
          ) : (
            <button
              type="button"
              disabled
              className={`${inboxCls} cursor-not-allowed opacity-60`}
              title="The Plannotator Inbox isn't running: run `plannotator inbox`"
            >
              {inboxInner}
            </button>
          )}
          <StoreChip />
          <DeviceChip deviceId={board.self} prefix="this device: " className="max-w-[16rem]! px-2! py-1! text-xs!" />
          <DevBuildChip />
          <MasterChip />
          {devMode ? null : <UpdateCheck />}
          <Link
            href="/errors"
            aria-label={errorCount ? `${errorCount} keel-board problem${errorCount === 1 ? '' : 's'} on this device` : 'No keel-board problems on this device'}
            title={errorCount ? `${errorCount} keel-board problem${errorCount === 1 ? '' : 's'} on this device — see the Errors page` : 'No keel-board problems on this device'}
            aria-current={isActive(pathname, '/errors') ? 'page' : undefined}
            className={`flex items-center gap-1 rounded-md p-1.5 ${
              errorCount
                ? 'border border-red-900 bg-[#2a0d12] px-2 text-red-200 hover:bg-red-950'
                : isActive(pathname, '/errors')
                  ? 'bg-indigo-950 text-indigo-200'
                  : 'text-slate-400 hover:bg-slate-800 hover:text-slate-200'
            }`}
          >
            <WarningIcon />
            {errorCount > 0 && <span className="text-xs font-bold">{errorCount}</span>}
          </Link>
          {iconLink('/processes', 'Running processes on this device', <ProcessesIcon />)}
          {iconLink('/settings', 'Settings', <GearIcon />)}
        </div>
      </header>
      <VersionBanner />
      {toolbar && (
        <div className="flex flex-wrap items-center gap-3 border-b border-slate-800 bg-slate-950/95 px-6 py-1.5 text-xs backdrop-blur-sm">
          {toolbar}
        </div>
      )}
    </div>
  );
}
