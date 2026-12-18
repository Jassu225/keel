#!/usr/bin/env node
// deliver.mjs — the delivery job of keel-messaging, run by keel-board's daemon on this Mac
// (keel-plugin.json, job `deliver`). It takes the messages addressed to this Mac that still wait
// and puts each into the session it is for:
//
//   Codex target        `codex queue`          -> status "delivered"
//   Claude Code target  a file in the session's inbox folder (the module in hooks/register.ts
//                       submits it as a turn when the session is idle and then sets "delivered")
//                                              -> status "handed"
//
// A record's statuses: waiting -> delivered | handed -> delivered | failed | dropped.
// A message whose target isn't running stays "waiting". A ticket's next session gets it: the
// job looks again every minute while any waits, and at the daemon's start. That timed look reads
// only local files (the session files of this Mac) and touches the store only when a waiting
// message's target seems to be running here: no timed store reads.
//
// stdin: the job JSON (docs/keel-plugins.md, "What the script gets on stdin"). Plain Node, built-ins only.
// Exit 0 when done (1 when an outcome could not be told to the board yet: the next run tells it).
// Last stdout line: {"summary": "..."}.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const COLLECTION = 'keel-messaging/messages'
const REPEAT_MS = 60_000 // an identical text from one sender to one target within this is dropped
const MAX_UNDELIVERED = 50 // files in one inbox that the module hasn't taken yet
const OVERRIDE = { 'keel-board': 'KEEL_MESSAGING_KEEL_BOARD', codex: 'KEEL_MESSAGING_CODEX' }

const cmdEnv = () => {
  const home = process.env.HOME || homedir()
  // The daemon's PATH may lack the shims of ~/.local/bin and Homebrew.
  return { ...process.env, PATH: [process.env.PATH, `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':') }
}
const run = (cmd, args, input) =>
  spawnSync(process.env[OVERRIDE[cmd]] || cmd, args, { encoding: 'utf8', input, env: cmdEnv(), maxBuffer: 256 * 1024 * 1024 })
const firstLine = (r, cmd) => {
  if (r.error) return `${cmd}: ${r.error.code === 'ENOENT' ? 'not found on PATH' : r.error.message}`
  return ((r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0] || `exit ${r.status}`).slice(0, 300)
}
const ok = (r) => !r.error && r.status === 0

/** This plugin's own data folder (docs/keel-plugins.md, "Where a plugin keeps its files"). */
export const dataDir = (env = process.env) => (env.KEEL_MESSAGING_DATA || join(env.HOME || homedir(), '.keel', 'plugins', 'keel-messaging', 'data')).replace(/\/+$/, '')

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
/** Whole file or nothing: written aside, then renamed. */
function writeAtomic(file, text) {
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}

const time = (rec) => {
  const t = Date.parse(rec.createdAt)
  return Number.isFinite(t) ? t : 0
}

const lower = (v) => String(v ?? '').toLowerCase()
const jsonFiles = (dir, suffix) => {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(suffix)).map((n) => join(dir, n))
  } catch {
    return []
  }
}

/**
 * The sessions of this Mac that local files show: Claude Code's ~/.claude/sessions/*.json and
 * keel's Codex live records. A file existing is enough (no liveness check: the store read that
 * follows decides). [{ sessionId, cwd, name }]
 */
export function localSessions(env = process.env) {
  const home = env.HOME || homedir()
  const files = [...jsonFiles(join(home, '.claude', 'sessions'), '.json'), ...jsonFiles(join(home, '.keel', 'plugins', 'keel', 'data', 'codex-sessions'), '.live.json')]
  const out = []
  for (const f of files) {
    const j = readJson(f, null)
    if (j && typeof j === 'object') out.push({ sessionId: j.sessionId ?? null, cwd: j.cwd ?? null, name: j.name ?? null })
  }
  return out
}

/** Does a waiting message's target (sessionId, unitId, name...) fit one of these sessions? */
export function targetMatches(target, sessions) {
  const sid = lower(target?.sessionId)
  const unit = lower(target?.unitId)
  return sessions.some((s) => {
    if (sid && lower(s.sessionId) === sid) return true
    if (!unit) return false
    const last = lower(s.cwd).replace(/\/+$/, '').split('/').pop()
    return last === unit || lower(s.name).endsWith(unit)
  })
}

const targetOf = (rec, projectId) => ({
  sessionId: rec.data?.to?.sessionId ?? null,
  unitId: rec.data?.to?.unitId ?? null,
  name: rec.data?.to?.name ?? null,
  app: rec.data?.to?.app ?? null,
  project: rec.projectId ?? projectId,
})

/** The newest session of this Mac among those that fit; started-last wins. */
const newest = (rows) => rows.sort((a, b) => (Date.parse(b.session.startedAt) || 0) - (Date.parse(a.session.startedAt) || 0))[0] ?? null

/**
 * The session a message goes to now: the one it names, else (it is gone) the newest live
 * session on the same ticket on this Mac. Null: wait.
 */
export function findSession(rows, to, projectId) {
  const mine = rows.filter((r) => r.device?.self && r.session && (!projectId || !r.session.projectId || r.session.projectId === projectId))
  const named = to?.sessionId ? mine.find((r) => r.session.sessionId === to.sessionId) : null
  if (named) return named.session
  if (to?.unitId) return newest(mine.filter((r) => r.session.unitId === to.unitId))?.session ?? null
  return null
}

const isCodex = (s) => s.app === 'codex'

function loadSessions() {
  const r = run('keel-board', ['peers', '--json'])
  if (!ok(r)) throw new Error(`cannot read peers: ${firstLine(r, 'keel-board')}`)
  try {
    return JSON.parse(r.stdout).rows ?? []
  } catch {
    throw new Error('cannot read peers: keel-board printed no JSON')
  }
}

function dataList(project, device) {
  const r = run('keel-board', ['data', 'list', COLLECTION, '--project', project, '--device', device])
  if (!ok(r)) throw new Error(`cannot list messages: ${firstLine(r, 'keel-board')}`)
  return JSON.parse(r.stdout)
}
function dataGet(project, uid) {
  const r = run('keel-board', ['data', 'get', COLLECTION, uid, '--project', project])
  if (!ok(r)) return null
  try {
    return JSON.parse(r.stdout)
  } catch {
    return null
  }
}
/** Merges the patch into the record. False: the board could not be told (kept, tried again next run). */
function dataUpdate(project, uid, patch) {
  return ok(run('keel-board', ['data', 'update', COLLECTION, uid, '--project', project], JSON.stringify(patch)))
}

const nowIso = () => new Date().toISOString()
const hash = (s) => createHash('sha256').update(s).digest('hex')
const safe = (s) => String(s).replace(/[^\w.:-]/g, '_')

/** Undelivered files in an inbox: the module hasn't taken them yet. */
function inboxCount(dir) {
  try {
    return readdirSync(dir).filter((n) => n.endsWith('.json')).length
  } catch {
    return 0
  }
}

/** Put the message where the Claude Code module will find it. */
function handToInbox(data, session, rec, projectId) {
  const dir = join(data, 'inbox', safe(session.sessionId))
  mkdirSync(dir, { recursive: true })
  const d = rec.data
  const createdAt = rec.createdAt || nowIso()
  const file = { uid: rec.uid, label: d.label, text: d.text, from: d.from ?? null, createdAt, project: projectId }
  writeAtomic(join(dir, `${safe(createdAt)}-${safe(rec.uid)}.json`), `${JSON.stringify(file)}\n`)
}

/** A message that is waiting and has what delivery needs. */
const deliverable = (rec) => rec?.data?.status === 'waiting' && typeof rec.data.text === 'string' && typeof rec.data.label === 'string'

export function main(input, { out = (s) => process.stdout.write(`${s}\n`) } = {}) {
  const projectId = input.project?.id
  const deviceId = input.device?.id
  if (!projectId || !deviceId) throw new Error('no project or device in the job input')
  const stateDir = input.stateDir
  if (stateDir) mkdirSync(stateDir, { recursive: true })
  const stateFile = stateDir ? join(stateDir, 'state.json') : null
  // patches: outcomes the board hasn't been told; recent: last accepted text per sender->target;
  // waiting: uids still waiting, targets: what recognises each one's target from local files.
  const state = { waiting: [], targets: {}, patches: {}, recent: {}, ...(stateFile ? readJson(stateFile, {}) : {}) }
  const data = dataDir()
  const counts = { delivered: 0, handed: 0, waiting: 0, failed: 0, dropped: 0 }

  // 1. Outcomes from an earlier run that the board didn't get.
  for (const [uid, patch] of Object.entries(state.patches)) if (dataUpdate(projectId, uid, patch)) delete state.patches[uid]

  // 2. The messages to look at: the new ones, the ones still waiting from before, and at the
  //    daemon's start (or Run now) everything the store says waits.
  //    The timed run reads the store only for a waiting message whose target a local file shows.
  const byUid = new Map()
  const stillWaiting = []
  const targets = {}
  let idle = 0 // waiting, target not seen here: left alone, no store call
  for (const rec of input.records ?? []) byUid.set(rec.uid, rec)
  if (!(input.records ?? []).length && input.trigger !== 'every') {
    for (const rec of dataList(projectId, deviceId)) byUid.set(rec.uid, rec)
  } else {
    const timed = input.trigger === 'every' && !(input.records ?? []).length
    const sessions = timed && state.waiting.length ? localSessions() : []
    for (const uid of state.waiting) {
      if (byUid.has(uid)) continue
      // No target kept (a state from before this): look it up once.
      if (timed && state.targets[uid] && !targetMatches(state.targets[uid], sessions)) {
        stillWaiting.push(uid)
        targets[uid] = state.targets[uid]
        idle++
        continue
      }
      byUid.set(uid, dataGet(projectId, uid))
    }
  }
  const todo = [...byUid.values()].filter((r) => deliverable(r) && !(r.uid in state.patches)).sort((a, b) => time(a) - time(b) || a.uid.localeCompare(b.uid))

  let rows = null
  const keep = (rec) => {
    stillWaiting.push(rec.uid)
    targets[rec.uid] = targetOf(rec, projectId)
    counts.waiting++
  }
  const tell = (rec, patch) => {
    if (!dataUpdate(projectId, rec.uid, patch)) state.patches[rec.uid] = patch
  }

  for (const rec of todo) {
    const d = rec.data
    // Loop guard: the same text again from the same sender to the same target, soon after.
    const key = `${d.from?.sessionId || d.from?.name || '?'}>${d.to?.sessionId || d.to?.unitId || '?'}`
    const sum = hash(d.text)
    const last = state.recent[key]
    if (last && last.hash === sum && Math.abs(time(rec) - last.at) <= REPEAT_MS) {
      tell(rec, { status: 'dropped', why: 'repeated' })
      counts.dropped++
      continue
    }

    rows ??= loadSessions()
    // Open question: a message for a session that is gone, with no ticket to follow, waits
    // for good (no expiry yet: store-wide TTLs are in the backlog).
    const session = findSession(rows, d.to, projectId)
    if (!session) {
      keep(rec)
      continue
    }
    const target = { sessionId: session.sessionId, name: session.name ?? null }
    const message = `${d.label}\n\n${d.text}`

    if (isCodex(session)) {
      const r = run('codex', ['queue', '--thread', session.name || session.sessionId, '--message', message])
      if (ok(r)) {
        tell(rec, { status: 'delivered', deliveredTo: target, deliveredAt: nowIso() })
        counts.delivered++
      } else {
        tell(rec, { status: 'failed', why: firstLine(r, 'codex') })
        counts.failed++
        continue
      }
    } else {
      if (inboxCount(join(data, 'inbox', safe(session.sessionId))) >= MAX_UNDELIVERED) {
        keep(rec)
        continue
      }
      handToInbox(data, session, rec, projectId)
      tell(rec, { status: 'handed', handedTo: target, handedAt: nowIso() })
      counts.handed++
    }
    state.recent[key] = { hash: sum, at: time(rec) }
  }

  // Forget what is older than the window, so the file stays small.
  const horizon = Date.now() - 10 * REPEAT_MS
  for (const [k, v] of Object.entries(state.recent)) if (v.at < horizon) delete state.recent[k]
  state.waiting = stillWaiting
  state.targets = targets
  counts.waiting += idle
  if (stateFile) writeAtomic(stateFile, `${JSON.stringify(state)}\n`)

  const unreported = Object.keys(state.patches).length
  const parts = [`${counts.delivered} delivered`, `${counts.handed} handed`, `${counts.waiting} waiting`]
  if (counts.failed) parts.push(`${counts.failed} failed`)
  if (counts.dropped) parts.push(`${counts.dropped} dropped`)
  if (unreported) parts.push(`${unreported} not yet told to the board`)
  out(JSON.stringify({ summary: parts.join(', ') }))
  return unreported ? 1 : 0
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  let code = 1
  try {
    let input = {}
    try {
      input = JSON.parse(readFileSync(0, 'utf8') || '{}')
    } catch {
      throw new Error('no job JSON on stdin')
    }
    code = main(input)
  } catch (e) {
    process.stderr.write(`deliver: ${e.message}\n`)
  }
  process.exitCode = code
}
