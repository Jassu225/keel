// keel session start --cloud (claude-keel-cloud): a cloud session without a window, in either app. A stand-in
// `claude` or `codex` says what the real one says; where a sandbox allows no terminal, so does `script`.
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-cloud-spec-')))
after(() => rmSync(T, { recursive: true, force: true }))
const bin = join(T, 'bin'), dir = join(T, 'repo'), tmp = join(T, 'tmp')
for (const d of [bin, dir, tmp]) mkdirSync(d)
const put = (name: string, text: string) => { writeFileSync(join(bin, name), text); chmodSync(join(bin, name), 0o755) }
const terminal = spawnSync('script', ['-q', '/dev/null', 'true'], { input: '' }).status === 0
// The stand-in still asks the real one about its input, which it looks at before it wants a terminal.
if (!terminal) put('script', '#!/bin/bash\n/usr/bin/script -q /dev/null true 2>&1 | grep tcgetattr >&2 && exit 1\nshift; f="$1"; shift; "$@" >"$f"\n')

const run = (says: string, args: string[], env: Record<string, string> = {}, app = 'claude') => {
  rmSync(join(T, 'args'), { force: true })
  put(app, `#!/bin/bash\nprintf '%s\\0' "$PWD" "$@" >"${T}/args"\nenv >"${T}/env"\n[ -t 0 ] && echo yes >"${T}/tty"\n${says}\n`)
  const r = spawnSync(join(SCRIPTS, 'keel'), ['session', 'start', ...args], { encoding: 'utf8', cwd: T, env: { PATH: `${bin}:${process.env.PATH}`, HOME: T, TMPDIR: tmp, KEEL_ROOT_KEEL: dirname(SCRIPTS), ...env } })
  assert.deepEqual(readdirSync(tmp), [], 'nothing left behind')
  return { ...r, args: existsSync(join(T, 'args')) ? readFileSync(join(T, 'args'), 'utf8').split('\0').slice(0, -1) : [] }
}
const LINK = 'https://claude.ai/code/session_01AbC'
const OK = `printf 'Created cloud session\\r\\n\\033[2mView: \\033[4m${LINK}\\033[0m?m=0\\r\\nclaude --teleport session_01AbC\\r\\n'`

test('it prints the link; the task, the name and the folder reach Claude as they are, nothing of Keel or the caller does', () => {
  const task = 'Run `/code-review high` on "x" for $5; it\'s\nPR 7.'
  const r = run(OK, ['--dir', dir, '--name', 'KAR-1 PR 7 review', '--cloud', task], { CLAUDE_PID: '1', KEEL_MASTER_DIR: '/m', LINEAR_API_KEY: 'secret' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, `Cloud session "KAR-1 PR 7 review": ${LINK}\n`)
  assert.equal(r.stderr, '', 'no "Terminated" from what it cleans up')
  assert.deepEqual(r.args, [dir, '-n', 'KAR-1 PR 7 review', '--cloud', task])
  assert.doesNotMatch(readFileSync(join(T, 'env'), 'utf8'), /^(CLAUDE_PID|KEEL_MASTER_DIR|LINEAR_API_KEY)=/m)
  if (terminal) assert.ok(existsSync(join(T, 'tty')), 'Claude has a terminal')
})

test('Claude that stays open after the link is ended; one that waits for an answer is given up on', () => {
  const at = Date.now()
  const slow = run(`${OK}; echo $$ >"${T}/pid"; exec sleep 60`, ['--cloud', 'x'], { KEEL_CLOUD_WAIT: '2' })
  assert.deepEqual([slow.status, slow.stderr], [0, ''])
  const r = run('echo "Do you trust this folder?"; exec sleep 60', ['--cloud', 'x'], { KEEL_CLOUD_WAIT: '2' })
  assert.equal(r.status, 1)
  assert.match(r.stderr, /no cloud session after 2 s[\s\S]*Do you trust this folder/)
  assert.ok(Date.now() - at < 20_000)
})

test('an error is shown, and what does not go with --cloud is refused before anything starts', () => {
  const r = run('echo "Error: not signed in"; exit 1', ['--cloud', 'x'])
  assert.equal(r.status, 1)
  assert.match(r.stderr, /ended without starting a cloud session[\s\S]*not signed in/)
  for (const a of [['--cloud'], ['--cloud', ''], ['--cloud', '--dangerously-skip-permissions'], ['--cloud', 'x', '--rc'], ['--cloud', 'x', '--', '-p']]) assert.equal(run(OK, a).status, 2, a.join(' '))
  assert.equal(run(OK, ['--cloud', 'x', '--dir', join(T, 'gone')]).status, 1)
  assert.ok(!existsSync(join(T, 'args')))
})

const ID = '019e60fc-0518-7c21-9596-980fe97225ba'
const STARTED = `echo '{"type":"thread.started","thread_id":"${ID}"}'; echo '{"type":"turn.started"}'`
const codex = (says: string, args: string[], env: Record<string, string> = {}) => run(says, [...args, '--app', 'codex'], env, 'codex')
const repo = join(T, 'gh')
mkdirSync(repo)
for (const a of [['init', '-q'], ['remote', 'add', 'origin', 'git@github.com:acme/app.git']]) assert.equal(spawnSync('git', a, { cwd: repo }).status, 0)

test('Codex: ended with TERM once the cloud has the task, never with INT; its id is printed', () => {
  const task = 'Fix `x` for $5; it\'s\nPR 7.'
  const r = codex(`trap 'echo INT >"${T}/sig"; exit' INT; trap 'echo TERM >"${T}/sig"; exit' TERM; ${STARTED}; while :; do sleep 0.1; done`,
    ['--cloud', task, '--dir', repo], { CODEX_THREAD_ID: 'x', LINEAR_API_KEY: 'secret' })
  assert.equal(r.status, 0, r.stderr)
  assert.equal(r.stdout, `Codex cloud session: ${ID}\nTo open it: codex resume --cloud ${ID} (or look on https://chatgpt.com/codex)\n`)
  assert.equal(r.stderr, '')
  assert.deepEqual(r.args, [repo, 'exec', '--cloud', '--json', task])
  for (let i = 0; i < 30 && !existsSync(join(T, 'sig')); i++) spawnSync('sleep', ['0.1'])
  assert.equal(readFileSync(join(T, 'sig'), 'utf8').trim(), 'TERM')
  assert.doesNotMatch(readFileSync(join(T, 'env'), 'utf8'), /^(CODEX_THREAD_ID|LINEAR_API_KEY)=/m)
})

test('Codex: a task the cloud has not taken, or refuses at once, is no start', () => {
  const only = codex(`echo '{"type":"thread.started","thread_id":"${ID}"}'; exec sleep 60`, ['--cloud', 'x', '--dir', repo], { KEEL_CLOUD_WAIT: '2' })
  assert.deepEqual([only.status, only.stdout], [1, ''])
  assert.match(only.stderr, new RegExp(`did not take the task within 2 s \\(session ${ID}\\); look on`))
  const failed = codex(`${STARTED}; echo '{"type":"turn.failed","error":{"message":"usage limit"}}'; exit 1`, ['--cloud', 'x', '--dir', repo])
  assert.deepEqual([failed.status, failed.stdout], [1, ''])
  assert.match(failed.stderr, /failed at once[\s\S]*usage limit/)
  const out = codex('echo "Sign-in required." >&2; exit 1', ['--cloud', 'x', '--dir', repo])
  assert.equal(out.status, 1)
  assert.match(out.stderr, /ended without starting a cloud session[\s\S]*Sign-in required/)
  assert.doesNotMatch(out.stderr, /permission denied/)
  const denied = codex('echo "Error: thread/start failed: gRPC failed; request outcome may be unknown: RpcStatus { code: 7, .. } (code -32000)" >&2; exit 1', ['--cloud', 'x', '--dir', repo])
  assert.equal(denied.status, 1)
  assert.match(denied.stderr, /RpcStatus[\s\S]*"permission denied"[\s\S]*chatgpt\.com\/codex/)
})

test('Codex: the project comes from the GitHub origin or --env; a name is left out, and says so', () => {
  const none = codex(STARTED, ['--cloud', 'x', '--dir', dir])
  assert.deepEqual([none.status, none.args], [1, []])
  assert.match(none.stderr, /no GitHub origin/)
  const r = codex(STARTED, ['--cloud', 'x', '--dir', dir, '--env', 'env_1', '--name', 'KAR-1'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(r.args, [dir, 'exec', '--cloud', '--json', '--env', 'env_1', 'x'])
  assert.match(r.stderr, /takes no name[^\n]*"KAR-1"/)
  assert.equal(run(OK, ['--cloud', 'x', '--env', 'env_1']).status, 2, "--env is not Claude Code's")
})

test("without --app, a Mac that has only Codex starts it in Codex", () => {
  assert.equal(run(STARTED, ['--cloud', 'x', '--dir', repo], { KEEL_APPS: 'codex' }, 'codex').args[1], 'exec', 'the one app here')
})
