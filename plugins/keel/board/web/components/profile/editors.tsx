'use client';
// The inline editors of Settings → "Profile and this Mac": a text, a yes/no, a list (one per
// line), a list of prompt files picked from the plugins switched on in the project, and the
// profile's sources. Each holds a draft and hands the finished value to `onSave`; the page runs
// the edit (`keel project`) and passes back what a refusal said as `failure`, shown under the editor.
import { useState } from 'react';
import { formToSource, linesToList, parseRef, sourceToForm, type Failure, type SourceForm } from '@/lib/profileModel';

export const inputCls =
  'w-full rounded-sm border border-slate-700 bg-slate-800 px-3 py-2 text-sm text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden';
export const primaryBtn = 'rounded-sm bg-indigo-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50';
export const ghostBtn = 'rounded-sm bg-slate-800 px-2 py-1 text-xs font-medium text-slate-200 hover:bg-slate-700 disabled:opacity-50';

/** What a refused (or failed) edit said, under the editor that made it: the message, then each problem. */
export function FailureNote({ failure }: { failure: Failure | null }) {
  if (!failure) return null;
  return (
    <div role="alert" className={`mt-2 rounded-sm border px-3 py-2 text-xs ${failure.kind === 'refused' ? 'border-amber-800 bg-amber-950/40 text-amber-200' : 'border-red-900 bg-red-950/40 text-red-300'}`}>
      <p>{failure.message}</p>
      {failure.problems.length > 0 && (
        <ul className="mt-1 list-disc space-y-0.5 pl-4">
          {failure.problems.map((p) => (
            <li key={p}>{p}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Frame({
  children,
  busy,
  failure,
  onSave,
  onCancel,
  saveLabel = 'Save',
}: {
  children: React.ReactNode;
  busy: boolean;
  failure: Failure | null;
  onSave: () => void;
  onCancel: () => void;
  saveLabel?: string;
}) {
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        onSave();
      }}
      className="mt-2"
    >
      {children}
      <FailureNote failure={failure} />
      <div className="mt-2 flex gap-2">
        <button type="submit" disabled={busy} className={primaryBtn}>
          {busy ? 'Saving…' : saveLabel}
        </button>
        <button type="button" onClick={onCancel} disabled={busy} className={ghostBtn}>
          Cancel
        </button>
      </div>
    </form>
  );
}

interface EditorProps<T> {
  initial: T;
  busy: boolean;
  failure: Failure | null;
  onCancel: () => void;
}

export function TextEditor({
  initial,
  placeholder,
  label,
  mono = true,
  hint,
  onSave,
  ...rest
}: EditorProps<string> & { placeholder?: string; label: string; mono?: boolean; hint?: string; onSave: (v: string) => void }) {
  const [text, setText] = useState(initial);
  return (
    <Frame {...rest} onSave={() => onSave(text.trim())}>
      <input
        type="text"
        aria-label={label}
        value={text}
        autoFocus
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className={`${inputCls} ${mono ? 'font-mono' : ''}`}
      />
      {hint && <p className="mt-1 text-[11px] text-slate-500">{hint}</p>}
    </Frame>
  );
}

export function BoolEditor({ initial, label, onSave, ...rest }: EditorProps<boolean> & { label: string; onSave: (v: boolean) => void }) {
  const [on, setOn] = useState(initial);
  return (
    <Frame {...rest} onSave={() => onSave(on)}>
      <label className="flex items-center gap-2 text-sm text-slate-200">
        <input type="checkbox" checked={on} onChange={(e) => setOn(e.target.checked)} className="h-4 w-4 accent-indigo-500" />
        {label}
      </label>
    </Frame>
  );
}

export function ListEditor({
  initial,
  label,
  placeholder,
  hint,
  onSave,
  ...rest
}: EditorProps<string[]> & { label: string; placeholder?: string; hint?: string; onSave: (v: string[]) => void }) {
  const [text, setText] = useState(initial.join('\n'));
  return (
    <Frame {...rest} onSave={() => onSave(linesToList(text))}>
      <textarea
        aria-label={label}
        value={text}
        autoFocus
        rows={Math.min(10, Math.max(3, text.split('\n').length + 1))}
        spellCheck={false}
        onChange={(e) => setText(e.target.value)}
        placeholder={placeholder}
        className={`${inputCls} font-mono`}
      />
      <p className="mt-1 text-[11px] text-slate-500">{hint ?? 'One per line. Saving an empty list removes the setting.'}</p>
    </Frame>
  );
}

/** The `.md` files of the plugins switched on in the project (GET /api/profile/files). */
export type PromptChoices = { plugin: string; files: string[] }[];

/**
 * A list of prompt files (`<plugin>:<path>`), picked from the `.md` files of the plugins switched on in
 * the project: add one from the picker, move or remove the chosen ones. The order is the order they are
 * loaded in. A chosen file the picker doesn't offer (its plugin is off here, the file is gone) is marked,
 * and `keel project` refuses the save while it doesn't resolve.
 */
export function RefsEditor({
  initial,
  choices,
  choicesError,
  label,
  onSave,
  ...rest
}: EditorProps<string[]> & { choices: PromptChoices | null; choicesError: string | null; label: string; onSave: (v: string[]) => void }) {
  const [refs, setRefs] = useState(initial);
  const offered = new Set((choices ?? []).flatMap((c) => c.files.map((f) => `${c.plugin}:${f}`)));
  const move = (i: number, d: -1 | 1): void =>
    setRefs((r) => {
      const next = [...r];
      const j = i + d;
      if (j < 0 || j >= next.length) return r;
      [next[i], next[j]] = [next[j], next[i]];
      return next;
    });
  return (
    <Frame {...rest} onSave={() => onSave(refs)}>
      {refs.length === 0 ? (
        <p className="text-xs text-slate-500">None chosen.</p>
      ) : (
        <ul className="space-y-1">
          {refs.map((ref, i) => {
            const known = choices === null || offered.has(ref);
            return (
              <li key={ref} className="flex items-center gap-2 rounded-sm border border-slate-800 bg-slate-950/40 px-2 py-1">
                <code className="min-w-0 flex-1 break-all text-xs text-slate-200">{ref}</code>
                {!known && <span className="shrink-0 text-[11px] text-amber-400">not found in a plugin switched on here</span>}
                <button type="button" aria-label={`Move ${ref} up`} disabled={i === 0} onClick={() => move(i, -1)} className={ghostBtn}>
                  ↑
                </button>
                <button type="button" aria-label={`Move ${ref} down`} disabled={i === refs.length - 1} onClick={() => move(i, 1)} className={ghostBtn}>
                  ↓
                </button>
                <button type="button" aria-label={`Remove ${ref}`} onClick={() => setRefs((r) => r.filter((x) => x !== ref))} className={ghostBtn}>
                  Remove
                </button>
              </li>
            );
          })}
        </ul>
      )}
      <div className="mt-2">
        <label className="sr-only" htmlFor={`pick-${label}`}>
          Add a file
        </label>
        <select
          id={`pick-${label}`}
          value=""
          disabled={!choices}
          onChange={(e) => {
            const v = e.target.value;
            if (v && !refs.includes(v)) setRefs((r) => [...r, v]);
          }}
          className="w-full rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 text-sm text-slate-100 focus:border-indigo-500 focus:outline-hidden disabled:opacity-50"
        >
          <option value="">{choices ? 'Add a file from a plugin switched on here…' : choicesError ? 'Could not list the files' : 'Listing the files…'}</option>
          {(choices ?? []).map((c) => {
            const free = c.files.filter((f) => !refs.includes(`${c.plugin}:${f}`));
            return free.length === 0 ? null : (
              <optgroup key={c.plugin} label={c.plugin}>
                {free.map((f) => (
                  <option key={f} value={`${c.plugin}:${f}`}>
                    {c.plugin}:{f}
                  </option>
                ))}
              </optgroup>
            );
          })}
        </select>
        {choicesError && <p className="mt-1 text-[11px] text-red-400">{choicesError}</p>}
      </div>
    </Frame>
  );
}

/** The profile's sources: name, what each can do, how it recognises an item, the command that starts one. */
export function SourcesEditor({ initial, onSave, ...rest }: EditorProps<unknown[]> & { onSave: (v: unknown[]) => void }) {
  const [rows, setRows] = useState<SourceForm[]>(initial.map(sourceToForm));
  const set = (i: number, patch: Partial<SourceForm>): void => setRows((r) => r.map((x, j) => (j === i ? { ...x, ...patch } : x)));
  return (
    <Frame {...rest} onSave={() => onSave(rows.filter((r) => r.name.trim() || r.can.trim() || r.recognises.trim() || r.start.trim()).map(formToSource))}>
      <ul className="space-y-3">
        {rows.map((r, i) => (
          <li key={i} className="rounded-sm border border-slate-800 bg-slate-950/40 p-3">
            <div className="grid gap-2 sm:grid-cols-2">
              <label className="block text-[11px] text-slate-400">
                Name
                <input aria-label={`Source ${i + 1} name`} value={r.name} onChange={(e) => set(i, { name: e.target.value })} placeholder="linear" className={`${inputCls} mt-0.5 font-mono`} />
              </label>
              <label className="block text-[11px] text-slate-400">
                Can (comma-separated)
                <input aria-label={`Source ${i + 1} can`} value={r.can} onChange={(e) => set(i, { can: e.target.value })} placeholder="start, context, status, updates" className={`${inputCls} mt-0.5 font-mono`} />
              </label>
              <label className="block text-[11px] text-slate-400 sm:col-span-2">
                Recognises (a regular expression)
                <input aria-label={`Source ${i + 1} recognises`} value={r.recognises} onChange={(e) => set(i, { recognises: e.target.value })} className={`${inputCls} mt-0.5 font-mono`} />
              </label>
              <label className="block text-[11px] text-slate-400 sm:col-span-2">
                Start (a command a plugin declares, <code>&lt;plugin&gt;:&lt;command&gt;</code>)
                <input aria-label={`Source ${i + 1} start`} value={r.start} onChange={(e) => set(i, { start: e.target.value })} placeholder="keel:start-ticket" className={`${inputCls} mt-0.5 font-mono`} />
              </label>
            </div>
            <button type="button" onClick={() => setRows((x) => x.filter((_, j) => j !== i))} className={`${ghostBtn} mt-2`}>
              Remove source
            </button>
          </li>
        ))}
      </ul>
      <button type="button" onClick={() => setRows((r) => [...r, { name: '', can: '', recognises: '', start: '' }])} className={`${ghostBtn} mt-2`}>
        Add a source
      </button>
    </Frame>
  );
}

/** A prompt reference as a clickable name that opens the file. */
export function RefName({ ref_, onView }: { ref_: string; onView?: (ref: string) => void }) {
  const ok = parseRef(ref_) !== null;
  return (
    <span className="inline-flex items-center gap-2">
      <code className={`break-all text-xs ${ok ? 'text-slate-200' : 'text-amber-300'}`}>{ref_}</code>
      {onView && ok && (
        <button type="button" onClick={() => onView(ref_)} className="shrink-0 text-[11px] text-indigo-400 hover:text-indigo-300">
          View
        </button>
      )}
    </span>
  );
}
