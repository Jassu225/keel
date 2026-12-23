import { expect, mock, test, type Engine } from 'claude-code/testing'
import type { On } from 'claude-code'

// Who puts the master's instructions into the session. The launcher puts them in its system prompt and says so
// (KEEL_MASTER_INSTRUCTED=1); without that flag (an older keel) the module adds them to the first prompt.

const MASTER: Record<string, string> = { KEEL_MASTER_DIR: '/m', KEEL_MASTER_HANDOFFS: '/m/handoffs', KEEL_MASTER_PROJECT: 'p1', KEEL_MASTER_PROJECT_NAME: 'acme', KEEL_MASTER_NAME: 'acme-master', HOME: '/h' }

/** The context each submitted prompt ends up with. */
function world(on: On, env: Record<string, string>): string[][] {
  const contexts: string[][] = []
  mock.clock(on, { now: Date.parse('2026-12-24T10:00:00.000Z') })
  mock.env(on, env)
  on('session.id', () => ({ value: 's1' }))
  on('fs.read', (_$, e) => (e.path.endsWith('/instructions.md') ? { value: '# You are {{MASTER_NAME}}' } : { deny: 'ENOENT' }))
  on('fs.exists', () => ({ value: false }))
  on('fs.list', () => ({ deny: 'ENOENT' }))
  on('fs.write', () => ({ value: undefined }))
  on('fs.rename', () => ({ value: undefined }))
  on('process.run', () => ({ value: { exitCode: 0, stdout: '', stderr: '', isStdoutTruncated: false, isStderrTruncated: false } }))
  on('session.start', () => ({ cwd: '/work' }))
  on('prompt.submit', (_$, e) => {
    contexts.push([...(e.context ?? [])])
    return { text: e.text }
  })
  return contexts
}

const start = async ($: Engine) => $.session.start({ cwd: '/work', surface: 'terminal', isInteractive: true })

test('an older launcher: the instructions come with the first prompt', async ($, on) => {
  const contexts = world(on, MASTER)
  await start($)
  await $.prompt.submit({ text: 'hello' })
  await $.prompt.submit({ text: 'again' })
  expect(contexts).toEqual([['# You are acme-master'], []])
})

test('the launcher put them in the system prompt: no prompt carries them', async ($, on) => {
  const contexts = world(on, { ...MASTER, KEEL_MASTER_INSTRUCTED: '1' })
  await start($)
  await $.prompt.submit({ text: 'hello' })
  await $.prompt.submit({ text: 'again' })
  expect(contexts).toEqual([[], []])
})
