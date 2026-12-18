// The Claude Code receiver's logic, free of `$`: what an inbox file says and what to do
// with it. register.ts does the I/O. Tested in inbox.test.ts.
//
// Files (written by scripts/deliver.mjs, run by keel-board's daemon):
//   <data>/inbox/<session id>/<createdAt>-<uid>.json   { uid, label, text, from, createdAt, project }
//   <data>/inbox/<session id>/done/                    what the module took (the claim)
//   <data>/inbox/<session id>/reports/<uid>.json       an outcome not yet told to the board

export const POLL_MS = 3000

export interface InboxMessage {
  uid: string
  label: string
  text: string
  createdAt: string
  /** The board project the record belongs to; names it for `keel-board data update`. */
  project: string | null
}

export interface Report {
  uid: string
  project: string | null
  patch: Record<string, unknown>
}

/** A message file's content; null when it is not one (a half-written or foreign file). */
export function parseMessage(raw: string | null): InboxMessage | null {
  if (!raw) return null
  try {
    const m = JSON.parse(raw) as Record<string, unknown>
    if (typeof m.uid !== 'string' || !/^[\w-]+$/.test(m.uid)) return null
    if (typeof m.label !== 'string' || !m.label.trim()) return null
    if (typeof m.text !== 'string') return null
    return {
      uid: m.uid,
      label: m.label,
      text: m.text,
      createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
      project: typeof m.project === 'string' && m.project ? m.project : null,
    }
  } catch {
    return null
  }
}

/** The message files of a folder listing, oldest first (their names start with the ISO time). */
export function oldestFirst(names: readonly string[]): string[] {
  return names.filter(n => n.endsWith('.json') && !n.startsWith('.')).sort()
}

/** The turn's text. The label comes first, so a message never starts with `/` and is never run as a command. */
export function promptText(m: InboxMessage): string {
  return `${m.label}\n\n${m.text}`
}

/** What the board is told once the turn was submitted or refused. */
export function outcomePatch(result: { drop: string | null }, at: string): Record<string, unknown> {
  return result.drop === null ? { status: 'delivered', deliveredAt: at } : { status: 'dropped', why: result.drop }
}

export function parseReport(raw: string | null): Report | null {
  if (!raw) return null
  try {
    const r = JSON.parse(raw) as Record<string, unknown>
    if (typeof r.uid !== 'string' || !/^[\w-]+$/.test(r.uid) || !r.patch || typeof r.patch !== 'object') return null
    return { uid: r.uid, project: typeof r.project === 'string' && r.project ? r.project : null, patch: r.patch as Record<string, unknown> }
  } catch {
    return null
  }
}

/** The arguments of `keel-board data update` for a report (the patch goes on stdin). */
export function updateArgs(r: Report): string[] {
  return ['keel-board', 'data', 'update', 'keel-messaging/messages', r.uid, ...(r.project ? ['--project', r.project] : [])]
}

/** This plugin's data folder: an override, else the plugin's own folder under ~/.keel. */
export function dataDir(home: string, override: string | null): string {
  return (override || `${home.replace(/\/+$/, '')}/.keel/plugins/keel-messaging/data`).replace(/\/+$/, '')
}

/** A session's inbox folder; null for an id that is not safe as a folder name. */
export function inboxDir(data: string, sessionId: string): string | null {
  return /^[\w-]+$/.test(sessionId) ? `${data}/inbox/${sessionId}` : null
}
