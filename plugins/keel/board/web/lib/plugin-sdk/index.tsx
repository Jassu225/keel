'use client';
// @keel-board/sdk — what a plugin's board page imports (docs/keel-plugins.md, "Board pages"). A page may
// import react, this module and its own files, nothing else. Read only: a page shows records, it never
// writes them. The plugin the page belongs to comes from the route (PluginProvider, set by
// components/PluginPageHost.tsx), so a page can only read its own plugin's records.
import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from 'react';
import { agoText, deviceLabel } from '@/components/DeviceChip';
import { useShared } from '@/lib/boardData';
import { subscribeRecords } from '@/lib/pluginRecordsHub';
import { validQuery, type PluginRecord } from '@/lib/pluginRecords';
import type { PluginPageProps } from '@/lib/pluginPages';

export type { PluginPageProps, PluginRecord };

// ── the plugin ──────────────────────────────────────────────────────────────

const PluginContext = createContext<string | null>(null);

/** Sets the plugin whose page renders below it (the host does; a page never does). */
export function PluginProvider({ plugin, children }: { plugin: string; children: ReactNode }) {
  return <PluginContext.Provider value={plugin}>{children}</PluginContext.Provider>;
}

// ── records ─────────────────────────────────────────────────────────────────

export interface PluginRecordsOptions {
  /** The project whose records to read (the page's `projectId`). Nothing is read while it is empty. */
  projectId: string | null | undefined;
  /** Only the records made for this device (a device id, see useDevices). */
  device?: string;
}

export interface PluginRecordsResult {
  /** Newest first, at most 500. */
  records: PluginRecord[];
  /** True once the first answer came back (tells "empty" from "loading"). */
  loaded: boolean;
}

/** The plugin's records of one collection in the project, live, newest first. */
export function usePluginRecords(collection: string, { projectId, device }: PluginRecordsOptions): PluginRecordsResult {
  const plugin = useContext(PluginContext);
  const { config } = useShared();
  const [state, setState] = useState<{ key: string; records: PluginRecord[] } | null>(null);
  const query = useMemo(() => (plugin && projectId ? validQuery({ plugin, collection, projectId, device }) : null), [plugin, collection, projectId, device]);
  const key = query ? JSON.stringify(query) : '';

  useEffect(() => {
    if (!query) return;
    return subscribeRecords(config, query, (records) => setState({ key, records }));
    // `query` is derived from `key`: it changes exactly when the key does.
  }, [config, key]);

  if (!query) return { records: [], loaded: true };
  return state && state.key === key ? { records: state.records, loaded: true } : { records: [], loaded: false };
}

// ── names for ids ───────────────────────────────────────────────────────────

export interface Named {
  id: string;
  name: string;
}

export interface Names {
  list: Named[];
  /** The name for an id; the id itself (shortened for a device) when it is unknown. */
  nameOf: (id: string | null | undefined) => string;
}

function names(list: Named[], fallback: (id: string) => string): Names {
  const byId = new Map(list.map((n) => [n.id, n.name]));
  return { list, nameOf: (id) => (id ? (byId.get(id) ?? fallback(id)) : '') };
}

/** The projects of the board. */
export function useProjects(): Names {
  const { board } = useShared();
  return useMemo(() => names(board.projects.map((p) => ({ id: p.uid, name: p.name })), (id) => id), [board.projects]);
}

/** The devices of the board (a forgotten one is left out of the list, but still has its name). */
export function useDevices(): Names {
  const { board } = useShared();
  return useMemo(
    () =>
      names(
        board.devices.map((d) => ({ id: d.deviceId, name: deviceLabel(d, d.deviceId) })),
        (id) => id.slice(0, 8),
      ),
    [board.devices],
  );
}

// ── the board's look ────────────────────────────────────────────────────────

/** The page's frame: a title and a line of explanation over the content, in the board's width. */
export function PageShell({ title, description, actions, children }: { title?: string; description?: ReactNode; actions?: ReactNode; children?: ReactNode }) {
  return (
    <main className="mx-auto max-w-6xl px-5 py-8">
      {(title || actions) && (
        <div className="mb-3 flex flex-wrap items-baseline gap-3">
          {title && <h1 className="text-lg font-semibold text-slate-100">{title}</h1>}
          <div className="grow" />
          {actions}
        </div>
      )}
      {description && <p className="mb-4 text-xs text-slate-400">{description}</p>}
      {children}
    </main>
  );
}

/** What a list shows when it has nothing (or is loading: pass `loading`). */
export function EmptyState({ title, children, loading }: { title?: ReactNode; children?: ReactNode; loading?: boolean }) {
  return (
    <div className="rounded-lg border border-slate-800 px-4 py-6 text-center text-sm text-slate-500">
      {loading ? 'Loading…' : (title ?? 'Nothing here yet.')}
      {children && <div className="mt-1 text-xs text-slate-500">{children}</div>}
    </div>
  );
}

export type BadgeTone = 'neutral' | 'info' | 'good' | 'warn' | 'bad';

const BADGE: Record<BadgeTone, string> = {
  neutral: 'border-slate-600 text-slate-300',
  info: 'border-sky-700 bg-sky-950/60 text-sky-200',
  good: 'border-emerald-800 bg-emerald-950/50 text-emerald-200',
  warn: 'border-amber-800 bg-amber-950/50 text-amber-200',
  bad: 'border-red-900 bg-red-950/50 text-red-200',
};

/** A small status chip, in the colours the board's own statuses use. */
export function Badge({ tone = 'neutral', title, children }: { tone?: BadgeTone; title?: string; children?: ReactNode }) {
  return (
    <span title={title} className={`inline-block rounded-sm border px-1.5 py-0.5 text-[11px] ${BADGE[tone]}`}>
      {children}
    </span>
  );
}

/** "3m ago" for an ISO time, on the board's shared clock; the full time on hover. */
export function TimeAgo({ at }: { at: string | null | undefined }) {
  const { now } = useShared();
  const t = at ? Date.parse(at) : NaN;
  return (
    <time dateTime={Number.isFinite(t) ? new Date(t).toISOString() : undefined} title={Number.isFinite(t) ? new Date(t).toLocaleString() : undefined}>
      {agoText(at, now)}
    </time>
  );
}
