// keel-messaging: `peers` (who runs, and how to reach each), `send` (one message) and `ask-master`
// (an auto-mode session's question to the project's master, with the 20-minute timer).
// Plain Node, no dependencies. It reads and writes only through other commands:
// `keel-board peers|data|device-id`, `keel project show`, `codex queue`.
//
// Exit codes: 0 done, 1 refused (the reason on stderr), 2 keel-board or the store not
// reachable, 3 use the SendMessage tool (nothing was sent).
import { spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, inboxRoot, keelRoot } from './lib/paths.mjs'
import { appOf, askerRow, findTarget, label, routesTo, targetId, withRoutes } from './lib/routes.mjs'

const MAX_BYTES = 838_860 // 80 % of the store's 1 MiB per record
const MAX_RECORD_BYTES = 900_000 // keel-board's limit for a record's data as JSON (plugin-records.ts)
const RECORD_SPARE = 2_000 // left free for the statuses deliver.mjs merges in later
const OVERRIDE = { 'keel-board': 'KEEL_MESSAGING_KEEL_BOARD', keel: 'KEEL_MESSAGING_KEEL', codex: 'KEEL_MESSAGING_CODEX' }

class Refused extends Error {
  constructor(message, code = 1) {
    super(message)
    this.code = code
  }
}

const run = (cmd, args, input) =>
  spawnSync(process.env[OVERRIDE[cmd]] || cmd, args, { encoding: 'utf8', input, maxBuffer: 256 * 1024 * 1024 })
const failure = (r, cmd) => (r.error ? `${cmd}: ${r.error.code === 'ENOENT' ? 'not found on PATH' : r.error.message}` : (r.stderr || r.stdout || `exit ${r.status}`).trim())

// ---- what the board and the project say ----

/** `keel-board peers --json`, each session given `messaging` from its `plugins`. */
function loadPeers() {
  const r = run('keel-board', ['peers', '--json'])
  if (r.error || r.status !== 0) throw new Refused(`cannot read peers: ${failure(r, 'keel-board')}`, 2)
  let json
  try {
    json = JSON.parse(r.stdout)
  } catch {
    throw new Refused('cannot read peers: keel-board printed no JSON', 2)
  }
  const rows = (json.rows ?? []).map((row) =>
    row.session ? { ...row, session: { ...row.session, messaging: row.session.plugins?.includes('keel-messaging') === true } } : row,
  )
  return { ...json, rows }
}

/** The current folder's project: id, name, and whether keel-messaging is switched on in it. */
function projectInfo() {
  const r = run('keel', ['project', 'show', '--json'])
  if (r.error || r.status !== 0) return null
  let p
  try {
    p = JSON.parse(r.stdout)
  } catch {
    return null
  }
  const expand = (d) => (d.startsWith('~/') ? join(homedir(), d.slice(2)) : d)
  const root = (p.roots ?? []).map(expand).find((d) => existsSync(d)) ?? null
  return { id: p.id ?? null, name: p.name ?? null, messaging: root ? pluginOn(root, 'keel-messaging') : false }
}

/** The same rule keel-board uses: a settings file of the project (or the user) sets `<plugin>@…` to true. */
function pluginOn(root, plugin) {
  const files = [join(root, '.claude', 'settings.local.json'), join(root, '.claude', 'settings.json'), join(homedir(), '.claude', 'settings.json')]
  return files.some((f) => {
    try {
      const ep = JSON.parse(readFileSync(f, 'utf8')).enabledPlugins ?? {}
      return Object.entries(ep).some(([k, v]) => v === true && k.startsWith(`${plugin}@`))
    } catch {
      return false
    }
  })
}

/** What is known of this Mac when no session row is the asker (a plain terminal). */
const hereOf = (info) => ({ app: process.env.CODEX_THREAD_ID ? 'codex' : 'claude', messaging: info?.messaging === true, account: null })

// ---- peers ----

const clip = (s, n) => {
  const t = String(s ?? '').replace(/\s+/g, ' ').trim()
  return t.length > n ? `${t.slice(0, n - 1)}…` : t
}

function peersCells(rows) {
  const head = ['Device', 'Peer', 'App', 'Ticket', 'Title', 'State', 'Recommended', 'Routes']
  const body = rows
    .filter((r) => r.session)
    .map((r) => {
      const s = r.session
      const rec = r.recommended ? r.recommended.text : `— (${r.why ?? 'no route'})`
      return [
        r.device.label || r.device.name,
        `${s.name || s.sessionId.slice(0, 8)}${r.you ? ' (you)' : ''}`,
        appOf(s) === 'codex' ? 'Codex' : 'Claude Code',
        s.unitId || '-',
        clip(s.title, 40) || '-',
        r.state || '-',
        rec,
        r.routes.slice(1).map((x) => x.text).join('; ') || '-',
      ]
    })
  return { head, body }
}

function renderText({ head, body }) {
  const all = [head, ...body]
  const w = head.map((_, i) => Math.max(...all.map((r) => [...r[i]].length)))
  return all.map((r) => r.map((c, i) => c + ' '.repeat(w[i] - [...c].length)).join('  ').trimEnd()).join('\n')
}

function renderMd({ head, body }) {
  const cell = (c) => c.replace(/\|/g, '\\|')
  const line = (r) => `| ${r.map(cell).join(' | ')} |`
  return [line(head), line(head.map(() => '---')), ...body.map(line)].join('\n')
}

function peers(argv) {
  const format = argv.includes('--json') ? 'json' : argv.includes('--md') ? 'md' : 'text'
  for (const a of argv) if (!['--json', '--md'].includes(a)) throw new Refused(`peers: unknown option ${a}`)
  const data = loadPeers()
  const asker = askerRow(data.rows)
  const here = asker ? {} : hereOf(projectInfo())
  // Codex doesn't mark the asker (only $CLAUDE_PID does), so mark it here.
  const isAsker = (r) => !!asker && r.session?.sessionId === asker.session.sessionId && r.device.deviceId === asker.device.deviceId
  const rows = withRoutes(data.rows, process.env, here).map((r) => ({ ...r, you: r.you || isAsker(r) }))
  if (format === 'json') return out(JSON.stringify({ ...data, rows }, null, 2))
  const cells = peersCells(rows)
  if (!cells.body.length) return out('no sessions running')
  return out(format === 'md' ? renderMd(cells) : renderText(cells))
}

// ---- send ----

function parseSend(argv) {
  const o = { positional: [], route: null, textFile: null }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--route' || a === '--text-file') {
      const v = argv[++i]
      if (v === undefined) throw new Refused(`${a} needs a value`)
      if (a === '--route') o.route = v
      else o.textFile = v
    } else if (a.startsWith('--route=')) o.route = a.slice(8)
    else if (a.startsWith('--text-file=')) o.textFile = a.slice(12)
    else if (a.startsWith('--') && a !== '--') throw new Refused(`send: unknown option ${a}`)
    else o.positional.push(a)
  }
  return o
}

function readText(o) {
  const [, given] = o.positional
  if (o.textFile) {
    try {
      return readFileSync(o.textFile, 'utf8')
    } catch (e) {
      throw new Refused(`cannot read ${o.textFile}: ${e.code ?? e.message}`)
    }
  }
  if (given === '-') return readFileSync(0, 'utf8')
  return given ?? ''
}

/** How the receiver answers: the way back for the same kind of route, else its best. */
function replyFor(asker, target, kind) {
  if (!asker?.session) return null
  // Worked out from the target's side: the asker is the one "on this Mac" only when both share a Mac.
  const sameMac = asker.device.deviceId === target.device.deviceId
  const from = { ...target, device: { ...target.device, self: true, stale: false } }
  const to = { ...asker, device: { ...asker.device, self: sameMac } }
  const back = routesTo(from, to).routes
  return (back.find((r) => r.kind === kind) ?? back[0])?.text ?? null
}

function send(argv) {
  const o = parseSend(argv)
  const [to] = o.positional
  if (!to) throw new Refused('usage: keel-messaging send <to> "<text>" [--text-file <path>] [--route <kind>]')
  if (o.positional.length > 2) throw new Refused('send: the text is one argument; quote it, or use --text-file')
  const text = readText(o).replace(/\n$/, '')
  return sendText(to, text, o).code
}

/** The message's text, checked: not empty, not over the most one message takes. */
function checkText(text) {
  if (!text.trim()) throw new Refused('send: no text')
  const size = Buffer.byteLength(text, 'utf8')
  if (size > MAX_BYTES) throw new Refused(`the message is ${size} bytes; the most one message takes is ${MAX_BYTES}`)
}

/**
 * One message to `to`, by the first route that works (or `o.route`). `{ code, sent, projectId, sessionId }`: `sent`
 * is true when it went out (codex queue called, or the board record added); false when a tool has to send it (exit 3).
 * `onlyLive`: a target with no live session is refused, never left waiting for its next one (ask-master).
 * `peers`: the board's peers already read by the caller (one read for the check and the send).
 */
function sendText(to, text, o, { onlyLive = false, peers = null } = {}) {
  checkText(text)
  const data = peers ?? loadPeers()
  const info = projectInfo()
  const asker = askerRow(data.rows)
  const target = findTarget(data.rows, to, info?.name ?? null)
  const here = asker ? {} : hereOf(info)
  if (!target && onlyLive) throw new Refused(`no master session is running${info?.name ? ` (${info.name}-master)` : ' (this folder is in no project)'}: it is off, or not current; ask in the Plannotator Inbox instead`)
  if (!target) return { code: sendIdle(to, text, { data, info, asker, here }), sent: true, projectId: info?.id ?? null, sessionId: asker?.session?.sessionId ?? null }
  const { routes, why } = routesTo(asker, target, here)
  if (!routes.length) throw new Refused(`cannot reach ${to}: ${why}`)
  let route = routes[0]
  if (o.route) {
    route = routes.find((r) => r.kind === o.route)
    if (!route) throw new Refused(`no ${o.route} route to ${to}; available: ${routes.map((r) => r.kind).join(', ')}`)
  }

  // The sender, for the label and the record.
  const from = senderOf(asker, data, info, here)
  const projectId = target.session.projectId || from.project || null
  const sessionId = asker?.session?.sessionId ?? process.env.CODEX_THREAD_ID ?? null
  const head = label(from, replyFor(asker, target, route.kind))

  if (route.kind === 'send-message' || route.kind === 'remote-control') {
    out(`Use the SendMessage tool, to "${route.to}". Start the message with this line: ${head}`)
    return { code: 3, sent: false, projectId, sessionId }
  }
  const message = `${head}\n\n${text}`
  if (route.kind === 'codex-queue') {
    const r = run('codex', [...route.command.slice(1), message])
    if (r.error || r.status !== 0) throw new Refused(`codex queue failed: ${failure(r, 'codex')}`, r.status || 1)
    return { code: out(JSON.stringify({ route: 'codex-queue', to: route.to })), sent: true, projectId, sessionId }
  }
  // The board.
  if (!projectId) throw new Refused('no project to put the message in; run it from a project folder')
  const t = target.session
  // No label is stored: the receiving Mac builds it from `from` (scripts/deliver.mjs).
  const record = {
    to: { sessionId: t.sessionId, name: t.name ?? null, unitId: t.unitId ?? null, app: appOf(t), deviceId: target.device.deviceId },
    from,
    text,
    status: 'waiting',
  }
  const uid = addRecord(projectId, target.device.deviceId, record)
  return { code: out(JSON.stringify({ route: 'board', to: route.to, uid, status: 'waiting' })), sent: true, projectId, sessionId }
}

/** Who is sending: the asking session, else a terminal; with this Mac's id and label. */
function senderOf(asker, data, info, here) {
  const selfDevice = data.rows.find((r) => r.device.self)?.device
  const deviceId = asker?.device.deviceId ?? data.self ?? selfDevice?.deviceId ?? deviceIdFromBoard()
  const mac = asker?.device.label || asker?.device.name || selfDevice?.label || selfDevice?.name || deviceId
  const s = asker?.session
  return s
    ? { sessionId: s.sessionId, name: s.name || s.sessionId, unitId: s.unitId ?? null, app: appOf(s), deviceId, mac, project: s.projectId || info?.id || null }
    : { sessionId: null, name: `terminal (${basename(process.cwd())})`, unitId: null, app: here.app, deviceId, mac, project: info?.id ?? null }
}

function addRecord(projectId, deviceId, record) {
  // keel-board refuses a record over 900,000 bytes as JSON, and deliver.mjs merges its statuses into it later:
  // a message that leaves less than 2,000 bytes spare is refused here, not left unable to take its status.
  const size = Buffer.byteLength(JSON.stringify(record), 'utf8')
  if (size > MAX_RECORD_BYTES - RECORD_SPARE) {
    throw new Refused(`the message as a board record is ${size} bytes (quotes, backslashes and newlines take two); the board keeps at most ${MAX_RECORD_BYTES - RECORD_SPARE}. Shorten it or send a file path instead`)
  }
  const r = run('keel-board', ['data', 'add', 'keel-messaging/messages', '--project', projectId, '--device', deviceId], JSON.stringify(record))
  if (r.error || r.status !== 0) throw new Refused(failure(r, 'keel-board'), r.status === 2 || r.error ? 2 : 1)
  try {
    return JSON.parse(r.stdout).uid ?? null
  } catch {
    return null
  }
}

/** The devices the daemon knows, from its own cache (`--cache`: never the store). */
function loadDevicesCache() {
  const r = run('keel-board', ['devices', '--json', '--cache'])
  if (r.error || r.status !== 0) throw new Refused(`cannot read devices: ${failure(r, 'keel-board')}`, 2)
  try {
    return JSON.parse(r.stdout).devices ?? []
  } catch {
    throw new Refused('cannot read devices: keel-board printed no JSON', 2)
  }
}

/**
 * A ticket or unit with no live session (between phases, or its session ended): the message waits for
 * its next one on the Mac that owns its card, when keel-messaging is switched on in the project there.
 */
function sendIdle(to, text, { data, info, asker, here }) {
  const refuse = () => new Refused(`no session for ${to}; peers lists who is running`)
  // Only a ticket or unit id (<PREFIX>-<n>) can have a card; a mistyped session name is a plain refusal.
  if (!/^[A-Za-z][A-Za-z0-9]*-\d+$/.test(to) || !info?.id) throw refuse()
  const aMessaging = asker?.session ? asker.session.messaging === true : here.messaging === true
  if (!aMessaging) throw new Refused(`cannot reach ${to}: no keel-messaging here`)
  const r = run('keel-board', ['card-owner', to, '--project', info.id, '--json'])
  let card = null
  try {
    card = JSON.parse(r.stdout)
  } catch {}
  if (r.error || (r.status !== 0 && !card)) throw new Refused(`cannot look up ${to}: ${failure(r, 'keel-board')}`, 2)
  if (!card?.exists || !card.deviceId) throw refuse()
  const device = loadDevicesCache().find((d) => d.deviceId === card.deviceId)
  const plugins = device?.projectPlugins?.[info.id]
  if (!Array.isArray(plugins)) throw new Refused(`no session for ${to}, and the Mac that has its card does not say whether keel-messaging is on there`)
  if (!plugins.includes('keel-messaging')) throw new Refused(`no session for ${to}, and keel-messaging is not switched on in ${info.name ?? 'the project'} on ${device.label || device.name || card.deviceId}`)

  const from = senderOf(asker, data, info, here)
  const record = { to: { sessionId: null, name: null, unitId: card.unitId || to, app: null, deviceId: card.deviceId }, from, text, status: 'waiting' }
  const uid = addRecord(info.id, card.deviceId, record)
  return out(JSON.stringify({ route: 'board', to, uid, status: 'waiting', idle: true }))
}

function deviceIdFromBoard() {
  const r = run('keel-board', ['device-id', '--json'])
  try {
    return JSON.parse(r.stdout).deviceId
  } catch {
    throw new Refused('cannot tell which Mac this is: keel-board device-id failed', 2)
  }
}

// ---- ask-master ----

const AUTO_ON = /^auto:[ \t]*\{[^}]*\bon:[ \t]*true\b/m
const AUTO_BLOCK = /^auto:[ \t]*(?:#.*)?\n((?:[ \t]+.*\n?)+)/m
const autoOn = (text) => AUTO_ON.test(text) || /^[ \t]+on:[ \t]*true\b/m.test(AUTO_BLOCK.exec(text)?.[1] ?? '')
const ASK_KINDS = ['question', 'skip?', 'plan']
// `note` is the one kind that asks nothing: the session telling the master it went to the Inbox. No timer, no reply.
const NOTE_KIND = 'note'
const FIRST_LINE_KINDS = [...ASK_KINDS, NOTE_KIND]

/** The unit this checkout belongs to, by Keel's workflow-unit: `{ unit, stateFile }`, or null outside a workflow checkout. */
function askingUnit() {
  let root
  try {
    root = keelRoot(process.env)
  } catch (e) {
    throw new Refused(e.message, 2)
  }
  const r = spawnSync(join(root, 'scripts', 'workflow-unit'), [], { encoding: 'utf8', timeout: 10_000 })
  const [stateFile, , id] = (r.status === 0 ? r.stdout.trim().split('\n')[0] : '').split('\t')
  return stateFile && id && id !== '-' ? { unit: id, stateFile } : null
}

/** The path inside `dir` after links are followed, or null when it is not a file in that folder. */
function fileInside(dir, file) {
  try {
    const base = realpathSync(dir)
    const real = realpathSync(file)
    return real.startsWith(base + sep) && statSync(real).isFile() ? real : null
  } catch {
    return null
  }
}

/**
 * `ask-master --text-file <file>`: the one message an auto-mode session may send, to the project's master. It is
 * refused unless this checkout's unit has `auto.on` (its live state.yaml), the file is in that unit's workflow
 * folder, the first line is `[auto <this unit>] question|skip?|plan|note`, and the asking session is found among
 * the board's sessions and works on that same unit (the unit comes from the folder, which anyone can `cd` to: the
 * session's own row is what says whose ask it is). Sent as `send master` is. A `question`, `skip?` or `plan`
 * starts the 20-minute timer deliver.mjs keeps: `<data>/auto-asks/<unit>.json`, ONE file per unit (a session asks
 * one thing and waits, so a newer ask replaces the older: the clock follows the newest). A `note` (the session
 * telling the master it went to the Inbox) asks nothing, so it starts no timer and leaves a pending one alone.
 */
async function askMaster(argv) {
  const o = parseSend(argv)
  if (o.route) throw new Refused('ask-master: the route is not yours to choose')
  if (o.positional.length) throw new Refused('ask-master: it takes no <to> (it is always the master) and no text argument; only --text-file <file>')
  if (!o.textFile) throw new Refused('usage: keel-messaging ask-master --text-file <file>   (inside the unit\'s workflow folder; first line: [auto <unit>] question|skip?|plan|note)')
  const here = askingUnit()
  if (!here) throw new Refused('ask-master: this folder is not a Keel ticket or unit checkout, so there is no auto-mode here')
  let state
  try {
    state = readFileSync(here.stateFile, 'utf8')
  } catch (e) {
    throw new Refused(`ask-master: cannot read ${here.stateFile}: ${e.code ?? e.message}`)
  }
  if (!autoOn(state)) throw new Refused(`ask-master: auto-mode is not on for ${here.unit}; it is only for an auto-mode session`)
  const real = fileInside(dirname(here.stateFile), o.textFile)
  if (!real) throw new Refused(`ask-master: the text file must be a file inside ${here.unit}'s workflow folder (${dirname(here.stateFile)})`)
  const text = readFileSync(real, 'utf8').replace(/\n$/, '')
  const first = text.split('\n', 1)[0]
  const m = new RegExp(`^\\[auto ([^\\]\\s]+)\\] (${FIRST_LINE_KINDS.map((k) => k.replace('?', '\\?')).join('|')})(?![\\w?])`).exec(first)
  if (!m || m[1] !== here.unit) throw new Refused(`ask-master: the first line must start "[auto ${here.unit}] " and then ${FIRST_LINE_KINDS.join(', ')} (the \`skip?\` kind has the question mark); it is: ${clip(first, 80)}`)
  // Whose ask it is: the asking session's own row, never only the folder it runs in.
  const peers = loadPeers()
  const asker = askerRow(peers.rows)
  if (!asker?.session) throw new Refused(`ask-master: this session is not among the board's running sessions (keel-board peers finds it by its session id or process; a session started a moment ago appears within about 15 seconds), so it cannot be told to be ${here.unit}'s: ask in the Plannotator Inbox instead`)
  if (String(asker.session.unitId ?? '').toLowerCase() !== here.unit.toLowerCase()) throw new Refused(`ask-master: this session works on ${asker.session.unitId || 'no ticket or unit'}, not ${here.unit}; the ask must come from ${here.unit}'s own session`)
  const kind = m[2]
  const sent = sendText('master', text, { route: null }, { onlyLive: true, peers })
  if (!sent.sent) {
    if (kind !== NOTE_KIND) process.stderr.write('keel-messaging: nothing was sent, so no timer was started: send it with the tool, and keep your own 20-minute wait\n')
  } else if (kind !== NOTE_KIND && /^[\w.-]+$/.test(here.unit)) {
    try {
      const dir = join(await dataDir(), 'auto-asks')
      mkdirSync(dir, { recursive: true })
      const file = join(dir, `${here.unit}.json`)
      const tmp = `${file}.${process.pid}.tmp`
      writeFileSync(tmp, `${JSON.stringify({ unit: here.unit, kind, sentAt: new Date().toISOString(), session: sent.sessionId, project: sent.projectId })}\n`)
      renameSync(tmp, file)
    } catch (e) {
      process.stderr.write(`keel-messaging: the message was sent, but its 20-minute timer was not started (${e.message}); keep your own 20-minute wait\n`)
    }
  }
  return sent.code
}

// ---- main ----

function out(s) {
  process.stdout.write(`${s}\n`)
  return 0
}

const USAGE = `keel-messaging peers [--md|--json]
keel-messaging send <to> "<text>" [--text-file <path>] [--route <kind>]   (text "-": read stdin)
keel-messaging ask-master --text-file <path>   an auto-mode session's [auto <unit>] question|skip?|plan to the master (starts the 20-minute timer), or note (tells it you went to the Inbox: no timer)
keel-messaging inbox-dir              where the Claude Code receiver's inbox folders are (used by the module)`

export async function main(argv) {
  const [cmd, ...rest] = argv
  try {
    if (cmd === 'peers') return peers(rest)
    if (cmd === 'send') return send(rest)
    if (cmd === 'ask-master') return await askMaster(rest)
    if (cmd === 'inbox-dir') return out(await inboxRoot())
    if (!cmd || cmd === 'help' || cmd === '--help') return out(USAGE)
    throw new Refused(`unknown command ${cmd}\n${USAGE}`)
  } catch (e) {
    if (e instanceof Refused) {
      process.stderr.write(`keel-messaging: ${e.message}\n`)
      return e.code
    }
    if (cmd === 'inbox-dir') {
      process.stderr.write(`keel-messaging: ${e.message}\n`)
      return 2
    }
    throw e
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) process.exitCode = await main(process.argv.slice(2))
