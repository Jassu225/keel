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
// It is UI SDK's Drawer (@ui-sdk/react; docs in node_modules/@ui-sdk/react/docs),
// from the right, modal: a dim backdrop, the board behind inert and unscrolled,
// focus kept inside and returned to the card's ☰ on close; Escape and a press on
// the backdrop close it. Its header (ticket, title, links) stays put while the
// sections scroll; dragging it is off, since its text is there to select and copy.
// It opens over everything, the action panels included (they're inert behind it).
// An action started in it (back up, restore, remove) opens its stream panel, so
// the details close then and the stream shows; the confirms before those actions
// are top-layer dialogs too (components/ui/ModalDialog.tsx), so they open above it.
// The open card is kept by uid at the board: the columns virtualize their cards,
// so a card's own state would not survive a scroll. The last card stays drawn
// while the drawer slides out. The details close when the card goes (after a removal).
import { createContext, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { Drawer, DrawerBackdrop, DrawerClose, DrawerContent, DrawerTitle } from '@ui-sdk/react/drawer';
import type { CardTask, InboxAddress, ReminderDoc, SessionDoc, WorkUnitDoc } from '@/lib/types';
import { useShared } from '@/lib/boardData';
import { uidOf } from '@/lib/projects';
import { cardDetails, formatMinutes, resumeLatest, workflowLabel, type DetailsSession, type ThreadLink } from '@/lib/cardDetails';
import { AutoSwitch } from '@/components/AutoSwitch';
import { RemoveWorktree } from '@/components/RemoveWorktree';
import { TranscriptBackup } from '@/components/TranscriptBackup';
import { DeviceChip, deviceLabel, isDeviceStale } from '@/components/DeviceChip';
import { VersionLabel } from '@/components/VersionLabel';
import { useStreams } from '@/components/StreamPanel';
import { AgentLogo } from '@/components/icons';
import { agentOf } from '@/lib/agents';
import { runningSessions, sessionWorking, subagentWorking } from '@/lib/sessionState';
import { CopyPath, InboxThreads, ReminderControls, absTime, relTime, statusColor } from '@/components/SessionCard';
import { isDone } from '@/lib/units';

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
  // The card drawn in the drawer: the open one, kept while the drawer slides out.
  const [shownUid, setShownUid] = useState<string | null>(null);
  const api = useMemo<DetailsApi>(
    () => ({
      openUid,
      open: (uid: string) => {
        setShownUid(uid);
        setOpenUid(uid);
      },
      close: () => setOpenUid(null),
    }),
    [openUid],
  );
  return (
    <Ctx.Provider value={api}>
      {children}
      <Drawer
        side="right"
        open={openUid !== null}
        onOpenChange={(open) => {
          if (!open) setOpenUid(null);
        }}
        onOpenChangeComplete={(open) => {
          if (!open) setShownUid(null);
        }}
      >
        <DrawerBackdrop className="bg-slate-950/60" />
        <DrawerContent
          initialFocus="content"
          className="h-dvh w-140 max-w-full border-l border-slate-700 bg-slate-900 text-slate-200 shadow-[-24px_0_48px_rgba(0,0,0,0.45)] outline-hidden"
        >
          <div data-drawer-no-drag className="flex h-full flex-col">
            {shownUid && (
              <DetailsPanel uid={shownUid} sessions={sessions} reminders={reminders} inbox={inbox} onRemoved={onRemoved} onClose={api.close} />
            )}
          </div>
        </DrawerContent>
      </Drawer>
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
      <span className="min-w-0 wrap-break-word text-slate-200">{children}</span>
    </div>
  );
}

const TASK_GLYPH: Record<CardTask['status'], { glyph: string; cls: string; says: string }> = {
  completed: { glyph: '✓', cls: 'text-emerald-400', says: 'done' },
  in_progress: { glyph: '●', cls: 'text-sky-300', says: 'in progress' },
  pending: { glyph: '○', cls: 'text-slate-500', says: 'not started' },
};

/** One task of the session's list: its state, its title, and what it still waits for. */
function TaskRow({ t }: { t: CardTask }) {
  const g = TASK_GLYPH[t.status];
  return (
    <div className="flex gap-2 text-[13px] leading-5">
      <span className={`w-3 shrink-0 text-center ${g.cls}`} role="img" aria-label={g.says} title={g.says}>
        {g.glyph}
      </span>
      <span className="w-7 shrink-0 font-mono text-xs leading-5 text-slate-500">#{t.id}</span>
      <span className={`min-w-0 wrap-break-word ${t.status === 'completed' ? 'text-slate-400' : 'text-slate-200'}`}>
        {t.subject}
        {t.waitsFor && <span className="text-slate-500"> · waits for {t.waitsFor.map((id) => `#${id}`).join(', ')}</span>}
      </span>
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

/** A path in a home folder, shown from `~` (the copy button still copies the whole path). */
function homeShort(path: string): string {
  return path.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, '~');
}

/** A path or branch that wraps after a `/` or `-`, never inside a word. */
function breakable(text: string): React.ReactNode {
  return text.split(/(?<=[/-])/).map((part, i) => (
    <span key={i}>
      {i > 0 && <wbr />}
      {part}
    </span>
  ));
}

/** `Dec 23, 9:10 AM → 11:40 AM`: the day once when both are on it; `…` for an end not seen. */
function span(start: string | null, end: string | null): string {
  const a = new Date(start ?? NaN), b = new Date(end ?? NaN);
  const sameDay = !Number.isNaN(a.getTime()) && a.toDateString() === b.toDateString();
  return `${when(start)} → ${sameDay ? b.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' }) : when(end)}`;
}

/**
 * A session that worked on a phase: its app, when, and its id to copy. `isRunning`: it is in this phase
 * and its process is alive. `resume`: the line that goes on with it, on the card's latest one only;
 * `on`: the other device to run it on.
 */
function PhaseSessionRow({ s, isRunning, resume, on }: { s: DetailsSession; isRunning: boolean; resume?: string; on?: string }) {
  return (
    <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-slate-400">
      {s.app ? (
        <AgentLogo agent={s.app} size={12} className="shrink-0" />
      ) : (
        <span className="w-3 shrink-0 text-center text-slate-500" title="Its app wasn't recorded (before keel 2.46.0)">
          ·
        </span>
      )}
      {isRunning ? (
        <>
          <span>{when(s.startedAt)} →</span>
          <span className="text-emerald-300">running</span>
        </>
      ) : (
        <span title={s.endedAt ? undefined : 'Its end was not seen'}>{span(s.startedAt, s.endedAt)}</span>
      )}
      <span className="text-[11px]">
        <CopyPath path={s.id} label={`⧉ ${s.id.slice(0, 8)}`} what="session id" />
      </span>
      {resume && (
        <span className="text-[11px]">
          <CopyPath path={resume} on={on} label={on ? `⧉ resume (on ${on})` : '⧉ resume'} what="command that resumes this session" />
        </span>
      )}
    </span>
  );
}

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

  // The card going away (removed) closes the details; Escape is the drawer's.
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
  const live = runningSessions(unit);
  const resume = d
    ? resumeLatest(d.phases, {
        worktreeDir: unit.worktreeDir,
        isRunning: live.length > 0,
        lastActivity: new Map(mine.map((s) => [s.sessionId, s.lastActivity])),
      })
    : null;
  const working = mine.some((s) => sessionWorking(s, now));
  const subagent = mine.some((s) => subagentWorking(s, now));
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
  const tasks = unit.tasks ?? [];
  const threads = unit.inbox?.threads ?? [];
  const waitsOnYou = threads.filter((t) => t.questions.length > 0).length;
  const color = statusColor(unit);

  return (
    <>
      <header className="shrink-0 space-y-2.5 border-b border-slate-800 px-6 pb-4 pt-5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="rounded-sm bg-indigo-950 px-2 py-0.5 font-mono text-xs font-semibold text-indigo-200">{unit.identifier}</span>
          {usesLinear && unit.linearStatus && (
            <span className="flex items-center gap-1.5 rounded-sm bg-slate-800 px-2 py-0.5 text-[11px] font-medium" style={{ color }}>
              <span className="inline-block h-2 w-2 rounded-full" style={{ backgroundColor: color }} />
              {unit.linearStatus}
            </span>
          )}
          {/* The ticket's agent, as on the card: after the status, in its own colour. */}
          <AgentLogo agent={agentOf(unit).id} size={14} className="shrink-0" />
          {usesLinear && unit.linearSyncedAt && <span className="text-[11px] text-slate-400">read {relTime(unit.linearSyncedAt)}</span>}
          <AutoSwitch unit={unit} isMine={isMine} ownerId={ownerId} ownerName={ownerName} canSwitch={!done && !!unit.worktreeDir} />
          <DeviceChip deviceId={ownerId} selfLabel="This device" shrink />
          <span className="ml-auto flex">
            <VersionLabel unit={unit} />
          </span>
          <DrawerClose
            aria-label="Close details"
            className="rounded-sm px-2 py-0.5 text-base text-slate-400 hover:bg-slate-800 hover:text-slate-100"
          >
            ✕
          </DrawerClose>
        </div>
        {currentPhase && (
          <div className="flex items-center gap-2 text-[13px]">
            <span className="font-semibold text-indigo-300">{currentPhase.label} phase</span>
            <span className="rounded-sm bg-sky-950 px-1.5 py-0.5 text-[11px] text-sky-200">{currentPhase.status.toLowerCase().replace(/_/g, ' ')}</span>
          </div>
        )}
        <DrawerTitle className="text-xl font-semibold leading-7 text-slate-100">{unit.title}</DrawerTitle>
        {meta.length > 0 && <p className="text-xs text-slate-400">{meta.join(' · ')}</p>}
        <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
          {unit.linearUrl && (unit.type === 'unit' || usesLinear) && (
            <a href={unit.linearUrl} target="_blank" rel="noreferrer" className="rounded-sm bg-indigo-950 px-1.5 py-0.5 font-medium text-indigo-300 hover:bg-indigo-900">
              {unit.type === 'unit' ? 'Link ↗' : 'Linear ↗'}
            </a>
          )}
          {usesSlack && unit.slackThreadUrl && (
            <a href={unit.slackThreadUrl} target="_blank" rel="noreferrer" className="rounded-sm bg-fuchsia-950 px-1.5 py-0.5 font-medium text-fuchsia-300 hover:bg-fuchsia-900">
              Slack ↗
            </a>
          )}
          {unit.pr && (
            <a href={unit.pr.url} target="_blank" rel="noreferrer" className="rounded-sm bg-violet-950 px-1.5 py-0.5 font-medium text-violet-300 hover:bg-violet-900">
              PR{unit.pr.number ? ` #${unit.pr.number}` : ''} ↗
            </a>
          )}
          {waitsOnYou > 0 && (
            <span className="rounded-sm bg-amber-400 px-1.5 py-0.5 font-semibold text-amber-950">
              ✋ Inbox: {waitsOnYou} waiting on you ↓
            </span>
          )}
          {(isMine || !unit.worktreeDir) && <TranscriptBackup unit={unit} restoreOnly={!unit.worktreeDir || !isMine} />}
        </div>
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto [&>section:first-child]:border-t-0">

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
                  {p.sessions.length > 0 && (
                    <span className="mb-1 mt-0.5 block space-y-0.5">
                      {p.sessions.map((s) => (
                        <PhaseSessionRow
                          key={s.id}
                          s={s}
                          isRunning={!s.endedAt && !ownerAsleep && live.some((l) => l.sessionId === s.id)}
                          resume={resume?.phase === p.number && resume.id === s.id ? resume.command : undefined}
                          on={elsewhere}
                        />
                      ))}
                    </span>
                  )}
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

        {tasks.length > 0 && (
          <Section title={`TASKS · ${tasks.filter((t) => t.status === 'completed').length} of ${tasks.length} done`}>
            {tasks.map((t) => (
              <TaskRow key={t.id} t={t} />
            ))}
          </Section>
        )}

        <Section title="SESSIONS">
          <Row label="Now">
            {ownerAsleep ? (
              <span className="text-slate-400">unknown: {ownerName} is not checking in (asleep, offline, or its daemon is down)</span>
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
            {unit.sessionIds.length === 0 ? (
              <span className="text-slate-400">None yet</span>
            ) : (
              <span className="text-slate-400" title={absTime(unit.lastActivity)}>
                {unit.sessionIds.length} session{unit.sessionIds.length === 1 ? '' : 's'}
                {unit.lastActivity ? ` · last active ${relTime(unit.lastActivity)}` : ''}
              </span>
            )}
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
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            {myReminders.length === 0 && <span className="text-slate-400">None set</span>}
            <ReminderControls unitId={unit.unitId} projectId={unit.projectId ?? ''} reminders={reminders} />
          </div>
        </Section>

        <Section title="WORKSPACE">
          {unit.worktreeDir ? (
            <Row label="Worktree">
              <span className="font-mono text-xs" title={unit.worktreeDir}>
                {breakable(homeShort(unit.worktreeDir))}
              </span>{' '}
              <CopyPath path={unit.worktreeDir} on={elsewhere} label="⧉ copy" />
            </Row>
          ) : (
            <Row label="Worktree">
              <span className="text-slate-400">removed</span>
            </Row>
          )}
          {workflowDir && (
            <Row label="Workflow">
              <span className="font-mono text-xs">{breakable(workflowLabel(workflowDir))}</span> <CopyPath path={workflowDir} on={elsewhere} label="⧉ copy" what="workflow folder path" />
            </Row>
          )}
          {branch && (
            <Row label="Branch">
              <span className="font-mono text-xs">{breakable(branch)}</span>
            </Row>
          )}
        </Section>
      </div>

      {isMine && unit.worktreeDir && (
        <footer className="flex shrink-0 justify-end border-t border-slate-800 px-6 py-3 text-[11px]">
          <RemoveWorktree unit={unit} completed={done} onRemoved={onRemoved} />
        </footer>
      )}
    </>
  );
}
