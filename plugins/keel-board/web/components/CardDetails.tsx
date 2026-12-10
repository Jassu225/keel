'use client';
// components/CardDetails.tsx — a card's details, in a panel from the right.
//
// The ☰ on a card (its status ribbon) opens it. It shows what the keel
// plugin's `/keel-project` pane shows (phases with time engaged, Slack threads,
// PRs, the Linear ticket and what hangs off it, the worktree and workflow
// folder) plus what only the board knows (sessions, Inbox threads, reminders,
// backup). Its parts follow the same rule as the pane's: Linear and Slack only
// for a project whose profile names them (`projects/<id>.sources`).
//
// It opens over everything, the action panels included. An action started in
// it (back up, restore, remove) opens its stream panel, so the details close
// then and the stream shows. The open card is kept by uid at the board: the
// columns virtualize their cards, so a card's own state would not survive a
// scroll. The details close when the card goes (after a removal) and on Escape.
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import type { InboxAddress, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { useShared } from '@/lib/boardData';
import { uidOf } from '@/lib/projects';
import { cardDetails, formatMinutes, workflowLabel, type ThreadLink } from '@/lib/cardDetails';
import { AutoSwitch } from '@/components/AutoSwitch';
import { RemoveWorktree } from '@/components/RemoveWorktree';
import { TranscriptBackup } from '@/components/TranscriptBackup';
import { DeviceChip, deviceLabel, isDeviceStale } from '@/components/DeviceChip';
import { useStreams } from '@/components/StreamPanel';
import { CopyPath, InboxThreads, ReminderControls, absTime, relTime, statusColor } from '@/components/SessionCard';
import { isDone } from '@/lib/units';

const ACTIVE_WINDOW_MS = 5 * 60_000;

interface DetailsApi {
  openUid: string | null;
  open: (uid: string) => void;
  close: () => void;
}

const Ctx = createContext<DetailsApi | null>(null);

/** The board's details panel, or null outside a board (no ☰ then). */
export function useCardDetails(): DetailsApi | null {
  return useContext(Ctx);
}

export function CardDetailsProvider({
  children,
  sessions,
  reminders,
  inbox,
  onRemoved,
}: {
  children: React.ReactNode;
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
  inbox?: InboxAddress;
  onRemoved?: () => void | Promise<void>;
}) {
  const [openUid, setOpenUid] = useState<string | null>(null);
  const api = useMemo<DetailsApi>(() => ({ openUid, open: setOpenUid, close: () => setOpenUid(null) }), [openUid]);
  return (
    <Ctx.Provider value={api}>
      {children}
      {openUid && (
        <DetailsPanel uid={openUid} sessions={sessions} reminders={reminders} inbox={inbox} onRemoved={onRemoved} onClose={api.close} />
      )}
    </Ctx.Provider>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <section className="border-t border-slate-800 px-6 py-4">
      <h3 className="mb-2 text-[11px] font-semibold tracking-wider text-slate-400">{title}</h3>
      <div className="space-y-1">{children}</div>
    </section>
  );
}

function Row({ label, children }: { label: React.ReactNode; children: React.ReactNode }) {
  return (
    <div className="grid grid-cols-[8.5rem_minmax(0,1fr)] gap-3 text-[13px] leading-5">
      <span className="truncate text-slate-400">{label}</span>
      <span className="min-w-0 break-words text-slate-200">{children}</span>
    </div>
  );
}

function Ext({ href, children }: { href: string | null; children: React.ReactNode }) {
  return href ? (
    <a href={href} target="_blank" rel="noreferrer" className="text-indigo-300 hover:text-indigo-200">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

function ThreadRow({ t }: { t: ThreadLink }) {
  return (
    <Row label={t.label}>
      <Ext href={t.url}>{t.channel ?? 'thread'}</Ext>
    </Row>
  );
}

const PHASE_GLYPH: Record<string, { glyph: string; cls: string }> = {
  COMPLETED: { glyph: '✓', cls: 'text-emerald-400' },
  IN_PROGRESS: { glyph: '●', cls: 'text-sky-400 animate-pulse' },
  REVISITING: { glyph: '↺', cls: 'text-sky-400 animate-pulse' },
  SKIPPED: { glyph: '–', cls: 'text-slate-500' },
};

function when(iso: string | null): string {
  if (!iso) return '…';
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
}

function DetailsPanel({
  uid,
  sessions,
  reminders,
  inbox,
  onRemoved,
  onClose,
}: {
  uid: string;
  sessions: SessionDoc[];
  reminders: ReminderDoc[];
  inbox?: InboxAddress;
  onRemoved?: () => void | Promise<void>;
  onClose: () => void;
}) {
  const { board } = useShared();
  const unit = board.workUnits.find((u) => uidOf(u) === uid) ?? null;

  // Escape closes; so does the card going away (removed).
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [onClose]);
  useEffect(() => {
    if (!unit) onClose();
  }, [unit, onClose]);

  // An action started here opens a stream panel, which sits under this one: close, so it shows.
  const { streams } = useStreams();
  const openKeys = streams
    .filter((s) => s.isOpen)
    .map((s) => s.key)
    .join('\n');
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    const keys = openKeys ? openKeys.split('\n') : [];
    const was = seen.current;
    seen.current = new Set(keys);
    if (was && keys.some((k) => !was.has(k))) onClose();
  }, [openKeys, onClose]);

  const now = Date.now();
  if (!unit) return null;

  const d = cardDetails(unit.state);
  const ownerId = unit.deviceId ?? board.self;
  const isMine = ownerId === board.self;
  const ownerDoc = board.devices.find((x) => x.deviceId === ownerId) ?? null;
  const ownerName = deviceLabel(ownerDoc, ownerId);
  const elsewhere = isMine ? undefined : ownerName;
  const ownerAsleep = !isMine && !!board.settings && isDeviceStale(ownerDoc, now);
  const selfDoc = board.devices.find((x) => x.deviceId === board.self) ?? null;
  const inboxLinked = !isMine && !!ownerDoc?.inboxId && !!selfDoc?.inboxLinks?.includes(ownerDoc.inboxId);
  const done = isDone(unit);

  // The project's sources decide the Linear and Slack parts, as in the pane; a
  // project row without them (an older daemon) shows what the card has.
  const sources = board.projects.find((p) => p.uid === unit.projectId)?.sources;
  const uses = (s: string): boolean => (sources ? sources.includes(s) : true);
  const usesLinear = uses('linear') && unit.type !== 'unit';
  const usesSlack = uses('slack');

  // Sessions: running now (and whether a subagent is the one at work), and the ones before.
  const mine = sessions.filter((s) => unit.sessionIds.includes(s.sessionId));
  const live = unit.liveSessions ?? [];
  const recent = (iso: string | null | undefined): boolean => !!iso && now - Date.parse(iso) < ACTIVE_WINDOW_MS;
  const working = mine.some((s) => recent(s.lastActivity) || recent(s.subagentActivity));
  const subagent = mine.some((s) => recent(s.subagentActivity) && (s.subagentActivity ?? '') > (s.lastActivity ?? ''));
  const branch = mine.find((s) => s.gitBranch)?.gitBranch ?? d?.prs.find((p) => p.branch)?.branch ?? null;
  const myReminders = reminders.filter((r) => r.kind === 'custom' && !r.cleared && r.unitId === unit.unitId && r.projectId === unit.projectId);

  const currentPhase = d?.phases.find((p) => p.status === 'IN_PROGRESS' || p.status === 'REVISITING') ?? null;
  const meta = [
    unit.priority?.name,
    unit.estimate != null ? `${unit.estimate} pt` : null,
    d?.owner ? `${d.owner.role} ${d.owner.name}` : null,
    d?.dueDate ? `Due ${d.dueDate}` : null,
  ].filter(Boolean);
  const workflowDir = unit.stateYamlPath ? unit.stateYamlPath.replace(/\/state\.ya?ml$/, '') : null;
  const threads = unit.inbox?.threads ?? [];
  const waitsOnYou = threads.filter((t) => t.questions.length > 0).length;
  const color = statusColor(unit);

  return (
    <aside
      role="dialog"
      aria-label={`${unit.identifier} details`}
      className="fixed inset-y-0 right-0 z-[60] flex w-[35rem] max-w-full flex-col border-l border-slate-700 bg-slate-900 shadow-[-24px_0_48px_rgba(0,0,0,0.45)]"
    >
      <div className="min-h-0 flex-1 overflow-y-auto">
        <div className="space-y-2.5 px-6 pb-4 pt-5">
          <div className="flex flex-wrap items-center gap-2">
            <span className="rounded bg-indigo-950 px-2 py-0.5 font-mono text-xs font-semibold text-indigo-200">{unit.identifier}</span>
            {usesLinear && unit.linearStatus && (
              <span className="flex items-center gap-1.5 rounded bg-slate-800 px-2 py-0.5 text-[11px] font-medium" style={{ color }}>
                <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
                {unit.linearStatus}
              </span>
            )}
            {usesLinear && unit.linearSyncedAt && <span className="text-[11px] text-slate-400">read {relTime(unit.linearSyncedAt)}</span>}
            <AutoSwitch unit={unit} isMine={isMine} ownerId={ownerId} ownerName={ownerName} canSwitch={!done && !!unit.worktreeDir} />
            <DeviceChip deviceId={ownerId} selfLabel="This device" shrink />
            <button
              type="button"
              onClick={onClose}
              aria-label="Close details"
              className="ml-auto rounded px-2 py-0.5 text-base text-slate-400 hover:bg-slate-800 hover:text-slate-100"
            >
              ✕
            </button>
          </div>
          {currentPhase && (
            <div className="flex items-center gap-2 text-[13px]">
              <span className="font-semibold text-indigo-300">{currentPhase.label} phase</span>
              <span className="rounded bg-sky-950 px-1.5 py-0.5 text-[11px] text-sky-200">{currentPhase.status.toLowerCase().replace(/_/g, ' ')}</span>
            </div>
          )}
          <h2 className="text-xl font-semibold leading-7 text-slate-100">{unit.title}</h2>
          {meta.length > 0 && <p className="text-xs text-slate-400">{meta.join(' · ')}</p>}
          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
            {unit.linearUrl && (unit.type === 'unit' || usesLinear) && (
              <a href={unit.linearUrl} target="_blank" rel="noreferrer" className="rounded bg-indigo-950 px-1.5 py-0.5 font-medium text-indigo-300 hover:bg-indigo-900">
                {unit.type === 'unit' ? 'Link ↗' : 'Linear ↗'}
              </a>
            )}
            {usesSlack && unit.slackThreadUrl && (
              <a href={unit.slackThreadUrl} target="_blank" rel="noreferrer" className="rounded bg-fuchsia-950 px-1.5 py-0.5 font-medium text-fuchsia-300 hover:bg-fuchsia-900">
                Slack ↗
              </a>
            )}
            {unit.pr && (
              <a href={unit.pr.url} target="_blank" rel="noreferrer" className="rounded bg-violet-950 px-1.5 py-0.5 font-medium text-violet-300 hover:bg-violet-900">
                PR{unit.pr.number ? ` #${unit.pr.number}` : ''} ↗
              </a>
            )}
            {waitsOnYou > 0 && (
              <span className="rounded bg-amber-400 px-1.5 py-0.5 font-semibold text-amber-950">
                ✋ Inbox: {waitsOnYou} waiting on you ↓
              </span>
            )}
            {(isMine || !unit.worktreeDir) && <TranscriptBackup unit={unit} restoreOnly={!unit.worktreeDir || !isMine} />}
          </div>
        </div>

        {d && d.phases.length > 0 && (
          <Section title="PHASES">
            {d.phases.map((p) => {
              const g = PHASE_GLYPH[p.status] ?? { glyph: '○', cls: 'text-slate-500' };
              const extra = [p.engagedMinutes != null ? `${formatMinutes(p.engagedMinutes)} engaged` : null, p.iterations > 1 ? `${p.iterations} iterations` : null]
                .filter(Boolean)
                .join(', ');
              return (
                <Row key={p.number} label={<span className="font-mono text-xs">{String(p.number).padStart(2)} {p.label}</span>}>
                  <span className={g.cls}>{g.glyph}</span>{' '}
                  <span className="text-slate-400">
                    {p.startedAt ? `${when(p.startedAt)} → ${p.endedAt ? when(p.endedAt) : '…'}` : p.status.toLowerCase().replace(/_/g, ' ')}
                    {extra ? ` (${extra})` : ''}
                  </span>
                </Row>
              );
            })}
            {d.engagedMinutes != null && (
              <Row label="Total">
                <strong>{formatMinutes(d.engagedMinutes)} engaged</strong>
              </Row>
            )}
          </Section>
        )}

        <Section title="SESSIONS">
          <Row label="Now">
            {ownerAsleep ? (
              <span className="text-slate-400">unknown: {ownerName} is asleep or offline</span>
            ) : live.length > 0 ? (
              <>
                <span className={working ? 'text-emerald-300' : 'text-slate-300'}>● Running · {working ? 'busy' : 'idle'}</span>
                {subagent && ' (a subagent is working)'}
                <span className="text-slate-400"> · since {when(live[0].startedAt)}</span>
              </>
            ) : (
              <span className="text-slate-400">No session running</span>
            )}
          </Row>
          <Row label="Earlier">
            <span className="text-slate-400" title={absTime(unit.lastActivity)}>
              {unit.sessionIds.length} session{unit.sessionIds.length === 1 ? '' : 's'} · last active {relTime(unit.lastActivity)}
            </span>
          </Row>
        </Section>

        {usesSlack && d && d.threads.length > 0 && (
          <Section title="SLACK">
            {d.threads.map((t, i) => (
              <ThreadRow key={i} t={t} />
            ))}
          </Section>
        )}

        {d && d.prs.length > 0 && (
          <Section title="PULL REQUESTS">
            {d.prs.map((pr) => (
              <Row key={pr.url} label={`PR #${pr.number}`}>
                <Ext href={pr.url}>GitHub</Ext>
                {usesSlack && pr.reviewThread && (
                  <>
                    {' · '}
                    <Ext href={pr.reviewThread.url}>review {pr.reviewThread.channel ?? ''}</Ext>
                  </>
                )}
                {pr.createdAt && <span className="block text-slate-400">{when(pr.createdAt)}</span>}
              </Row>
            ))}
          </Section>
        )}

        {usesLinear && d && (
          <Section title="LINEAR">
            <Row label={d.kind === 'ticket' ? 'Ticket' : 'Project'}>
              <Ext href={unit.linearUrl}>
                <span className="font-mono">{unit.identifier}</span>
              </Ext>
            </Row>
            {d.parentProject && (
              <Row label="Project">
                <Ext href={d.parentProject.url}>{d.parentProject.name}</Ext>
              </Row>
            )}
            {d.relatedTickets.map((t) => (
              <Row key={t.label} label={t.label}>
                <Ext href={t.url}>
                  <span className="font-mono">{t.identifier}</span>
                </Ext>
              </Row>
            ))}
            {d.initiatives.length > 0 && <Row label="Initiatives">{d.initiatives.join(', ')}</Row>}
            {d.labels.length > 0 && <Row label="Labels">{d.labels.join(', ')}</Row>}
          </Section>
        )}

        {threads.length > 0 && (
          <Section title="INBOX">
            <InboxThreads unit={unit} inbox={inbox} elsewhere={elsewhere} elsewhereTag={isMine ? undefined : ownerDoc?.label || ownerName} linked={inboxLinked} />
          </Section>
        )}

        <Section title="REMINDERS">
          {myReminders.length === 0 && <p className="text-[13px] text-slate-400">None set.</p>}
          <ReminderControls unitId={unit.unitId} projectId={unit.projectId ?? ''} reminders={reminders} />
        </Section>

        <Section title="WORKSPACE">
          {unit.worktreeDir ? (
            <Row label="Worktree">
              <span className="font-mono text-xs">{unit.worktreeDir}</span> <CopyPath path={unit.worktreeDir} on={elsewhere} />
            </Row>
          ) : (
            <Row label="Worktree">
              <span className="text-slate-400">removed</span>
            </Row>
          )}
          {workflowDir && (
            <Row label="Workflow">
              <span className="font-mono text-xs">{workflowLabel(workflowDir)}</span> <CopyPath path={workflowDir} on={elsewhere} />
            </Row>
          )}
          {branch && (
            <Row label="Branch">
              <span className="font-mono text-xs">{branch}</span>
            </Row>
          )}
        </Section>
      </div>

      {isMine && unit.worktreeDir && (
        <div className="flex justify-end border-t border-slate-800 px-6 py-3 text-[11px]">
          <RemoveWorktree unit={unit} completed={done} onRemoved={onRemoved} />
        </div>
      )}
    </aside>
  );
}
