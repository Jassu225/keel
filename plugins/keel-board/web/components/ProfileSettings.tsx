'use client';
// Settings → Project settings → "Profile and this Mac" (docs/project-layers.md).
//
// One project's setup, a row per setting, each with the layer it lives in:
//   profile  keelProfile: ticket prefixes, worktree, rules, sources, master, review, knowledge.
//            Shared by every Mac, the newest edit wins. Edited with `keel-project profile set|unset`.
//   store    the shared settings (the other sections of this page carry the badge too); here
//            `settings.plugins` read-only, since the plugins own those values.
//   device   this Mac's folders and overrides (`worktree.dir`, `knowledge.path`, `plugins.*`), shown
//            only here, on this Mac's own board. Edited with `keel-project override set|unset`.
// An override that wins over the profile (or the store) says so on its row: "Worktree folder:
// ~/wt/x · device (overrides profile: ../x-worktree)".
//
// Every edit is a `keel-project` run in the project's folder (POST /api/profile): the board never
// writes projects.json. A refused edit (it would fail the profile's checks) shows its problems under
// the row. The daemon sends the edit to the store and brings other Macs' in; "Profile updated by B,
// 2m ago" reads the store's stamp. Earlier versions (the newest ten) can be restored.
import { useCallback, useEffect, useRef, useState } from 'react';
import { agoText, deviceLabel } from '@/components/DeviceChip';
import { LayerBadge } from '@/components/LayerBadge';
import { ModalDialog } from '@/components/ui/ModalDialog';
import {
  BoolEditor,
  FailureNote,
  ListEditor,
  RefName,
  RefsEditor,
  SourcesEditor,
  TextEditor,
  ghostBtn,
  primaryBtn,
  type PromptChoices,
} from '@/components/profile/editors';
import { useShared } from '@/lib/boardData';
import {
  isObject,
  pluginSettingRows,
  restoreChanges,
  shownValue,
  showScalar,
  valueAt,
  type EditRequest,
  type Failure,
  type Json,
  type Layer,
  type ProfileVersion,
} from '@/lib/profileModel';
import { projectEntry } from '@/lib/projectSettings';
import type { DeviceDoc } from '@/lib/types';

// ── what /api/profile answers ───────────────────────────────────────────────

interface LocalData {
  local: true;
  kind: 'new' | 'legacy' | 'none';
  profile: Json | null;
  legacy: { plugin: string; file: string } | null;
  overrides: Record<string, string>;
  settings: Json | null;
  roots: string[];
  updatedAt: string | null;
  updatedBy: string | null;
  problems: string[];
  events: { plugin: string; before?: string; after?: string }[];
  plugins: { name: string; found: boolean }[];
}
interface RemoteData {
  local: false;
  reason: string;
}
type Data = (LocalData | RemoteData) & { projectId: string };

type FieldKind = 'text' | 'bool' | 'list' | 'refs' | 'sources';

/** What every row needs from the page. */
interface Ctx {
  projectId: string;
  /** keelProfile as stored (a legacy profile.json's content when it is legacy; the store's copy for a project this Mac doesn't follow). */
  profile: Json | null;
  overrides: Record<string, string>;
  /** This Mac follows the project: it has folders, device values and `keel-project` to edit with. */
  local: boolean;
  /** Profile rows can be edited (this Mac follows the project and it is not on the legacy shape). */
  editable: boolean;
  editing: string | null;
  setEditing: (key: string | null) => void;
  busy: boolean;
  failure: Failure | null;
  send: (req: EditRequest) => Promise<boolean>;
  choices: PromptChoices | null;
  choicesError: string | null;
  loadChoices: () => void;
  view: ((ref: string) => void) | undefined;
}

// ── a prompt file, read-only ────────────────────────────────────────────────

function PromptFileView({ projectId, reference, onClose }: { projectId: string; reference: string; onClose: () => void }) {
  const [state, setState] = useState<{ text: string; truncated: boolean } | { error: string } | null>(null);
  useEffect(() => {
    let live = true;
    void (async () => {
      try {
        const r = await fetch(`/api/profile/file?project=${encodeURIComponent(projectId)}&ref=${encodeURIComponent(reference)}`, { cache: 'no-store' });
        const d = (await r.json().catch(() => ({}))) as { text?: string; truncated?: boolean; error?: string };
        if (!live) return;
        setState(r.ok && typeof d.text === 'string' ? { text: d.text, truncated: d.truncated === true } : { error: d.error ?? `could not read it (${r.status})` });
      } catch {
        if (live) setState({ error: 'could not reach the board server' });
      }
    })();
    return () => {
      live = false;
    };
  }, [projectId, reference]);
  return (
    <ModalDialog title={<code className="break-all text-xs">{reference}</code>} onCancel={onClose}>
      {!state ? (
        <p className="text-xs text-slate-400">Reading…</p>
      ) : 'error' in state ? (
        <p role="alert" className="text-xs text-red-400">
          {state.error}
        </p>
      ) : (
        <>
          <pre className="max-h-[55vh] overflow-auto whitespace-pre-wrap break-words rounded-sm border border-slate-800 bg-slate-950 p-3 text-xs text-slate-200">{state.text}</pre>
          {state.truncated && <p className="mt-1 text-[11px] text-amber-400">Only the first part of this file is shown.</p>}
        </>
      )}
      <div className="mt-3 flex items-center justify-between">
        <span className="text-[11px] text-slate-500">Read-only: a plugin&apos;s file.</span>
        <button type="button" onClick={onClose} className={ghostBtn}>
          Close
        </button>
      </div>
    </ModalDialog>
  );
}

// ── rows ────────────────────────────────────────────────────────────────────

function Group({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="mt-5">
      <h3 className="text-[11px] font-semibold uppercase tracking-wide text-slate-500">{title}</h3>
      <ul className="mt-1 divide-y divide-slate-800">{children}</ul>
    </div>
  );
}

function Row({
  label,
  layers,
  actions,
  children,
  editor,
  note,
}: {
  label: string;
  layers: Layer[];
  actions?: React.ReactNode;
  children: React.ReactNode;
  editor?: React.ReactNode;
  note?: React.ReactNode;
}) {
  return (
    <li className="py-3">
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="text-xs font-medium text-slate-300">{label}</span>
        {layers.map((l) => (
          <LayerBadge key={l} layer={l} />
        ))}
        <span className="ml-auto flex flex-wrap gap-1">{actions}</span>
      </div>
      <div className="mt-1 text-sm text-slate-100">{children}</div>
      {note && <p className="mt-1 text-[11px] text-slate-500">{note}</p>}
      {editor}
    </li>
  );
}

const Muted = ({ children }: { children: React.ReactNode }) => <span className="text-xs text-slate-500">{children}</span>;
const Code = ({ children }: { children: React.ReactNode }) => <code className="break-all text-xs text-slate-200">{children}</code>;

function ValueView({ kind, value, c }: { kind: FieldKind; value: unknown; c: Ctx }) {
  if (value === undefined || value === null || value === '' || (Array.isArray(value) && value.length === 0)) return <Muted>not set</Muted>;
  switch (kind) {
    case 'text':
      return <Code>{showScalar(value)}</Code>;
    case 'bool':
      return <span className="text-sm">{value === true ? 'Yes' : value === false ? 'No' : showScalar(value)}</span>;
    case 'list':
      return (
        <span className="flex flex-wrap gap-1">
          {(Array.isArray(value) ? value : [value]).map((x, i) => (
            <code key={`${String(x)}${i}`} className="rounded-sm bg-slate-800 px-1.5 py-0.5 text-xs text-slate-200">
              {showScalar(x)}
            </code>
          ))}
        </span>
      );
    case 'refs':
      return (
        <ul className="space-y-0.5">
          {(Array.isArray(value) ? value : [value]).map((x, i) => (
            <li key={`${String(x)}${i}`}>
              <RefName ref_={String(x)} onView={c.view} />
            </li>
          ))}
        </ul>
      );
    case 'sources':
      return (
        <ul className="space-y-1.5">
          {(Array.isArray(value) ? value : []).map((s, i) => {
            const o = isObject(s) ? s : {};
            const can = Array.isArray(o.can) ? o.can.join(', ') : '';
            return (
              <li key={`${String(o.name)}${i}`} className="rounded-sm border border-slate-800 bg-slate-950/40 px-2 py-1">
                <span className="text-xs font-medium text-slate-100">{showScalar(o.name)}</span>
                {can && <span className="ml-2 text-[11px] text-slate-400">can: {can}</span>}
                {typeof o.start === 'string' && (
                  <span className="ml-2 text-[11px] text-slate-400">
                    start: <code className="text-slate-300">{o.start}</code>
                  </span>
                )}
                {typeof o.recognises === 'string' && (
                  <p className="mt-0.5 truncate text-[11px] text-slate-500" title={o.recognises}>
                    recognises: <code>{o.recognises}</code>
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      );
  }
}

/** One field of the profile, with its editor, and (for a path an override can replace) this Mac's override. */
function FieldRow({
  c,
  path,
  label,
  kind,
  overridable = false,
  placeholder,
  hint,
  note,
}: {
  c: Ctx;
  path: string;
  label: string;
  kind: FieldKind;
  overridable?: boolean;
  placeholder?: string;
  hint?: string;
  note?: string;
}) {
  const own = valueAt(c.profile, path);
  const shown = overridable ? shownValue(c.profile, c.overrides, path) : { value: own, from: own === undefined ? ('none' as const) : ('profile' as const) };
  const overridden = shown.from === 'device';
  const editingProfile = c.editing === path;
  const overrideKey = `override:${path}`;
  const editingOverride = c.editing === overrideKey;
  const canOverride = overridable && c.local && c.editable;
  const done = (): void => c.setEditing(null);
  const common = { busy: c.busy, failure: c.failure, onCancel: done };

  const saveProfile = (v: unknown): void => {
    const empty = v === '' || (Array.isArray(v) && v.length === 0);
    void c.send(empty ? { action: 'unset', path } : { action: 'set', path, value: v });
  };

  const actions = (
    <>
      {c.editable && !editingProfile && (
        <button
          type="button"
          disabled={c.busy}
          onClick={() => {
            if (kind === 'refs') c.loadChoices();
            c.setEditing(path);
          }}
          className={ghostBtn}
          aria-label={`Edit ${label}`}
        >
          Edit
        </button>
      )}
      {kind === 'bool' && c.editable && own !== undefined && (
        <button type="button" disabled={c.busy} onClick={() => void c.send({ action: 'unset', path })} className={ghostBtn} aria-label={`Remove ${label} from the profile`}>
          Unset
        </button>
      )}
      {canOverride && !editingOverride && (
        <button type="button" disabled={c.busy} onClick={() => c.setEditing(overrideKey)} className={ghostBtn} aria-label={`${overridden ? 'Change' : 'Set'} this Mac's ${label}`}>
          {overridden ? 'Change override' : 'Override here'}
        </button>
      )}
      {canOverride && overridden && (
        <button type="button" disabled={c.busy} onClick={() => void c.send({ action: 'override-unset', key: path })} className={ghostBtn} aria-label={`Remove this Mac's ${label}`}>
          Remove override
        </button>
      )}
    </>
  );

  const editor = editingProfile ? (
    kind === 'text' ? (
      <TextEditor {...common} label={label} initial={typeof own === 'string' ? own : ''} placeholder={placeholder} hint={hint} onSave={saveProfile} />
    ) : kind === 'bool' ? (
      <BoolEditor {...common} label={label} initial={own === true} onSave={saveProfile} />
    ) : kind === 'list' ? (
      <ListEditor {...common} label={label} initial={Array.isArray(own) ? own.map(String) : []} placeholder={placeholder} hint={hint} onSave={saveProfile} />
    ) : kind === 'refs' ? (
      <RefsEditor {...common} label={label} initial={Array.isArray(own) ? own.map(String) : []} choices={c.choices} choicesError={c.choicesError} onSave={saveProfile} />
    ) : (
      <SourcesEditor {...common} initial={Array.isArray(own) ? own : []} onSave={saveProfile} />
    )
  ) : editingOverride ? (
    <TextEditor
      {...common}
      label={`${label} on this Mac`}
      initial={typeof c.overrides[path] === 'string' ? c.overrides[path] : ''}
      placeholder={placeholder}
      hint="Only this Mac uses this value. It never reaches the store or another Mac."
      onSave={(v) => void c.send(v ? { action: 'override-set', key: path, value: v } : { action: 'override-unset', key: path })}
    />
  ) : null;

  return (
    <Row label={label} layers={overridable && overridden ? ['profile', 'device'] : ['profile']} actions={actions} editor={editor} note={note}>
      {overridden ? (
        <span>
          <Code>{showScalar(shown.value)}</Code>
          <span className="text-xs text-slate-400">
            {' · '}device (overrides profile: {shown.overridden === undefined ? 'not set' : <Code>{showScalar(shown.overridden)}</Code>})
          </span>
        </span>
      ) : (
        <ValueView kind={kind} value={shown.value} c={c} />
      )}
    </Row>
  );
}

// ── the section ─────────────────────────────────────────────────────────────

export function ProfileSettings({ projectId }: { projectId: string }) {
  const { board, now } = useShared();
  const project = board.projects.find((p) => p.uid === projectId) ?? null;
  const storeStamp = project?.profileUpdatedAt ?? '';

  const [data, setData] = useState<Data | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const shown = useRef(projectId);
  shown.current = projectId;

  const load = useCallback(async (): Promise<void> => {
    try {
      const r = await fetch(`/api/profile?project=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
      const d = (await r.json().catch(() => ({}))) as (LocalData | RemoteData) & { error?: string };
      if (shown.current !== projectId) return;
      if (!r.ok) return setLoadError(d.error ?? `could not read the profile (${r.status})`);
      setLoadError(null);
      setData({ ...d, projectId } as Data);
    } catch {
      if (shown.current === projectId) setLoadError('Could not reach the board server.');
    }
  }, [projectId]);

  // Reload when the project changes, and when the store's profile does (another Mac's edit, or this one's arriving).
  useEffect(() => {
    void load();
  }, [load, storeStamp]);

  const current = data?.projectId === projectId ? data : null;
  const local = current?.local === true ? current : null;

  // ── editing ──
  const [editing, setEditingState] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<Failure | null>(null);
  const setEditing = (key: string | null): void => {
    setEditingState(key);
    setFailure(null);
  };
  useEffect(() => {
    setEditingState(null);
    setFailure(null);
  }, [projectId]);

  const send = async (req: EditRequest): Promise<boolean> => {
    setBusy(true);
    setFailure(null);
    try {
      const r = await fetch('/api/profile', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, ...req }),
      });
      const d = (await r.json().catch(() => ({}))) as { ok?: boolean; kind?: 'refused' | 'error'; message?: string; problems?: string[]; error?: string };
      if (!r.ok) {
        setFailure({ kind: d.kind ?? 'error', message: d.message ?? d.error ?? `the edit failed (${r.status})`, problems: Array.isArray(d.problems) ? d.problems : [] });
        return false;
      }
      setEditingState(null);
      await load();
      return true;
    } catch {
      setFailure({ kind: 'error', message: 'Could not reach the board server.', problems: [] });
      return false;
    } finally {
      setBusy(false);
    }
  };

  // ── the prompt-file picker's choices, listed when a picker first opens ──
  const [choices, setChoices] = useState<PromptChoices | null>(null);
  const [choicesError, setChoicesError] = useState<string | null>(null);
  const loadChoices = (): void => {
    setChoicesError(null);
    void (async () => {
      try {
        const r = await fetch(`/api/profile/files?project=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
        const d = (await r.json().catch(() => ({}))) as { plugins?: PromptChoices; error?: string };
        if (shown.current !== projectId) return;
        if (r.ok && Array.isArray(d.plugins)) setChoices(d.plugins);
        else setChoicesError(d.error ?? `could not list the files (${r.status})`);
      } catch {
        setChoicesError('Could not reach the board server.');
      }
    })();
  };
  useEffect(() => setChoices(null), [projectId]);

  const [viewing, setViewing] = useState<string | null>(null);

  // ── versions ──
  const [versions, setVersions] = useState<ProfileVersion[] | null>(null);
  const [versionsError, setVersionsError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setVersions(null);
    void (async () => {
      try {
        const r = await fetch(`/api/profile/versions?project=${encodeURIComponent(projectId)}`, { cache: 'no-store' });
        const d = (await r.json().catch(() => ({}))) as { versions?: ProfileVersion[]; error?: string };
        if (!live) return;
        if (r.ok && Array.isArray(d.versions)) {
          setVersions(d.versions);
          setVersionsError(null);
        } else setVersionsError(d.error ?? `could not read the versions (${r.status})`);
      } catch {
        if (live) setVersionsError('Could not reach the board server.');
      }
    })();
    return () => {
      live = false;
    };
  }, [projectId, storeStamp]);

  const [restoring, setRestoring] = useState<ProfileVersion | null>(null);
  const [restoreBusy, setRestoreBusy] = useState(false);
  const [restoreMsg, setRestoreMsg] = useState<{ ok: boolean; text: string; failure?: Failure } | null>(null);
  const restore = async (v: ProfileVersion): Promise<void> => {
    setRestoreBusy(true);
    try {
      const r = await fetch('/api/profile/restore', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId, uid: v.uid }),
      });
      const d = (await r.json().catch(() => ({}))) as {
        ok?: boolean;
        kind?: 'refused' | 'error';
        message?: string;
        problems?: string[];
        error?: string;
      };
      if (r.ok && d.ok) {
        setRestoreMsg({ ok: true, text: 'Restored.' });
        await load();
      } else {
        setRestoreMsg({ ok: false, text: 'Nothing was changed.', failure: { kind: d.kind ?? 'error', message: d.message ?? d.error ?? `the restore failed (${r.status})`, problems: d.problems ?? [] } });
        await load();
      }
    } catch {
      setRestoreMsg({ ok: false, text: '', failure: { kind: 'error', message: 'Could not reach the board server.', problems: [] } });
    }
    setRestoring(null);
    setRestoreBusy(false);
  };

  // ── what to show ──
  const legacy = local?.kind === 'legacy';
  const profile: Json | null = local ? local.profile : (project?.profile ?? null);
  const overrides = local && !legacy ? local.overrides : {};
  const editable = !!local && !legacy;
  const c: Ctx = {
    projectId,
    profile,
    overrides,
    local: !!local,
    editable,
    editing,
    setEditing,
    busy,
    failure,
    send,
    choices,
    choicesError,
    loadChoices,
    view: local ? setViewing : undefined,
  };

  const devices: DeviceDoc[] = board.devices;
  const nameOf = (id: string): string => {
    const d = devices.find((x) => x.deviceId === id);
    return (d?.label || deviceLabel(d, id)) + (id === board.self ? ' (this Mac)' : '');
  };
  const at = project?.profileUpdatedAt ?? local?.updatedAt ?? null;
  const by = project?.profileUpdatedBy ?? local?.updatedBy ?? null;

  const storePlugins = (() => {
    const own = projectEntry((board.settings ?? {}) as unknown as Json, projectId)?.plugins;
    return own !== undefined ? own : local?.settings?.plugins;
  })();
  const pluginRows = pluginSettingRows(storePlugins, local ? overrides : {});
  const [newKey, setNewKey] = useState('');
  const [newValue, setNewValue] = useState('');

  return (
    <section className="mt-6 rounded-lg border border-slate-800 bg-slate-900 p-5" aria-labelledby="profile-settings" id="profile">
      <h2 id="profile-settings" className="text-sm font-semibold text-slate-200">
        Profile and this Mac
      </h2>
      <p className="mt-1 text-xs text-slate-400">
        This project&apos;s setup. <LayerBadge layer="profile" /> is shared by every Mac (the newest edit wins), <LayerBadge layer="store" /> is a shared setting
        kept in the store, and <LayerBadge layer="device" /> is this Mac&apos;s own and never leaves it. Edits are made with{' '}
        <code className="text-slate-300">keel-project</code>, the same as in a terminal.
      </p>

      {loadError && (
        <p role="alert" className="mt-3 text-xs text-red-400">
          {loadError}
        </p>
      )}
      {!current && !loadError && <p className="mt-3 text-xs text-slate-500">Reading the profile…</p>}

      {current && (
        <>
          <p className="mt-3 text-xs text-slate-300" data-testid="profile-updated">
            {profile && at && by ? (
              <>
                Profile updated by <span className="font-medium">{nameOf(by)}</span>, {agoText(at, now)}
              </>
            ) : profile ? (
              'This profile has not reached the store yet; the daemon sends it.'
            ) : (
              'No profile yet.'
            )}
          </p>

          {legacy && local?.legacy && (
            <p className="mt-2 rounded-sm border border-amber-800 bg-amber-950/40 px-3 py-2 text-xs text-amber-200" role="note">
              Uses <code>{local.legacy.plugin}/profile.json</code>; run <code>keel-project profile import</code> to move it here. Until then the fields below are
              read-only.
            </p>
          )}
          {!current.local && (
            <p className="mt-2 rounded-sm border border-slate-700 bg-slate-950/40 px-3 py-2 text-xs text-slate-300" role="note">
              This Mac does not follow this project, so it has no folder or overrides for it here. The profile below is the store&apos;s copy, read-only.
            </p>
          )}
          {local && local.problems.length > 0 && (
            <div role="alert" className="mt-2 rounded-sm border border-amber-800 bg-amber-950/40 px-3 py-2 text-xs text-amber-200">
              <p>This profile has problems on this Mac:</p>
              <ul className="mt-1 list-disc space-y-0.5 pl-4">
                {local.problems.map((p) => (
                  <li key={p}>{p}</li>
                ))}
              </ul>
            </div>
          )}

          <Group title="General">
            <FieldRow c={c} path="ticketPrefixes" label="Ticket prefixes" kind="list" placeholder="KAR" hint="Letters before a ticket number (KAR-123). One per line." />
            <FieldRow c={c} path="review.loop" label="Review loop" kind="text" placeholder="greploop" hint="The skill that loops a PR through review." />
            <FieldRow c={c} path="review.rerequest" label="Re-request review" kind="text" placeholder="@reviewer" />
            <FieldRow
              c={c}
              path="knowledge.path"
              label="Knowledge base folder"
              kind="text"
              overridable
              placeholder="~/git/knowledge"
              hint="A folder (~/ allowed). Never run, only read."
            />
          </Group>

          <Group title="Worktree">
            <FieldRow
              c={c}
              path="worktree.dir"
              label="Worktree folder"
              kind="text"
              overridable
              placeholder="../project-worktree"
              hint="Where new worktrees go (~/ allowed; relative to the checkout)."
            />
            <FieldRow c={c} path="worktree.ticket_names" label="Name worktrees after tickets" kind="bool" />
            <FieldRow
              c={c}
              path="worktree.copy"
              label="Copied into each new worktree"
              kind="list"
              placeholder=".env"
              hint="Paths inside the checkout: relative, no .. and no leading / or ~. One per line."
            />
            {local && (
              <li className="py-3">
                <div className="flex flex-wrap items-center gap-2">
                  <span className="text-xs font-medium text-slate-300">Setup scripts</span>
                  <span title="Declared by each plugin switched on in the project (events.worktree-setup in its keel-plugin.json), not by the profile" className="rounded-sm border border-slate-700 bg-slate-800 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-slate-400">
                    plugin
                  </span>
                </div>
                {local.events.length === 0 ? (
                  <p className="mt-1">
                    <Muted>No plugin switched on here answers a new worktree.</Muted>
                  </p>
                ) : (
                  <ul className="mt-1 space-y-1">
                    {local.events.map((e) => (
                      <li key={e.plugin} className="text-xs text-slate-300">
                        <span className="font-medium text-slate-100">{e.plugin}</span>
                        {e.before && (
                          <span className="ml-2 text-slate-400">
                            before: <code className="text-slate-300">{e.before}</code>
                          </span>
                        )}
                        {e.after && (
                          <span className="ml-2 text-slate-400">
                            after: <code className="text-slate-300">{e.after}</code>
                          </span>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                <p className="mt-1 text-[11px] text-slate-500">Read-only. A plugin runs these when it is switched on; the profile does not name them.</p>
              </li>
            )}
          </Group>

          <Group title="Rules">
            <FieldRow c={c} path="rules" label="Rules for every session" kind="refs" note="Prompt files of plugins switched on in this project, loaded in this order." />
          </Group>

          <Group title="Sources">
            <FieldRow c={c} path="sources" label="Sources" kind="sources" note="What the project's items come from, and what each can do. A start is a command a plugin declares." />
          </Group>

          <Group title="Master session">
            <FieldRow c={c} path="master.plugins" label="Master-only plugins" kind="list" placeholder="plugin-name" hint="Plugin names, one per line. Loaded in the master session only." />
            <FieldRow c={c} path="master.rules" label="Master-only rules" kind="refs" note="Loaded in the master session only, after the rules above." />
          </Group>

          <Group title="Plugin settings">
            {pluginRows.length === 0 && (
              <li className="py-3">
                <Muted>No plugin has stored a setting for this project.</Muted>
              </li>
            )}
            {pluginRows.map((row) => {
              const overridden = row.override !== undefined;
              const ek = `override:${row.key}`;
              const canOverride = !!local && !legacy;
              return (
                <Row
                  key={row.key}
                  label={row.key}
                  layers={row.store !== undefined && overridden ? ['store', 'device'] : row.store !== undefined ? ['store'] : ['device']}
                  actions={
                    canOverride && (
                      <>
                        {editing !== ek && (
                          <button type="button" disabled={busy} onClick={() => setEditing(ek)} className={ghostBtn} aria-label={`${overridden ? 'Change' : 'Set'} this Mac's ${row.key}`}>
                            {overridden ? 'Change override' : 'Override here'}
                          </button>
                        )}
                        {overridden && (
                          <button type="button" disabled={busy} onClick={() => void send({ action: 'override-unset', key: row.key })} className={ghostBtn} aria-label={`Remove this Mac's ${row.key}`}>
                            Remove override
                          </button>
                        )}
                      </>
                    )
                  }
                  editor={
                    editing === ek ? (
                      <TextEditor
                        busy={busy}
                        failure={failure}
                        onCancel={() => setEditing(null)}
                        label={`${row.key} on this Mac`}
                        initial={row.override ?? ''}
                        hint="Only this Mac uses this value."
                        onSave={(v) => void send(v ? { action: 'override-set', key: row.key, value: v } : { action: 'override-unset', key: row.key })}
                      />
                    ) : null
                  }
                >
                  {overridden ? (
                    <span>
                      <Code>{row.override}</Code>
                      <span className="text-xs text-slate-400">
                        {' · '}device (overrides store: {row.store === undefined ? 'not set' : <Code>{showScalar(row.store)}</Code>})
                      </span>
                    </span>
                  ) : (
                    <Code>{showScalar(row.store)}</Code>
                  )}
                </Row>
              );
            })}
            {local && !legacy && (
              <li className="py-3">
                <form
                  onSubmit={(e) => {
                    e.preventDefault();
                    if (!newKey.trim() || !newValue.trim()) return;
                    void send({ action: 'override-set', key: `plugins.${newKey.trim()}`, value: newValue.trim() }).then((ok) => {
                      if (ok) {
                        setNewKey('');
                        setNewValue('');
                      }
                    });
                  }}
                >
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-medium text-slate-300">Add an override on this Mac</span>
                    <LayerBadge layer="device" />
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2">
                    <span className="font-mono text-xs text-slate-500">plugins.</span>
                    <input aria-label="Plugin setting key" value={newKey} onChange={(e) => setNewKey(e.target.value)} placeholder="plugin.key" spellCheck={false} className="w-44 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden" />
                    <input aria-label="Plugin setting value" value={newValue} onChange={(e) => setNewValue(e.target.value)} placeholder="value" spellCheck={false} className="min-w-32 flex-1 rounded-sm border border-slate-700 bg-slate-800 px-2 py-1.5 font-mono text-xs text-slate-100 placeholder-slate-500 focus:border-indigo-500 focus:outline-hidden" />
                    <button type="submit" disabled={busy || !newKey.trim() || !newValue.trim()} className={primaryBtn}>
                      Add
                    </button>
                  </div>
                  {editing === null && <FailureNote failure={failure} />}
                  <p className="mt-1 text-[11px] text-slate-500">
                    The store&apos;s plugin settings are read-only here: the plugin owns them. An override is this Mac&apos;s own value for one key.
                  </p>
                </form>
              </li>
            )}
          </Group>

          {local && (
            <Group title="This Mac">
              <Row layers={['device']} label="Project folders">
                {local.roots.length === 0 ? (
                  <Muted>none</Muted>
                ) : (
                  <ul className="space-y-0.5">
                    {local.roots.map((r) => (
                      <li key={r}>
                        <Code>{r}</Code>
                      </li>
                    ))}
                  </ul>
                )}
              </Row>
            </Group>
          )}

          <Group title="Earlier versions">
            <li className="py-3">
              <p className="text-[11px] text-slate-500">
                The store keeps the newest ten versions of the profile. Restoring one sets the profile back to it (as a new edit, which can be restored too). A{' '}
                <span className="text-slate-300">replaced</span> version is an edit of yours that another Mac&apos;s newer profile overwrote before it was sent.
              </p>
              {versionsError && (
                <p role="alert" className="mt-2 text-xs text-red-400">
                  {versionsError}
                </p>
              )}
              {!versions && !versionsError && <p className="mt-2 text-xs text-slate-500">Reading the versions…</p>}
              {versions && versions.length === 0 && <p className="mt-2 text-xs text-slate-500">No earlier versions yet.</p>}
              {versions && versions.length > 0 && (
                <ul className="mt-2 space-y-1.5">
                  {versions.map((v) => {
                    const changes = restoreChanges(profile ?? {}, v.profile);
                    return (
                      <li key={v.uid} className="flex flex-wrap items-center gap-2 rounded-sm border border-slate-800 bg-slate-950/40 px-3 py-2 text-xs">
                        <span className="text-slate-200" title={v.updatedAt}>
                          {agoText(v.updatedAt, now)}
                        </span>
                        <span className="text-slate-400">{v.updatedBy ? nameOf(v.updatedBy) : 'unknown device'}</span>
                        {v.replaced && <span className="rounded-sm border border-amber-800 bg-amber-950 px-1.5 py-px text-[10px] font-medium uppercase tracking-wide text-amber-300">replaced</span>}
                        <span className="text-slate-500">{changes.length === 0 ? 'same as now' : `differs in ${changes.join(', ')}`}</span>
                        {editable && (
                          <button type="button" disabled={restoreBusy || changes.length === 0} onClick={() => setRestoring(v)} className={`${ghostBtn} ml-auto`} aria-label={`Restore the version from ${v.updatedAt}`}>
                            Restore
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {restoreMsg && (
                <div className="mt-2">
                  {restoreMsg.ok ? <p className="text-xs text-emerald-400">{restoreMsg.text}</p> : <FailureNote failure={restoreMsg.failure ? { ...restoreMsg.failure, message: `${restoreMsg.failure.message}${restoreMsg.text ? ` ${restoreMsg.text}` : ''}` } : null} />}
                </div>
              )}
            </li>
          </Group>
        </>
      )}

      {viewing && <PromptFileView projectId={projectId} reference={viewing} onClose={() => setViewing(null)} />}
      {restoring && (
        <ModalDialog title="Restore this version?" onCancel={() => (restoreBusy ? undefined : setRestoring(null))}>
          <p className="text-xs text-slate-300">
            The profile goes back to the version from {agoText(restoring.updatedAt, now)} by {restoring.updatedBy ? nameOf(restoring.updatedBy) : 'an unknown device'}. It changes:{' '}
            <span className="text-slate-100">{restoreChanges(profile ?? {}, restoring.profile).join(', ') || 'nothing'}</span>. Every Mac gets it, and the current profile is kept as a version.
          </p>
          <div className="mt-4 flex justify-end gap-2">
            <button type="button" disabled={restoreBusy} onClick={() => setRestoring(null)} className={ghostBtn}>
              Cancel
            </button>
            <button type="button" disabled={restoreBusy} onClick={() => void restore(restoring)} className={primaryBtn}>
              {restoreBusy ? 'Restoring…' : 'Restore'}
            </button>
          </div>
        </ModalDialog>
      )}
    </section>
  );
}
