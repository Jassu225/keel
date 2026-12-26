'use client';
// Settings → Projects: one row per project this Mac follows (tracked.json):
// colour dot, name, folder, and whether backup is on (text). Name and colour
// are the shared `projects/<id>` row, so they are editable here (every device
// sees the change); the colour is one of the eight project colours. "Stop
// showing on this Mac" turns the project's board switch off (`keel project set
// <id> board off`, after a confirm); its cards stay in the store. Adding a
// project is the `keel project add` command in a terminal: shown here to copy.
// Each row also says what the project's unit ids look like (AGW-1, AGW-2, …),
// read-only: `keel project prefix` sets the prefix.
import { useCallback, useEffect, useState } from 'react';
import { useShared } from '@/lib/boardData';
import { PROJECT_COLOURS, colourOf, unitIdsLine, type TrackedProject } from '@/lib/projects';
import type { ProjectDoc } from '@/lib/types';

const ADD_CMD = 'keel project add';

function CopyButton({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <button
      type="button"
      onClick={async () => {
        try {
          await navigator.clipboard.writeText(text);
          setCopied(true);
          setTimeout(() => setCopied(false), 1500);
        } catch {
          /* clipboard blocked: the command stays selectable */
        }
      }}
      className="shrink-0 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-xs text-slate-200 hover:bg-slate-700"
    >
      {copied ? 'copied' : 'Copy'}
    </button>
  );
}

function ProjectRow({
  tracked,
  row,
  onStopped,
}: {
  tracked: TrackedProject;
  row: ProjectDoc | null;
  onStopped: () => void;
}) {
  const savedName = row?.name ?? tracked.name;
  const savedColour = colourOf(row);
  const [name, setName] = useState(savedName);
  const [colour, setColour] = useState(savedColour);
  const [saving, setSaving] = useState(false);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [stopping, setStopping] = useState(false);

  // The row changed under us (another device, or the daemon): follow it unless it is being edited.
  useEffect(() => setName(savedName), [savedName]);
  useEffect(() => setColour(savedColour), [savedColour]);

  const unitIds = unitIdsLine(row);
  const dirty = name.trim() !== savedName || colour.toLowerCase() !== savedColour.toLowerCase();

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    setSaving(true);
    setMsg(null);
    try {
      const r = await fetch('/api/projects', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ uid: tracked.id, name: name.trim(), colour }),
      });
      const d: { error?: string } = await r.json().catch(() => ({}));
      setMsg(r.ok ? { ok: true, text: 'Saved' } : { ok: false, text: d.error ?? `save failed (${r.status})` });
    } catch {
      setMsg({ ok: false, text: 'Request failed — is the board server still running?' });
    }
    setSaving(false);
  };

  const stop = async (): Promise<void> => {
    setStopping(true);
    setMsg(null);
    try {
      const r = await fetch('/api/projects/stop', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: tracked.id }),
      });
      const d: { error?: string } = await r.json().catch(() => ({}));
      if (r.ok) {
        setConfirming(false);
        onStopped();
      } else setMsg({ ok: false, text: d.error ?? `failed (${r.status})` });
    } catch {
      setMsg({ ok: false, text: 'Request failed — is the board server still running?' });
    }
    setStopping(false);
  };

  return (
    <li className="py-4 first:pt-0 last:pb-0">
      <form onSubmit={save} className="space-y-2">
        <div className="flex items-center gap-2">
          <span className="inline-block h-3 w-3 shrink-0 rounded-full" style={{ backgroundColor: colour }} aria-hidden="true" />
          <input
            type="text"
            value={name}
            onChange={(e) => setName(e.target.value)}
            maxLength={60}
            disabled={!row}
            aria-label={`Name of ${tracked.id}`}
            title={row ? undefined : 'The daemon has not created this project’s shared row yet'}
            className="min-w-0 flex-1 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-60"
          />
          <button
            type="submit"
            disabled={!row || !dirty || saving || !name.trim()}
            className="shrink-0 rounded-sm bg-indigo-600 px-3 py-1 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
        <div className="flex items-center gap-1.5" role="radiogroup" aria-label="Colour">
          {PROJECT_COLOURS.map((c) => (
            <button
              key={c}
              type="button"
              role="radio"
              aria-checked={c.toLowerCase() === colour.toLowerCase()}
              aria-label={c}
              disabled={!row}
              onClick={() => setColour(c)}
              className={`h-5 w-5 rounded-full border-2 disabled:opacity-40 ${
                c.toLowerCase() === colour.toLowerCase() ? 'border-slate-100' : 'border-transparent hover:border-slate-500'
              }`}
              style={{ backgroundColor: c }}
            />
          ))}
        </div>
        <dl className="space-y-0.5 font-mono text-[11px] text-slate-400">
          <div>
            <span className="text-slate-500">id </span>
            {tracked.id}
          </div>
          {tracked.roots.map((r) => (
            <div key={r} className="break-all">
              <span className="text-slate-500">folder </span>
              {r}
            </div>
          ))}
          <div>
            <span className="text-slate-500">backup </span>
            {tracked.backup ? 'on' : 'off'}
          </div>
          <div data-testid="unit-ids">
            {unitIds.text}
            {unitIds.command && (
              <>
                {' '}
                <code className="text-slate-300">{unitIds.command}</code>
              </>
            )}
          </div>
        </dl>
        {msg && <p className={`text-xs ${msg.ok ? 'text-emerald-300' : 'text-red-300'}`}>{msg.text}</p>}
      </form>

      {confirming ? (
        <div className="mt-3 rounded-sm border border-amber-900 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
          <p>
            Stop showing <span className="font-semibold">{savedName}</span> on this Mac? This Mac&apos;s daemon stops following it
            (it runs <code className="text-amber-100">keel project set {tracked.id} board off</code>). Its cards stay in the store, and it
            comes back when you turn the board switch on again (<code className="text-amber-100">keel project set {tracked.id} board on</code>).
          </p>
          <div className="mt-2 flex gap-2">
            <button
              type="button"
              onClick={() => setConfirming(false)}
              disabled={stopping}
              className="rounded-sm px-3 py-1 text-slate-300 hover:bg-slate-800"
            >
              Cancel
            </button>
            <button
              type="button"
              onClick={() => void stop()}
              disabled={stopping}
              className="rounded-sm bg-red-800 px-3 py-1 font-medium text-red-50 hover:bg-red-700 disabled:opacity-50"
            >
              {stopping ? 'Stopping…' : 'Stop showing on this Mac'}
            </button>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setConfirming(true)}
          className="mt-3 rounded-sm border border-slate-700 px-2.5 py-1 text-xs text-slate-300 hover:bg-slate-800"
        >
          Stop showing on this Mac
        </button>
      )}
    </li>
  );
}

export function ProjectsSettings() {
  const { config, board } = useShared();
  const [tracked, setTracked] = useState<TrackedProject[]>(config.tracked);
  const [note, setNote] = useState<string | null>(null);

  const load = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch('/api/projects', { cache: 'no-store' });
      if (r.ok) setTracked(((await r.json()) as { tracked?: TrackedProject[] }).tracked ?? []);
    } catch {
      /* keep the list we have */
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  // The daemon rewrites tracked.json on its next 15 s tick after the registry changes: look again then.
  const onStopped = (): void => {
    setNote('Stopped. This Mac’s daemon drops the project within a minute.');
    void load();
    setTimeout(() => void load(), 20_000);
  };

  return (
    <section className="rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="projects-settings">
      <h2 id="projects-settings" className="text-sm font-semibold text-slate-200">
        Projects
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        The projects this Mac follows: its daemon watches every git worktree of each, and the header&apos;s switcher shows one at a time.
        Name and colour are shared by every device.
      </p>

      {tracked.length === 0 ? (
        <p className="mt-4 text-sm text-slate-400">This Mac follows no project yet.</p>
      ) : (
        <ul className="mt-4 divide-y divide-slate-800">
          {tracked.map((t) => (
            <ProjectRow key={t.id} tracked={t} row={board.projects.find((p) => p.uid === t.id) ?? null} onStopped={onStopped} />
          ))}
        </ul>
      )}
      {note && <p className="mt-3 text-xs text-emerald-300">{note}</p>}

      <div className="mt-5 border-t border-slate-800 pt-4">
        <p className="text-xs text-slate-400">
          To add a project, run this once in its folder, in a terminal (the board never adds one):
        </p>
        <div className="mt-2 flex items-center gap-2">
          <code className="flex-1 rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 font-mono text-sm text-slate-100">{ADD_CMD}</code>
          <CopyButton text={ADD_CMD} />
        </div>
      </div>
    </section>
  );
}
