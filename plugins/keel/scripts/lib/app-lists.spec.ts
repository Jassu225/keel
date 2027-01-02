// Run: npm test (node:test). Every list of apps in Keel names the same ones as agents.mjs, so an app can't be half
// added. Read as text where the file belongs to another package (the board, keel-messaging).
import test from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { existsSync, readFileSync, readdirSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { AGENTS, DEFAULT_AGENT, builtinAgent } from './agents.mjs'
import { APP_BINS, OPT_IN } from './apps.mjs'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url))), KEEL = dirname(SCRIPTS)
const IDS = AGENTS.map(a => a.id)
const read = (p: string) => readFileSync(join(KEEL, p), 'utf8')
/** The ids a pattern's first group holds, in the order written. */
const ids = (file: string, pattern: RegExp, item = /'([a-z-]+)'/g) => {
  const body = pattern.exec(read(file))?.[1]
  assert.ok(body, `${file}: the list is not where this test looks for it`)
  return [...body.matchAll(item)].map(m => m[1])
}
const KEYS = /([a-z-]+): /g

test('the commands: node and shell know the same apps', () => {
  assert.deepEqual(Object.keys(APP_BINS), IDS)
  const sh = execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/apps.sh"; keel_apps_present`], { encoding: 'utf8', env: { HOME: '/nonexistent', PATH: '/usr/bin:/bin', KEEL_APPS: IDS.join(',') } })
  assert.deepEqual(sh.trim().split('\n'), IDS)
})

test('the workflow schemas take every app', () => {
  let seen = 0
  for (const v of readdirSync(join(SCRIPTS, 'schemas'))) for (const f of readdirSync(join(SCRIPTS, 'schemas', v))) {
    for (const m of readFileSync(join(SCRIPTS, 'schemas', v, f), 'utf8').matchAll(/"app": \{[^}]*"enum": (\[[^\]]*\])/g)) { seen++; assert.deepEqual(JSON.parse(m[1]), IDS, `${v}/${f}`) }
  }
  assert.ok(seen >= 7, String(seen))
})

test('the board: its agents, device commands, peers and the line that continues a session', () => {
  const rows = [...read('board/web/lib/agents.ts').matchAll(/\{ id: '([a-z-]+)', name: '([^']+)', binary: '([a-z-]+)'(, isOptIn: true)? \}/g)]
  assert.deepEqual(rows.map(m => [m[1], m[2], m[3], !!m[4]]), AGENTS.map(a => [a.id, a.name, APP_BINS[a.id as keyof typeof APP_BINS], OPT_IN.includes(a.id)]))
  assert.deepEqual(ids('board/src/lib/device-commands.ts', /APPS: readonly string\[\] = \[(.*)\]/), IDS)
  assert.deepEqual(ids('board/src/lib/db/types.ts', /type PeerApp = (.*);/), IDS)
  assert.deepEqual(ids('board/src/lib/db/types.ts', /APP_NAMES: .* = \{ (.*) \};/, KEYS), IDS)
  assert.deepEqual(ids('board/web/lib/types.ts', /\n  app\?: ('claude' .*);/), IDS)
  assert.deepEqual(ids('board/web/lib/cardDetails.ts', /RESUME_ARGS: .* = \{ (.*) \};/, /(?:^|, )([a-z-]+): \(id\)/g), IDS)
})

test('messages name every app', () => {
  assert.deepEqual(ids('../keel-messaging/scripts/lib/routes.mjs', /APP_NAMES = \{ (.*) \}/, KEYS), IDS)
  assert.deepEqual(ids('../keel-messaging/board/messages.tsx', /APP_NAME: .* = \{ (.*) \};/, KEYS), IDS)
})

test('a launcher named in the list exists', () => {
  for (const a of AGENTS) if (a.launcher) assert.ok(existsSync(join(SCRIPTS, a.launcher)), a.launcher)
})

test('the built-in agent is one of the apps present, for every combination', () => {
  for (let n = 1; n < 1 << IDS.length; n++) {
    const present = IDS.filter((_, i) => n & (1 << i))
    assert.equal(builtinAgent(present), present.includes(DEFAULT_AGENT) ? DEFAULT_AGENT : present[0], present.join(','))
  }
  assert.equal(builtinAgent([]), DEFAULT_AGENT)
})
