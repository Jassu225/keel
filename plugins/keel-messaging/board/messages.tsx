'use client';
// The Messages page of keel-messaging: who talks to whom, read-only (docs/keel-messaging-plan.md,
// "The Messages page"). Left, one row per pair of parties (a ticket, the master, or a folder on a
// Mac); right, the selected pair's messages with what happened to each. The grouping is in
// ./threads, so it can be tested without React.
import { useMemo, useState } from 'react';
import { Badge, EmptyState, PageShell, TimeAgo, useDevices, usePluginRecords, type PluginPageProps } from '@keel-board/sdk';
import { firstLine, groupConversations, senderIndex, type App, type Conversation, type Message, type Party, type Target } from './threads';

const APP_NAME: Record<App, string> = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' };

function AppBadge({ app }: { app: App }) {
  return <Badge tone={app === 'codex' ? 'info' : 'neutral'}>{APP_NAME[app] ?? app}</Badge>;
}

function PartyName({ party }: { party: Party }) {
  return (
    <span className="inline-flex min-w-0 items-center gap-1.5">
      <span className="truncate font-medium text-slate-100">{party.name}</span>
      <AppBadge app={party.app} />
    </span>
  );
}

function ConversationRow({ c, selected, onSelect }: { c: Conversation; selected: boolean; onSelect: () => void }) {
  return (
    <button
      type="button"
      onClick={onSelect}
      aria-current={selected ? 'true' : undefined}
      className={`block w-full border-b border-slate-800 px-3 py-2.5 text-left text-sm last:border-b-0 hover:bg-slate-900 ${selected ? 'bg-slate-900' : ''}`}
    >
      <div className="flex flex-col gap-1">
        <PartyName party={c.parties[0]} />
        <span className="text-xs text-slate-500">↔</span>
        <PartyName party={c.parties[1]} />
      </div>
      <div className="mt-1.5 truncate text-xs text-slate-400">{firstLine(c.last.text) || '—'}</div>
      <div className="mt-1 flex items-center gap-2 text-[11px] text-slate-500">
        <TimeAgo at={c.last.createdAt} />
        {c.pending > 0 && (
          <Badge tone="warn" title="Waiting for a session, or in a session's inbox but not read yet">
            {c.pending} not delivered
          </Badge>
        )}
      </div>
    </button>
  );
}

const who = (t: Target | null): string => t?.name ?? t?.sessionId ?? 'a session';

/** What became of one message. */
function Outcome({ m }: { m: Message }) {
  switch (m.status) {
    case 'delivered':
      return (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="good">delivered</Badge>
          <span className="text-xs text-slate-400">
            to {who(m.deliveredTo)}
            {m.deliveredAt && (
              <>
                {' '}
                · <TimeAgo at={m.deliveredAt} />
              </>
            )}
            {m.note && <> · {m.note}</>}
          </span>
        </span>
      );
    case 'handed':
      return (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="info" title="In the session's inbox; it takes it as a turn when idle">
            handed
          </Badge>
          <span className="text-xs text-slate-400">
            to {who(m.handedTo)}
            {m.handedAt && (
              <>
                {' '}
                · <TimeAgo at={m.handedAt} />
              </>
            )}
          </span>
        </span>
      );
    case 'waiting':
      return (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="warn">waiting</Badge>
          <span className="text-xs text-slate-400">{m.why ?? 'for a session'}</span>
        </span>
      );
    case 'dropped':
      return (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="bad">dropped</Badge>
          {m.why && <span className="text-xs text-slate-400">{m.why}</span>}
        </span>
      );
    case 'failed':
      return (
        <span className="flex flex-wrap items-center gap-1.5">
          <Badge tone="bad">failed</Badge>
          {m.why && <span className="text-xs text-slate-400">{m.why}</span>}
        </span>
      );
  }
}

// A long message starts folded.
const FOLD_CHARS = 600;
const FOLD_LINES = 10;

function MessageText({ text }: { text: string }) {
  const long = text.length > FOLD_CHARS || text.split('\n').length > FOLD_LINES;
  const [open, setOpen] = useState(false);
  return (
    <div>
      <div className={`whitespace-pre-wrap break-words text-sm text-slate-200 ${long && !open ? 'line-clamp-6' : ''}`}>{text}</div>
      {long && (
        <button type="button" onClick={() => setOpen(!open)} className="mt-1 text-xs text-sky-400 hover:underline">
          {open ? 'Show less' : 'Show all'}
        </button>
      )}
    </div>
  );
}

const SIDE_TONE: Record<0 | 1, string> = { 0: 'border-l-sky-700', 1: 'border-l-amber-700' };

function MessageCard({ m, side, mac }: { m: Message; side: 0 | 1; mac: string }) {
  return (
    <li className={`rounded-lg border border-slate-800 border-l-2 bg-slate-900/40 px-3 py-2.5 ${SIDE_TONE[side]}`}>
      <div className="mb-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-slate-400">
        <span className="font-medium text-slate-200">{m.from.name ?? m.from.sessionId ?? 'unknown'}</span>
        <AppBadge app={m.from.app} />
        {mac && <span>on {mac}</span>}
        <span className="text-slate-600">·</span>
        <TimeAgo at={m.createdAt} />
      </div>
      <MessageText text={m.text} />
      <div className="mt-2">
        <Outcome m={m} />
      </div>
    </li>
  );
}

export default function MessagesPage({ projectId }: PluginPageProps) {
  const { records, loaded } = usePluginRecords('messages', { projectId });
  const devices = useDevices();
  const macOf = useMemo(() => (id: string | null) => (id ? devices.nameOf(id) : ''), [devices]);
  const conversations = useMemo(() => groupConversations(records, macOf), [records, macOf]);
  const [picked, setPicked] = useState<string | null>(null);
  // The first row when nothing is picked, or the pick has gone.
  const current = conversations.find((c) => c.key === picked) ?? conversations[0] ?? null;

  return (
    <PageShell title="Messages" description="Messages between sessions, grouped by who talks to whom: a ticket keeps its conversation across sessions and Macs.">
      {conversations.length === 0 ? (
        <EmptyState loading={!loaded} title="No messages yet.">
          Messages sent with keel-messaging show up here.
        </EmptyState>
      ) : (
        <div className="grid items-start gap-4 md:grid-cols-[20rem_minmax(0,1fr)]">
          <nav aria-label="Conversations" className="max-h-[75vh] overflow-y-auto rounded-lg border border-slate-800">
            {conversations.map((c) => (
              <ConversationRow key={c.key} c={c} selected={c.key === current?.key} onSelect={() => setPicked(c.key)} />
            ))}
          </nav>
          {current && (
            <section aria-label="Messages" className="min-w-0">
              <h2 className="mb-3 flex flex-wrap items-center gap-2 text-sm">
                <PartyName party={current.parties[0]} />
                <span className="text-slate-500">↔</span>
                <PartyName party={current.parties[1]} />
              </h2>
              <ol className="space-y-2">
                {current.messages.map((m) => (
                  <MessageCard key={m.uid} m={m} side={senderIndex(current, m, macOf)} mac={macOf(m.from.deviceId) || m.from.mac || ''} />
                ))}
              </ol>
            </section>
          )}
        </div>
      )}
    </PageShell>
  );
}
