'use client';
// Settings → "Plugins": the project's shared plugin list on every Mac, in each app (lib/pluginStatus.ts).
// Each Mac's daemon publishes its own column when it changes, so the table is the same on every board and
// updates live. Something wrong opens to its reason and the command that puts it right; "Try again" asks
// that Mac's daemon to apply the list now (/api/plugins/sync). The list itself is edited with
// `keel project plugins add|remove`.
import { Fragment, useState } from 'react';
import { agoText, deviceLabel, isDeviceStale } from '@/components/DeviceChip';
import { LayerBadge } from '@/components/LayerBadge';
import { autoCommandFailure as commandFailure } from '@/lib/auto';
import { useShared } from '@/lib/boardData';
import { APP_NAME, cellId, pluginTable, type AppId, type Cell, type MacColumns, type Tone } from '@/lib/pluginStatus';

const TONE: Record<Tone, string> = { ok: 'text-slate-200', busy: 'text-sky-300', bad: 'text-red-300', quiet: 'text-slate-500' };

export function PluginsSettings({ projectId }: { projectId: string }) {
  const { board, now, config } = useShared();
  const [open, setOpen] = useState<string | null>(null);
  const releases = (board.settings as { releases?: Record<string, unknown> | null } | null)?.releases;
  const table = pluginTable(board.devices, board.self, projectId, releases);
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
        This project&apos;s shared plugin list, and what each Mac has of it. Every Mac installs and updates by itself; change the list with{' '}
        <code className="text-slate-300">keel project plugins add|remove</code>.
      </p>

      <ul className="mt-3 space-y-1.5 text-xs">
        {table.macs.map((m) => (
          <MacLine key={m.deviceId} m={m} name={nameOf(m.deviceId)} asleep={asleep(m.deviceId)} seen={agoText(seenAt(m.deviceId), now)} projectId={projectId} canRetry={config.dbProvider !== 'pocketbase'} />
        ))}
      </ul>

      {table.rows.length > 0 && (
        // Wider than the page with several Macs: it scrolls by itself, also from the keyboard.
        <div role="region" aria-labelledby="plugins-settings" tabIndex={0} className="relative mt-3 overflow-x-auto rounded-sm border border-slate-800">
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
                  <Fragment key={row.key}>
                    <tr>
                      <th scope="row" className="sticky left-0 z-10 whitespace-nowrap bg-slate-900 px-3 py-1.5 font-normal text-slate-100">
                        {row.name}
                        {row.market !== 'keel' && <span className="ml-1 text-slate-500">@{row.market}</span>}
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
    </section>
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
        <span className="text-slate-500">{asleep ? `asleep or offline, last seen ${seen}: this is how it was then` : `seen ${seen}`}</span>
        {m.retry && canRetry && (
          <button type="button" onClick={() => void retry()} disabled={waiting} className="rounded-sm border border-slate-700 bg-slate-800 px-2 py-0.5 text-slate-200 hover:bg-slate-700 disabled:opacity-60">
            {waiting ? 'Trying…' : 'Try again'}
          </button>
        )}
      </div>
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
      {waiting && asleep && <p className="mt-0.5 pl-3 text-slate-500">It is asked when it wakes; after 15 minutes the request is dropped.</p>}
    </li>
  );
}
