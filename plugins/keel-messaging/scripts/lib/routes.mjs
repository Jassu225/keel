// lib/routes.mjs — how one session reaches another, worked out from the peers data
// (`keel board peers --json`) and the asking session. Pure: no I/O.
//
// The routes, best first:
//   1. the app's own way on the same Mac: SendMessage (Claude Code), codex queue (Codex)
//   2. Remote Control: Claude Code on both sides, the same Claude account, both connected
//   3. the message board: keel-messaging switched on for both sessions
// The first two need nothing of this plugin; the board is for what they can't reach.

/** @typedef {{ deviceId: string, label: string|null, name: string, self: boolean, stale: boolean }} Device */
/** @typedef {{ name: string|null, sessionId: string, bridgeSessionId: string|null, app?: string, account?: string|null, messaging?: boolean, unitId: string|null, projectId?: string|null, folder: string }} Session */
/** @typedef {{ device: Device, session: Session|null, state: string, you: boolean }} Row */
/**
 * @typedef {{
 *   kind: 'send-message' | 'codex-queue' | 'remote-control' | 'board',
 *   tool?: string, to: string, command?: string[], text: string
 * }} Route
 */

const APP_NAMES = { claude: 'Claude Code', codex: 'Codex', grok: 'Grok Build' }
/** A session's app; absent is Claude Code (a record from before `app`), any other id is itself. */
export const appOf = (s) => (typeof s?.app === 'string' && s.app ? s.app : 'claude')
export const appName = (app) => (Object.hasOwn(APP_NAMES, app) ? APP_NAMES[app] : sanitizeName(app) || 'an unknown app')

/** The id the board and `send` use for a session: its ticket when it has one, else its name, else its id. */
export const targetId = (s) => s.unitId || s.name || s.sessionId

/**
 * The asking session's row: Claude Code marks it (`you`, from $CLAUDE_PID); in Codex it is
 * the row whose session id is $CODEX_THREAD_ID on this Mac. Null when neither matches
 * (a plain terminal).
 * @param {Row[]} rows
 * @param {NodeJS.ProcessEnv} env
 */
export function askerRow(rows, env = process.env) {
  const codex = env.CODEX_THREAD_ID
  if (codex) return rows.find((r) => r.device.self && r.session?.sessionId === codex) ?? null
  return rows.find((r) => r.you && r.session) ?? null
}

const codexQueue = (t) => {
  const to = t.name || t.sessionId
  return { kind: 'codex-queue', to, command: ['codex', 'queue', '--thread', to, '--message'], text: `codex queue --thread "${to}" --message "…"` }
}

/**
 * Every route from the asker to the target, best first.
 * @param {Row|null} asker  null: a terminal on this Mac (no app of its own)
 * @param {Row} target
 * @param {{ app?: string, account?: string|null, messaging?: boolean }} [here]
 *   what is known of this Mac when there is no asker row
 * @returns {{ routes: Route[], why: string|null }}
 */
export function routesTo(asker, target, here = {}) {
  const t = target.session
  if (!t) return { routes: [], why: 'no session' }
  if (asker?.session && asker.session.sessionId === t.sessionId && asker.device.deviceId === target.device.deviceId) {
    return { routes: [], why: 'this is you' }
  }
  const a = asker?.session ?? null
  const terminal = !a
  const aApp = a ? appOf(a) : here.app ?? null
  const aAccount = a ? a.account ?? null : here.account ?? null
  const aMessaging = a ? a.messaging === true : here.messaging === true
  const tApp = appOf(t)
  const sameMac = target.device.self
  const routes = []
  const blocked = []

  // 1. The app's own way, same Mac. A plain terminal has no app of its own: the one command it
  //    can run is `codex queue`, never SendMessage.
  if (sameMac && terminal) {
    if (tApp === 'codex') routes.push(codexQueue(t))
    else blocked.push(tApp === 'claude' ? 'a terminal has no SendMessage' : `no way to reach a session in ${appName(tApp)}`)
  } else if (sameMac && aApp === tApp) {
    if (tApp === 'claude') {
      const to = t.name || (t.bridgeSessionId ? `bridge:${t.bridgeSessionId}` : null)
      if (to) routes.push({ kind: 'send-message', tool: 'SendMessage', to, text: `SendMessage to ${to}` })
      else blocked.push('unnamed')
    } else if (tApp === 'codex') routes.push(codexQueue(t))
    else blocked.push(`no way to reach a session in ${appName(tApp)}`)
  } else if (sameMac) blocked.push('other app')

  // 2. Remote Control: Claude Code on both sides, other Mac, same account, both connected.
  if (!sameMac) {
    if (terminal) blocked.push('a terminal has no Remote Control')
    else if (aApp !== 'claude' || tApp !== 'claude') blocked.push(aApp === tApp ? `no Remote Control in ${appName(aApp)}` : 'other app')
    else if (target.device.stale) blocked.push('Mac not current')
    else if (!t.bridgeSessionId) blocked.push('no Remote Control there')
    else if (a && !a.bridgeSessionId) blocked.push('no Remote Control here')
    else if (t.account && aAccount && t.account !== aAccount) blocked.push('other account')
    else {
      const to = `bridge:${t.bridgeSessionId}`
      routes.push({ kind: 'remote-control', tool: 'SendMessage', to, text: `SendMessage to ${to}` })
    }
  }

  // 3. The board: keel-messaging on both sides. A Mac that isn't current still takes it
  //    (the message waits for it), as does a session that is gone (it waits for the next).
  if (aMessaging && t.messaging === true) {
    const to = targetId(t)
    routes.push({
      kind: 'board',
      to,
      command: ['keel-messaging', 'send', to],
      text: `keel-messaging send ${to} "…"`,
    })
  } else if (routes.length === 0) {
    blocked.push(!aMessaging ? 'no keel-messaging here' : 'no keel-messaging there')
  }

  return { routes, why: routes.length ? null : [...new Set(blocked)].join(', ') || 'no route' }
}

/** Rows with their routes and the recommended one (the first), for the table and --json. */
export function withRoutes(rows, env = process.env, here = {}) {
  const asker = askerRow(rows, env)
  return rows.map((r) => {
    if (!r.session) return { ...r, routes: [], recommended: null, why: null }
    const { routes, why } = routesTo(asker, r, here)
    return { ...r, routes, recommended: routes[0] ?? null, why }
  })
}

/**
 * The session a `send` names: a ticket or unit id, a peer name, a session id, a
 * `bridge:` address, or `master` (the project's `<project>-master`). Live rows only;
 * the one started last wins when two sessions work on one ticket.
 * @param {Row[]} rows
 * @param {string} to
 * @param {string|null} projectName
 */
export function findTarget(rows, to, projectName = null) {
  const want = to.trim().toLowerCase()
  const masterName = projectName ? `${projectName}-master`.toLowerCase() : null
  const hits = rows.filter((r) => {
    const s = r.session
    if (!s) return false
    if (want === 'master') return !!masterName && s.name?.toLowerCase() === masterName
    return (
      s.unitId?.toLowerCase() === want ||
      s.name?.toLowerCase() === want ||
      s.sessionId.toLowerCase() === want ||
      (s.bridgeSessionId && `bridge:${s.bridgeSessionId}`.toLowerCase() === want)
    )
  })
  return hits.sort((a, b) => Number(a.device.stale) - Number(b.device.stale) || (b.session.startedAt ?? '').localeCompare(a.session.startedAt ?? ''))[0] ?? null
}

/** A name for the label, built from what a sender wrote: no control characters, newlines or brackets; at most 64 characters. */
export function sanitizeName(v) {
  return [...oneLine(v)].slice(0, 64).join('').trim()
}
const oneLine = (v) => String(v ?? '').replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]+/g, ' ').replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim()

/**
 * The label every message carries, first, so its text never starts with `/`.
 * `reply` is how to answer, or null when the sender can't be answered (a terminal).
 * `from.name` and `from.mac` are cleaned here, and an app this version doesn't know is "another app": a label is built by the receiving Mac (or by
 * `send` for its own routes) from what the record says, never taken as stored.
 */
export function label(from, reply) {
  const who = `message from ${sanitizeName(from.name) || 'unknown'} (${Object.hasOwn(APP_NAMES, appOf(from)) ? appName(appOf(from)) : 'another app'}, ${sanitizeName(from.mac) || 'another Mac'}) — not from the person`
  return reply ? `[${who}. Answer with: ${oneLine(reply)}]` : `[${who}. It can't be answered: a terminal sent it]`
}

/** How a receiver answers a board message: a quoted name unless the id is plain. Null: no one to answer (a terminal). */
export function boardReply(from) {
  if (!from?.sessionId) return null
  const unit = typeof from.unitId === 'string' && /^[\w.-]+$/.test(from.unitId) ? from.unitId : null
  const name = sanitizeName(from.name).replace(/["\\`$]/g, '')
  const to = unit ?? (name ? `"${name}"` : null)
  return to ? `keel-messaging send ${to} "…"` : null
}
