// Run: node --import tsx --test lib/unit-prefix.spec.ts
// lib/unit-prefix.ts (the rule of docs/ks-flow-multi-project-spec.md 8.10), lib/unit-prefix-io.ts
// (the clash inputs, the decision, saving) and the keel-board calls of lib/flow-projects.ts, with
// runners standing in for keel-root and keel-board: no process, no store.
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, realpathSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import { test } from 'node:test'

import { findStoreProject, listStoreProjects, nextStoreUnit, setStorePrefix, storeCardUnits, type Runner } from './flow-projects.js'
import { reviewLoopOf, reviewRerequestOf, ticketPrefixesOf } from './profile.js'
import type { ProjectEntry, Registry } from './project.js'
import { askPrefix, clashFor, decidePrefix, pickUnitNumber, remoteBranchNames, saveToStore, storePrefixWins, storeRowsOf } from './unit-prefix-io.js'
import {
  highestNumber,
  normalizePrefix,
  numbersOf,
  PREFIX_RE,
  prefixConflict,
  prefixFromName,
  prefixProblem,
  repoNameOf,
  splitWords,
  ticketKeysIn,
} from './unit-prefix.js'

test('splitWords: on - _ . spaces and lower-to-upper changes; digits stay with their word', () => {
  assert.deepEqual(splitWords('agent-works'), ['agent', 'works'])
  assert.deepEqual(splitWords('AgentWorks'), ['Agent', 'Works'])
  assert.deepEqual(splitWords('agent_works.v2 x'), ['agent', 'works', 'v2', 'x'])
  assert.deepEqual(splitWords('web3-app2go'), ['web3', 'app2go'])
  assert.deepEqual(splitWords('ABCDef'), ['ABCDef'], 'only a lower-to-upper change splits')
  assert.deepEqual(splitWords('--'), [])
})

test('prefixFromName: 1 word 3 letters, 2 words 2+1, 3 words one each, 4 or more the first four', () => {
  const cases: Array<[string, string | null]> = [
    ['karmasuite', 'KAR'],
    ['agent-works', 'AGW'],
    ['AgentWorks', 'AGW'],
    ['agent_works', 'AGW'],
    ['my-side-project', 'MSP'],
    ['a-b-c-d-e', 'ABCD'],
    ['ks', 'KS'],
    ['x', 'X'],
    ['web3', 'WEB'],
    ['app2-go', 'AP' + 'G'],
    ['x1-y2', 'X1Y'],
    ['one-two-three-four-five', 'OTTF'],
    ['2fa', null],
    ['', null],
    ['---', null],
  ]
  for (const [name, want] of cases) assert.equal(prefixFromName(name), want, name)
})

test('PREFIX_RE, normalizePrefix, prefixProblem: 1-4 letters or digits, starting with a letter', () => {
  for (const ok of ['A', 'KS', 'AGW', 'ABCD', 'A1B2']) assert.ok(PREFIX_RE.test(ok), ok)
  for (const bad of ['', 'ABCDE', '1AB', 'A-B', 'ab', 'A B']) assert.equal(PREFIX_RE.test(bad), false, bad)
  assert.equal(normalizePrefix(' agw '), 'AGW')
  assert.equal(prefixProblem('AGW'), null)
  assert.match(prefixProblem('ABCDE')!, /not a unit prefix/)
})

test('repoNameOf: the last segment of the first remote, else the root folder', () => {
  assert.equal(repoNameOf({ remotes: ['github.com/acme/agent-works', 'gitlab.com/x/other'], roots: ['~/code/folder'] }), 'agent-works')
  assert.equal(repoNameOf({ remotes: [], roots: ['~/code/my-side-project'] }), 'my-side-project')
  assert.equal(repoNameOf({ remotes: [], roots: ['/Users/a/code/Folder/'] }), 'Folder')
})

test('ticketKeysIn: the keys of workflow/*/tickets/<KEY>-<n> folders, upper case, once', () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-prefix-')))
  assert.deepEqual(ticketKeysIn(dir), [])
  for (const d of ['ada/tickets/kar-12', 'ada/tickets/KAR-13', 'bob/tickets/ops-1', 'ada/tickets/not-a-key', 'ada/units/agw-1', 'ada/tickets/x']) {
    mkdirSync(join(dir, 'workflow', d), { recursive: true })
  }
  assert.deepEqual(ticketKeysIn(dir), ['KAR', 'OPS'])
})

test('prefixConflict: another project\'s prefix and a ticket key, ignoring case; none otherwise', () => {
  const clash = { otherPrefixes: [{ prefix: 'AGW', project: 'Agents (agents-aaaaaa)' }, 'XYZ'], ticketKeys: ['KAR'] }
  assert.match(prefixConflict('agw', clash)!, /project Agents \(agents-aaaaaa\) uses it/)
  assert.match(prefixConflict('XYZ', clash)!, /another project uses it/)
  assert.match(prefixConflict('KAR', clash)!, /ticket key of this project \(KAR-123\)/)
  assert.equal(prefixConflict('MSP', clash), null)
  assert.equal(prefixConflict('KAR', { otherPrefixes: [], ticketKeys: [] }), null)
})

test('numbersOf and highestNumber: <PREFIX>-<n> among names, ignoring case; nothing else counts', () => {
  const names = ['AGW-1', 'agw-7', 'AGW-12-extra', 'AGWX-9', 'agw-', 'KAR-99', 'fix-the-login', 'AGW-3']
  assert.deepEqual(numbersOf('AGW', names), [1, 7, 3])
  assert.equal(highestNumber('AGW', names), 7)
  assert.equal(highestNumber('AGW', []), 0)
  assert.equal(highestNumber('A.B', ['AB-4']), 4, 'a prefix is letters and digits only')
})

test('ticketPrefixesOf: the profile\'s ticketPrefixes, upper case; [] when absent or malformed', () => {
  assert.deepEqual(ticketPrefixesOf({ ticketPrefixes: ['kar', ' OPS ', '', 4 as unknown as string] }), ['KAR', 'OPS'])
  assert.deepEqual(ticketPrefixesOf({}), [])
  assert.deepEqual(ticketPrefixesOf(undefined), [])
  assert.deepEqual(ticketPrefixesOf({ ticketPrefixes: 'KAR' as unknown as string[] }), [])
})

// ── the decision, over entries and store rows ───────────────────────────────

const entry = (id: string, name: string, over: Partial<ProjectEntry> = {}): ProjectEntry => ({
  id,
  name,
  roots: [`~/code/${name}`],
  remotes: [],
  board: true,
  backup: true,
  addedAt: '2026-11-28T00:00:00Z',
  ...over,
})
const registry = (...p: ProjectEntry[]): Registry => ({ v: 1, projects: Object.fromEntries(p.map((e) => [e.id, e])) })

test('decidePrefix: have, the store\'s own, the rule\'s when free, a conflict otherwise', () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-prefix-')))
  const mine = entry('agent-works-aaaaaa', 'agent-works', { remotes: ['github.com/acme/agent-works'] })
  const reg = registry(mine, entry('other-bbbbbb', 'other', { unitPrefix: 'AGW' }))

  assert.deepEqual(decidePrefix({ ...mine, unitPrefix: 'XY' }, dir, reg, null), { kind: 'have', prefix: 'XY' })
  assert.deepEqual(decidePrefix(mine, dir, registry(mine), [{ uid: mine.id, name: 'x', unitPrefix: 'STO' }]), { kind: 'store', prefix: 'STO' })
  assert.deepEqual(decidePrefix(mine, dir, registry(mine), []), { kind: 'computed', prefix: 'AGW' })
  const clash = decidePrefix(mine, dir, reg, [])
  assert.equal(clash.kind, 'conflict')
  assert.equal(clash.kind === 'conflict' && clash.computed, 'AGW')
  assert.match(clash.kind === 'conflict' ? clash.reason : '', /other \(other-bbbbbb\) uses it/)
  // The store's rows count too, and this project's own row does not.
  const viaStore = decidePrefix(mine, dir, registry(mine), [{ uid: 'third-cccccc', name: 'third', unitPrefix: 'AGW' }, { uid: mine.id, name: 'me', unitPrefix: null }])
  assert.equal(viaStore.kind, 'conflict')
  // A name no prefix can come from.
  const odd = decidePrefix(entry('x-dddddd', '2fa', { roots: ['~/code/2fa'] }), dir, registry(), [])
  assert.deepEqual(odd, { kind: 'conflict', computed: null, reason: 'no prefix can be made from the name "2fa"' })
})

test('clashFor: this Mac\'s other projects, the store\'s other rows, ticket keys from the folders', () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-prefix-')))
  mkdirSync(join(dir, 'workflow', 'ada', 'tickets', 'kar-1'), { recursive: true })
  const mine = entry('mine-aaaaaa', 'mine', { unitPrefix: 'MIN' })
  const c = clashFor(mine, dir, registry(mine, entry('b-bbbbbb', 'b', { unitPrefix: 'BBB' }), entry('c-cccccc', 'c')), [
    { uid: 'd-dddddd', name: 'd', unitPrefix: 'DDD' },
    { uid: mine.id, name: 'mine', unitPrefix: 'MIN' },
  ])
  assert.deepEqual(c.otherPrefixes.map((o) => (typeof o === 'string' ? o : o.prefix)), ['BBB', 'DDD'])
  assert.deepEqual(c.ticketKeys, ['KAR'])
})

// ── keel-board calls, over a runner ────────────────────────────────────────────

/** A runner that plays keel-root and keel-board; every call is recorded. */
function flow(answers: Record<string, { status: number; stdout?: string; stderr?: string }>, root: string | null = '/plugins/keel-board') {
  const calls: string[][] = []
  const run: Runner = (cmd, args) => {
    calls.push([cmd, ...args])
    if (cmd.endsWith('keel-root')) return root === null ? { status: 1, stdout: '', stderr: 'not found' } : { status: 0, stdout: `${root}\n`, stderr: '' }
    const a = answers[args[1]]
    return a ? { status: a.status, stdout: a.stdout ?? '', stderr: a.stderr ?? '' } : null
  }
  return { run, calls }
}

test('listStoreProjects: the rows with their prefix (null when none); unreadable and offline say so', () => {
  const rows = [{ uid: 'a-aaaaaa', name: 'A', unitPrefix: 'AAA' }, { uid: 'b-bbbbbb', name: 'B', unitPrefix: null }, { name: 'no uid' }]
  const ok = flow({ list: { status: 0, stdout: JSON.stringify(rows) } })
  assert.deepEqual(listStoreProjects(ok.run, '/s/keel-root'), { kind: 'ok', value: [{ uid: 'a-aaaaaa', name: 'A', unitPrefix: 'AAA' }, { uid: 'b-bbbbbb', name: 'B', unitPrefix: null }] })
  assert.deepEqual(ok.calls[1], ['/plugins/keel-board/bin/keel-board', 'projects', 'list', '--json'])
  assert.equal(listStoreProjects(flow({ list: { status: 0, stdout: '{}' } }).run, '/s/keel-root').kind, 'unavailable')
  const down = listStoreProjects(flow({ list: { status: 2, stderr: "keel-board: can't read the store (offline)\n" } }).run, '/s/keel-root')
  assert.equal(down.kind, 'unavailable')
  assert.match(down.kind === 'unavailable' ? down.reason : '', /offline/)
  assert.deepEqual(listStoreProjects(flow({}, null).run, '/s/keel-root'), { kind: 'no-flow' })
  // A build that is missing exits 1 as well: not a refusal.
  assert.equal(listStoreProjects(flow({ list: { status: 1, stderr: 'Error: Cannot find module' } }).run, '/s/keel-root').kind, 'unavailable')
})

test('setStorePrefix: ok, refused (only keel-board\'s own "refused:" line), unavailable', () => {
  const ok = flow({ 'set-prefix': { status: 0, stdout: '{}' } })
  assert.deepEqual(setStorePrefix('a-aaaaaa', 'AGW', ok.run, '/s/keel-root'), { kind: 'ok', value: undefined })
  assert.deepEqual(ok.calls[1], ['/plugins/keel-board/bin/keel-board', 'projects', 'set-prefix', 'a-aaaaaa', 'AGW', '--json'])
  const no = setStorePrefix('a-aaaaaa', 'AGW', flow({ 'set-prefix': { status: 1, stderr: 'keel-board: refused: the prefix AGW is already used by project b-bbbbbb\n' } }).run, '/s/keel-root')
  assert.deepEqual(no, { kind: 'refused', reason: 'the prefix AGW is already used by project b-bbbbbb' })
  assert.equal(setStorePrefix('a-aaaaaa', 'AGW', flow({ 'set-prefix': { status: 1, stderr: 'node: Cannot find module' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(setStorePrefix('a-aaaaaa', 'AGW', flow({ 'set-prefix': { status: 2, stderr: 'keel-board: the store has no row for project a-aaaaaa yet' } }).run, '/s/keel-root').kind, 'unavailable')
})

test('nextStoreUnit: {number}; --at-least goes along; a bad answer, a failure and no keel-board all fall back', () => {
  const ok = flow({ 'next-unit': { status: 0, stdout: '{"number": 9}' } })
  assert.deepEqual(nextStoreUnit('a-aaaaaa', 4, ok.run, '/s/keel-root'), { kind: 'ok', value: 9 })
  assert.deepEqual(ok.calls[1], ['/plugins/keel-board/bin/keel-board', 'projects', 'next-unit', 'a-aaaaaa', '--at-least', '4', '--json'])
  assert.equal(nextStoreUnit('a', 1, flow({ 'next-unit': { status: 0, stdout: '{"number": 0}' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(nextStoreUnit('a', 1, flow({ 'next-unit': { status: 0, stdout: 'x' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(nextStoreUnit('a', 1, flow({ 'next-unit': { status: 2, stderr: 'keel-board: offline' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(nextStoreUnit('a', 1, flow({}, null).run, '/s/keel-root').kind, 'no-flow')
})

test('try mode asks the try store: the unit-id calls still run keel-board (it answers from the try board)', () => {
  const before = process.env.KEEL_TRY
  process.env.KEEL_TRY = '1'
  try {
    const f = flow({ list: { status: 0, stdout: '[]' } })
    assert.deepEqual(listStoreProjects(f.run, '/s/keel-root'), { kind: 'ok', value: [] })
    assert.ok(f.calls.length > 0)
  } finally {
    if (before === undefined) delete process.env.KEEL_TRY
    else process.env.KEEL_TRY = before
  }
})

test('findStoreProject carries the store row\'s unitPrefix', () => {
  const r = flow({ find: { status: 0, stdout: JSON.stringify({ uid: 'karmasuite-k3f9x2', name: 'KarmaSuite', unitPrefix: 'KSU' }) } })
  assert.deepEqual(findStoreProject(['github.com/a/b'], r.run, '/s/keel-root'), { kind: 'row', id: 'karmasuite-k3f9x2', name: 'KarmaSuite', unitPrefix: 'KSU' })
})

test('storeRowsOf and saveToStore: notes for the person; a refusal throws', () => {
  assert.deepEqual(storeRowsOf({ kind: 'no-flow' }), { rows: null, note: '' })
  assert.match(storeRowsOf({ kind: 'unavailable', reason: 'offline' }).note, /could not be asked \(offline\)/)
  const mine = entry('a-aaaaaa', 'a')
  assert.deepEqual(saveToStore(mine, 'AGW', flow({ 'set-prefix': { status: 0, stdout: '{}' } }).run), { where: 'store', note: '' })
  assert.deepEqual(saveToStore(mine, 'AGW', flow({}, null).run), { where: 'local', note: '' })
  const local = saveToStore(mine, 'AGW', flow({ 'set-prefix': { status: 2, stderr: 'keel-board: the store has no row for project a-aaaaaa yet' } }).run)
  assert.equal(local.where, 'local')
  assert.match(local.note, /Not in the board's store yet \(keel-board: the store has no row/)
  assert.throws(() => saveToStore(mine, 'AGW', flow({ 'set-prefix': { status: 1, stderr: 'keel-board: refused: the prefix AGW is already used by project b-bbbbbb' } }).run), /the board's store says: the prefix AGW is already used by project b-bbbbbb/)
})

test('askPrefix: asks again until one is valid and free; empty or the end of input skips', async () => {
  const clash = () => ({ otherPrefixes: ['AGW'], ticketKeys: ['KAR'] })
  const run = async (lines: string) => {
    const input = new PassThrough()
    const output = new PassThrough()
    let text = ''
    output.on('data', (d) => (text += String(d)))
    const answer = askPrefix('Why: "AGW" is taken.', clash, { input, output })
    input.end(lines)
    return { answer: await answer, text }
  }
  const ok = await run('agw\ntoolong\n1ab\nkar\nmsp\n')
  assert.equal(ok.answer, 'MSP')
  assert.match(ok.text, /Why: "AGW" is taken\./)
  assert.match(ok.text, /another project uses it\./)
  assert.match(ok.text, /"TOOLONG" is not a unit prefix/)
  assert.match(ok.text, /ticket key of this project/)
  assert.equal((await run('\n')).answer, null, 'empty: skip')
  assert.equal((await run('agw\n')).answer, null, 'the end of input: skip')
  assert.equal((await run('')).answer, null)
})

// ── keel-start: the store's prefix wins; the number when the store can't hand one out (round 25 M1, L11) ──

test('storePrefixWins: the store\'s prefix when it differs from this Mac\'s list (or the list has none); null when it agrees, has none or was not read', () => {
  const rows = [{ uid: 'a-aaaaaa', name: 'A', unitPrefix: 'BEE' }, { uid: 'b-bbbbbb', name: 'B', unitPrefix: null }]
  assert.equal(storePrefixWins('AGW', rows, 'a-aaaaaa'), 'BEE', 'changed on another Mac')
  assert.equal(storePrefixWins(undefined, rows, 'a-aaaaaa'), 'BEE', 'a Mac without one takes it')
  assert.equal(storePrefixWins('bee', rows, 'a-aaaaaa'), null, 'the same, ignoring case')
  assert.equal(storePrefixWins('AGW', rows, 'b-bbbbbb'), null, 'the store has none: the list\'s stays (keel-start / the daemon put it there)')
  assert.equal(storePrefixWins('AGW', null, 'a-aaaaaa'), null, 'the store could not be read')
  assert.equal(storePrefixWins('AGW', rows, 'c-cccccc'), null, 'no row')
})

test('remoteBranchNames: the remote is cut off; HEAD pointers are left out; numbers compare ignoring case', () => {
  const names = remoteBranchNames('origin/agw-3\norigin/HEAD -> origin/main\nupstream/AGW-7\norigin/feature/x\n\n')
  assert.deepEqual(names, ['agw-3', 'AGW-7', 'feature/x'])
  assert.equal(highestNumber('AGW', names), 7)
})

test('pickUnitNumber: the store\'s number; offline, the local highest + 1; store writes off but readable, past the store\'s cards too', () => {
  const noCards = () => { throw new Error('not asked') }
  assert.deepEqual(pickUnitNumber('AGW', 3, { kind: 'ok', value: 9 }, noCards), { n: 9, note: '' })
  assert.deepEqual(pickUnitNumber('AGW', 3, { kind: 'no-flow' }, noCards), { n: 3, note: '' })
  const offline = pickUnitNumber('AGW', 3, { kind: 'unavailable', reason: 'offline' }, () => ({ kind: 'unavailable', reason: 'offline' }))
  assert.equal(offline.n, 3)
  assert.match(offline.note, /could not give a number \(offline\): using AGW-3 \(this Mac's folders and branches\)/)
  // Another Mac made AGW-5 (its card is in the store, its branch not fetched here): never handed out again.
  const ro = pickUnitNumber('AGW', 3, { kind: 'unavailable', reason: 'store writes are off' }, () => ({ kind: 'ok', value: ['AGW-5', 'agw-2', 'KAR-99', 'old-slug'] }))
  assert.equal(ro.n, 6)
  assert.match(ro.note, /using AGW-6 \(this Mac's folders and branches, and the store's cards\)/)
  assert.equal(pickUnitNumber('AGW', 8, { kind: 'unavailable', reason: 'x' }, () => ({ kind: 'ok', value: ['AGW-5'] })).n, 8, 'never below the local one')
})

test('storeCardUnits: the units of the project\'s cards; a bad answer or a failure is unavailable', () => {
  const ok = flow({ units: { status: 0, stdout: '{"units": ["AGW-1", "AGW-4", 3]}' } })
  assert.deepEqual(storeCardUnits('a-aaaaaa', ok.run, '/s/keel-root'), { kind: 'ok', value: ['AGW-1', 'AGW-4'] })
  assert.deepEqual(ok.calls[1], ['/plugins/keel-board/bin/keel-board', 'projects', 'units', 'a-aaaaaa', '--json'])
  assert.equal(storeCardUnits('a', flow({ units: { status: 0, stdout: '{}' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(storeCardUnits('a', flow({ units: { status: 2, stderr: 'keel-board: offline' } }).run, '/s/keel-root').kind, 'unavailable')
  assert.equal(storeCardUnits('a', flow({}, null).run, '/s/keel-root').kind, 'no-flow')
})

test('reviewLoopOf: the profile\'s review.loop; null when absent, empty or malformed', () => {
  assert.equal(reviewLoopOf({ review: { loop: ' greploop ' } }), 'greploop')
  assert.equal(reviewLoopOf({}), null)
  assert.equal(reviewLoopOf(undefined), null)
  assert.equal(reviewLoopOf({ review: { loop: '' } }), null)
  assert.equal(reviewLoopOf({ review: { loop: 3 as unknown as string } }), null)
})

test('reviewRerequestOf: the profile\'s review.rerequest; null when absent, empty or malformed', () => {
  assert.equal(reviewRerequestOf({ review: { rerequest: ' @bot review ' } }), '@bot review')
  assert.equal(reviewRerequestOf({ review: { loop: 'greploop' } }), null)
  assert.equal(reviewRerequestOf(undefined), null)
  assert.equal(reviewRerequestOf({ review: { rerequest: ' ' } }), null)
  assert.equal(reviewRerequestOf({ review: { rerequest: 3 as unknown as string } }), null)
})
