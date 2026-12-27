// Run: node --import tsx --test lib/setup-done.spec.ts
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { setupDone } from './setup-done.js'

const put = (p: string, text: string, mode = 0o644) => { mkdirSync(join(p, '..'), { recursive: true }); writeFileSync(p, text, { mode }) }
const script = (p: string, text = '') => put(p, `#!/bin/sh\n${text}\n`, 0o755)

test('each step: done, missing, or left out when nothing can say', () => {
  const home = mkdtempSync(join(tmpdir(), 'keel-done-'))
  const env = { PATH: join(home, 'bin'), KEEL_SECURITY_BIN: join(home, 'security'), KEEL_CONFIG_DIR: join(home, 'config') }
  const done = () => setupDone({ env, home, brew: [join(home, 'brew')], legacy: [] })
  // Linear's token is there, Slack's isn't, Grain's Keychain doesn't answer.
  script(join(home, 'security'), 'case "$*" in *-w*) exit 9;; *keel.linear*) exit 0;; *keel.slack*) exit 44;; *) exit 36;; esac')
  mkdirSync(join(home, '.claude'))
  mkdirSync(join(home, '.codex'))
  const before = done()
  assert.deepEqual([before['tool:ffmpeg'], before['shim:linear'], before['sandbox:linear'], before['codex-rules:keel-messaging']], [false, false, false, false])
  assert.deepEqual([before['token:linear.LINEAR_API_KEY'], before['token:slack.SLACK_TOKEN'], 'token:grain.GRAIN_API_TOKEN' in before], [true, false, false])

  script(join(home, 'brew/ffmpeg'))
  script(join(home, '.local/bin/linear'))
  put(join(home, '.claude/settings.json'), JSON.stringify({ sandbox: { excludedCommands: ['linear', 'linear *', 'slack'] } }))
  put(join(home, '.codex/rules/keel-messaging.rules'), '')
  const after = done()
  assert.deepEqual([after['tool:ffmpeg'], after['shim:linear'], after['sandbox:linear'], after['sandbox:slack'], after['codex-rules:keel-messaging']], [true, true, true, false, true])
})
