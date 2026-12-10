'use client';
// Desk's "+ Add" (a typed item, or a pasted Slack link) and the edit of a typed
// item's text. Writes go through /api/desk/items and /api/desk/slack.
import { useState } from 'react';
import type { BriefingItemDoc } from '@/lib/types';
import { Modal, btnGhost, inputCls, post } from './Dialogs';

const HOUR = 3_600_000;

/** A Date as the value of a datetime-local input (local time, minutes). */
export function toLocalInput(d: Date): string {
  const p = (n: number): string => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}T${p(d.getHours())}:${p(d.getMinutes())}`;
}

/** The optional due: a datetime, or "in 30m / 2h / 1d" buttons that fill it. */
function DueField({ value, onChange, now }: { value: string; onChange: (v: string) => void; now: number }) {
  const rel: [string, number][] = [
    ['+30m', HOUR / 2],
    ['+2h', 2 * HOUR],
    ['+1d', 24 * HOUR],
  ];
  return (
    <div className="flex flex-col gap-1">
      <span className="text-[12.5px] text-slate-400">Due (optional)</span>
      <div className="flex flex-wrap items-center gap-2">
        <input
          type="datetime-local"
          aria-label="Due"
          value={value}
          onChange={(e) => onChange(e.target.value)}
          className={inputCls}
        />
        {rel.map(([label, ms]) => (
          <button key={label} type="button" onClick={() => onChange(toLocalInput(new Date(now + ms)))} className={`${btnGhost} px-2.5`}>
            {label}
          </button>
        ))}
        {value && (
          <button type="button" onClick={() => onChange('')} className="text-[12.5px] text-slate-400 hover:text-slate-200">
            clear
          </button>
        )}
      </div>
    </div>
  );
}

const dueIso = (v: string): string | undefined => {
  if (!v) return undefined;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? new Date(t).toISOString() : undefined;
};

export function AddDialog({
  projectId,
  slackOk,
  now,
  onClose,
}: {
  projectId: string;
  /** Briefing applies to this project: the Slack link form is offered. */
  slackOk: boolean;
  now: number;
  onClose: () => void;
}) {
  const [mode, setMode] = useState<'typed' | 'slack'>('typed');
  const [text, setText] = useState('');
  const [url, setUrl] = useState('');
  const [due, setDue] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const ready = mode === 'typed' ? text.trim() !== '' : url.trim() !== '';

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!ready) return;
    setSaving(true);
    setError(null);
    const dueAt = dueIso(due);
    const err =
      mode === 'typed'
        ? await post('/api/desk/items', { projectId, text: text.trim(), dueAt })
        : await post('/api/desk/slack', { projectId, url: url.trim(), dueAt });
    setSaving(false);
    if (err) setError(err);
    else onClose();
  };

  const tab = (m: 'typed' | 'slack', label: string): React.ReactNode => (
    <button
      type="button"
      aria-pressed={mode === m}
      onClick={() => setMode(m)}
      className={`rounded-md border px-3 py-1.5 text-[13px] ${
        mode === m ? 'border-indigo-500 bg-indigo-950 text-indigo-100' : 'border-slate-700 text-slate-300 hover:bg-slate-800'
      }`}
    >
      {label}
    </button>
  );

  return (
    <Modal label="Add to Desk" onClose={onClose}>
      <h2 className="m-0 text-[15px] font-bold">Add to Desk</h2>
      {slackOk && (
        <div role="group" aria-label="Kind" className="flex gap-2">
          {tab('typed', 'Typed')}
          {tab('slack', 'Slack link')}
        </div>
      )}
      <form onSubmit={save} className="flex flex-col gap-3.5">
        {mode === 'typed' ? (
          <label className="flex flex-col gap-1">
            <span className="text-[12.5px] text-slate-400">What needs you (first line is the title, the rest is why)</span>
            <textarea
              rows={4}
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder="Reply to the design review"
              className={`${inputCls} resize-y`}
            />
          </label>
        ) : (
          <label className="flex flex-col gap-1">
            <span className="text-[12.5px] text-slate-400">Slack message link</span>
            <input
              type="url"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder="https://team.slack.com/archives/C123/p1700000000123456"
              className={inputCls}
            />
          </label>
        )}
        <DueField value={due} onChange={setDue} now={now} />
        <p className="m-0 text-[12.5px] text-slate-500">
          {mode === 'typed'
            ? 'With a due time it is an ask that escalates; without one it sits in Worth knowing.'
            : 'The message is read through the Slack token. A card of the same thread gets the link as evidence instead of a second card.'}
        </p>
        {error && (
          <p role="alert" className="m-0 text-[12.5px] text-red-400">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || !ready}
            className="rounded-md border border-indigo-600 bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50 focus:outline-hidden focus-visible:ring-2 focus-visible:ring-indigo-300"
          >
            {saving ? 'Adding…' : 'Add'}
          </button>
        </div>
      </form>
    </Modal>
  );
}

/** Edit a typed item's text. Its due changes with "Due…". */
export function EditDialog({ item, onClose }: { item: BriefingItemDoc; onClose: () => void }) {
  const [text, setText] = useState(item.why ? `${item.title}\n${item.why}` : item.title);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const save = async (e: React.FormEvent): Promise<void> => {
    e.preventDefault();
    if (!text.trim()) return;
    setSaving(true);
    setError(null);
    const err = await fetch('/api/desk/items', {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ uid: item.uid, text: text.trim() }),
    })
      .then(async (r) => (r.ok ? null : (((await r.json().catch(() => ({}))) as { error?: string }).error ?? `failed (${r.status})`)))
      .catch(() => 'Request failed — is the board server still running?');
    setSaving(false);
    if (err) setError(err);
    else onClose();
  };

  return (
    <Modal label="Edit item" onClose={onClose}>
      <h2 className="m-0 text-[15px] font-bold">Edit</h2>
      <form onSubmit={save} className="flex flex-col gap-3.5">
        <label className="flex flex-col gap-1">
          <span className="text-[12.5px] text-slate-400">First line is the title, the rest is why</span>
          <textarea rows={4} value={text} onChange={(e) => setText(e.target.value)} className={`${inputCls} resize-y`} />
        </label>
        {error && (
          <p role="alert" className="m-0 text-[12.5px] text-red-400">
            {error}
          </p>
        )}
        <div className="flex justify-end gap-2">
          <button type="button" onClick={onClose} className={btnGhost}>
            Cancel
          </button>
          <button
            type="submit"
            disabled={saving || !text.trim()}
            className="rounded-md border border-indigo-600 bg-indigo-600 px-4 py-2 font-semibold text-white hover:bg-indigo-500 disabled:opacity-50"
          >
            {saving ? 'Saving…' : 'Save'}
          </button>
        </div>
      </form>
    </Modal>
  );
}
