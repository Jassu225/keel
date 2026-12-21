// codex/keel-messaging.rules, read by the real `codex execpolicy check` (skipped where codex is not installed).
// `keel setup codex` adds the host_executable pin for this Mac when it writes the file (codex-setup.mjs
// renderRules, tested in keel's own suite, which also runs a real Codex on it); here the pin is added by hand.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'

const RULES = fileURLToPath(new URL('../codex/keel-messaging.rules', import.meta.url))
const have = spawnSync('codex', ['--version'], { encoding: 'utf8' }).status === 0
const dir = mkdtempSync(join(tmpdir(), 'keel-messaging-rules-'))
const SHIM = '/home/me/.local/bin/keel-messaging'
const PINNED = join(dir, 'pinned.rules')
writeFileSync(PINNED, `${readFileSync(RULES, 'utf8')}\nhost_executable(name = "keel-messaging", paths = [${JSON.stringify(SHIM)}])\n`)
// --resolve-host-executables: what Codex does when it runs a command (a plain check ignores the path).
const decision = (rules, ...cmd) => {
  const r = spawnSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', rules, ...cmd], { encoding: 'utf8' })
  return JSON.parse(r.stdout).decision ?? null
}
test.after(() => rmSync(dir, { recursive: true, force: true }))

test('the rules file: peers and send allowed, no master-only verb (read as text)', () => {
  const text = readFileSync(RULES, 'utf8')
  assert.match(text, /prefix_rule\(pattern=\["keel-messaging", "peers"\], decision="allow"\)/)
  assert.match(text, /prefix_rule\(pattern=\["keel-messaging", "send"\], decision="allow"\)/)
  assert.doesNotMatch(text, /ask-master/)
})

test('codex execpolicy: the plain peers and send are allowed, with --wait-reply too', { skip: !have && 'no codex here' }, () => {
  assert.equal(decision(PINNED, 'keel-messaging', 'peers', '--md'), 'allow')
  assert.equal(decision(PINNED, 'keel-messaging', 'send', 'master', 'hi'), 'allow')
  assert.equal(decision(PINNED, 'keel-messaging', 'send', 'master', '--text-file', '/w/KAR-1/resources/ask-1.md', '--wait-reply', '20m'), 'allow')
  // That a chained or redirected form stays in the sandbox is Codex's own matching, checked in keel's suite with a real run.
})

test('codex execpolicy: the allow is pinned to the shim, so a copy of the same name stays in the sandbox', { skip: !have && 'no codex here' }, () => {
  const args = ['send', 'master', '--text-file', '/w/KAR-1/resources/ask-1.md', '--wait-reply', '20m']
  assert.equal(decision(PINNED, SHIM, ...args), 'allow', 'the shim by its full path')
  for (const program of ['./keel-messaging', 'keel-messaging/keel-messaging', '/tmp/x/keel-messaging', '/home/me/.local/x/keel-messaging']) assert.equal(decision(PINNED, program, ...args), null, program)
  // Without the pin, any file of that name would run unsandboxed: this is what setup's added line prevents.
  assert.equal(decision(RULES, './keel-messaging', ...args), 'allow')
})
