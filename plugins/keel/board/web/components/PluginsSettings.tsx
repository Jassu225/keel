'use client';
// Settings → "Plugins": the project's shared plugin list on every Mac, in each app (lib/pluginStatus.ts).
// Each Mac's daemon publishes its own column when it changes, so the table is the same on every board and
// updates live. Something wrong opens to its reason and the command that puts it right; "Try again" asks
// that Mac's daemon to apply the list now (/api/plugins/sync). Keel's own optional plugins are added and
// taken off here (/api/plugins/keel), with what is left to do on each Mac; below them are the programs Keel needs and the project's plugins from
// GitHub, which are added and taken off here (/api/plugins/external).
import { Fragment, useCallback, useEffect, useState, type ReactNode } from 'react';
import { agoText, deviceLabel, isDeviceStale } from '@/components/DeviceChip';
import { LayerBadge } from '@/components/LayerBadge';
import { SeeLogs, useStreams } from '@/components/StreamPanel';
import { ModalDialog } from '@/components/ui/ModalDialog';
import { autoCommandFailure as commandFailure } from '@/lib/auto';
import { useShared } from '@/lib/boardData';
import { APP_NAME, cellId, pluginTable, setupLeft, type AppId, type Cell, type MacColumns, type OptionalPlugin, type PluginRow, type Tone } from '@/lib/pluginStatus';
import { projectEntry } from '@/lib/projectSettings';
import type { ProjectSettingsDoc } from '@/lib/types';

const TONE: Record<Tone, string> = { ok: 'text-slate-200', busy: 'text-sky-300', bad: 'text-red-300', quiet: 'text-slate-500' };

export function PluginsSettings({ projectId }: { projectId: string }) {
  const { board, now, config } = useShared();
  const [open, setOpen] = useState<string | null>(null);
  const releases = (board.settings as { releases?: Record<string, unknown> | null } | null)?.releases;
  const entry = projectEntry((board.settings ?? {}) as Record<string, unknown>, projectId) as ProjectSettingsDoc | undefined;
  const keels = useKeels(projectId, entry?.keelPlugins);
  const table = pluginTable(board.devices, board.self, projectId, releases, entry?.externalPlugins, keels.listed);
  const offered = keels.optional.filter((p) => !keels.listed?.includes(p.key));
  const [steps, setSteps] = useState<string | null>(null);
  const left = (key: string) => {
    const plugin = keels.optional.find((p) => p.key === key);
    return plugin ? setupLeft(plugin, board.devices, board.self, projectId, keels.setup) : null;
  };
  const [asked, setAsked] = useState<{ action: 'add' | 'remove'; plugin: OptionalPlugin } | null>(null);
  const firstOutside = table.rows.find((r) => r.outside)?.key;
  const nameOf = (id: string): string => {
    const d = board.devices.find((x) => x.deviceId === id);
    return d?.label ? `Mac ${d.label}` : deviceLabel(d, id);
  };
  const seenAt = (id: string): string | null => board.devices.find((x) => x.deviceId === id)?.lastSeenAt ?? null;
  const asleep = (id: string): boolean => isDeviceStale(board.devices.find((x) => x.deviceId === id), now);
  const columns = table.macs.flatMap((m) => (m.apps.length ? m.apps : ([''] as const)).map((app) => ({ m, app: app as AppId | '' })));
  const dim = (id: string): string => (asleep(id) ? 'opacity-60' : '');

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="plugins-settings" id="plugins">
      <h2 id="plugins-settings" className="text-sm font-semibold text-slate-200">
        Plugins <LayerBadge layer="store" className="ml-1" />
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        This project&apos;s plugins, the same in every app and on every Mac. Each Mac installs and updates them by itself.
      </p>

      <ul className="mt-3 space-y-1.5 text-xs">
        {table.macs.map((m) => (
          <MacLine key={m.deviceId} m={m} name={nameOf(m.deviceId)} asleep={asleep(m.deviceId)} seen={agoText(seenAt(m.deviceId), now)} projectId={projectId} canRetry={config.dbProvider !== 'pocketbase'} />
        ))}
      </ul>

      {table.rows.length > 0 && (
        // Wider than the page with several Macs: it scrolls by itself, also from the keyboard. The space below the
        // last row is the scrollbar's, which macOS draws over the content.
        <div role="region" aria-labelledby="plugins-settings" tabIndex={0} className="relative mt-3 overflow-x-auto [container-type:inline-size] rounded-sm border border-slate-800 pb-4">
          <table className="w-full text-left text-xs">
            <caption className="sr-only">Plugins of this project by Mac and app</caption>
            <thead className="bg-slate-950/60 text-slate-400">
              <tr>
                <th scope="col" rowSpan={2} className="sticky left-0 z-10 bg-slate-950 px-3 py-2 align-bottom font-medium">
                  Plugin
                </th>
                {table.macs.map((m) => (
                  <th key={m.deviceId} scope="colgroup" colSpan={Math.max(1, m.apps.length)} className={`whitespace-nowrap border-l border-slate-800 px-3 pt-2 font-medium text-slate-200 ${dim(m.deviceId)}`}>
                    {nameOf(m.deviceId)}
                    {m.self && <span className="ml-1 font-normal text-slate-500">(this Mac)</span>}
                  </th>
                ))}
              </tr>
              <tr>
                {columns.map(({ m, app }, i) => (
                  <th key={cellId(m.deviceId, app)} scope="col" className={`whitespace-nowrap px-3 pb-2 font-normal ${columns[i - 1]?.m !== m ? 'border-l border-slate-800' : ''} ${dim(m.deviceId)}`}>
                    {app ? APP_NAME[app] : <span className="sr-only">No status</span>}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800">
              {table.rows.map((row) => {
                const shown = columns.find(({ m, app }) => open === `${row.key} ${cellId(m.deviceId, app)}`);
                const cell = shown ? row.cells[cellId(shown.m.deviceId, shown.app)] : null;
                return (
                  <Fragment key={`${row.outside ? 'outside ' : ''}${row.key}`}>
                    {row.key === firstOutside && row.outside && (
                      <tr>
                        <th scope="colgroup" colSpan={columns.length + 1} className="bg-slate-950/60 px-3 py-1.5 font-medium text-slate-400">
                          <span className="sticky left-3">Not Keel&apos;s</span>
                        </th>
                      </tr>
                    )}
                    <tr>
                      <th scope="row" className="sticky left-0 z-10 whitespace-nowrap bg-slate-900 px-3 py-1.5 font-normal text-slate-100">
                        {row.name}
                        {row.market && row.market !== 'keel' && <span className="ml-1 text-slate-500">@{row.market}</span>}
                        {row.outside && <OutsideActions row={row} projectId={projectId} />}
                        {keels.optional.some((p) => p.key === row.key) && (
                          <span className="ml-3 inline-flex items-center gap-3 text-slate-400">
                            {(steps === row.key || !!left(row.key)?.steps.length) && (
                              <button
                                type="button"
                                aria-expanded={steps === row.key}
                                aria-label={`Set up ${row.name}`}
                                onClick={() => {
                                  setSteps(steps === row.key ? null : row.key);
                                  void keels.load(); // what this Mac has now
                                }}
                                className="underline-offset-2 hover:text-slate-200 hover:underline"
                              >
                                Set up
                              </button>
                            )}
                            <button type="button" disabled={keels.busy(row.key)} aria-label={`Remove ${row.name}`} title="Off in this project, on every Mac, and out of its sources. Nothing is uninstalled." onClick={() => setAsked({ action: 'remove', plugin: keels.optional.find((p) => p.key === row.key)! })} className="underline-offset-2 hover:text-red-300 hover:underline disabled:opacity-60">
                              Remove
                            </button>
                            <SeeLogs streamKey={streamKey(projectId, row.key)} />
                          </span>
                        )}
                      </th>
                      {columns.map(({ m, app }, i) => {
                        const id = `${row.key} ${cellId(m.deviceId, app)}`;
                        return (
                          <td key={id} className={`whitespace-nowrap px-3 py-1.5 ${columns[i - 1]?.m !== m ? 'border-l border-slate-800' : ''} ${dim(m.deviceId)}`}>
                            <CellView cell={app ? row.cells[cellId(m.deviceId, app)] : null} open={open === id} onToggle={() => setOpen(open === id ? null : id)} />
                          </td>
                        );
                      })}
                    </tr>
                    {steps === row.key && (
                      <tr>
                        <td colSpan={columns.length + 1} className="bg-slate-950/40 px-3 py-2">
                          <Steps plugin={keels.optional.find((p) => p.key === row.key)} left={left(row.key)} nameOf={nameOf} />
                        </td>
                      </tr>
                    )}
                    {shown && cell?.why && (
                      <tr>
                        <td colSpan={columns.length + 1} className="bg-slate-950/40 px-3 py-2">
                          <p className="text-slate-300">
                            <span className="font-medium">
                              {row.name} on {nameOf(shown.m.deviceId)}
                              {shown.app && `, ${APP_NAME[shown.app]}`}:
                            </span>{' '}
                            {cell.why}
                          </p>
                          <Fix text={cell.fix} />
                        </td>
                      </tr>
                    )}
                  </Fragment>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
      {keels.error && (
        <p role="alert" className="mt-2 text-xs text-red-300">
          {keels.error}
        </p>
      )}
      {offered.length > 0 && (
        <div className="mt-4 text-xs">
          <h3 className="font-medium text-slate-300">Available from Keel</h3>
          <ul className="mt-1 divide-y divide-slate-800 rounded-sm border border-slate-800">
            {offered.map((p) => (
              <li key={p.key} className="flex items-start gap-3 px-3 py-2">
                <div className="min-w-0 flex-1">
                  <p className="text-slate-200">
                    {p.title} <span className="text-slate-500">{p.key.replace(/@.*$/, '')}</span>
                  </p>
                  <p className="text-slate-400">{p.does}</p>
                  {p.account && <p className="mt-0.5 text-amber-200/80">{p.account}</p>}
                </div>
                <button
                  type="button"
                  disabled={keels.busy(p.key)}
                  aria-label={`Add ${p.title}`}
                  onClick={() => setAsked({ action: 'add', plugin: p })}
                  className="rounded-sm border border-slate-700 bg-slate-800 px-3 py-1 text-slate-200 hover:bg-slate-700 disabled:opacity-60"
                >
                  {keels.busy(p.key) ? 'Working…' : 'Add'}
                </button>
                <SeeLogs streamKey={streamKey(projectId, p.key)} />
              </li>
            ))}
          </ul>
        </div>
      )}
      <AddPlugin projectId={projectId} />
      {asked && (
        <ConfirmChange
          action={asked.action}
          name={asked.plugin.title}
          onCancel={() => setAsked(null)}
          onConfirm={() => {
            setAsked(null);
            keels.change(asked.action, asked.plugin);
            if (asked.action === 'add') setSteps(asked.plugin.key);
          }}
        >
          {asked.action === 'add' ? (
            <>
              <p>{asked.plugin.does}</p>
              <p>It is installed and switched on in this project, on every Mac that has it.</p>
              {asked.plugin.account && <p className="text-amber-200/80">{asked.plugin.account}</p>}
            </>
          ) : (
            <p>
              It goes off in this project, on every Mac{asked.plugin.account ? `, and ${asked.plugin.title} is no longer one of the project's sources` : ''}. Nothing is uninstalled, and you can add it again.
            </p>
          )}
        </ConfirmChange>
      )}
    </section>
  );
}

/** Asked before any plugin is added or removed: either reaches every Mac of the project. */
function ConfirmChange({ action, name, onCancel, onConfirm, children }: { action: 'add' | 'remove'; name: string; onCancel: () => void; onConfirm: () => void; children: ReactNode }) {
  const verb = action === 'add' ? 'Add' : 'Remove';
  return (
    <ModalDialog title={`${verb} ${name}?`} onCancel={onCancel}>
      {/* It can open from inside a table's heading cell. */}
      <div className="space-y-2 whitespace-normal font-normal text-slate-300">{children}</div>
      <div className="mt-4 flex justify-end gap-2">
        <button type="button" onClick={onCancel} className="rounded-md border border-slate-700 px-3 py-1.5 text-slate-300 hover:bg-slate-800">
          Cancel
        </button>
        <button type="button" onClick={onConfirm} className={`rounded-md px-3 py-1.5 font-medium text-white ${action === 'add' ? 'bg-indigo-600 hover:bg-indigo-500' : 'bg-red-700 hover:bg-red-600'}`}>
          {verb}
        </button>
      </div>
    </ModalDialog>
  );
}

const streamKey = (projectId: string, key: string): string => `plugins:${projectId}:${key}`;

/**
 * Keel's own optional plugins and the project's list. The list is the store's, live; where the store has none (a
 * project kept off it), this Mac's own. A change streams into the log panel (components/StreamPanel.tsx).
 * Nothing to add where this Mac doesn't have the project.
 */
function useKeels(projectId: string, stored: string[] | undefined) {
  const streams = useStreams();
  const [optional, setOptional] = useState<OptionalPlugin[]>([]);
  const [setup, setSetup] = useState<Record<string, boolean> | undefined>();
  const [local, setLocal] = useState<string[] | undefined>();
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch(`/api/plugins/keel?project=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
      const d = (await r.json().catch(() => ({}))) as { error?: string; plugins?: string[] | null; optional?: OptionalPlugin[]; setup?: Record<string, boolean> };
      if (r.status === 404) return;
      if (!r.ok) throw new Error(d.error ?? `failed (${r.status})`);
      setOptional(d.optional ?? []);
      setSetup(d.setup);
      setLocal(d.plugins ?? undefined);
      setError(null);
    } catch (e) {
      setError(`Keel's optional plugins could not be read: ${(e as Error).message}`);
    }
  }, [projectId]);
  useEffect(() => {
    void load();
  }, [load]);
  const change = (action: 'add' | 'remove', p: Pick<OptionalPlugin, 'key' | 'title'>): void => {
    void streams
      .run(streamKey(projectId, p.key), { title: `${action === 'add' ? 'Adding' : 'Removing'} ${p.title}`, url: '/api/plugins/keel', body: { projectId, action, key: p.key } })
      .then(load);
  };
  return { optional, setup, load, listed: stored ?? local, error, change, busy: (key: string) => streams.get(streamKey(projectId, key))?.isRunning ?? false };
}

/** What a person still does after an add, and on which Mac; what a Mac has already is left out. */
function Steps({ plugin, left, nameOf }: { plugin?: OptionalPlugin; left: ReturnType<typeof setupLeft> | null; nameOf: (id: string) => string }) {
  if (!plugin || !left) return null;
  const names = (ids: string[]): string => ids.map(nameOf).join(' and ');
  return (
    // As wide as what is on screen, not as the table: it stays put while the table scrolls.
    <div className="sticky left-3 w-[calc(100cqw-1.5rem)] max-w-3xl text-slate-300">
      {left.steps.length > 0 ? (
        <p>Each Mac installs {plugin.title} by itself. Still to do, in a terminal on the Mac named:</p>
      ) : (
        left.unknown.length < left.macs && <p>Nothing to set up{left.unknown.length > 0 ? ' on the other Macs' : ''}: what {plugin.title} needs is there.</p>
      )}
      <ol className="mt-1.5 list-decimal space-y-1 pl-5">
        {left.steps.map(({ step: s, macs }) => (
          <li key={s.say}>
            <span className="font-medium">{names(macs)}:</span> {s.say}
            {s.optional && <span className="text-slate-500"> (optional)</span>}
            {s.link && (
              <>
                {': '}
                <a href={s.link} target="_blank" rel="noreferrer" className="text-indigo-300 underline underline-offset-2">
                  {s.link}
                </a>
              </>
            )}
            {s.run && (
              <>
                {': '}
                <code className="select-all text-slate-100">{s.run}</code>
              </>
            )}
          </li>
        ))}
      </ol>
      {left.unknown.length > 0 && <p className="mt-1.5 text-slate-500">Not known yet for {names(left.unknown)}: its Keel is older, or could not check.</p>}
      {plugin.account && <p className="mt-1.5 text-amber-200/80">{plugin.account}</p>}
    </div>
  );
}

/** One change to the project's plugins that aren't Keel's: what it says when it fails, and whether it runs. */
function useOutside(projectId: string) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState<string | null>(null);
  const change = async (body: Record<string, unknown>): Promise<boolean> => {
    setBusy(true);
    setError(null);
    setDone(null);
    try {
      const r = await fetch('/api/plugins/external', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, ...body }) });
      const d = (await r.json().catch(() => ({}))) as { error?: string; message?: string };
      if (!r.ok) throw new Error(d.error ?? `failed (${r.status})`);
      setDone(d.message ?? 'Saved.');
      return true;
    } catch (e) {
      setError((e as Error).message || 'Could not reach the board server.');
      return false;
    } finally {
      setBusy(false);
    }
  };
  return { busy, error, done, change };
}

function OutsideActions({ row, projectId }: { row: PluginRow; projectId: string }) {
  const { busy, error, done, change } = useOutside(projectId);
  const [asked, setAsked] = useState(false);
  if (!row.outside) return null;
  if (row.outside.required) return <span className="ml-2 text-slate-500">required</span>;
  return (
    <span className="ml-3 inline-flex items-center gap-3 align-middle text-slate-400">
      <label className="inline-flex items-center gap-1">
        <input type="checkbox" checked={row.outside.updates} disabled={busy} onChange={(e) => void change({ action: 'updates', key: row.key, on: e.target.checked })} />
        updates
      </label>
      <button type="button" disabled={busy || !!done} aria-label={`Remove ${row.name}`} title="Off in this project, on every Mac. Nothing is uninstalled." onClick={() => setAsked(true)} className="underline-offset-2 hover:text-red-300 hover:underline disabled:opacity-60">
        Remove
      </button>
      {asked && (
        <ConfirmChange
          action="remove"
          name={row.name}
          onCancel={() => setAsked(false)}
          onConfirm={() => {
            setAsked(false);
            void change({ action: 'remove', key: row.key });
          }}
        >
          <p>It goes off in this project, on every Mac. Nothing is uninstalled, and you can add it again.</p>
        </ConfirmChange>
      )}
      {busy && <span role="status">Saving…</span>}
      {error && (
        <span role="alert" className="whitespace-normal text-red-300">
          {error}
        </span>
      )}
    </span>
  );
}

function AddPlugin({ projectId }: { projectId: string }) {
  const { busy, error, done, change } = useOutside(projectId);
  const [repo, setRepo] = useState('');
  const [plugin, setPlugin] = useState('');
  const [asked, setAsked] = useState(false);
  const INPUT = 'mt-1 block w-full rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 text-sm text-slate-100 placeholder:text-slate-500 focus:border-indigo-500 focus:outline-hidden';
  const add = async (): Promise<void> => {
    const ok = await change({ action: 'add', repo: repo.trim(), ...(plugin.trim() ? { plugin: plugin.trim() } : {}) });
    if (!ok) return;
    setRepo('');
    setPlugin('');
  };
  return (
    <>
    <form
      className="mt-4 text-xs text-slate-300"
      onSubmit={(e) => {
        e.preventDefault();
        setAsked(true);
      }}
    >
      <div className="flex flex-wrap items-end gap-2">
        <label className="min-w-56 flex-1">
          Add a plugin from GitHub
          <input value={repo} onChange={(e) => setRepo(e.target.value)} placeholder="owner/repo" required spellCheck={false} autoComplete="off" className={INPUT} />
        </label>
        <label className="w-48">
          Plugin, if it has several
          <input value={plugin} onChange={(e) => setPlugin(e.target.value)} spellCheck={false} autoComplete="off" className={INPUT} />
        </label>
        <button type="submit" disabled={busy || !repo.trim()} className="rounded-sm border border-slate-700 bg-slate-800 px-3 py-1.5 text-sm text-slate-200 hover:bg-slate-700 disabled:opacity-60">
          {busy ? 'Reading the repository…' : 'Add'}
        </button>
      </div>
      {error && (
        <p role="alert" className="mt-2 text-red-300">
          Not added: {error}
        </p>
      )}
      {done && (
        <p role="status" className="mt-2 text-emerald-400">
          {done} Each Mac installs it within a few minutes.
        </p>
      )}
      <p className="mt-2 text-slate-500">A plugin can run commands on every Mac of this project: add only what you trust.</p>
    </form>
    {asked && (
      <ConfirmChange
        action="add"
        name={plugin.trim() || repo.trim()}
        onCancel={() => setAsked(false)}
        onConfirm={() => {
          setAsked(false);
          void add();
        }}
      >
        <p>
          From <code className="break-all text-slate-100">{repo.trim()}</code>. It is installed and switched on in this project, on every Mac that has it.
        </p>
        <p className="text-amber-200/80">It can run commands on each of those Macs: add only what you trust.</p>
      </ConfirmChange>
    )}
    </>
  );
}

function CellView({ cell, open, onToggle }: { cell: Cell | null; open: boolean; onToggle: () => void }) {
  if (!cell) return <span className="text-slate-600">–</span>;
  if (!cell.why) return <span className={`tabular-nums ${TONE[cell.tone]}`}>{cell.text}</span>;
  return (
    <button type="button" aria-expanded={open} onClick={onToggle} title={cell.why} className={`tabular-nums underline decoration-dotted underline-offset-2 hover:decoration-solid ${TONE[cell.tone]}`}>
      {cell.text}
    </button>
  );
}

function Fix({ text }: { text?: string }) {
  if (!text) return null;
  return (
    <p className="mt-1 text-slate-400">
      To fix: <code className="select-all text-slate-200">{text}</code>
    </p>
  );
}

/** One Mac above the table: how it is, when it was last heard of, and what stops its whole list. */
function MacLine({ m, name, asleep, seen, projectId, canRetry }: { m: MacColumns; name: string; asleep: boolean; seen: string; projectId: string; canRetry: boolean }) {
  const { activity } = useShared();
  const [uid, setUid] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [posting, setPosting] = useState(false);
  const cmd = activity.deviceCommands.find((c) => c.uid === uid);
  const failure = error ?? commandFailure(activity.deviceCommands, uid);
  const waiting = posting || (!!uid && !failure && cmd?.status !== 'ok');

  const retry = async (): Promise<void> => {
    setPosting(true);
    setError(null);
    setUid(null);
    try {
      const r = await fetch('/api/plugins/sync', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ projectId, deviceId: m.deviceId }) });
      const d = (await r.json().catch(() => ({}))) as { error?: string; uid?: string };
      if (!r.ok || !d.uid) throw new Error(d.error ?? `failed (${r.status})`);
      setUid(d.uid);
    } catch (e) {
      setError((e as Error).message || 'Could not reach the board server.');
    }
    setPosting(false);
  };

  return (
    <li>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-slate-200">{name}</span>
        <span className={m.toFix ? 'text-red-300' : m.apps.length ? 'text-emerald-400' : 'text-slate-400'}>
          {m.toFix ? `${m.toFix} ${m.toFix === 1 ? 'thing' : 'things'} to fix` : (m.note ?? 'nothing to fix')}
        </span>
        <span className="text-slate-500">{!asleep ? `seen ${seen}` : m.self ? `its daemon last checked in ${seen}: this is how it was then` : `not checking in, last seen ${seen} (asleep, offline, or its daemon is down): this is how it was then`}</span>
        {m.retry && canRetry && (
          <button type="button" onClick={() => void retry()} disabled={waiting} className="rounded-sm border border-slate-700 bg-slate-800 px-2 py-0.5 text-slate-200 hover:bg-slate-700 disabled:opacity-60">
            {waiting ? 'Trying…' : 'Try again'}
          </button>
        )}
      </div>
      {asleep && m.self && (
        <div className="mt-0.5 pl-3 text-amber-200/80">
          Keel&apos;s daemon is not running on this Mac, or can&apos;t reach the store. Until it does, nothing is installed or updated here.
          <Fix text="keel board restart" />
        </div>
      )}
      {m.problem && (
        <div className="mt-0.5 pl-3 text-slate-300">
          {m.problem.why.replace(/[.\s]+$/, '')}.
          {m.problem.nextTryAt && m.problem.nextTryAt > Date.now() ? ` It tries again by itself at ${new Date(m.problem.nextTryAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}.` : ''}
          <Fix text={m.problem.fix} />
        </div>
      )}
      {m.codexNote && <p className="mt-0.5 pl-3 text-slate-500">{m.codexNote}</p>}
      {failure && (
        <p role="alert" className="mt-0.5 pl-3 text-red-300">
          Not applied: {failure}
        </p>
      )}
      {waiting && asleep && <p className="mt-0.5 pl-3 text-slate-500">It is asked when it checks in again; after 15 minutes the request is dropped.</p>}
    </li>
  );
}
