// Run: npm test (node:test). keel plan-review with a stand-in Plannotator: no browser, no server.
import test, { after, beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const SCRIPTS = dirname(dirname(fileURLToPath(import.meta.url)))
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-plan-review-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), wt = join(T, 'wt'), folder = join(wt, 'workflow/me/units/t-1'), program = join(home, '.local/bin/plannotator')
const wait = join(home, '.keel/plugins/keel/data/grok-sessions/g-1.wait.json')
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text, { mode }) }
mkdirSync(wt); execFileSync('git', ['init', '-q'], { cwd: wt })
put(join(folder, 'state.yaml'), `version: 2\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nworktree_dir: "${wt}"\n`)
const plan = (n: string) => join(folder, `resources/implementation-plan-${n}.md`)
/** The real environment without any app's marks or a Plannotator of this Mac. */
const env: NodeJS.ProcessEnv = { HOME: home, TMPDIR: T, GROK_SESSION_ID: 'g-1', PATH: process.env.PATH!.split(':').filter(d => !existsSync(join(d, 'plannotator'))).join(':') }
const plannotator = (body: string) => put(program, `#!/bin/bash\nprintf '%s\\n' "$*" >"${T}/args"\n${body}\n`, 0o755)
const run = (args: string[] = [], extra: NodeJS.ProcessEnv = {}) => spawnSync(join(SCRIPTS, 'keel'), ['plan-review', ...args], { cwd: wt, env: { ...env, ...extra }, encoding: 'utf8' })
beforeEach(() => {
  rmSync(join(folder, 'resources'), { recursive: true, force: true }); rmSync(join(T, 'args'), { force: true })
  for (const n of ['01', '02', '10']) put(plan(n), `# ${n}\n`)
  put(wait, '{"tool":"ExitPlanMode","until":"review"}')
})

test('the newest plan opens with an Approve button, and each decision says what comes next', () => {
  const says = (json: string) => { plannotator(`echo '${json}'`); const r = run(); assert.equal(r.status, 0, r.stderr); return r.stdout }
  assert.match(says('{"decision":"approved"}'), /APPROVED the plan: .*-10\.md\n\nNext: end the plan phase/)
  assert.equal(readFileSync(join(T, 'args'), 'utf8').trim(), `annotate ${plan('10')} --gate --json`)
  assert.ok(!existsSync(wait), 'the card no longer waits')
  assert.match(says('{"decision":"approved","feedback":"mind the cache"}'), /notes[\s\S]*mind the cache[\s\S]*Implement nothing/)
  assert.match(says('{"decision":"annotated","feedback":"change step 2\\nand 3"}'), /CHANGES[\s\S]*change step 2\nand 3\n\nNext: revise that file, then run `keel plan-review` again/)
  assert.match(says('{"decision":"dismissed","closedBy":"tab"}'), /WITHOUT DECIDING\. This is no approval/)
})

test('a failure, or an answer it does not know, is never an approval', () => {
  for (const body of ['exit 2', 'echo hello', `echo '{"decision":"new-word"}'`]) {
    plannotator(body); const r = run()
    assert.equal(r.status, 1); assert.equal(r.stdout, ''); assert.match(r.stderr, /no approval/)
  }
})

test('only in a Grok session: refused, and nothing opened, in the other apps, also when one was started from Grok', () => {
  plannotator('echo {}')
  for (const extra of [{ GROK_SESSION_ID: '' }, { CLAUDE_PID: '1' }, { CODEX_THREAD_ID: 'x' }]) { const r = run([], extra); assert.equal(r.status, 2); assert.match(r.stderr, /only for a session in Grok Build/) }
  assert.ok(!existsSync(join(T, 'args')))
  assert.ok(!/plan-review/.test(spawnSync(join(SCRIPTS, 'keel'), ['help'], { encoding: 'utf8' }).stdout), 'keel help is read in every app')
})

test('an argument, no plan, and no Plannotator are said, each with the way on', () => {
  plannotator('echo {}')
  assert.equal(run(['/etc/hosts']).status, 2); assert.ok(!existsSync(join(T, 'args')))
  rmSync(join(folder, 'resources'), { recursive: true }); assert.match(run().stderr, /no plan yet/)
  put(plan('01'), '#\n'); rmSync(program)
  const r = run(); assert.equal(r.status, 3); assert.match(r.stderr, /Switch to plan mode/)
})

test('stopped while it waits: Plannotator is stopped too, and the card no longer waits', async () => {
  plannotator(`echo $$ >"${T}/pid"; exec sleep 30`)
  const p = spawn(join(SCRIPTS, 'keel'), ['plan-review'], { cwd: wt, env, stdio: 'ignore' }), ended = new Promise(done => p.on('close', done))
  for (let i = 0; i < 100 && !existsSync(join(T, 'pid')); i++) await new Promise(r => setTimeout(r, 50))
  await new Promise(r => setTimeout(r, 100)); p.kill(); await ended
  assert.throws(() => process.kill(Number(readFileSync(join(T, 'pid'), 'utf8')), 0))
  assert.ok(!existsSync(wait))
})
