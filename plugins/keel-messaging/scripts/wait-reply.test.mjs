// `send --wait-reply`'s reminders: lib/waits.mjs, and deliver.mjs, which keeps them (keel-messaging send writes them).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { main } from './deliver.mjs'
import { clearWaits, isParty, parseWait, readWaits, spoken } from './lib/waits.mjs'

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
const MASTER = { sessionId: 'm1', unitId: null, name: 'agent-works-master' }
const waitPath = (box, id = 'w1') => join(box.data, 'waits', `${id}.json`)
const writeWait = (box, over = {}, id = 'w1') => {
  mkdirSync(join(box.data, 'waits'), { recursive: true })
  writeFileSync(
    waitPath(box, id),
    JSON.stringify({ id, project: 'proj-1', from: { sessionId: 'c1', unitId: 'AGW-5', name: 'A:p/AGW-5' }, to: MASTER, afterMs: 20 * MIN, sentAt: new Date().toISOString(), about: '[auto AGW-5] question', ...over }),
  )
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
const setDevices = (box, sessions) => {
  const responses = JSON.parse(readFileSync(join(box.dir, 'responses.json'), 'utf8'))
  responses['keel-board devices'] = { stdout: JSON.stringify({ source: 'cache', self: 'a', devices: [{ deviceId: 'a', label: 'A', name: 'Mac a', self: true, sessions }] }) }
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify(responses))
}

test('parseWait and spoken: 1m to 24h, in s, m or h', () => {
  assert.equal(parseWait('20m'), 20 * MIN)
  assert.equal(parseWait('90s'), 90_000)
  assert.equal(parseWait('1h'), 60 * MIN)
  assert.equal(parseWait('24h'), 24 * 60 * MIN)
  for (const bad of ['30s', '25h', '20', 'm', '1.5h', '-1m', '', null]) assert.equal(parseWait(bad), null, String(bad))
  assert.equal(spoken(20 * MIN), '20 minutes')
  assert.equal(spoken(60 * MIN), '1 hour')
  assert.equal(spoken(90_000), '90 seconds')
})

test('isParty: by session id, ticket or name, never by two empty values', () => {
  assert.ok(isParty(MASTER, { sessionId: 'other', name: 'agent-works-master' }), 'a master restarted under its name')
  assert.ok(isParty({ sessionId: 'c1', unitId: 'AGW-5' }, { sessionId: 'c9', unitId: 'agw-5' }), 'another session of the ticket')
  assert.ok(!isParty({ sessionId: null, unitId: null, name: null }, { sessionId: null, unitId: null, name: null }))
  assert.ok(!isParty(MASTER, { sessionId: 'p1', name: 'B:AGW-9', unitId: 'AGW-9' }))
})

test('clearWaits: only the receiver\'s waits on that sender, in that project', () => {
  const box = setup([])
  writeWait(box)
  writeWait(box, { to: { sessionId: 'p1', unitId: 'AGW-9', name: null } }, 'w2')
  writeWait(box, { project: 'proj-2' }, 'w3')
  assert.equal(clearWaits(box.data, { receiver: toCodex, sender: { sessionId: 'x', name: 'agent-works-master' }, project: 'proj-1' }), 1)
  assert.deepEqual(readWaits(box.data).map((w) => w.wait.id).sort(), ['w2', 'w3'])
})

test('a wait is quiet before its time, then the Codex session gets the note once and the wait is gone', async () => {
  const box = setup([codex])
  writeWait(box)
  const early = await run(box, 19 * MIN)
  assert.equal(early.code, 0)
  assert.equal(queued(box).length, 0)
  assert.ok(existsSync(waitPath(box)))
  const due = await run(box, 20 * MIN + 1000)
  assert.equal(due.code, 0)
  assert.match(due.summary, /1 reminder/)
  const [q] = queued(box)
  assert.deepEqual(q.args.slice(0, 3), ['queue', '--thread', 'A:p/AGW-5'])
  assert.equal(q.args[3], '--message')
  assert.match(q.args[4], /^\[message from keel-messaging — not from the person\./)
  assert.match(q.args[4], /No answer from agent-works-master in 20 minutes to your message `\[auto AGW-5\] question`\. Ignore this if an answer already came\.$/)
  assert.ok(!existsSync(waitPath(box)))
  await run(box, 21 * MIN)
  assert.equal(queued(box).length, 1, 'once')
})

test('any time and any party: a wait of an hour on a ticket', async () => {
  const box = setup([codex])
  writeWait(box, { afterMs: 60 * MIN, to: { sessionId: 'p1', unitId: 'AGW-9', name: 'B:AGW-9' }, about: 'can you check the migration?' })
  await run(box, 59 * MIN)
  assert.equal(queued(box).length, 0)
  await run(box, 61 * MIN)
  assert.match(queued(box)[0].args[4], /No answer from B:AGW-9 in 1 hour to your message `can you check the migration\?`/)
})

test('a Claude Code session gets the note as a labelled inbox file the module will submit', async () => {
  const box = setup([claude])
  writeWait(box, { from: { sessionId: 'k1', unitId: 'AGW-5', name: 'A:AGW-5' }, about: '[auto AGW-5] plan' })
  await run(box, 21 * MIN)
  const [f] = inboxFiles(box, 'k1')
  assert.match(f, /^\d{13}-wait-reply-w1\.json$/)
  const m = JSON.parse(readFileSync(join(box.data, 'inbox', 'k1', f), 'utf8'))
  assert.ok(m.text.startsWith('[message from '), 'the module submits only labelled text')
  assert.match(m.text, /`\[auto AGW-5\] plan`/)
  assert.equal(m.project, 'proj-1')
  assert.ok(!existsSync(waitPath(box)))
})

test('the note goes to the ticket\'s newest session when the sender\'s own session is gone', async () => {
  const older = { ...codex, sessionId: 'c0', name: 'A:p/AGW-5 · old', startedAt: '2026-12-17T00:00:00Z' }
  const box = setup([older, codex])
  writeWait(box, { from: { sessionId: 'gone', unitId: 'AGW-5', name: null } })
  await run(box, 21 * MIN)
  assert.equal(queued(box)[0].args[2], 'A:p/AGW-5')
})

test('a message from the party waited on cancels the wait, whatever it says, even in the run where it is due', async () => {
  const box = setup([codex])
  writeWait(box)
  const r = await run(box, 25 * MIN, { trigger: 'record', records: [reply(U(1), 'approved: go on', toCodex)] })
  assert.match(r.summary, /1 delivered/)
  assert.ok(!r.summary.includes('reminder'))
  assert.equal(queued(box).length, 1, 'only the reply, no note')
  assert.ok(!existsSync(waitPath(box)))

  const box2 = setup([claude])
  writeWait(box2, { from: { sessionId: 'k1', unitId: 'AGW-5', name: 'A:AGW-5' } })
  const r2 = await run(box2, 25 * MIN, { trigger: 'record', records: [reply(U(2), 'yes', toClaude, { ...MASTER_FROM, sessionId: 'm2' })] })
  assert.match(r2.summary, /1 handed/)
  assert.equal(inboxFiles(box2, 'k1').length, 1)
  assert.ok(!existsSync(waitPath(box2)), 'a master restarted under the same name answers too')
})

test('a message from anyone else, or to another session, clears nothing', async () => {
  const box = setup([codex, { ...codex, sessionId: 'c2', name: 'A:p/AGW-6', unitId: 'AGW-6' }])
  writeWait(box)
  const peer = { sessionId: 'p1', name: 'B:AGW-9', unitId: 'AGW-9', app: 'claude', deviceId: 'a', mac: 'B', project: 'proj-1' }
  await run(box, MIN, {
    trigger: 'record',
    records: [reply(U(1), 'hello', toCodex, peer), reply(U(2), 'answer', { sessionId: 'c2', name: 'A:p/AGW-6', unitId: 'AGW-6', app: 'codex', deviceId: 'a' })],
  })
  assert.ok(existsSync(waitPath(box)))
})

test('an older ask-master ask becomes a wait on the master, then works as one', async () => {
  const box = setup([codex])
  mkdirSync(join(box.data, 'auto-asks'), { recursive: true })
  writeFileSync(join(box.data, 'auto-asks', 'AGW-5.json'), JSON.stringify({ unit: 'AGW-5', kind: 'skip?', sentAt: new Date().toISOString(), session: 'c1', project: 'proj-1' }))
  writeFileSync(join(box.data, 'auto-asks', 'AGW-7.json'), JSON.stringify({ unit: 'AGW-7', kind: 'skip?', sentAt: new Date().toISOString(), session: 'c7', project: 'proj-2' }))
  await run(box, MIN)
  assert.ok(!existsSync(join(box.data, 'auto-asks', 'AGW-5.json')))
  assert.ok(existsSync(join(box.data, 'auto-asks', 'AGW-7.json')), 'another project\'s job converts it')
  const [w] = readWaits(box.data)
  assert.deepEqual(w.wait.to, { sessionId: null, unitId: null, name: 'agent-works-master' })
  await run(box, 21 * MIN)
  assert.match(queued(box)[0].args[4], /No answer from agent-works-master in 20 minutes to your message `\[auto AGW-5\] skip\?`/)
})

test('after a sleep or a reboot the next run catches up once, however late', async () => {
  const box = setup([codex])
  writeWait(box)
  const r = await run(box, 5 * 3600_000)
  assert.match(r.summary, /1 reminder/)
  assert.equal(queued(box).length, 1)
  await run(box, 5 * 3600_000 + MIN)
  assert.equal(queued(box).length, 1)
})

test('a wait with no session of its sender here yet is kept, and given once one appears; older than a week it is dropped', async () => {
  const box = setup([sess({ sessionId: 'c9', name: 'A:p/AGW-9', unitId: 'AGW-9', app: 'codex' })])
  writeWait(box)
  const r = await run(box, 21 * MIN)
  assert.equal(r.code, 0)
  assert.equal(queued(box).length, 0)
  assert.ok(existsSync(waitPath(box)), 'kept: the ticket\'s next session may be a minute away')
  setDevices(box, [codex])
  const later = await run(box, 3 * 3600_000)
  assert.match(later.summary, /1 reminder/)
  assert.ok(!existsSync(waitPath(box)))
  const box2 = setup([])
  writeWait(box2)
  await run(box2, 8 * 24 * 3600_000)
  assert.ok(!existsSync(waitPath(box2)), 'a week with no session at all: dropped')
})

test('a wait for a Claude Code session whose module has not said it runs is kept', async () => {
  const box = setup([claude])
  writeFileSync(join(box.data, 'inbox', 'k1', 'module.json'), JSON.stringify({ seenAt: new Date(Date.now() - 30 * MIN).toISOString() }))
  writeWait(box, { from: { sessionId: 'k1', unitId: 'AGW-5', name: 'A:AGW-5' } })
  await run(box, 21 * MIN)
  assert.ok(existsSync(waitPath(box)))
  assert.equal(inboxFiles(box, 'k1').length, 0)
})

test('another project\'s wait is left for its job; an unreadable or incomplete one is removed', async () => {
  const box = setup([codex])
  writeWait(box, { project: 'proj-2' })
  writeWait(box, { from: { sessionId: null, unitId: null } }, 'w2')
  writeFileSync(waitPath(box, 'w3'), 'not json')
  await run(box, 21 * MIN)
  assert.ok(existsSync(waitPath(box)))
  assert.ok(!existsSync(waitPath(box, 'w2')))
  assert.ok(!existsSync(waitPath(box, 'w3')))
  assert.equal(queued(box).length, 0)
})

test('a failing codex keeps the wait for the next run, and gives up after five', async () => {
  const box = setup([codex])
  const responses = JSON.parse(readFileSync(join(box.dir, 'responses.json'), 'utf8'))
  responses['codex queue'] = { status: 1, stderr: 'no such thread' }
  writeFileSync(join(box.dir, 'responses.json'), JSON.stringify(responses))
  writeWait(box)
  for (let i = 1; i < 5; i++) {
    await run(box, 21 * MIN)
    assert.equal(JSON.parse(readFileSync(waitPath(box), 'utf8')).tries, i)
  }
  const last = await run(box, 21 * MIN)
  assert.equal(last.code, 1)
  assert.match(last.summary, /problem: the reminder for AGW-5 failed 5 times/)
  assert.ok(!existsSync(waitPath(box)))
})

test('with no waits the timed run does nothing new: no codex call, no inbox file', async () => {
  const box = setup([codex, claude])
  const r = await run(box, 21 * MIN)
  assert.equal(r.code, 0)
  assert.equal(queued(box).length, 0)
})
