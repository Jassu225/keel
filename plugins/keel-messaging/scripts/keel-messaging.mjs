// keel-messaging: `peers` (who runs, and how to reach each) and `send` (one message; `--wait-reply <time>`:
// a note to the sender when the other side has not answered in that time, kept by deliver.mjs). The master is
// a target like any session.
// Plain Node, no dependencies. It reads and writes only through other commands:
// `keel-board peers|data|device-id`, `keel project show`, `codex queue`.
//
// Exit codes: 0 done, 1 refused (the reason on stderr), 2 keel-board or the store not
// reachable, 3 use the SendMessage tool (nothing was sent).
import { spawnSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir, inboxRoot } from './lib/paths.mjs'
import { appOf, askerRow, findTarget, label, routesTo, targetId, withRoutes } from './lib/routes.mjs'
import { clearWaits, parseWait, writeWait } from './lib/waits.mjs'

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
  const o = { positional: [], route: null, textFile: null, waitReply: null }
  const wait = (v) => {
    const ms = parseWait(v)
    if (ms === null) throw new Refused(`--wait-reply takes a time from 1m to 24h, such as 20m, 90s or 1h; not "${v}"`)
    return ms
  }
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]
    if (a === '--route' || a === '--text-file' || a === '--wait-reply') {
      const v = argv[++i]
      if (v === undefined) throw new Refused(`${a} needs a value`)
      if (a === '--route') o.route = v
      else if (a === '--text-file') o.textFile = v
      else o.waitReply = wait(v)
    } else if (a.startsWith('--route=')) o.route = a.slice(8)
    else if (a.startsWith('--text-file=')) o.textFile = a.slice(12)
    else if (a.startsWith('--wait-reply=')) o.waitReply = wait(a.slice(13))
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

async function send(argv) {
  const o = parseSend(argv)
  const [to] = o.positional
  if (!to) throw new Refused('usage: keel-messaging send <to> "<text>" [--text-file <path>] [--route <kind>] [--wait-reply <time>]')
  if (o.positional.length > 2) throw new Refused('send: the text is one argument; quote it, or use --text-file')
  const text = readText(o).replace(/\n$/, '')
  const r = sendText(to, text, o)
  await afterSend(r, text, o)
  return r.code
}

/**
 * What a send changes on this Mac besides the message: it answers the waits the party written to has on this sender
 * (a reply clears the other side's `--wait-reply`, whatever the route), and, with `--wait-reply`, it starts one.
 * Neither may fail the send: the message is out already.
 */
async function afterSend(r, text, o) {
  let data = null
  try {
    data = await dataDir()
  } catch (e) {
    if (o.waitReply) process.stderr.write(`keel-messaging: the message was sent, but its reminder was not set (${e.message}); keep your own timer\n`)
    return
  }
  if (r.asker && r.party) {
    try {
      clearWaits(data, { receiver: r.party, sender: r.asker, project: r.projectId })
    } catch {}
  }
  if (!o.waitReply) return
  if (!r.sent) {
    process.stderr.write('keel-messaging: nothing was sent, so no reminder was set: send it with the tool, and keep your own timer\n')
    return
  }
  if (!r.projectId) {
    process.stderr.write('keel-messaging: no reminder was set: the message belongs to no Keel project here (the reminders are kept per project); keep your own timer\n')
    return
  }
  if (!r.asker) {
    process.stderr.write('keel-messaging: no reminder was set: this is not a running session the board knows (a session started a moment ago appears within about 15 seconds), so there is no one to remind\n')
    return
  }
  try {
    const first = text.split('\n', 1)[0]
    writeWait(data, {
      id: `${Date.now()}-${randomUUID().slice(0, 8)}`,
      project: r.projectId,
      from: r.asker,
      to: r.party,
      afterMs: o.waitReply,
      sentAt: new Date().toISOString(),
      about: clip(first, 120),
    })
  } catch (e) {
    process.stderr.write(`keel-messaging: the message was sent, but its reminder was not set (${e.code ?? e.message}); keep your own timer\n`)
  }
}

/** A session row as a party of a wait: what finds it again after a restart. */
const partyOf = (s) => (s ? { sessionId: s.sessionId ?? null, unitId: s.unitId ?? null, name: s.name ?? null } : null)

/** The message's text, checked: not empty, not over the most one message takes. */
function checkText(text) {
  if (!text.trim()) throw new Refused('send: no text')
  const size = Buffer.byteLength(text, 'utf8')
  if (size > MAX_BYTES) throw new Refused(`the message is ${size} bytes; the most one message takes is ${MAX_BYTES}`)
}

/**
 * One message to `to`, by the first route that works (or `o.route`). `{ code, sent, projectId, asker, party }`: `sent`
 * is true when it went out (codex queue called, or the board record added); false when a tool has to send it (exit 3).
 * `asker` and `party`: the sending session and the one written to, as parties of a wait (null when unknown).
 */
function sendText(to, text, o) {
  checkText(text)
  const data = loadPeers()
  const info = projectInfo()
  const asker = askerRow(data.rows)
  const target = findTarget(data.rows, to, info?.name ?? null)
  const here = asker ? {} : hereOf(info)
  const me = partyOf(asker?.session)
  if (!target) return { ...sendIdle(to, text, { data, info, asker, here }), sent: true, asker: me }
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
  const party = partyOf(target.session)
  const head = label(from, replyFor(asker, target, route.kind))

  if (route.kind === 'send-message' || route.kind === 'remote-control') {
    out(`Use the SendMessage tool, to "${route.to}". Start the message with this line: ${head}`)
    return { code: 3, sent: false, projectId, asker: me, party }
  }
  const message = `${head}\n\n${text}`
  if (route.kind === 'codex-queue') {
    const r = run('codex', [...route.command.slice(1), message])
    if (r.error || r.status !== 0) throw new Refused(`codex queue failed: ${failure(r, 'codex')}`, r.status || 1)
    return { code: out(JSON.stringify({ route: 'codex-queue', to: route.to })), sent: true, projectId, asker: me, party }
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
  return { code: out(JSON.stringify({ route: 'board', to: route.to, uid, status: 'waiting' })), sent: true, projectId, asker: me, party }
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
  const refuse = () =>
    new Refused(String(to).toLowerCase() === 'master' ? `no master session is running${info?.name ? ` (${info.name}-master)` : ''}: it is off, or not current; ask in the Plannotator Inbox instead` : `no session for ${to}; peers lists who is running`)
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
  return { code: out(JSON.stringify({ route: 'board', to, uid, status: 'waiting', idle: true })), projectId: info.id, party: { sessionId: null, unitId: card.unitId || to, name: null } }
}

function deviceIdFromBoard() {
  const r = run('keel-board', ['device-id', '--json'])
  try {
    return JSON.parse(r.stdout).deviceId
  } catch {
    throw new Refused('cannot tell which Mac this is: keel-board device-id failed', 2)
  }
}

// ---- main ----

function out(s) {
  process.stdout.write(`${s}\n`)
  return 0
}

const USAGE = `keel-messaging peers [--md|--json]
keel-messaging send <to> "<text>" [--text-file <path>] [--route <kind>] [--wait-reply <time>]   (text "-": read stdin)
    <to>: a ticket or unit, a session name or id, a bridge:… address, or master (the project's master)
    --wait-reply 20m: if <to> has not answered in that time (1m to 24h), this session gets a note
keel-messaging inbox-dir              where the Claude Code receiver's inbox folders are (used by the module)`

export async function main(argv) {
  const [cmd, ...rest] = argv
  try {
    if (cmd === 'peers') return peers(rest)
    if (cmd === 'send') return await send(rest)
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
