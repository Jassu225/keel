import type { EngineInterface, Register } from 'claude-code'

import { BEAT_MS, buildMarker, buildReport, dataOf, inboxDir, isLabelled, LOG_SCRIPT, MARKER, oldestFirst, parseFile, POLL_MS, promptText, type Report } from './inbox'

// The keel-messaging receiver for Claude Code. Claude Code loads it in every session where
// the plugin is switched on. keel-board's daemon (scripts/deliver.mjs) puts a message for this
// session into <inbox>/<session id>/; this module takes the oldest one when the session is
// idle, submits it as a turn and leaves a report next to it. It never runs keel-board:
// deliver.mjs is the one writer of message records and turns the report into a status. The
// module API has no file watcher, so it looks every few seconds. No inbox folder, nothing to do.
//
// A file is claimed into taking/ and moves to done/ only after `$.prompt.submit` resolved AND its
// report was written, so a session that ends mid-way leaves the file where deliver.mjs can take it
// back, and a file in done/ always has its report (a report that cannot be written is retried every
// check, the file staying in taking/).
//
// The module also writes `<inbox>/<session id>/module.json` ({ startedAt, seenAt, version }) at once and
// every minute: deliver.mjs hands a message only to a session that has one. The timer starts at
// session.start, which Claude Code raises again for a module that is reloaded (a hot reload stops the
// timer; the new copy's session.start starts it) or enabled later; a turn event starts it too, as a retry
// when the first start failed. After /clear the session id changes without a session.start: each check
// asks for the id, and a new id gets its own folder and marker.
//
// Idle vs busy: as in keel-master, counted from turn.start / turn.complete on the main loop
// (no `agentId`). `$.prompt.submit` itself never interrupts a turn.

let busy = false
let submitting = false
let checking = false
let started = false
let root: string | null = null // `keel-messaging inbox-dir`, asked once
let nextRootTry = 0
/** Reports that could not be written yet (by uid), with the file waiting in taking/; tried again on the next check. */
const unwritten = new Map<string, { report: Report; name: string }>()
let startedAt: string | null = null
let version: string | null = null
/** The marker's last write: the session it was for and when (ms). */
let beat: { sessionId: string; at: number } | null = null

async function readText($: EngineInterface, path: string): Promise<string | null> {
  return $.fs.read(path).then(
    t => (typeof t === 'string' ? t : null),
    () => null,
  )
}

/** The inbox folder, from the plugin's own command (never a path written here). Asked again after a minute if it failed. */
async function inboxRoot($: EngineInterface): Promise<string | null> {
  if (root) return root
  const now = await $.clock.now()
  if (now < nextRootTry) return null
  const r = await $.process.run([`${$.plugin.root}/scripts/keel-messaging`, 'inbox-dir'], { timeoutMs: 30_000 }).catch(() => null)
  const path = (r && r.exitCode === 0 ? r.stdout.trim().split('\n')[0] : '') ?? ''
  if (path.startsWith('/')) root = path
  else nextRootTry = now + 60_000
  return root
}

/** One line in `<data>/mod.log`: what the module did with each message. */
async function modLog($: EngineInterface, inbox: string, line: string): Promise<void> {
  const at = new Date(await $.clock.now()).toISOString()
  await $.process.run(['/bin/sh', '-c', LOG_SCRIPT, 'mod-log', dataOf(inbox), `${at} ${line}`]).catch(() => null)
}

/** The report, written whole: under a temporary name, then renamed (`$.fs.write` alone is not atomic). */
async function writeReport($: EngineInterface, folder: string, report: Report): Promise<boolean> {
  const tmp = `${folder}/reports/.${report.uid}.${await $.clock.now()}.tmp`
  try {
    await $.fs.write(tmp, JSON.stringify(report))
    await $.fs.rename(tmp, `${folder}/reports/${report.uid}.json`)
    return true
  } catch {
    await $.fs.remove(tmp).catch(() => undefined)
    return false
  }
}

/** The marker deliver.mjs looks for, written whole at the start and again each minute (and at once for a new session id after /clear). */
async function writeMarker($: EngineInterface, folder: string, sessionId: string): Promise<void> {
  const now = await $.clock.now()
  if (beat && beat.sessionId === sessionId && now - beat.at < BEAT_MS) return
  if (version === null) {
    const manifest = await readText($, `${$.plugin.root}/.claude-plugin/plugin.json`)
    try {
      version = String((JSON.parse(manifest ?? '{}') as { version?: unknown }).version ?? '')
    } catch {
      version = ''
    }
  }
  startedAt ??= new Date(now).toISOString()
  const tmp = `${folder}/.${MARKER}.${now}.tmp`
  try {
    await $.fs.write(tmp, JSON.stringify(buildMarker(startedAt, new Date(now).toISOString(), version)))
    await $.fs.rename(tmp, `${folder}/${MARKER}`)
    beat = { sessionId, at: now }
  } catch {
    await $.fs.remove(tmp).catch(() => undefined)
  }
}

async function exists($: EngineInterface, path: string): Promise<boolean> {
  return $.fs.exists(path).catch(() => false)
}

/**
 * Files left in taking/ by an earlier run of this module (a reload or a crash): reported already → done/,
 * else back for the next turn. A file whose report is still waiting to be written (`unwritten`) was
 * submitted: it stays where it is.
 */
async function recoverTaking($: EngineInterface, folder: string): Promise<void> {
  const names = (await $.fs.list(`${folder}/taking`).catch(() => [])).filter(f => f.kind === 'file' && f.name.endsWith('.json')).map(f => f.name)
  for (const name of names) {
    const path = `${folder}/taking/${name}`
    const m = parseFile(await readText($, path))
    if (m && unwritten.has(m.uid)) continue
    const submitted = m ? await exists($, `${folder}/reports/${m.uid}.json`) : true
    await $.fs.rename(path, submitted ? `${folder}/done/${name}` : `${folder}/${name}`).catch(() => undefined)
  }
}

async function check($: EngineInterface): Promise<void> {
  if (checking || submitting) return
  checking = true
  try {
    const inbox = await inboxRoot($)
    const session = await $.session.id()
    const folder = inbox ? inboxDir(inbox, session) : null
    if (!inbox || !folder) return
    await writeMarker($, folder, session)
    const entries = await $.fs.list(folder).catch(() => null)
    if (!entries) return // no inbox folder (the marker could not be written either): nothing for this session
    for (const [uid, u] of [...unwritten]) {
      if (!(await writeReport($, folder, u.report))) continue
      unwritten.delete(uid)
      await $.fs.rename(`${folder}/taking/${u.name}`, `${folder}/done/${u.name}`).catch(() => undefined)
    }
    await recoverTaking($, folder)
    if (busy) return
    const name = oldestFirst((await $.fs.list(folder).catch(() => entries)).filter(f => f.kind === 'file').map(f => f.name))[0]
    if (!name) return
    const taking = `${folder}/taking/${name}`
    // The claim: a file another process moved first fails here and is not submitted twice.
    const claimed = await $.fs.rename(`${folder}/${name}`, taking).then(
      () => true,
      () => false,
    )
    if (!claimed) return
    const message = parseFile(await readText($, taking))
    if (!message) {
      await $.fs.rename(taking, `${folder}/done/${name}`).catch(() => undefined)
      return void (await modLog($, inbox, `skipped ${name}: not a message`))
    }

    const at = async () => new Date(await $.clock.now()).toISOString()
    let report: Report
    if (!isLabelled(message)) report = buildReport(message, { drop: 'not a message from deliver.mjs (no label)' }, await at())
    else {
      submitting = true
      try {
        const result = await $.prompt.submit({ text: promptText(message) })
        const drop = result && typeof result === 'object' && 'drop' in result && result.drop ? String(result.drop) : null
        report = buildReport(message, { drop }, await at())
      } catch (err) {
        report = buildReport(message, { drop: err instanceof Error ? err.message : String(err) }, await at())
      } finally {
        submitting = false
      }
    }
    // The report first, then done/: a file in done/ always has its report. A report that cannot be written
    // keeps the file in taking/ and is tried again at every check.
    if (await writeReport($, folder, report)) await $.fs.rename(taking, `${folder}/done/${name}`).catch(() => undefined)
    else unwritten.set(report.uid, { report, name })
    await modLog($, inbox, `${report.status} ${message.uid}${report.why ? `: ${report.why}` : ''}`)
  } finally {
    checking = false
  }
}

/** Starts the check timer once per load of the module (and so after a reload, at the next turn event). */
function ensureStarted($: EngineInterface): void {
  if (started) return
  started = true
  try {
    $.clock.every(POLL_MS, () => {
      void check($).catch(() => undefined)
    })
  } catch {
    started = false // never let the receiver break a session
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    ensureStarted($)
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) busy = true
    ensureStarted($)
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) busy = false
    ensureStarted($)
    return next(e)
  })
}
