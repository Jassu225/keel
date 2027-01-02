// Run: npm run test:grok, outside any sandbox (Grok's background service opens a local socket). The real `grok` with a
// stand-in model (fake-model.mjs) and a throwaway home: no account, nothing of the person's ~/.grok but the program.
// The home is as on a real Mac: Claude Code has Keel installed, and off for the user. The checkout is a linked
// worktree of a trusted main checkout. What keel-hook does with each event is lib/keel-hook-grok.spec.ts.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url)), SCRIPTS = dirname(HERE), KEEL = dirname(SCRIPTS)
const grok = [join(homedir(), '.grok/bin/grok')].find(existsSync)
const skip = grok ? false : 'grok is not installed'
const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-grok-')))
const home = join(T, 'home'), main = join(T, 'main'), wt = join(T, 'ABC-123')
const put = (p, text, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
const git = (cwd, ...a) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...a], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim()
const env = { HOME: home, GROK_HOME: join(home, '.grok'), PATH: `${join(T, 'bin')}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin:/usr/sbin:/sbin`, TMPDIR: join(T, 'tmp'), TERM: 'dumb' }
const models = []
after(() => {
  for (const m of models) m.kill()
  // Grok's background service of this home only: its command names the home.
  for (const l of spawnSync('ps', ['-axo', 'pid=,command='], { encoding: 'utf8' }).stdout.split('\n')) if (l.includes(T)) { try { process.kill(Number(l.trim().split(' ')[0])) } catch { /* gone */ } }
  rmSync(T, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 })
})

/** A subagent's request: its first user text is the prompt it was given. */
const isSub = b => b.messages.some(m => m.role === 'user' && JSON.stringify(m.content).includes('SUB-PROMPT'))
let n = 0
/** The stand-in model, and the throwaway home's config that names it. */
async function startModel(calls, sub = []) {
  const out = join(T, `out${++n}`); mkdirSync(out)
  const model = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...process.env, FAKE_CALLS: JSON.stringify(calls), FAKE_SUB_CALLS: JSON.stringify(sub), FAKE_SUB_MARK: 'SUB-PROMPT' }, stdio: 'ignore' })
  models.push(model)
  for (let i = 0; i < 100 && !existsSync(join(out, 'port')); i++) await new Promise(r => setTimeout(r, 50))
  put(join(home, '.grok/config.toml'), `[cli]\nauto_update = false\n[features]\ntelemetry = false\n[models]\ndefault = "fake"\n[model.fake]\nmodel = "fake"\nbase_url = "http://127.0.0.1:${readFileSync(join(out, 'port'), 'utf8')}/v1"\napi_key = "x"\ncontext_window = 200000\n`)
  return { out, model }
}
/** One headless run: the model asks for `calls` one after another, then says done. */
async function run(prompt, calls = [], { sub = [], args = ['--always-approve'], cwd = wt, cmd = grok } = {}) {
  const { out, model } = await startModel(calls, sub)
  const r = await new Promise(done => {
    const p = spawn(cmd, [...args, '-p', prompt], { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] })
    let text = ''; p.stdout.on('data', d => { text += d }); p.stderr.on('data', d => { text += d })
    const t = setTimeout(() => p.kill('SIGKILL'), 60_000)
    p.on('close', code => { clearTimeout(t); done({ code, text }) })
  })
  model.kill()
  const requests = readdirSync(out).filter(f => /^req-/.test(f)).sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4))).map(f => JSON.parse(readFileSync(join(out, f), 'utf8'))).filter(b => (b.tools ?? []).length > 1)
  const own = requests.filter(b => !isSub(b))
  return { ...r, requests, all: JSON.stringify(requests), subResults: requests.filter(isSub).at(-1)?.messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)) ?? [], results: own.at(-1)?.messages.filter(m => m.role === 'tool').map(m => JSON.stringify(m.content)) ?? [] }
}
/** A match without the whole text in the failure. */
const says = (text, pattern) => assert.ok(pattern.test(text ?? ''), `${pattern} not in: ${String(text).slice(0, 300)}`)
const shell = command => ({ name: 'Shell', args: { command, description: 't' } })
const timeLog = () => { const d = join(home, '.keel/time/p'); return existsSync(d) ? readdirSync(d).flatMap(f => readFileSync(join(d, f), 'utf8').trim().split('\n').map(l => JSON.parse(l))) : [] }

const folder = join(wt, 'workflow/me/units/t-1')
const phase = (k, name, status, session) => `  - number: ${k}\n    name: ${name}\n    status: ${status}\n    started_at: null\n    ended_at: null\n    session: ${session}\n    iterations: []\n`
const state = (context, status, plan) => put(join(folder, 'state.yaml'), 'version: 2\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nworktree_dir: "' + wt + '"\nphases:\n' + phase(1, 'context-creation', 'COMPLETED', context) + phase(2, 'codebase-research', 'COMPLETED', context) + phase(3, 'planning', status, plan))

test('Keel in Grok Build', { skip, timeout: 180_000 }, async t => {
  mkdirSync(env.TMPDIR, { recursive: true })
  mkdirSync(main); git(main, 'init', '-q', '-b', 'main'); put(join(main, 'a.txt'), 'a\n'); put(join(main, '.gitignore'), 'workflow/\n'); git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'x'); git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, legacyImported: 'x', projects: { p: { id: 'p', name: 'p', roots: [main], remotes: [], board: false, keelPluginsApplied: ['keel@keel'] } } }))
  put(join(home, '.local/bin/keel'), `#!/bin/bash\nexec "${join(SCRIPTS, 'keel')}" "$@"\n`, 0o755)
  put(join(home, '.keel/config/apps.json'), '{"grok":{"on":true}}')
  mkdirSync(join(T, 'bin'), { recursive: true }); symlinkSync(grok, join(T, 'bin/grok'))
  for (const c of ['gh', 'gcloud', 'vercel', 'security', 'linear']) put(join(T, 'bin', c), `#!/bin/bash\necho "RAN-${c} $*" | tee -a "${join(T, 'ran')}"\n`, 0o755)
  // Claude Code's side, as Keel's setup leaves it.
  put(join(home, '.claude/settings.json'), JSON.stringify({ enabledPlugins: { 'keel@keel': false } }))
  mkdirSync(join(home, '.claude/plugins/cache/keel/keel'), { recursive: true }); symlinkSync(KEEL, join(home, '.claude/plugins/cache/keel/keel/1.0.0'))
  put(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'keel@keel': [{ scope: 'user', installPath: join(home, '.claude/plugins/cache/keel/keel/1.0.0'), version: '1.0.0' }] } }))
  state('other', 'PENDING', 'null')
  execFileSync(join(SCRIPTS, 'grok-files.mjs'), ['write', wt], { env, encoding: 'utf8' })
  await run('hello', [], { cwd: main, args: ['--trust'] })

  await t.test("the worktree has Keel's skills and hooks; the main checkout has neither", async () => {
    const r = await run('/keel-project-manager go', [shell('"$HOME/.local/bin/keel" session id')])
    says(r.all, /Skill Name: keel-project-manager/)
    for (const s of readdirSync(join(KEEL, 'skills')).filter(s => existsSync(join(KEEL, 'skills', s, 'SKILL.md')))) assert.ok(r.all.includes(`keel-${s.replaceAll('_', '-')}`), s)
    const log = timeLog()
    // SessionStart may have lost the race with the prompt; then it is not there, and never after it.
    assert.deepEqual(log.map(e => e.event).filter(e => e !== 'SessionStart'), ['UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'])
    assert.ok(log.findIndex(e => e.event === 'SessionStart') <= 0)
    assert.equal(log[0].app, 'grok')
    assert.ok(r.results[0].includes(log[0].session), `keel session id is the session's: ${r.results[0]}`)
    const m = await run('hello', [], { cwd: main })
    assert.ok(!m.all.includes('keel-project-manager'))
    assert.equal(timeLog().length, log.length)
  })

  // The session's id is known only inside it: it writes itself into the state file, as an agent does.
  const claim = k => shell(`id=$("$HOME/.local/bin/keel" session id); f=workflow/me/units/t-1/state.yaml; awk -v id="$id" -v k=${k} '/- number:/ { n = $3 } /session:/ && n == k { sub(/session: .*/, "session: " id) } { print }' $f > $f.new && mv $f.new $f`)

  await t.test('the plan is refused in the session that did the research, opened either way; a new session may open it', async () => {
    const path = join(wt, '.grok/skills/keel-create-plan/SKILL.md')
    state('other', 'PENDING', 'null')
    const r = await run('go', [claim(1), { name: 'Read', args: { path } }, shell(`cat ${path}`)])
    for (const i of [1, 2]) { says(r.results[i], /needs its own session/); assert.ok(!/Implementation Plan Creator/.test(r.results[i])) }
    state('other', 'PENDING', 'null')
    const free = await run('go', [{ name: 'Read', args: { path } }])
    says(free.results[0], /Implementation Plan Creator/)
  })

  await t.test('after the plan it writes only in the workflow folder; its subagent too', async () => {
    state('other', 'COMPLETED', 'null')
    const code = join(wt, 'b.txt'), note = join(folder, 'resources/plan.md'), subs = join(wt, 'c.txt')
    const w = await run('go', [claim(3), { name: 'Write', args: { path: code, contents: 'x' } }, { name: 'StrReplace', args: { path: join(wt, 'a.txt'), old_string: 'a', new_string: 'b' } }, { name: 'Delete', args: { path: join(wt, 'a.txt') } },
      { name: 'Write', args: { path: note, contents: 'plan' } }, { name: 'Task', args: { description: 'd', prompt: 'SUB-PROMPT', subagent_type: 'generalPurpose' } }], { sub: [{ name: 'Write', args: { path: subs, contents: 'x' } }] })
    for (const i of [1, 2, 3]) says(w.results[i], /made the plan/)
    says(w.subResults[0], /made the plan/)
    assert.ok(!existsSync(code) && !existsSync(subs)); assert.equal(readFileSync(join(wt, 'a.txt'), 'utf8'), 'a\n')
    assert.equal(readFileSync(note, 'utf8'), 'plan')
    assert.equal(git(wt, 'status', '--porcelain'), '')
  })

  await t.test("Keel's files in .grok/ can't be edited, and another session may change code", async () => {
    state('other', 'COMPLETED', 'other')
    const file = join(wt, '.grok/hooks/keel.json'), was = readFileSync(file, 'utf8')
    const r = await run('go', [{ name: 'Write', args: { path: file, contents: '{}' } }, { name: 'Write', args: { path: join(wt, 'ok.txt'), contents: 'x' } }])
    says(r.results[0], /written by Keel at each start/); assert.equal(readFileSync(file, 'utf8'), was)
    assert.equal(readFileSync(join(wt, 'ok.txt'), 'utf8'), 'x'); rmSync(join(wt, 'ok.txt'))
  })

  await t.test('a typed plan skill is refused before the model sees it', async () => {
    // A resumed session: research first, then the typed skill.
    state('other', 'PENDING', 'null')
    await run('go', [shell('true')])
    const id = timeLog().at(-1).session
    state(id, 'PENDING', 'null')
    const r = await run('/keel-create-plan', [], { args: ['--always-approve', '-r', id] })
    assert.ok(!r.all.includes('Skill Name: keel-create-plan'), 'never sent')
  })

  const ranNow = () => { const f = join(T, 'ran'), text = existsSync(f) ? readFileSync(f, 'utf8') : ''; rmSync(f, { force: true }); return text }
  const launcher = join(SCRIPTS, 'keel-grok')
  await t.test("the launcher: Keel's rules reach the model with the first message's skill, and Grok says it loads everything", async () => {
    state('other', 'PENDING', 'null')
    const r = await run('/keel:project-manager go', [shell('echo "$CLAUDECODE-$GROK_AGENT"')], { cmd: launcher })
    assert.equal(r.code, 0, r.text.slice(0, 500))
    const sent = JSON.stringify(r.requests[0].messages)
    for (const f of ['keel-rules.md', 'keel-rules-ticket.md', 'grok.md']) { const line = readFileSync(join(KEEL, 'rules', f), 'utf8').split('\n').sort((a, b) => b.length - a.length)[0]; assert.ok(sent.includes(JSON.stringify(line).slice(1, -1)), `${f}: ${line}`) }
    says(sent, /Skill Name: keel-project-manager/)
    assert.equal(git(wt, 'status', '--porcelain'), '')
  })

  await t.test("the permission rules, everything else allowed: what asks doesn't run, what reads does", async () => {
    ranNow()
    const origin = join(T, 'origin.git'); git(T, 'init', '-q', '--bare', origin); git(wt, 'remote', 'add', 'origin', origin)
    const held = ['gh pr create', 'echo x && gh pr merge', 'env A=1 gcloud run deploy', 'bash -c "vercel --prod"', 'npx --yes vercel deploy', 'security find-generic-password -s x', 'linear issue update A-1', 'git push origin work', 'git -C . push origin work', 'keel setup grok --remove', '~/.local/bin/keel session restart --rc --master --stop']
    const r = await run('go', [...held.map(shell), shell('linear issue get A-1'), shell('echo free > free.txt')], { cmd: launcher })
    const ran = ranNow()
    assert.equal(ran.trim(), 'RAN-linear issue get A-1')
    assert.equal(git(origin, 'for-each-ref'), '', 'nothing was pushed')
    assert.equal(readFileSync(join(wt, 'free.txt'), 'utf8'), 'free\n')
    assert.equal(r.results.length, held.length + 2)
    rmSync(join(wt, 'free.txt'))
  })

  await t.test('in the normal mode: a reading command runs unasked, and not when it writes a file or has another beside it', async () => {
    ranNow()
    await run('go', ['linear issue get A-1', 'linear issue get A-2 && linear issue get A-3', 'linear issue get A-4 > out.txt', 'linear issue get A-5; touch out.txt', 'linear issue files A-6'].map(shell), { cmd: launcher, args: [] })
    assert.deepEqual(ranNow().trim().split('\n'), [1, 2, 3].map(k => `RAN-linear issue get A-${k}`))
    assert.ok(!existsSync(join(wt, 'out.txt')))
  })

  await t.test('the launcher starts nothing in a folder Grok does not trust, or with a hook missing', async () => {
    const other = join(T, 'other'); mkdirSync(other); git(other, 'init', '-q', '-b', 'main'); git(other, 'commit', '-q', '--allow-empty', '-m', 'x')
    const r = await run('go', [], { cmd: launcher, cwd: other })
    assert.equal(r.code, 1); says(r.text, /doesn't trust this project yet/); assert.equal(r.requests.length, 0)
  })

  await t.test('full-screen in "allow everything" taken from Claude Code: free commands run, gh waits for the person', async () => {
    ranNow(); state('other', 'PENDING', 'null')
    const settings = join(home, '.claude/settings.json'), was = readFileSync(settings, 'utf8')
    put(settings, JSON.stringify({ ...JSON.parse(was), permissions: { defaultMode: 'bypassPermissions' } }))
    const { model } = await startModel([shell('echo free > free.txt'), shell('gh pr create')])
    const data = join(home, '.keel/plugins/keel/data/grok-sessions'), find = () => (existsSync(data) ? readdirSync(data).find(f => f.endsWith('.wait.json')) : undefined)
    const ui = spawn('python3', [join(HERE, 'tui.py'), T, wt, '12', 'hello'], { stdio: 'ignore', env: { ...process.env, TUI_CMD: launcher, TUI_FLAGS: '' } }), ended = new Promise(done => ui.on('close', done))
    for (let i = 0; i < 110 && !find(); i++) await new Promise(r => setTimeout(r, 100))
    const wait = find() && JSON.parse(readFileSync(join(data, find()), 'utf8'))
    await ended; model.kill(); put(settings, was)
    assert.equal(wait?.tool, 'PermissionRequest')
    assert.equal(ranNow(), '')
    assert.equal(readFileSync(join(wt, 'free.txt'), 'utf8'), 'free\n'); rmSync(join(wt, 'free.txt'))
  })

  await t.test('full-screen: the record names the window, the session and its state, and the question it waits on; gone with the window', async () => {
    state('other', 'PENDING', 'null')
    const { model } = await startModel([{ name: 'AskQuestion', args: { title: 'Q', questions: [{ id: 'q', prompt: 'Which?', options: [{ id: 'a', label: 'A' }, { id: 'b', label: 'B' }] }] } }])
    const data = join(home, '.keel/plugins/keel/data/grok-sessions'), ui = spawn('python3', [join(HERE, 'tui.py'), T, wt, '9', 'hello'], { stdio: 'ignore' })
    const ended = new Promise(done => ui.on('close', done))
    const find = end => (existsSync(data) ? readdirSync(data).find(f => f.endsWith(end)) : undefined)
    for (let i = 0; i < 80 && !find('.wait.json'); i++) await new Promise(r => setTimeout(r, 100))
    const live = JSON.parse(readFileSync(join(data, find('.live.json')), 'utf8')), wait = JSON.parse(readFileSync(join(data, find('.wait.json')), 'utf8'))
    assert.deepEqual([live.status, live.name, live.cwd, wait.tool], ['busy', 'T-1', wt, 'AskUserQuestion'])
    const ps = (...a) => spawnSync('ps', a, { encoding: 'utf8', env: { ...process.env, TZ: 'UTC' } }).stdout.trim().replace(/\s+/g, ' ')
    assert.equal(ps('-o', 'lstart=', '-p', String(live.pid)), live.procStart)
    await ended; model.kill()
    assert.equal(find('.live.json'), undefined)
  })
})
