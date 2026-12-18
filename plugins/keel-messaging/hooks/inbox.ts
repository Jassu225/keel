// The Claude Code receiver's logic, free of `$`: what an inbox file says and what to do
// with it. register.ts does the I/O. Tested in inbox.test.ts.
//
// Files (written by scripts/deliver.mjs, run by keel-board's daemon, the only writer of message
// records: this module never runs keel-board and only leaves files):
//   <inbox>/<session id>/<ms>-<uid>.json        { uid, text, createdAt, project }  `text` is the whole turn, label first
//   <inbox>/<session id>/taking/                the file the module is submitting (the claim)
//   <inbox>/<session id>/done/                  what was submitted (or dropped), after its report
//   <inbox>/<session id>/reports/<uid>.json     { uid, project, status: 'delivered' | 'dropped', why?, at }
//   <inbox>/<session id>/module.json            { startedAt, seenAt, version }  "this session runs the module"
// deliver.mjs reads a report, writes the status to the store, then deletes the report and the done/ file.
// It hands a message only to a session whose module.json has a `seenAt` of the last 5 minutes: `plugins`
// in the devices cache comes from settings files, and a session opened before keel-messaging was switched
// on has no module.
// <inbox> is what `keel-messaging inbox-dir` prints.

export const POLL_MS = 3000
/** The module's marker file in the session's inbox folder, rewritten (`seenAt`) at most this often. */
export const MARKER = 'module.json'
export const BEAT_MS = 60_000
/** Every message the module submits starts with this: the label deliver.mjs builds on the receiving Mac. */
export const LABEL_START = '[message from '
/** mod.log is rotated (once, to mod.log.1) above this size. */
export const LOG_MAX_BYTES = 1_000_000

export interface InboxMessage {
  uid: string
  /** The whole turn: the label first, then the sender's text. */
  text: string
  createdAt: string
  /** The board project the record belongs to; scopes the report to its job. */
  project: string | null
}

/** The marker deliver.mjs looks for: this session runs the module, and was alive at `seenAt`. */
export interface Marker {
  startedAt: string
  seenAt: string
  version: string
}

export interface Report {
  uid: string
  project: string | null
  status: 'delivered' | 'dropped'
  why?: string
  at: string
}

/** An inbox file's content; null when it is not one (a half-written or foreign file). */
export function parseFile(raw: string | null): InboxMessage | null {
  if (!raw) return null
  try {
    const m = JSON.parse(raw) as Record<string, unknown>
    if (typeof m.uid !== 'string' || !/^[\w-]+$/.test(m.uid)) return null
    if (typeof m.text !== 'string') return null
    return {
      uid: m.uid,
      text: m.text,
      createdAt: typeof m.createdAt === 'string' ? m.createdAt : '',
      project: typeof m.project === 'string' && m.project ? m.project : null,
    }
  } catch {
    return null
  }
}

/** Only a text that starts with the label is submitted: anything else was not made by deliver.mjs. */
export const isLabelled = (m: InboxMessage): boolean => m.text.startsWith(LABEL_START)

/** A file that is a message: it has a uid and starts with the label. */
export function parseMessage(raw: string | null): InboxMessage | null {
  const m = parseFile(raw)
  return m && isLabelled(m) ? m : null
}

/** The message files of a folder listing, oldest first: `<ms>-<uid>.json` (module.json and temporary files are not messages). */
export function oldestFirst(names: readonly string[]): string[] {
  return names.filter(n => /^\d+-[\w-]+\.json$/.test(n)).sort()
}

export function buildMarker(startedAt: string, seenAt: string, version: string): Marker {
  return { startedAt, seenAt, version }
}

/** The turn's text: the label comes first, so a message never starts with `/` and is never run as a command. */
export function promptText(m: InboxMessage): string {
  return m.text
}

/** What deliver.mjs is told once the turn was submitted or refused. */
export function buildReport(m: Pick<InboxMessage, 'uid' | 'project'>, result: { drop: string | null }, at: string): Report {
  return result.drop === null
    ? { uid: m.uid, project: m.project, status: 'delivered', at }
    : { uid: m.uid, project: m.project, status: 'dropped', why: result.drop.slice(0, 300), at }
}

/** A session's inbox folder; null for an id that is not safe as a folder name. */
export function inboxDir(root: string, sessionId: string): string | null {
  return /^[\w-]+$/.test(sessionId) ? `${root.replace(/\/+$/, '')}/${sessionId}` : null
}

/** The plugin's data folder, whose `inbox` folder `keel-messaging inbox-dir` printed: mod.log is in it. */
export function dataOf(root: string): string {
  return root.replace(/\/+$/, '').replace(/\/[^/]*$/, '')
}

/** The shell line that appends to mod.log, rotating it once when over the limit. */
export const LOG_SCRIPT = `d="$1"; f="$d/mod.log"; mkdir -p "$d"; if [ -f "$f" ] && [ "$(wc -c < "$f")" -gt ${LOG_MAX_BYTES} ]; then mv -f "$f" "$f.1"; fi; printf '%s\\n' "$2" >> "$f"`
