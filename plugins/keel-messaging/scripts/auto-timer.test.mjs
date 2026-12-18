// deliver.mjs's keeper of auto-mode's 20-minute timer (keel-messaging ask-master writes the asks).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from './deliver.mjs'

const MIN = 60_000
const FAKE = `#!/usr/bin/env node
const fs = require('fs'), path = require('path')
const dir = process.env.FAKE_DIR, name = path.basename(process.argv[1]), args = process.argv.slice(2)
fs.appendFileSync(dir + '/calls.log', JSON.stringify({ name, args }) + '\\n')
const all = JSON.parse(fs.readFileSync(dir + '/responses.json', 'utf8'))
const r = all[name + ' ' + args.slice(0, 2).join(' ')] || all[name + ' ' + args[0]] || { status: 1, stderr: 'no canned answer' }
process.stdout.write(r.stdout || ''); process.stderr.write(r.stderr || ''); process.exit(r.status || 0)
`
const U = (n) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const sess = (s) => ({ name: null, unitId: null, projectId: 'proj-1', app: 'claude', plugins: ['keel-messaging'], startedAt: '2026-12-18T00:00:00Z', ...s })
const codex = sess({ sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex' })
const claude = sess({ sessionId: 'k1', name: 'A:AGW-5', unitId: 'AGW-5' })

/** A sandbox with a data folder, a state folder, fake keel-board and codex; `sessions` are this Mac's live ones. */
function setup(sessions) {
  const dir = mkdtempSync(join(tmpdir(), 'ktimer-'))
  const bin = join(dir, 'bin')
  mkdirSync(bin)
  for (const n of ['keel-board', 'codex']) {
    writeFileSync(join(bin, n), FAKE)
    chmodSync(join(bin, n), 0o755)
  }
  const devices = { source: 'cache', self: 'a', devices: [{ deviceId: 'a', label: 'A', name: 'Mac a', self: true, sessions }] }
  writeFileSync(join(dir, 'responses.json'), JSON.stringify({ 'keel-board devices': { stdout: JSON.stringify(devices) }, 'keel-board data update': { stdout: '{}' }, 'codex queue': { stdout: 'queued' } }))
  Object.assign(process.env, {
    FAKE_DIR: dir,
    KEEL_MESSAGING_DATA: join(dir, 'data'),
    KEEL_MESSAGING_KEEL_BOARD: join(bin, 'keel-board'),
    KEEL_MESSAGING_CODEX: join(bin, 'codex'),
    KEEL_MESSAGING_GIVE_UP_MS: String(20 * 365 * 86_400_000),
  })
  const box = { dir, data: join(dir, 'data'), stateDir: join(dir, 'state') }
  // A Claude Code session takes a message only when its module said it runs.
  for (const s of sessions.filter((x) => x.app !== 'codex')) {
    mkdirSync(join(box.data, 'inbox', s.sessionId), { recursive: true })
    writeFileSync(join(box.data, 'inbox', s.sessionId, 'module.json'), JSON.stringify({ seenAt: new Date().toISOString() }))
  }
  return box
}
const askPath = (box, unit = 'AGW-5') => join(box.data, 'auto-asks', `${unit}.json`)
const writeAsk = (box, over = {}, unit = 'AGW-5') => {
  mkdirSync(join(box.data, 'auto-asks'), { recursive: true })
  writeFileSync(askPath(box, unit), JSON.stringify({ unit, kind: 'question', sentAt: new Date().toISOString(), session: 'c1', project: 'proj-1', ...over }))
}
/** Runs the job `ahead` ms after "now" (the clock is injected). */
async function run(box, ahead, input = {}) {
  const lines = []
  const job = { job: 'deliver', trigger: 'every', project: { id: 'proj-1', name: 'agent-works' }, device: { id: 'a' }, stateDir: box.stateDir, records: [], ...input }
  const code = await main(job, { out: (s) => lines.push(s), clock: () => Date.now() + ahead })
  return { code, summary: JSON.parse(lines.at(-1)).summary }
}
const calls = (box) => (existsSync(join(box.dir, 'calls.log')) ? readFileSync(join(box.dir, 'calls.log'), 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : [])
const queued = (box) => calls(box).filter((c) => c.name === 'codex')
const inboxFiles = (box, sid) => (existsSync(join(box.data, 'inbox', sid)) ? readdirSync(join(box.data, 'inbox', sid)).filter((n) => /^\d+-.*\.json$/.test(n)) : [])
const MASTER_FROM = { sessionId: 'm1', name: 'agent-works-master', unitId: null, app: 'claude', deviceId: 'a', mac: 'A', project: 'proj-1' }
const reply = (uid, text, to, from = MASTER_FROM) => ({
  uid,
  projectId: 'proj-1',
  device: 'a',
  createdBy: 'a',
  createdAt: new Date().toISOString(),
  data: { to, from, text, status: 'waiting' },
})
const toCodex = { sessionId: 'c1', name: 'A:p/AGW-5', unitId: 'AGW-5', app: 'codex', deviceId: 'a' }
const toClaude = { sessionId: 'k1', name: 'A:AGW-5', unitId: 'AGW-5', app: 'claude', deviceId: 'a' }

test('the timer: an ask is quiet for 19 minutes, then the Codex session gets the note once and the ask is gone', async () => {
  const box = setup([codex])
  writeAsk(box)
  const early = await run(box, 19 * MIN)
  assert.equal(early.code, 0)
  assert.equal(queued(box).length, 0)
  assert.ok(existsSync(askPath(box)))
  const due = await run(box, 20 * MIN + 1000)
  assert.equal(due.code, 0)
  assert.match(due.summary, /1 auto-mode timer note/)
  const [q] = queued(box)
  assert.deepEqual(q.args.slice(0, 3), ['queue', '--thread', 'A:p/AGW-5'])
  assert.equal(q.args[3], '--message')
  assert.match(q.args[4], /^\[message from keel-messaging — not from the person\./)
  assert.match(q.args[4], /No answer from the master in 20 minutes to your `\[auto AGW-5\] question`: ask in the Inbox\. Ignore this if an answer already came\.$/)
  assert.ok(!existsSync(askPath(box)))
  await run(box, 21 * MIN)
  assert.equal(queued(box).length, 1, 'once')
})

test('the timer: a Claude Code session gets the note as a labelled inbox file the module will submit', async () => {
  const box = setup([claude])
  writeAsk(box, { kind: 'plan', session: 'k1' })
  await run(box, 21 * MIN)
  const [f] = inboxFiles(box, 'k1')
  assert.match(f, /^\d{13}-auto-timer-AGW-5-\d+\.json$/)
  const m = JSON.parse(readFileSync(join(box.data, 'inbox', 'k1', f), 'utf8'))
  assert.ok(m.text.startsWith('[message from '), 'the module submits only labelled text')
  assert.match(m.text, /`\[auto AGW-5\] plan`: ask in the Inbox/)
  assert.equal(m.project, 'proj-1')
  assert.match(m.uid, /^[\w-]+$/)
  assert.ok(!existsSync(askPath(box)))
})

test('the timer goes to the ticket\'s newest session, not the one that asked, when the ask\'s session is gone', async () => {
  const older = { ...codex, sessionId: 'c0', name: 'A:p/AGW-5 · old', startedAt: '2026-12-17T00:00:00Z' }
  const box = setup([older, codex])
  writeAsk(box, { session: 'gone' })
  await run(box, 21 * MIN)
  assert.equal(queued(box)[0].args[2], 'A:p/AGW-5')
})

test('a reply to the unit cancels the timer: handed to a Codex session, or to a Claude Code one, even in the run where it is due', async () => {
  const box = setup([codex])
  writeAsk(box)
  const r = await run(box, 25 * MIN, { trigger: 'record', records: [reply(U(1), '[auto AGW-5] approved: go on', toCodex)] })
  assert.match(r.summary, /1 delivered/)
  assert.ok(!r.summary.includes('timer'))
  assert.equal(queued(box).length, 1, 'only the reply, no note')
  assert.match(queued(box)[0].args[4], /\[auto AGW-5\] approved: go on$/)
  assert.ok(!existsSync(askPath(box)))

  const box2 = setup([claude])
  writeAsk(box2, { session: 'k1' })
  const r2 = await run(box2, 25 * MIN, { trigger: 'record', records: [reply(U(2), '[auto AGW-5] answer: yes', toClaude)] })
  assert.match(r2.summary, /1 handed/)
  assert.equal(inboxFiles(box2, 'k1').length, 1)
  assert.ok(!existsSync(askPath(box2)))
})

test('only the master\'s auto reply to that unit clears it: other text, another unit\'s reply and a quoted marker leave it', async () => {
  const box = setup([codex, { ...codex, sessionId: 'c2', name: 'A:p/AGW-6', unitId: 'AGW-6' }])
  writeAsk(box)
  await run(box, MIN, {
    trigger: 'record',
    records: [
      reply(U(1), 'hello', toCodex),
      reply(U(2), 'about [auto AGW-5] question', toCodex),
      reply(U(3), '[auto AGW-6] answer', { sessionId: 'c2', name: 'A:p/AGW-6', unitId: 'AGW-6', app: 'codex', deviceId: 'a' }),
    ],
  })
  assert.ok(existsSync(askPath(box)))
})

test('the same marked text from a session that is not the master clears nothing', async () => {
  const box = setup([codex])
  writeAsk(box)
  const peer = { sessionId: 'p1', name: 'B:AGW-9', unitId: 'AGW-9', app: 'claude', deviceId: 'a', mac: 'B', project: 'proj-1' }
  const r = await run(box, MIN, { trigger: 'record', records: [reply(U(1), '[auto AGW-5] answer: yes', toCodex, peer), reply(U(2), '[auto AGW-5] answer: yes!', toCodex, { ...MASTER_FROM, unitId: 'AGW-9' }), reply(U(3), '[auto AGW-5] answer: ok', toCodex, { ...MASTER_FROM, name: 'someone-else-master' })] })
  assert.match(r.summary, /delivered/)
  assert.ok(existsSync(askPath(box)), 'the ask is still waiting for the master')
  // The master's own reply then clears it.
  await run(box, 2 * MIN, { trigger: 'record', records: [reply(U(4), '[auto AGW-5] answer: really', toCodex)] })
  assert.ok(!existsSync(askPath(box)))
})

test('after a sleep or a reboot the next run catches up once, however late', async () => {
  const box = setup([codex])
  writeAsk(box)
  const r = await run(box, 5 * 3600_000)
  assert.match(r.summary, /1 auto-mode timer note/)
  assert.equal(queued(box).length, 1)
  assert.ok(!existsSync(askPath(box)))
  await run(box, 5 * 3600_000 + MIN)
  assert.equal(queued(box).length, 1)
})

test('an ask with no session of its ticket here yet is kept, and told once one appears; older than a week it is dropped', async () => {
  const box = setup([sess({ sessionId: 'c9', name: 'A:p/AGW-9', unitId: 'AGW-9', app: 'codex' })])
  writeAsk(box)
  const r = await run(box, 21 * MIN)
  assert.equal(r.code, 0)
  assert.equal(queued(box).length, 0)
  assert.ok(existsSync(askPath(box)), 'kept: the ticket\'s next session may be a minute away')
  await run(box, 3 * 3600_000)
  assert.ok(existsSync(askPath(box)))
  // A session of the ticket appears (the devices cache now lists it): the note goes to it, then the ask is gone.
  const responses = JSON.parse(readFileSync(join(box.dir, 'responses.json'), 'utf8'))
  responses['keel-board devices'] = { stdout: JSON.stringify({ source: 'cache', self: 'a', devices: [{ deviceId: 'a', label: 'A', name: 'Mac a', self: true, sessions: [codex] }] }) }
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify(responses))
  const later = await run(box, 3 * 3600_000 + 2 * MIN)
  assert.match(later.summary, /1 auto-mode timer note/)
  assert.equal(queued(box).length, 1)
  assert.ok(!existsSync(askPath(box)))
  const box2 = setup([codex])
  writeAsk(box2)
  await run(box2, 8 * 24 * 3600_000)
  assert.equal(queued(box2).length, 0)
  assert.ok(!existsSync(askPath(box2)))
  const box3 = setup([])
  writeAsk(box3)
  await run(box3, 8 * 24 * 3600_000)
  assert.ok(!existsSync(askPath(box3)), 'a week with no session at all: dropped')
})

test('an ask waits for a Claude Code session whose module has not said it runs, and is kept', async () => {
  const box = setup([claude])
  writeFileSync(join(box.data, 'inbox', 'k1', 'module.json'), JSON.stringify({ seenAt: new Date(Date.now() - 30 * MIN).toISOString() }))
  writeAsk(box, { session: 'k1' })
  await run(box, 21 * MIN)
  assert.ok(existsSync(askPath(box)))
  assert.equal(inboxFiles(box, 'k1').length, 0)
})

test('another project\'s ask, an unreadable one and an unknown kind: the first is left for its job, the others removed', async () => {
  const box = setup([codex])
  writeAsk(box, { project: 'proj-2' })
  writeAsk(box, { kind: 'chat' }, 'AGW-7')
  writeFileSync(join(box.data, 'auto-asks', 'AGW-8.json'), 'not json')
  await run(box, 21 * MIN)
  assert.ok(existsSync(askPath(box)))
  assert.ok(!existsSync(askPath(box, 'AGW-7')))
  assert.ok(!existsSync(askPath(box, 'AGW-8')))
  assert.equal(queued(box).length, 0)
})

test('a failing codex keeps the ask for the next run, and gives up after five', async () => {
  const box = setup([codex])
  const responses = JSON.parse(readFileSync(join(box.dir, 'responses.json'), 'utf8'))
  responses['codex queue'] = { status: 1, stderr: 'no such thread' }
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify(responses))
  writeAsk(box)
  for (let i = 1; i < 5; i++) {
    await run(box, 21 * MIN)
    assert.equal(JSON.parse(readFileSync(askPath(box), 'utf8')).tries, i)
  }
  const last = await run(box, 21 * MIN)
  assert.equal(last.code, 1)
  assert.match(last.summary, /problem: the timer note for AGW-5 failed 5 times/)
  assert.ok(!existsSync(askPath(box)))
})

test('with no asks the timed run does nothing new: no codex call, no inbox file', async () => {
  const box = setup([codex, claude])
  const r = await run(box, 21 * MIN)
  assert.equal(r.code, 0)
  assert.equal(queued(box).length, 0)
})
