#!/usr/bin/env node
// deliver.mjs — the delivery job of keel-messaging, run by keel-board's daemon on this Mac
// (keel-plugin.json, job `deliver`: when a record for this Mac arrives, at the daemon's start, and
// every minute). It is the ONLY writer of message records: the Claude Code module (hooks/register.ts)
// never runs keel-board, it only leaves files, and this job turns them into statuses.
//
//   Codex target        `codex queue`          -> "delivered"
//   Claude Code target  a file in the session's inbox folder -> "handed"; the module submits it as a
//                       turn when the session is idle and leaves a report, which this job reads
//                       -> "delivered" | "dropped"
//
// Statuses: waiting -> handed -> delivered | dropped, waiting -> delivered | failed | dropped.
// delivered, failed and dropped are final (state.done keeps them 14 days, so a record seen again is
// skipped); handed -> waiting is the one step back: the session ended before it took the message (or
// never did), so the message goes to the ticket's next session. There is no `retry` in
// keel-plugin.json: the every-minute run is the retry.
//
// What it keeps in stateDir (one per project; the inbox tree under the data folder is shared, so a
// run touches only files whose `project` is its own):
//   waiting/<uid>.json   the record, saved BEFORE any work on it, removed when it is final
//   handed/<uid>.json    { sessionId, name, file, misses, at, stuckSince?, gone? } a message in a Claude
//                        Code session's inbox
//   state.json           done (final statuses), patches (what the board hasn't been told, the latest
//                        per uid), recent (loop guard), sent (rate limit), tries, told (the why last
//                        told for a waiting record), bounces (take-backs and the sessions tried),
//                        attempts (codex failures), codexPending (a codex call that may have queued)
//
// A Claude Code session is handed a message only when its module said it runs: `inbox/<sid>/module.json`
// (hooks/register.ts) with a `seenAt` of the last 5 minutes. A session opened before keel-messaging was
// switched on has no module, however its `plugins` read.
//
// `send --wait-reply <time>`'s reminders are kept here too (`keel-messaging send` writes `<data>/waits/<id>.json`,
// lib/waits.mjs; a background `sleep` wakes no Codex session, so the every-minute run is the clock): a wait of this
// project past its time gets a note in the sender's session (else its ticket's newest) and is removed (kept while no
// such session is live here, up to a week); a message from the party waited on, handed to the sender, removes it
// first. An older keel-messaging's `ask-master` asks (`<data>/auto-asks/<unit>.json`) become waits on the master.
//
// The timed run reads only local files and the daemon's devices cache (`keel board devices --json
// --cache`); it touches the store only to tell an outcome (`data update`). No timed store reads.
//
// stdin: the job JSON (docs/keel-plugins.md, "What the script gets on stdin"). Plain Node, built-ins only.
// Exit 0 when done (1 when something could not be done or told to the board yet: the next run does it).
// Last stdout line: {"summary": "..."}.
import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { dataDir as resolveDataDir } from './lib/paths.mjs'
import { boardReply, label as buildLabel } from './lib/routes.mjs'
import { clearWaits, readWaits, spoken, writeWait } from './lib/waits.mjs'

const PLUGIN = 'keel-messaging'
const COLLECTION = `${PLUGIN}/messages`
const MIN = 60_000
const DAY = 24 * 3600_000
const REPEAT_MS = MIN // an identical text from one sender to one target within this is dropped
const MAX_UNDELIVERED = 50 // files in one inbox that the module hasn't taken yet
const RATE_MAX = 10 // messages per minute from one sender to one target; the rest wait for the next run
const RATE_MS = MIN
const DONE_KEEP_MS = 14 * DAY // how long a final status is remembered
const FILE_KEEP_MS = 7 * DAY // how long the module's done/ files and reports stay
const GONE_KEEP_MS = 7 * DAY // a session folder of a session gone this long is removed
const GIVE_UP_MS = Number(process.env.KEEL_MESSAGING_GIVE_UP_MS) || 7 * DAY // a waiting message with no session to go to
const LIST_SINCE_MS = 7 * DAY // the start run lists the store's waiting records of the last week
const LIST_LIMIT = 500
const CALL_TIMEOUT_MS = 15_000 // every command this job runs but codex
const CODEX_TIMEOUT_MS = Number(process.env.KEEL_MESSAGING_CODEX_TIMEOUT_MS) || 60_000 // `codex queue` (keel-plugin.json's job timeout is 3 min)
const WORK_BUDGET_MS = 60_000 // stop starting messages after this (a codex call can take 60 s more)
const PATCH_BUDGET_MS = 20_000 // the old patches get this much of a run, so the waiting messages always get time
const MAX_MISSES = 5 // runs that a handed message's file can be nowhere before it is taken back
const MAX_TRIES = 5 // runs in which one message made the job throw before it is failed
const MAX_ATTEMPTS = 5 // runs in which `codex queue` failed clearly before the message is failed
const MAX_BOUNCES = 3 // times a message is taken back from a session that did not take it, before it is failed
const STUCK_TAKE_BACK_MS = 15 * MIN // the file still in inbox/ this long while its session is idle (or its module not seen): taken back
const GONE_RUNS = 2 // runs a session must be gone before a file in its taking/ is taken back
const FRESH_MS = 5 * MIN // a module's `seenAt` is current within this
const NO_MODULE = 'no keel-messaging module in that session yet'
const OVERRIDE = { board: 'KEEL_MESSAGING_KEEL_BOARD', keel: 'KEEL_MESSAGING_KEEL', codex: 'KEEL_MESSAGING_CODEX' }
const WAIT_KEEP_MS = 7 * DAY // a reminder that could not be given this long is forgotten
const WAIT_MAX_TRIES = 5 // runs in which `codex queue` failed clearly for one reminder
const LEGACY_ASK_MS = 20 * MIN // an older ask-master's timer
const LEGACY_ASK_KINDS = ['question', 'skip?', 'plan']
const FINAL = ['delivered', 'failed', 'dropped']
const MESSAGE_FILE = /^\d+-[\w-]+\.json$/ // `<ms>-<uid>.json`; module.json and the like are not messages

const cmdEnv = () => {
  const home = process.env.HOME || homedir()
  // The daemon's PATH may lack the shims of ~/.local/bin and Homebrew.
  return { ...process.env, PATH: [process.env.PATH, `${home}/.local/bin`, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(':') }
}
// The board's command is `keel board`; KEEL_MESSAGING_KEEL_BOARD (tests) names one that takes what follows it.
const command = (cmd, args) =>
  cmd === 'board' && !process.env[OVERRIDE[cmd]]
    ? [process.env[OVERRIDE.keel] || 'keel', ['board', ...args]]
    : [process.env[OVERRIDE[cmd]] || cmd, args]
const run = (cmd, args, input, timeout = CALL_TIMEOUT_MS) =>
  spawnSync(...command(cmd, args), { encoding: 'utf8', input, env: cmdEnv(), maxBuffer: 256 * 1024 * 1024, timeout })
const firstLine = (r, cmd) => {
  if (r.error) return `${cmd}: ${r.error.code === 'ENOENT' ? 'not found on PATH' : r.error.code === 'ETIMEDOUT' ? 'timed out' : r.error.message}`
  return ((r.stderr || r.stdout || `exit ${r.status}`).trim().split('\n')[0] || `exit ${r.status}`).slice(0, 300)
}
const ok = (r) => !r.error && r.status === 0
/** The text cut to at most `bytes` UTF-8 bytes (what goes into a record is measured in bytes). */
const clip = (s, bytes) => {
  const t = String(s ?? '')
  return Buffer.byteLength(t) <= bytes ? t : Buffer.from(t).subarray(0, bytes).toString('utf8').replace(/\uFFFD+$/, '')
}

const readJson = (file, fallback) => {
  try {
    return JSON.parse(readFileSync(file, 'utf8'))
  } catch {
    return fallback
  }
}
/** Whole file or nothing: written aside, then renamed. */
function writeAtomic(file, text) {
  mkdirSync(join(file, '..'), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, text)
  renameSync(tmp, file)
}
const remove = (file) => {
  try {
    unlinkSync(file)
  } catch {}
}
const names = (dir, suffix = '.json') => {
  try {
    return readdirSync(dir).filter((n) => n.endsWith(suffix) && !n.startsWith('.'))
  } catch {
    return []
  }
}
/** The message files of an inbox folder (not module.json, not a temporary file). */
const messageNames = (dir) => names(dir).filter((n) => MESSAGE_FILE.test(n))

const SAFE = /^[\w-]+$/
const lower = (v) => String(v ?? '').toLowerCase()
const time = (rec) => {
  const t = Date.parse(rec.createdAt)
  return Number.isFinite(t) ? t : 0
}
const nowIso = () => new Date().toISOString()
const hash = (s) => createHash('sha256').update(s).digest('hex')

// ---- which session a message goes to ----

const hasPlugin = (s) => Array.isArray(s.plugins) && s.plugins.includes(PLUGIN)
const isCodex = (s) => s.app === 'codex'
const isClaude = (s) => (s.app ?? 'claude') === 'claude'
const newest = (rows) => [...rows].sort((a, b) => (Date.parse(b.startedAt) || 0) - (Date.parse(a.startedAt) || 0))[0] ?? null
const noPlugin = (s) => ({ failed: `${s.name || s.sessionId} has no keel-messaging switched on in its project` })

/**
 * The session a message goes to now, among the live sessions of this Mac: the one it names (session
 * id), else the newest on its ticket, else the one with its exact name (a master restarts under the
 * same name). A session named by id or name that lacks keel-messaging fails the message; a ticket
 * goes to its newest session that has it. A Claude Code session counts only when `ready(session)`:
 * its module said it runs. Sessions in `avoid` (ones that did not take this message) are left for last.
 * `{ session }`, `{ failed: why }`, `{ wait: why }` (a session is there but cannot take it yet), or null: wait.
 */
export function findSession(sessions, to, projectId, { ready = () => true, avoid = [] } = {}) {
  const mine = sessions.filter((s) => s && (!projectId || !s.projectId || s.projectId === projectId))
  if (avoid.length) {
    const found = pick(
      mine.filter((s) => !avoid.includes(s.sessionId)),
      to,
      ready,
    )
    if (found?.session) return found
  }
  return pick(mine, to, ready)
}

function pick(mine, to, ready) {
  const usable = (s) => hasPlugin(s) && (isCodex(s) || (isClaude(s) && ready(s)))
  let lacking = null
  let notReady = null
  if (to?.sessionId) {
    const s = mine.find((x) => lower(x.sessionId) === lower(to.sessionId))
    if (s && usable(s)) return { session: s }
    if (s && hasPlugin(s)) notReady = { wait: NO_MODULE }
    else if (s) lacking = noPlugin(s)
  }
  if (to?.unitId) {
    // A ticket goes to its newest session that can take it, even when the one it named cannot.
    const live = mine.filter((x) => lower(x.unitId) === lower(to.unitId))
    const s = newest(live.filter(usable))
    if (s) return { session: s }
    if (live.some(hasPlugin)) return { wait: NO_MODULE }
    if (live.length) return null // its sessions have no keel-messaging (yet): wait for one that has
  }
  if (lacking) return lacking
  if (notReady) return notReady
  if (to?.name) {
    const live = mine.filter((x) => x.name === to.name)
    const s = newest(live.filter(usable))
    if (s) return { session: s }
    if (live.some(hasPlugin)) return { wait: NO_MODULE }
    if (live.length) return noPlugin(newest(live))
  }
  return null
}

/** The devices the daemon knows, from its own cache (no store read). */
function loadDevices() {
  // `--cache` reads only the daemon's <dataDir>/devices.json (exit 2 when it is missing). Each device:
  // { deviceId, label, name, self, sessions: [{ sessionId, name, unitId, app?, plugins?, projectId?, status?, startedAt, … }] };
  // an older daemon's sessions have no `plugins` (counted as not having keel-messaging).
  const r = run('board', ['devices', '--json', '--cache'])
  if (!ok(r)) throw new Error(`cannot read devices: ${firstLine(r, 'keel board')}`)
  try {
    const devices = JSON.parse(r.stdout).devices
    if (!Array.isArray(devices)) throw new Error('no devices')
    return devices
  } catch {
    throw new Error('cannot read devices: keel board printed no device list')
  }
}

/** `keel board data list`: the store's records for this Mac of the last week, newest first, at most 500. */
function dataList(project, device) {
  const since = new Date(Date.now() - LIST_SINCE_MS).toISOString()
  const r = run('board', ['data', 'list', COLLECTION, '--project', project, '--device', device, '--since', since, '--limit', String(LIST_LIMIT)])
  if (!ok(r)) return { error: `cannot list messages: ${firstLine(r, 'keel board')}`, unreachable: r.error || r.status !== 1 }
  try {
    return { records: JSON.parse(r.stdout) }
  } catch {
    return { error: 'cannot list messages: keel board printed no JSON', unreachable: false }
  }
}
/**
 * Merges the patch into the record. `told`; `refused` (exit 1: the board will never take this patch, so
 * it is dropped, not retried); `unreachable` (exit 2, a timeout, no command: kept, tried again next run).
 */
function dataUpdate(project, uid, patch) {
  const r = run('board', ['data', 'update', COLLECTION, uid, '--project', project], JSON.stringify(patch))
  if (ok(r)) return { result: 'told' }
  if (!r.error && r.status === 1) return { result: 'refused', why: firstLine(r, 'keel board') }
  return { result: 'unreachable', why: firstLine(r, 'keel board') }
}

export async function main(input, { out = (s) => process.stdout.write(`${s}\n`), clock = Date.now } = {}) {
  const started = Date.now()
  const projectId = input.project?.id
  const deviceId = input.device?.id
  if (!projectId || !deviceId) throw new Error('no project or device in the job input')
  const stateDir = input.stateDir
  if (!stateDir) throw new Error('no stateDir in the job input')
  const waitingDir = join(stateDir, 'waiting')
  const handedDir = join(stateDir, 'handed')
  mkdirSync(waitingDir, { recursive: true })
  mkdirSync(handedDir, { recursive: true })
  const stateFile = join(stateDir, 'state.json')
  const state = { done: {}, patches: {}, recent: {}, sent: {}, tries: {}, told: {}, bounces: {}, attempts: {}, codexPending: {}, prunedAt: 0, ...readJson(stateFile, {}) }
  const saveState = () => writeAtomic(stateFile, `${JSON.stringify(state)}\n`)
  const counts = { delivered: 0, handed: 0, waiting: 0, failed: 0, dropped: 0, requeued: 0, timers: 0 }
  const problems = []
  const refused = [] // patches the board refused: dropped, said in the summary
  let storeDown = false // the store did not answer this run: no more calls to it
  // The inbox tree <data>/inbox, found with Keel's keel-home.mjs only when something needs it, and kept in the state.
  let root = null
  const inbox = async () => {
    if (!root && !process.env.KEEL_MESSAGING_DATA && state.inbox && existsSync(state.inbox)) root = state.inbox
    if (!root) root = join(await resolveDataDir(), 'inbox')
    state.inbox = root
    return root
  }
  let devices = null
  let devicesFailed = false
  /** The daemon's devices cache, read once per run and only when something waits or is handed. */
  const getDevices = () => {
    if (devices || devicesFailed) return devices
    try {
      devices = loadDevices()
    } catch (e) {
      devicesFailed = true
      problems.push(e.message)
    }
    return devices
  }

  /** `<data>`, the folder of the inbox tree; null when it can't be found (no wait can exist then). */
  const dataRoot = async () => {
    try {
      return dirname(await inbox())
    } catch {
      return null
    }
  }
  const masterName = input.project?.name ? `${input.project.name}-master` : null
  /** A message from `from` reached `session`: the waits `session` has on `from` are answered. */
  const clearAsk = async (session, from) => {
    const data = await dataRoot()
    if (data) clearWaits(data, { receiver: session, sender: from, project: projectId })
  }

  const wFile = (uid) => join(waitingDir, `${uid}.json`)
  const hFile = (uid) => join(handedDir, `${uid}.json`)
  const readWaiting = (uid) => readJson(wFile(uid), null)
  const writeHanded = (uid, h) => writeAtomic(hFile(uid), `${JSON.stringify(h)}\n`)

  /** Try to tell the board the latest patch of a record. True: settled (told, or refused for good). */
  const sendPatch = (uid) => {
    const patch = state.patches[uid]
    if (!patch) return true
    if (storeDown) return false
    const r = dataUpdate(projectId, uid, patch)
    if (r.result === 'told') {
      delete state.patches[uid]
      return true
    }
    if (r.result === 'refused') {
      delete state.patches[uid] // never retried; the uid stays in state.done
      refused.push(`${uid}: ${r.why}`)
      process.stderr.write(`deliver: the board refused the update of ${uid} (${patch.status}): ${r.why}\n`)
      return true
    }
    storeDown = true
    return false
  }
  /** Tell the board; what it didn't get is kept (the latest patch per uid) and sent on the next run. */
  const tell = (uid, patch) => {
    for (const k of ['why', 'note']) if (typeof patch[k] === 'string') patch = { ...patch, [k]: clip(patch[k], 600) }
    // A why told for a waiting record is cleared by the next status that has none of its own.
    if (patch.status === 'waiting' && !patch.why && state.told[uid]) patch = { ...patch, why: null }
    else if (patch.status !== 'waiting' && state.told[uid] && !('why' in patch)) patch = { ...patch, why: null }
    if (patch.status === 'waiting' && patch.why) state.told[uid] = patch.why
    else delete state.told[uid]
    state.patches[uid] = patch
    saveState()
    sendPatch(uid)
    saveState()
  }
  /** A final status: remembered first, then the local copies go, then the board is told. */
  const finish = (uid, patch, key) => {
    state.done[uid] = { status: patch.status, at: Date.now() }
    delete state.tries[uid]
    delete state.bounces[uid]
    delete state.attempts[uid]
    delete state.codexPending[uid]
    state.patches[uid] = patch
    saveState()
    remove(wFile(uid))
    remove(hFile(uid))
    counts[key]++
    tell(uid, patch)
  }
  /** A waiting message stays so, with the reason when there is one (told once, and again only when it changes). */
  const wait = (uid, why) => {
    counts.waiting++
    const w = why ? clip(why, 600) : null
    if (w !== (state.told[uid] ?? null)) tell(uid, w ? { status: 'waiting', why: w } : { status: 'waiting' })
  }

  // 1. Every record that comes in is saved before any other work: a run that dies early strands none.
  const incoming = [...(input.records ?? [])]
  if (!incoming.length && input.trigger !== 'every') {
    // The daemon's start (or Run now): whatever the store still says waits here (the last week's).
    const l = dataList(projectId, deviceId)
    if (l.error) {
      problems.push(l.error)
      if (l.unreachable) storeDown = true
    } else incoming.push(...l.records)
  }
  const finalPending = (uid) => FINAL.includes(state.patches[uid]?.status)
  for (const rec of incoming) {
    const uid = rec?.uid
    if (typeof uid !== 'string' || !SAFE.test(uid) || rec.data?.status !== 'waiting') continue
    if (uid in state.done || finalPending(uid) || existsSync(hFile(uid))) continue
    if (rec.projectId && rec.projectId !== projectId) continue
    writeAtomic(wFile(uid), `${JSON.stringify(rec)}\n`)
  }
  for (const uid of names(waitingDir).map((n) => n.slice(0, -5))) {
    if (uid in state.done) {
      remove(wFile(uid)) // final already (a run cut off before it cleaned up)
      remove(hFile(uid))
    }
  }

  // 2. Outcomes from an earlier run that the board didn't get, with a budget of their own.
  const over = () => Date.now() - started > WORK_BUDGET_MS
  for (const uid of Object.keys(state.patches)) {
    if (storeDown || Date.now() - started > PATCH_BUDGET_MS) break
    sendPatch(uid)
  }
  saveState()

  // 3. Handed messages (in a Claude Code session's inbox). The module leaves a report once it submitted
  //    or dropped one: the status goes to the board here, then the report and the module's done/ file
  //    are deleted. A message whose session ended before it took it, or never did, goes back to waiting.
  const inboxFilesOf = (sid, uid) => {
    const base = join(root, sid)
    const found = []
    for (const [where, dir] of [['inbox', base], ['taking', join(base, 'taking')], ['done', join(base, 'done')]]) {
      for (const n of names(dir)) if (n.endsWith(`-${uid}.json`)) found.push({ where, path: join(dir, n), name: n })
    }
    return found
  }
  /** The rename is the claim: if it fails the file just moved, and the next run looks again. */
  const reclaim = (sid, f) => {
    const aside = join(root, sid, 'reclaimed', f.name)
    try {
      mkdirSync(join(aside, '..'), { recursive: true })
      renameSync(f.path, aside)
    } catch {
      return false
    }
    remove(aside)
    return true
  }
  /** Back to waiting: the saved record, and the board told. Not counted against the message. */
  const requeue = (uid) => {
    remove(hFile(uid))
    const rec = readWaiting(uid)
    if (!rec) return
    writeAtomic(wFile(uid), `${JSON.stringify({ ...rec, data: { ...rec.data, status: 'waiting' } })}\n`)
    counts.requeued++
    tell(uid, { status: 'waiting', handedTo: null, handedAt: null })
  }
  /** Taken back from a session that did not take it: counted, so a message is not bounced for ever; the next try prefers another session. */
  const bounce = (uid, h, why) => {
    const b = (state.bounces[uid] ??= { n: 0, sessions: [] })
    b.n++
    if (!b.sessions.includes(h.sessionId)) b.sessions.push(h.sessionId)
    if (b.n >= MAX_BOUNCES) finish(uid, { status: 'failed', why: `taken back ${b.n} times, no session took it: ${why}` }, 'failed')
    else requeue(uid)
  }
  /** The file is in none of the session's folders: looked for a few runs (the run that handed it may have died before writing it). */
  const missed = (uid, h) => {
    if ((h.misses ?? 0) + 1 < MAX_MISSES) writeHanded(uid, { ...h, misses: (h.misses ?? 0) + 1 })
    else bounce(uid, h, 'its file was lost')
  }

  /** A session's module said it runs: its marker was written (`seenAt`) in the last 5 minutes. Needs `root`. */
  const moduleSeen = (sid) => {
    if (!root || !SAFE.test(sid ?? '')) return false
    const seen = Date.parse(readJson(join(root, sid, 'module.json'), null)?.seenAt)
    return Number.isFinite(seen) && Date.now() - seen < FRESH_MS
  }
  const handedUids = names(handedDir).map((n) => n.slice(0, -5))
  if (handedUids.length) await inbox()
  for (const uid of handedUids) {
    if (over()) break
    const h = readJson(hFile(uid), null)
    if (!h || typeof h.sessionId !== 'string' || !SAFE.test(h.sessionId) || uid in state.done) {
      remove(hFile(uid))
      continue
    }
    try {
      // The files first, then the report: the module writes a report before it moves a file to done/,
      // so a file in done/ with no report in this order has none.
      const files = inboxFilesOf(h.sessionId, uid)
      const reportFile = join(root, h.sessionId, 'reports', `${uid}.json`)
      const report = readJson(reportFile, null)
      if (report && report.project === projectId && (report.status === 'delivered' || report.status === 'dropped')) {
        const to = { sessionId: h.sessionId, name: clip(h.name, 120) || null }
        if (report.status === 'delivered') finish(uid, { status: 'delivered', deliveredTo: to, deliveredAt: typeof report.at === 'string' ? report.at : nowIso() }, 'delivered')
        else finish(uid, { status: 'dropped', why: String(report.why || 'not submitted').slice(0, 300) }, 'dropped')
        for (const f of files) remove(f.path)
        for (const f of inboxFilesOf(h.sessionId, uid)) remove(f.path)
        remove(reportFile)
        continue
      }
      const inInbox = files.find((f) => f.where === 'inbox')
      const inTaking = files.find((f) => f.where === 'taking')
      const inDone = files.find((f) => f.where === 'done')
      if (inDone && !inInbox && !inTaking) {
        // Only a file that was not a message gets to done/ without a report.
        for (const f of files) remove(f.path)
        finish(uid, { status: 'dropped', why: 'no report' }, 'dropped')
        continue
      }
      const all = getDevices()
      if (!all) continue
      const row = (all.find((d) => d.self)?.sessions ?? []).find((s) => s.sessionId === h.sessionId)
      if (row) {
        if (h.gone) writeHanded(uid, { ...h, gone: 0 })
        if (inInbox) {
          // The module takes a file only when its session is idle, so a busy one, or one waiting on the person, is
          // not stuck however long it takes. Stuck is: exactly idle (the cache says `status: 'idle'`, nothing
          // waiting on the person; any other or missing status stops the clock), or its module not seen for 5
          // minutes (it is not polling at all). Stuck for 15 minutes in a row with the file untaken: taken back.
          const stuck = (row.status === 'idle' && !row.waiting) || !moduleSeen(h.sessionId)
          if (!stuck) {
            if (h.stuckSince) writeHanded(uid, { ...h, stuckSince: null })
          } else if (!h.stuckSince) writeHanded(uid, { ...h, stuckSince: Date.now() })
          else if (Date.now() - h.stuckSince >= STUCK_TAKE_BACK_MS) {
            if (reclaim(h.sessionId, inInbox)) bounce(uid, h, 'its session did not take it in 15 minutes')
          }
        } else if (!inTaking) missed(uid, h) // run that handed it died between its two writes, or the file was deleted
        continue
      }
      // Its session is gone.
      if (inInbox) {
        if (reclaim(h.sessionId, inInbox)) requeue(uid)
      } else if (inTaking) {
        // It may have been submitted (the module leaves taking/ only after the report): taken back only when
        // the session stayed gone for two runs in a row.
        const gone = (h.gone ?? 0) + 1
        if (gone < GONE_RUNS) writeHanded(uid, { ...h, gone })
        else if (reclaim(h.sessionId, inTaking)) requeue(uid)
      } else missed(uid, h)
    } catch (e) {
      problems.push(`${uid}: ${e.message}`)
    }
  }

  // 4. The waiting messages, oldest first.
  const waitingNow = names(waitingDir)
    .map((n) => n.slice(0, -5))
    .filter((u) => !(u in state.done) && !existsSync(hFile(u)))
  const all = waitingNow.length ? getDevices() : null
  const live = all?.find((d) => d.self)?.sessions ?? []
  const todo = all
    ? waitingNow
        .map(readWaiting)
        .filter(Boolean)
        .sort((a, b) => time(a) - time(b) || a.uid.localeCompare(b.uid))
    : []
  counts.waiting += waitingNow.length - todo.length // seen but not workable now (no devices cache)
  const sentLast = (key) => (state.sent[key] = (state.sent[key] ?? []).filter((t) => t > Date.now() - RATE_MS))
  // A Claude Code session takes a message only when its module said it runs: the marker is in the inbox tree.
  if (todo.length && live.some((s) => isClaude(s) && hasPlugin(s))) await inbox()
  const ready = (s) => moduleSeen(s.sessionId)

  for (const rec of todo) {
    if (over()) {
      counts.waiting++
      continue
    }
    const uid = rec.uid
    const d = rec.data ?? {}
    try {
      if (typeof d.text !== 'string' || !d.text) {
        finish(uid, { status: 'failed', why: 'the message has no text' }, 'failed')
        continue
      }
      // Loop guard: the same text again from the same sender to the same target, soon after
      // (never against its own earlier pass: a record handed back to waiting is the same record).
      const key = `${d.from?.sessionId || d.from?.name || '?'}>${d.to?.sessionId || d.to?.unitId || d.to?.name || '?'}`
      const sum = hash(d.text)
      const last = state.recent[key]
      if (last && last.uid !== uid && last.hash === sum && Math.abs(time(rec) - last.at) <= REPEAT_MS) {
        finish(uid, { status: 'dropped', why: 'repeated' }, 'dropped')
        continue
      }

      const found = findSession(live, d.to, projectId, { ready, avoid: state.bounces[uid]?.sessions })
      if (!found || found.wait) {
        if (time(rec) && Date.now() - time(rec) > GIVE_UP_MS) finish(uid, { status: 'failed', why: 'no session for 7 days' }, 'failed')
        else wait(uid, found?.wait ?? null)
        continue
      }
      if (found.failed) {
        finish(uid, { status: 'failed', why: found.failed }, 'failed')
        continue
      }
      const session = found.session
      const rateKey = `${d.from?.unitId || d.from?.name || '?'}>${d.to?.unitId || d.to?.name || d.to?.sessionId || '?'}`
      if (sentLast(rateKey).length >= RATE_MAX) {
        wait(uid, null)
        continue
      }

      // The label is built here, from what the record says, and not taken from what was stored.
      const creator = all.find((x) => x.deviceId === rec.createdBy)
      const head = buildLabel({ name: d.from?.name, app: d.from?.app, mac: creator ? creator.label || creator.name : null }, boardReply(d.from))
      const message = `${head}\n\n${d.text}`
      const target = { sessionId: session.sessionId, name: clip(session.name, 120) || null }

      if (isCodex(session)) {
        const delivered = async (note) => {
          await clearAsk(session, d.from)
          state.recent[key] = { hash: sum, at: time(rec), uid }
          sentLast(rateKey).push(Date.now())
          finish(uid, { status: 'delivered', deliveredTo: target, deliveredAt: nowIso(), ...(note ? { note } : {}) }, 'delivered')
        }
        if (state.codexPending[uid]) {
          // An earlier run was cut off inside the call: it may have queued, and codex has no way to ask. Not sent again.
          await delivered('codex queue was cut off; probably queued')
          continue
        }
        // Said before the call, so a run killed inside it is known to have tried.
        state.codexPending[uid] = { at: Date.now() }
        saveState()
        const r = run('codex', ['queue', '--thread', session.name || session.sessionId, '--message', message], undefined, CODEX_TIMEOUT_MS)
        delete state.codexPending[uid]
        if (ok(r)) await delivered(null)
        else if (r.error?.code === 'ETIMEDOUT') await delivered('codex queue timed out; probably queued') // no resend: it may have queued
        else {
          // A missing codex or a clear failure: tried again by the next runs, failed after five.
          const n = (state.attempts[uid] = (state.attempts[uid] ?? 0) + 1)
          const why = firstLine(r, 'codex')
          if (n >= MAX_ATTEMPTS) finish(uid, { status: 'failed', why: `codex queue failed ${n} times: ${why}` }, 'failed')
          else wait(uid, why)
          continue
        }
      } else {
        const dir = join(await inbox(), session.sessionId)
        if (!SAFE.test(session.sessionId)) {
          finish(uid, { status: 'failed', why: 'the session has no usable id' }, 'failed')
          continue
        }
        if (messageNames(dir).length >= MAX_UNDELIVERED) {
          wait(uid, null) // a full inbox waits; the next run looks again
          continue
        }
        const at = time(rec) || Date.now()
        const file = `${String(at).padStart(13, '0')}-${uid}.json`
        // What the module needs to find the message again, written before the file it names. A run that dies
        // between the two leaves a handed record with no file: the next runs count it missed and take it back.
        writeHanded(uid, { sessionId: session.sessionId, name: target.name, file, misses: 0, at: Date.now() })
        try {
          writeAtomic(join(dir, file), `${JSON.stringify({ uid, text: message, createdAt: rec.createdAt ?? nowIso(), project: projectId })}\n`)
        } catch (e) {
          remove(hFile(uid)) // not handed after all
          throw e
        }
        await clearAsk(session, d.from)
        state.recent[key] = { hash: sum, at: time(rec), uid }
        sentLast(rateKey).push(Date.now())
        counts.handed++
        tell(uid, { status: 'handed', handedTo: target, handedAt: nowIso() })
      }
      delete state.tries[uid]
    } catch (e) {
      problems.push(`${uid}: ${e.message}`)
      state.tries[uid] = (state.tries[uid] ?? 0) + 1
      if (state.tries[uid] >= MAX_TRIES) finish(uid, { status: 'failed', why: `the delivery job failed ${MAX_TRIES} times: ${e.message}`.slice(0, 300) }, 'failed')
      else counts.waiting++
    } finally {
      saveState()
    }
  }

  // 4b. `--wait-reply` reminders: a wait of this project nobody answered in time. Local files and the devices cache
  //     only. A reply handed above has already removed its wait.
  const data = await dataRoot()
  // An older keel-messaging's ask-master ask: a wait on the master, as `send master --wait-reply 20m` writes.
  const legacy = data ? join(data, 'auto-asks') : null
  for (const n of legacy && masterName ? names(legacy) : []) {
    const f = join(legacy, n)
    const ask = readJson(f, null)
    if (ask?.project !== projectId) continue
    const unit = typeof ask.unit === 'string' && /^[\w.-]+$/.test(ask.unit) ? ask.unit : null
    if (unit && LEGACY_ASK_KINDS.includes(ask.kind) && Number.isFinite(Date.parse(ask.sentAt))) {
      writeWait(data, {
        id: `${Date.parse(ask.sentAt)}-ask-${unit.replace(/[^\w-]/g, '_')}`,
        project: projectId,
        from: { sessionId: ask.session ?? null, unitId: unit, name: null },
        to: { sessionId: null, unitId: null, name: masterName },
        afterMs: LEGACY_ASK_MS,
        sentAt: ask.sentAt,
        about: `[auto ${unit}] ${ask.kind}`,
        ...(ask.tries ? { tries: ask.tries } : {}),
      })
    }
    remove(f)
  }
  for (const { file: f, wait } of data ? readWaits(data) : []) {
    if (over()) break
    try {
      if (!wait) {
        remove(f) // not JSON (a write is atomic, so nothing of ours)
        continue
      }
      if (wait.project !== projectId) continue // another project's job keeps it
      const sent = Date.parse(wait.sentAt)
      const from = wait.from && (wait.from.sessionId || wait.from.unitId) ? wait.from : null
      if (!from || !wait.to || !Number.isFinite(sent) || !(wait.afterMs > 0)) {
        remove(f) // not one this version wrote
        continue
      }
      const age = clock() - sent
      if (age < wait.afterMs) continue
      if (age > WAIT_KEEP_MS) {
        process.stderr.write(`deliver: dropped a reminder for ${from.unitId || from.sessionId}: ${Math.round(age / DAY)} days old and never given\n`)
        remove(f)
        continue
      }
      const all = getDevices()
      if (!all) continue // no devices cache now: the next run
      const found = findSession(all.find((d) => d.self)?.sessions ?? [], { sessionId: from.sessionId, unitId: from.unitId, name: from.name }, projectId, { ready: (x) => moduleSeen(x.sessionId) })
      if (found?.wait) continue // its module has not said it runs yet: the next run
      // No session of the sender here now (between phases, or its window is being replaced): the wait stays, and the
      // note goes to the next one that appears, until the wait is a week old (above).
      if (!found?.session) continue
      const session = found.session
      const who = wait.to.name || wait.to.unitId || wait.to.sessionId
      const text = `[message from keel-messaging — not from the person. It is the reminder your \`send --wait-reply\` set. It can't be answered.]\n\nNo answer from ${who} in ${spoken(wait.afterMs)} to your message \`${wait.about ?? ''}\`. Ignore this if an answer already came.`
      if (isCodex(session)) {
        const r = run('codex', ['queue', '--thread', session.name || session.sessionId, '--message', text], undefined, CODEX_TIMEOUT_MS)
        if (!ok(r) && r.error?.code !== 'ETIMEDOUT') {
          const tries = (wait.tries ?? 0) + 1 // a clear failure: the next run tries again, five times
          if (tries >= WAIT_MAX_TRIES) {
            problems.push(`the reminder for ${from.unitId || from.sessionId} failed ${tries} times: ${firstLine(r, 'codex')}`)
            remove(f)
          } else writeAtomic(f, `${JSON.stringify({ ...wait, tries })}\n`)
          continue
        }
      } else {
        if (!SAFE.test(session.sessionId)) {
          remove(f)
          continue
        }
        const dir = join(await inbox(), session.sessionId)
        if (messageNames(dir).length >= MAX_UNDELIVERED) continue
        const uid = `wait-reply-${String(wait.id ?? clock()).replace(/[^\w-]/g, '_')}`
        writeAtomic(join(dir, `${String(clock()).padStart(13, '0')}-${uid}.json`), `${JSON.stringify({ uid, text, createdAt: new Date(clock()).toISOString(), project: projectId })}\n`)
      }
      remove(f)
      counts.timers++
    } catch (e) {
      problems.push(`reminder ${basename(f)}: ${e.message}`)
    }
  }

  // 5. Housekeeping: forget what is old, so the files stay small.
  const now = Date.now()
  for (const [uid, v] of Object.entries(state.done)) if (v.at < now - DONE_KEEP_MS && !(uid in state.patches)) delete state.done[uid]
  for (const [k, v] of Object.entries(state.recent)) if (v.at < now - 10 * REPEAT_MS) delete state.recent[k]
  for (const k of Object.keys(state.sent)) if (!sentLast(k).length) delete state.sent[k]
  for (const map of [state.told, state.bounces, state.attempts, state.codexPending]) {
    for (const uid of Object.keys(map)) if (!existsSync(wFile(uid)) && !existsSync(hFile(uid))) delete map[uid]
  }
  const treeRoot = root || (state.inbox && existsSync(state.inbox) ? state.inbox : null)
  if (treeRoot && now - state.prunedAt > 3600_000) {
    state.prunedAt = now
    pruneInbox(treeRoot, projectId, state)
  }
  saveState()

  const unreported = Object.keys(state.patches).length
  const parts = [`${counts.delivered} delivered`, `${counts.handed} handed`, `${counts.waiting} waiting`]
  if (counts.requeued) parts.push(`${counts.requeued} sent back to waiting`)
  if (counts.failed) parts.push(`${counts.failed} failed`)
  if (counts.dropped) parts.push(`${counts.dropped} dropped`)
  if (counts.timers) parts.push(`${counts.timers} reminder${counts.timers === 1 ? '' : 's'}`)
  if (unreported) parts.push(`${unreported} not yet told to the board`)
  if (refused.length) parts.push(`${refused.length} update refused by the board and dropped: ${refused[0]}`)
  if (problems.length) parts.push(`problem: ${problems[0]}`)
  out(JSON.stringify({ summary: parts.join(', ') }))
  return unreported || problems.length ? 1 : 0
}

/**
 * What the inbox tree keeps that nothing else removes: the module's done/ files older than a week (of this
 * project's messages; a file that isn't one goes too), reports this job already applied or older than a week,
 * and the folder of a session gone for a week once nothing is left in it.
 */
function pruneInbox(root, projectId, state) {
  const old = (f, ms) => {
    try {
      return Date.now() - statSync(f).mtimeMs >= ms
    } catch {
      return false
    }
  }
  for (const sid of names(root, '').filter((n) => SAFE.test(n))) {
    const base = join(root, sid)
    try {
      const done = join(base, 'done')
      for (const n of names(done)) {
        const f = join(done, n)
        if (!old(f, FILE_KEEP_MS)) continue
        const m = readJson(f, null)
        if (!m || m.project === projectId) remove(f)
      }
      const reports = join(base, 'reports')
      for (const n of names(reports)) {
        const f = join(reports, n)
        const r = readJson(f, null)
        if (!r) {
          if (old(f, FILE_KEEP_MS)) remove(f) // not a report
        } else if (r.project === projectId && (r.uid in state.done || old(f, FILE_KEEP_MS))) remove(f)
      }
      for (const n of readdirSync(reports)) if (n.startsWith('.') && n.endsWith('.tmp') && old(join(reports, n), DAY)) remove(join(reports, n)) // the module's half-written ones
      // A session folder with no sign of life for a week: its empty subfolders and its marker go, then the folder
      // itself if nothing (another project's message, an undelivered file) is left. rmdir never removes what is in one.
      const seen = Date.parse(readJson(join(base, 'module.json'), null)?.seenAt)
      const quiet = Math.max(Number.isFinite(seen) ? seen : 0, statSync(base).mtimeMs)
      if (Date.now() - quiet < GONE_KEEP_MS) continue
      for (const sub of ['taking', 'done', 'reports', 'reclaimed']) {
        try {
          rmdirSync(join(base, sub))
        } catch {}
      }
      remove(join(base, 'module.json'))
      try {
        rmdirSync(base)
      } catch {}
    } catch {}
  }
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
    code = await main(input)
  } catch (e) {
    process.stderr.write(`deliver: ${e.message}\n`)
  }
  process.exitCode = code
}
