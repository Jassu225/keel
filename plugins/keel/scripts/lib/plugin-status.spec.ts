// Run: node --import tsx --test lib/plugin-status.spec.ts
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { type CodexStatus, type StatusProject, pluginStatus, statusLines } from './plugin-status.js'

const at = (versions: Record<string, string>, off: string[] = []) => (key: string) => ({ version: versions[key] ?? null, on: !!versions[key] && !off.includes(key) })
const proj = (over: Partial<StatusProject> = {}): StatusProject => ({
  id: 'p', name: 'proj', list: ['keel-linear@keel'], applied: ['keel-linear@keel'], claude: [at({ 'keel@keel': '2.0.0', 'keel-linear@keel': '1.0.0' })], ...over,
})
const codex = (over: Partial<CodexStatus> = {}): CodexStatus => ({
  codex: true, setUp: true, hooks: {}, plugins: { 'keel@keel': { version: '2.0.0', form: true }, 'keel-linear@keel': { version: '1.0.0', form: true } }, ...over,
})
const row = (p: StatusProject, c: CodexStatus | null | 'absent', key = 'keel-linear@keel') =>
  pluginStatus([p], { claude: true, codex: c }).projects[0].plugins.find((r) => r.key === key)!

test('keel first, each app with its version', () => {
  const s = pluginStatus([proj()], { claude: true, codex: codex() })
  assert.deepEqual(s.apps, ['claude', 'codex'])
  assert.deepEqual(s.projects[0].plugins, [
    { key: 'keel@keel', claude: { state: 'ok', version: '2.0.0' }, codex: { state: 'ok', version: '2.0.0' } },
    { key: 'keel-linear@keel', claude: { state: 'ok', version: '1.0.0' }, codex: { state: 'ok', version: '1.0.0' } },
  ])
  assert.equal(s.projects[0].problem, undefined)
})

test('an app that is not here, or Codex not set up for Keel, has no cells', () => {
  assert.equal(row(proj(), 'absent').codex, undefined)
  const s = pluginStatus([proj()], { claude: true, codex: codex({ setUp: false }) })
  assert.deepEqual([s.apps, s.codex], [['claude'], 'not-set-up'])
  assert.equal(pluginStatus([proj()], { claude: true, codex: null }).codex, 'no-answer')
  const only = pluginStatus([proj({ claude: [] })], { claude: false, codex: codex() })
  assert.deepEqual([only.apps, only.projects[0].plugins[1].claude], [['codex'], undefined])
})

test('not installed: failed, waiting for the first try, or gone', () => {
  const none = [at({ 'keel@keel': '2.0.0' })]
  const failed = { problems: ['claude plugin install keel-linear@keel: boom'], nextTryAt: 5, list: ['keel-linear@keel'] }
  assert.equal(row(proj({ claude: none }), 'absent').claude!.state, 'missing')
  assert.equal(row(proj({ claude: none, applied: undefined }), 'absent').claude!.state, 'pending')
  const f = proj({ claude: none, applied: [], failed })
  assert.deepEqual(row(f, 'absent').claude, { state: 'failed', why: failed.problems[0], fix: 'keel setup sync' })
  assert.deepEqual(pluginStatus([f], { claude: true, codex: 'absent' }).projects[0].problem, { why: failed.problems[0], fix: 'keel setup sync', nextTryAt: 5 })
  // The failure of an earlier list is not this one's.
  assert.equal(row(proj({ claude: none, applied: [], failed: { ...failed, list: ['keel-grain@keel'] } }), 'absent').claude!.state, 'pending')
})

test('switched off; with two checkouts the one with a problem speaks', () => {
  const on = at({ 'keel@keel': '2.0.0', 'keel-linear@keel': '1.0.0' })
  const off = at({ 'keel@keel': '2.0.0', 'keel-linear@keel': '1.0.0' }, ['keel-linear@keel'])
  assert.equal(row(proj({ claude: [on, off] }), 'absent').claude!.state, 'off')
  assert.equal(row(proj({ claude: [off, on] }), 'absent').claude!.state, 'off')
})

test('Codex: no form, hooks to approve, hooks nobody could check, an update that waits', () => {
  const cell = (c: Partial<CodexStatus>) => row(proj(), codex(c)).codex!
  assert.equal(cell({ plugins: { 'keel-linear@keel': { version: null, form: false } } }).state, 'none')
  assert.equal(cell({ plugins: { 'keel-linear@keel': { version: null, form: true } } }).state, 'missing')
  assert.deepEqual(cell({ hooks: { p: { 'keel-linear@keel': { why: 'w', approve: true, fix: 'f' } } } }), { state: 'hooks', version: '1.0.0', why: 'w', fix: 'f' })
  assert.equal(cell({ hooks: { p: { 'keel-linear@keel': { why: 'w' } } } }).state, 'broken')
  assert.deepEqual(cell({ hooks: { p: { 'keel-linear@keel': { why: 'w', unknown: true } } } }), { state: 'ok', version: '1.0.0', why: 'w' })
  assert.deepEqual(cell({ plugins: { 'keel-linear@keel': { version: '1.0.0', form: true, held: 'h' } } }), { state: 'waiting', version: '1.0.0', why: 'h' })
})

test('a project without a list: only keel, and how to give it one', () => {
  const s = pluginStatus([proj({ list: null, applied: undefined })], { claude: true, codex: 'absent' })
  assert.deepEqual(s.projects[0].plugins.map((r) => r.key), ['keel@keel'])
  assert.equal(s.projects[0].applied, null)
  assert.match(statusLines(s).join('\n'), /keel project plugins seed/)
})

test('keel-board in Codex: at work through Keel, with the version Keel runs; not "Claude Code only"', () => {
  const key = 'keel-board@keel'
  const cell = (via: string | null, applied: unknown = [key]) =>
    pluginStatus([proj({ list: [key], applied })], { claude: false, codex: codex({ plugins: { [key]: { version: null, form: false } } }), viaKeel: { [key]: via } }).projects[0].plugins.find((r) => r.key === key)!.codex!
  assert.deepEqual([cell('0.53.1').state, cell('0.53.1').version], ['ok', '0.53.1'])
  assert.equal(cell('0.53.1', []).state, 'pending')
  assert.equal(cell(null).state, 'missing')
})
