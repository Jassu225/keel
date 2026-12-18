import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

import { BEAT_MS, MARKER, POLL_MS } from './inbox'

// The module (register.ts) as a session runs it: a file system in memory beneath the plugin (the kit has no
// disk), the keel-messaging command answering `inbox-dir`, and `$.prompt.submit` recorded. The module keeps
// state of its own (busy, the report queue), so each test starts from a fresh load.

const INBOX = '/data/inbox'
const SID = 's1'
const DIR = `${INBOX}/${SID}`
const LABEL = '[message from master (Claude Code, A) — not from the person. Answer with: keel-messaging send "master" "…"]'

const message = (uid: string, over: Record<string, unknown> = {}) =>
  JSON.stringify({ uid, text: `${LABEL}\n\nstatus?`, createdAt: '2026-12-18T10:00:00.000Z', project: 'p1', ...over })
const file = (uid: string) => `1797588000000-${uid}.json`

interface World {
  files: Map<string, string>
  /** In order: every write or rename the module made, and each prompt it submitted. */
  ops: string[]
  submitted: string[]
  options: { failReports: boolean; submit: 'ok' | 'drop' | 'throw'; failDone: boolean; sid: string }
  clock: ReturnType<typeof mock.clock>
}

function world(on: On): World {
  const files = new Map<string, string>()
  const ops: string[] = []
  const submitted: string[] = []
  const options: World['options'] = { failReports: false, submit: 'ok', failDone: false, sid: SID }
  const clock = mock.clock(on, { now: Date.parse('2026-12-18T10:00:00.000Z') })
  const short = (p: string) => p.replace(`${DIR}/`, '')

  on('process.run', (_$, e) => {
    const done = { exitCode: 0, stderr: '', isStdoutTruncated: false, isStderrTruncated: false }
    if (e.argv.at(-1) === 'inbox-dir') return { value: { ...done, stdout: `${INBOX}\n` } }
    return { value: { ...done, stdout: '' } } // the mod.log line
  })
  on('session.id', () => ({ value: options.sid }))
  on('fs.read', (_$, e) => {
    const t = e.path.endsWith('/.claude-plugin/plugin.json') ? JSON.stringify({ name: 'keel-messaging', version: '9.9.9' }) : files.get(e.path)
    return t === undefined ? { deny: 'ENOENT' } : { value: t }
  })
  on('fs.exists', (_$, e) => ({ value: files.has(e.path) }))
  on('fs.write', (_$, e) => {
    if (options.failReports && e.path.includes('/reports/')) return { deny: 'EIO' }
    files.set(e.path, e.text)
    ops.push(`write ${short(e.path).replace(/\.\d+\.tmp$/, '.tmp')}`)
    return { value: undefined }
  })
  on('fs.remove', (_$, e) => {
    files.delete(e.path)
    return { value: undefined }
  })
  on('fs.rename', (_$, e) => {
    const text = files.get(e.from)
    if (text === undefined) return { deny: 'ENOENT' }
    if (options.failDone && e.to.includes('/done/')) return { deny: 'EIO' }
    files.delete(e.from)
    files.set(e.to, text)
    ops.push(`rename ${short(e.from).replace(/\.\d+\.tmp$/, '.tmp')} -> ${short(e.to)}`)
    return { value: undefined }
  })
  on('fs.list', (_$, e) => {
    const prefix = `${e.path}/`
    const seen = new Map<string, 'file' | 'dir'>()
    for (const p of files.keys()) {
      if (!p.startsWith(prefix)) continue
      const rest = p.slice(prefix.length)
      const name = rest.split('/')[0]!
      seen.set(name, rest.includes('/') ? 'dir' : 'file')
    }
    if (!seen.size) return { deny: 'ENOENT' }
    return { value: [...seen].map(([name, kind]) => ({ name, kind, size: 1, mtimeMs: 0, isLink: false })) }
  })
  on('prompt.submit', (_$, e) => {
    ops.push('submit')
    submitted.push(e.text)
    if (options.submit === 'throw') throw new Error('hook failed')
    return options.submit === 'drop' ? { drop: 'refused by a hook' } : { text: e.text }
  })
  on('turn.start', (_$, e) => ({ turnId: e.turnId }))
  on('turn.complete', (_$, e) => ({ text: e.answer }))
  on('session.start', () => ({ cwd: '/work' }))
  return { files, ops, submitted, options, clock }
}

const start = async ($: Engine) => $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })

const names = (w: World, dir: string) => [...w.files.keys()].filter(p => p.startsWith(`${DIR}/${dir}/`)).map(p => p.slice(DIR.length + dir.length + 2)).sort()
const inboxNames = (w: World) => [...w.files.keys()].filter(p => p.startsWith(`${DIR}/`) && !p.slice(DIR.length + 1).includes('/')).map(p => p.slice(DIR.length + 1)).sort()
const report = (w: World, uid: string) => JSON.parse(w.files.get(`${DIR}/reports/${uid}.json`) ?? 'null')

test('the module says it runs: module.json at the first check (version from the manifest), refreshed each minute, never taken for a message', async ($, on) => {
  const w = world(on)
  await start($)
  await w.clock.advance(POLL_MS)
  const first = JSON.parse(w.files.get(`${DIR}/${MARKER}`)!)
  expect(first.version).toBe('9.9.9')
  expect(first.startedAt).toBe(first.seenAt)
  expect(w.submitted).toEqual([])
  expect(inboxNames(w)).toEqual([MARKER])
  // Not rewritten before a minute is up, then rewritten with a newer seenAt.
  await w.clock.advance(BEAT_MS - 2 * POLL_MS)
  expect(JSON.parse(w.files.get(`${DIR}/${MARKER}`)!).seenAt).toBe(first.seenAt)
  await w.clock.advance(3 * POLL_MS)
  const later = JSON.parse(w.files.get(`${DIR}/${MARKER}`)!)
  expect(later.startedAt).toBe(first.startedAt)
  expect(Date.parse(later.seenAt)).toBeGreaterThan(Date.parse(first.seenAt))
  // Never submitted as a message, however many checks.
  await w.clock.advance(10 * POLL_MS)
  expect(w.submitted).toEqual([])
  expect(names(w, 'done')).toEqual([])
})

test('claim, submit, report, done: in that order; the file ends in done/ with its report', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  await start($)
  await w.clock.advance(POLL_MS)
  expect(w.submitted).toEqual([`${LABEL}\n\nstatus?`])
  const steps = w.ops.filter(o => !o.includes(MARKER))
  expect(steps).toEqual([`rename ${file('r1')} -> taking/${file('r1')}`, 'submit', 'write reports/.r1.tmp', 'rename reports/.r1.tmp -> reports/r1.json', `rename taking/${file('r1')} -> done/${file('r1')}`])
  expect(report(w, 'r1')).toEqual({ uid: 'r1', project: 'p1', status: 'delivered', at: expect.any(String) })
  expect(names(w, 'taking')).toEqual([])
  expect(names(w, 'done')).toEqual([file('r1')])
  expect(inboxNames(w)).toEqual([MARKER])
  // Taken once: more checks submit nothing.
  await w.clock.advance(5 * POLL_MS)
  expect(w.submitted.length).toBe(1)
})

test('a hook that drops or throws, and a text without the label, are reported dropped with the reason', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  w.files.set(`${DIR}/${file('r2')}`.replace('1797588000000', '1797588000001'), message('r2', { text: '/compact' }))
  w.files.set(`${DIR}/${file('r3')}`.replace('1797588000000', '1797588000002'), message('r3'))
  w.options.submit = 'drop'
  await start($)
  await w.clock.advance(3 * POLL_MS)
  expect(report(w, 'r1')).toMatchObject({ status: 'dropped', why: 'refused by a hook' })
  expect(report(w, 'r2')).toMatchObject({ status: 'dropped', why: 'not a message from deliver.mjs (no label)' })
  expect(report(w, 'r3')).toMatchObject({ status: 'dropped', why: 'refused by a hook' })
  expect(w.submitted.length).toBe(2) // r2 was never submitted
  expect(names(w, 'done').length).toBe(3)
})

test('a message waits while a main-loop turn runs (a subagent\'s turn does not count) and is taken when it ends', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  await start($)
  await $.turn.start({ text: 'work', turnId: 't1' })
  await w.clock.advance(3 * POLL_MS)
  expect(w.submitted).toEqual([])
  expect(inboxNames(w)).toContain(file('r1'))
  await $.turn.start({ text: 'sub', turnId: 't2', agentId: 'a1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't2', agentId: 'a1', reason: 'answer' })
  await w.clock.advance(POLL_MS)
  expect(w.submitted).toEqual([]) // the main turn still runs
  await $.turn.complete({ answer: 'done', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.advance(POLL_MS)
  expect(w.submitted.length).toBe(1)
  expect(names(w, 'done')).toEqual([file('r1')])
})

test('a report that cannot be written keeps the file in taking/, is not submitted again, and is written when it can be', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  w.options.failReports = true
  await start($)
  await w.clock.advance(POLL_MS)
  expect(w.submitted.length).toBe(1)
  expect(names(w, 'taking')).toEqual([file('r1')])
  expect(names(w, 'done')).toEqual([]) // never in done/ without its report
  // Several checks later (recoverTaking runs in each): still one submit, still in taking/.
  await w.clock.advance(5 * POLL_MS)
  expect(w.submitted.length).toBe(1)
  expect(names(w, 'taking')).toEqual([file('r1')])
  expect(inboxNames(w)).not.toContain(file('r1'))
  w.options.failReports = false
  await w.clock.advance(POLL_MS)
  expect(report(w, 'r1')).toMatchObject({ status: 'delivered' })
  expect(names(w, 'taking')).toEqual([])
  expect(names(w, 'done')).toEqual([file('r1')])
  expect(w.submitted.length).toBe(1)
})

test('a failed move to done/ after the report is repaired by the next check (the report is there: done/, not a second submit)', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  w.options.failDone = true
  await start($)
  await w.clock.advance(POLL_MS)
  expect(report(w, 'r1')).toMatchObject({ status: 'delivered' })
  expect(names(w, 'taking')).toEqual([file('r1')])
  w.options.failDone = false
  await w.clock.advance(POLL_MS)
  expect(names(w, 'taking')).toEqual([])
  expect(names(w, 'done')).toEqual([file('r1')])
  expect(w.submitted.length).toBe(1)
})

test('recoverTaking: what an earlier load left in taking/ goes to done/ when its report exists, else back to the inbox and is submitted', async ($, on) => {
  const w = world(on)
  // r1 was submitted and reported before the reload; r2 was claimed and the session ended before it was submitted.
  w.files.set(`${DIR}/taking/${file('r1')}`, message('r1'))
  w.files.set(`${DIR}/reports/r1.json`, JSON.stringify({ uid: 'r1', project: 'p1', status: 'delivered', at: 't' }))
  w.files.set(`${DIR}/taking/${file('r2')}`.replace('1797588000000', '1797588000001'), message('r2'))
  w.files.set(`${DIR}/taking/junk.json`, 'not json')
  await start($)
  await w.clock.advance(POLL_MS)
  expect(names(w, 'done')).toEqual(expect.arrayContaining([file('r1'), 'junk.json']))
  expect(w.submitted).toEqual([`${LABEL}\n\nstatus?`]) // r2 only
  expect(report(w, 'r2')).toMatchObject({ status: 'delivered' })
  expect(names(w, 'taking')).toEqual([])
  expect(names(w, 'done').length).toBe(3)
})

test('the timer starts from a turn event too (a retry when the start at session.start failed)', async ($, on) => {
  const w = world(on)
  w.files.set(`${DIR}/${file('r1')}`, message('r1'))
  await $.turn.start({ text: 'x', turnId: 't1' })
  await $.turn.complete({ answer: '', durationMs: 1, isAborted: false, turnId: 't1', reason: 'answer' })
  await w.clock.advance(POLL_MS)
  expect(w.files.has(`${DIR}/${MARKER}`)).toBe(true)
  expect(w.submitted.length).toBe(1)
})

test('after /clear the session id changes: the new id gets its marker at once and its own messages', async ($, on) => {
  const w = world(on)
  await start($)
  await w.clock.advance(POLL_MS)
  expect(w.files.has(`${INBOX}/s1/${MARKER}`)).toBe(true)
  w.options.sid = 's2'
  w.files.set(`${INBOX}/s2/${file('r1')}`, message('r1'))
  await w.clock.advance(POLL_MS)
  expect(w.files.has(`${INBOX}/s2/${MARKER}`)).toBe(true)
  expect(w.submitted.length).toBe(1)
  expect(w.files.has(`${INBOX}/s2/done/${file('r1')}`)).toBe(true)
})
