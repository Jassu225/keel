import type { EngineInterface, Register } from 'claude-code'

import { dataDir, inboxDir, oldestFirst, outcomePatch, parseMessage, parseReport, POLL_MS, promptText, updateArgs, type Report } from './inbox'

// The keel-messaging receiver for Claude Code. Claude Code loads it in every session where
// the plugin is switched on. keel-board's daemon (scripts/deliver.mjs) puts a message for this
// session into <data>/inbox/<session id>/; this module takes the oldest one when the session is
// idle, submits it as a turn and tells the board what became of it. The module API has no file
// watcher, so it looks every few seconds. No inbox folder, nothing to do.
//
// Idle vs busy: as in keel-master, counted from turn.start / turn.complete on the main loop
// (no `agentId`). `$.prompt.submit` itself never interrupts a turn.

let busy = false
let submitting = false
let checking = false
let started = false
let homeDir = ''
let override: string | null = null

async function readText($: EngineInterface, path: string): Promise<string | null> {
  return $.fs.read(path).then(
    t => (typeof t === 'string' ? t : null),
    () => null,
  )
}

/** One line in `<data>/mod.log`: what the module did with each message. */
async function modLog($: EngineInterface, line: string): Promise<void> {
  const at = new Date(await $.clock.now()).toISOString()
  await $.process
    .run(['/bin/sh', '-c', 'mkdir -p "$1" && printf "%s\\n" "$2" >> "$1/mod.log"', 'mod-log', dataDir(homeDir, override), `${at} ${line}`])
    .catch(() => null)
}

/** Tell the board. A report that can't be sent stays in reports/ and is tried again on the next check. */
async function sendReport($: EngineInterface, folder: string, report: Report): Promise<void> {
  const path = `${folder}/reports/${report.uid}.json`
  await $.fs.write(path, JSON.stringify(report)).catch(() => undefined)
  const r = await $.process.run(updateArgs(report), { stdin: JSON.stringify(report.patch), timeoutMs: 30_000 }).catch(() => null)
  if (r && r.exitCode === 0) await $.fs.remove(path).catch(() => undefined)
  else await modLog($, `report ${report.uid} not sent yet: ${r ? r.stderr.trim().split('\n')[0] : 'keel-board did not run'}`)
}

async function retryReport($: EngineInterface, folder: string): Promise<void> {
  const names = (await $.fs.list(`${folder}/reports`).catch(() => [])).filter(f => f.kind === 'file' && f.name.endsWith('.json')).map(f => f.name)
  const name = names.sort()[0]
  if (!name) return
  const path = `${folder}/reports/${name}`
  const report = parseReport(await readText($, path))
  if (!report) return void (await $.fs.remove(path).catch(() => undefined))
  await sendReport($, folder, report)
}

async function check($: EngineInterface): Promise<void> {
  if (checking || submitting) return
  checking = true
  try {
    const folder = inboxDir(dataDir(homeDir, override), await $.session.id())
    if (!folder) return
    const entries = await $.fs.list(folder).catch(() => null)
    if (!entries) return // no inbox folder: no message for this session
    await retryReport($, folder)
    if (busy) return
    const name = oldestFirst(entries.filter(f => f.kind === 'file').map(f => f.name))[0]
    if (!name) return
    const from = `${folder}/${name}`
    const message = parseMessage(await readText($, from))
    // The claim: a file another process moved first fails here and is not submitted twice.
    const claimed = await $.fs.rename(from, `${folder}/done/${name}`).then(
      () => true,
      () => false,
    )
    if (!claimed) return
    if (!message) return void (await modLog($, `skipped ${name}: not a message`))

    submitting = true
    let patch: Record<string, unknown>
    try {
      const result = await $.prompt.submit({ text: promptText(message) })
      const drop = result && typeof result === 'object' && 'drop' in result && result.drop ? String(result.drop) : null
      patch = outcomePatch({ drop }, new Date(await $.clock.now()).toISOString())
    } catch (err) {
      patch = outcomePatch({ drop: err instanceof Error ? err.message : String(err) }, '')
    } finally {
      submitting = false
    }
    await modLog($, `${patch.status} ${message.uid}${patch.why ? `: ${String(patch.why)}` : ''}`)
    await sendReport($, folder, { uid: message.uid, project: message.project, patch })
  } finally {
    checking = false
  }
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    try {
      homeDir = (await $.env.get('HOME')) ?? ''
      override = (await $.env.get('KEEL_MESSAGING_DATA')) ?? null
      if (homeDir && !started) {
        started = true
        $.clock.every(POLL_MS, () => {
          void check($).catch(() => undefined)
        })
      }
    } catch {
      // never let the receiver break a session's start
    }
    return next(e)
  })

  on('turn.start', async ($, e, next) => {
    if (e.agentId === undefined) busy = true
    return next(e)
  })

  on('turn.complete', async ($, e, next) => {
    if (e.agentId === undefined) busy = false
    return next(e)
  })
}
