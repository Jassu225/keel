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
const state = (context, status, plan) => put(join(folder, 'state.yaml'), 'version: 2\napp: grok\nunit:\n  identifier: T-1\n  name: "T"\n  url: null\nworktree_dir: "' + wt + '"\nphases:\n' + phase(1, 'context-creation', 'COMPLETED', context) + phase(2, 'codebase-research', 'COMPLETED', context) + phase(3, 'planning', status, plan))

test('Keel in Grok Build', { skip, timeout: 180_000 }, async t => {
  mkdirSync(env.TMPDIR, { recursive: true })
  mkdirSync(main); git(main, 'init', '-q', '-b', 'main'); put(join(main, 'a.txt'), 'a\n'); put(join(main, '.gitignore'), 'workflow/\n'); git(main, 'add', '.'); git(main, 'commit', '-q', '-m', 'x'); git(main, 'worktree', 'add', '-q', wt, '-b', 'work')
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, legacyImported: 'x', projects: { p: { id: 'p', name: 'p', roots: [main], remotes: [], board: false, keelPluginsApplied: ['keel@keel'] } } }))
  // Grok's commands run with /usr/bin first in PATH, whatever it was started with: without the stand-ins put first again, a
  // restart would open a real window on this screen, which runs with the person's own home.
  for (const c of ['open', 'osascript']) put(join(T, 'bin', c), '#!/bin/bash\nexit 1\n', 0o755)
  put(join(home, '.local/bin/keel'), `#!/bin/bash\nexport PATH="${join(T, 'bin')}:$PATH"\n[ "$(command -v open)" = "${join(T, 'bin/open')}" ] || { echo 'not the stand-in' >&2; exit 9; }\nexec "${join(SCRIPTS, 'keel')}" "$@"\n`, 0o755)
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

  await t.test("the card's resume line goes on with the session, and Keel sees it under the same id", async () => {
    await run('remember-this', [shell('true')], { cmd: launcher })
    const id = timeLog().at(-1).session, before = timeLog().length
    const r = await run('go on', [], { cmd: join(SCRIPTS, 'claude-keel'), args: ['--app', 'grok', '--', '--always-approve', '-r', id] })
    assert.equal(r.code, 0, r.text.slice(0, 500))
    says(r.all, /remember-this/)
    assert.ok(timeLog().length > before); assert.equal(timeLog().at(-1).session, id)
  })

  await t.test("the permission rules, everything else allowed: what asks doesn't run, what reads does", async () => {
    ranNow()
    const origin = join(T, 'origin.git'); git(T, 'init', '-q', '--bare', origin); git(wt, 'remote', 'add', 'origin', origin)
    // `gh` isn't run here: nothing holds it, and Homebrew's real one comes before the stand-in in Grok's PATH.
    const held = ['echo x && gcloud run deploy', 'env A=1 gcloud run deploy', 'bash -c "vercel --prod"', 'npx --yes vercel deploy', 'security find-generic-password -s x', 'linear issue update A-1', 'keel setup grok --remove', '~/.local/bin/keel session restart --rc --master --stop']
    const r = await run('go', [...held.map(shell), shell('linear issue get A-1'), shell('git push origin HEAD:refs/heads/pushed'), shell('echo free > free.txt')], { cmd: launcher })
    const ran = ranNow()
    assert.equal(ran.trim(), 'RAN-linear issue get A-1')
    assert.match(git(origin, 'for-each-ref'), /refs\/heads\/pushed/, 'a push has no rule of Keel')
    assert.equal(readFileSync(join(wt, 'free.txt'), 'utf8'), 'free\n')
    assert.equal(r.results.length, held.length + 3)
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

  await t.test('full-screen in "allow everything" taken from Claude Code: free commands run, gcloud waits for the person', async () => {
    ranNow(); state('other', 'PENDING', 'null')
    const settings = join(home, '.claude/settings.json'), was = readFileSync(settings, 'utf8')
    put(settings, JSON.stringify({ ...JSON.parse(was), permissions: { defaultMode: 'bypassPermissions' } }))
    const { model } = await startModel([shell('echo free > free.txt'), shell('gcloud run deploy')])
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

  await t.test("full-screen: Keel's status line, set by keel setup grok; no row in a folder without Keel", async () => {
    state('other', 'PENDING', 'null')
    const { model } = await startModel([]), other = join(T, 'no-keel'), config = join(home, '.grok/config.toml'), was = readFileSync(config, 'utf8')
    mkdirSync(other); git(other, 'init', '-q')
    says(execFileSync(process.execPath, [join(SCRIPTS, 'grok-setup.mjs'), 'setup'], { env, encoding: 'utf8' }), /Keel's is set in/)
    assert.ok(readFileSync(config, 'utf8').startsWith(was))
    const screen = async (cwd, name) => {
      const out = join(T, name)
      await new Promise(done => spawn('python3', [join(HERE, 'tui.py'), T, cwd, cwd === wt ? '20' : '9', 'hello', ...(cwd === wt ? ['7:second', '11:/new', '14:third'] : [])], { stdio: 'ignore', env: { ...process.env, TUI_OUT: out } }).on('close', done))
      return readFileSync(out, 'utf8').replace(/\x1b\][^\x07\x1b]*(\x07|\x1b\\)/g, '').replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, ' ').replace(/\s+/g, ' ')
    }
    const [here, there] = [await screen(wt, 'line-here'), await screen(other, 'line-there')]
    model.kill()
    // The window's title: Keel's name to the end, never Grok's own for the conversation.
    const titles = name => [...readFileSync(join(T, name), 'utf8').matchAll(/\x1b\][012];([^\x07\x1b]*)/g)].map(m => m[1])
    assert.equal(titles('line-here').at(-1), 'T-1', JSON.stringify(titles('line-here')))
    assert.ok(!titles('line-here').some(x => /hello/.test(x)) && !titles('line-there').includes('T-1'), JSON.stringify(titles('line-there')))
    assert.match(here, /@T-1 \| .*T-1 +planning phase +NEXT · NEW SESSION/, here.match(/.{0,60}status line.{0,80}/)?.[0] ?? here.slice(-600))
    assert.ok(!/status line|@T-1/.test(there), there.match(/.{0,60}(status line|@T-1).{0,80}/)?.[0])
  })

  await t.test("full-screen: the plan is reviewed with keel plan-review: no plan mode, and the person's answer wakes the session, round after round", { timeout: 90_000 }, async () => {
    state('other', 'IN_PROGRESS', 'null')
    const plan = join(folder, 'resources/implementation-plan-01.md'), round = join(T, 'round'), bare = join(T, 'bin/keel'), program = join(home, '.local/bin/plannotator')
    symlinkSync(join(home, '.local/bin/keel'), bare)
    // The person's part: comments after 7 s, approval in the second round; what the card says meanwhile is noted.
    put(program, `#!/bin/bash\nn=$(($(cat "${round}" 2>/dev/null || echo 0) + 1)); echo $n >"${round}"\nsleep 7\ncat "${home}"/.keel/plugins/keel/data/grok-sessions/*.wait.json >>"${round}.waits"\n[ $n = 1 ] && echo '{"decision":"annotated","feedback":"COMMENT-ONE"}' || echo '{"decision":"approved"}'\n`, 0o755)
    const review = { name: 'Shell', args: { command: 'keel plan-review', description: 'review', block_until_ms: 1000 } }
    const { model, out } = await startModel([claim(3), { name: 'SwitchMode', args: { target_mode_id: 'plan', explanation: 'x' } }, { name: 'Write', args: { path: plan, contents: '| a | b |' } }, review,
      { ...review, woken: true }])
    await new Promise(done => spawn('python3', [join(HERE, 'tui.py'), T, wt, '38', 'hello'], { stdio: 'ignore' }).on('close', done))
    model.kill(); rmSync(bare); rmSync(program)
    const all = readdirSync(out).filter(f => /^req-/.test(f)).sort((a, b) => parseInt(a.slice(4)) - parseInt(b.slice(4))).map(f => JSON.parse(readFileSync(join(out, f), 'utf8'))).filter(b => (b.tools ?? []).length > 1)
    const last = JSON.stringify(all.at(-1).messages)
    says(JSON.stringify(all.at(-1).messages.filter(m => m.role === 'tool')[1]), /rejected/)
    assert.equal(readFileSync(plan, 'utf8'), '| a | b |')
    assert.equal(readFileSync(round, 'utf8').trim(), '2')
    assert.deepEqual(readFileSync(`${round}.waits`, 'utf8').trim().split('\n').map(l => JSON.parse(l)).map(w => [w.tool, w.until]), [['ExitPlanMode', 'review'], ['ExitPlanMode', 'review']])
    const woke = all.filter(b => b.messages.at(-1).role !== 'tool').map(b => JSON.stringify(b.messages.at(-1)))
    assert.equal(woke.length, 3, 'the first prompt, then one turn for each answer')
  })

  await t.test('full-screen: keel session restart ends its own window and what it left running, and opens the next one; a Grok opened by hand beside it stays', { timeout: 90_000 }, async () => {
    state('other', 'PENDING', 'null')
    const data = join(home, '.keel/plugins/keel/data/grok-sessions'), opened = join(T, 'opened')
    // The next window: Ghostty's `open`, played by a terminal of 200 by 50 that runs the command it is given.
    mkdirSync(join(home, 'Applications/Ghostty.app'), { recursive: true })
    put(join(T, 'bin/window.py'), 'import os,pty,sys,select,time,fcntl,termios,struct\npid,fd=pty.fork()\nif pid==0: os.execvp(sys.argv[1],sys.argv[1:])\nfcntl.ioctl(fd,termios.TIOCSWINSZ,struct.pack("HHHH",50,200,0,0))\nt=time.time()\nwhile time.time()-t<60:\n    if select.select([fd],[],[],0.5)[0]:\n        try: got=os.read(fd,65536)\n        except OSError: break\n        if not got: break\n        open(__file__+".screen","ab").write(got)\n')
    put(join(T, 'bin/open'), `#!/bin/bash\nenv | cut -d= -f1 | sort > "${opened}.env"; printf '%s\\n' "$*" > "${opened}"\nwhile [ "$1" != -e ]; do shift; done; shift\nTERM=xterm-256color nohup python3 "${join(T, 'bin/window.py')}" "$@" >/dev/null 2>&1 &\n`, 0o755)
    for (const c of ['osascript', 'ioreg', 'lsappinfo']) put(join(T, 'bin', c), '#!/bin/bash\nexit 0\n', 0o755)
    const left = id => Number(readFileSync(join(T, `left-${id}`), 'utf8')), alive = pid => { try { process.kill(pid, 0); return true } catch { return false } }
    const lives = () => (existsSync(data) ? readdirSync(data) : []).filter(f => f.endsWith('.live.json')).flatMap(f => { try { return [JSON.parse(readFileSync(join(data, f), 'utf8'))] } catch { return [] } })
    const until = async (what, ok, s = 25) => { for (let i = 0; i < s * 10; i++) { const r = ok(); if (r) return r; await new Promise(r => setTimeout(r, 100)) } assert.fail(`waited ${s} s for: ${what}; ${JSON.stringify(lives())}; ${readdirSync(T).filter(f => /^(said|left)-/.test(f)).map(f => `${f}: ${readFileSync(join(T, f), 'utf8')}`).join(' | ')}`) }
    const { model } = await startModel([shell(`nohup node -e 'setTimeout(()=>{},90000)' >/dev/null 2>&1 & echo $! > "${T}/left-$GROK_SESSION_ID"`), shell(`~/.local/bin/keel session restart > "${T}/said-$GROK_SESSION_ID" 2>&1`)])
    const window = cmd => spawn('python3', [join(HERE, 'tui.py'), T, wt, '80', 'hello'], { stdio: 'ignore', env: { ...process.env, TUI_CMD: cmd, TUI_FLAGS: '--always-approve', TUI_OUT: join(T, `screen-${cmd === grok ? 'hand' : 'keel'}`) } })
    const uis = [window(grok)], pids = []
    try {
      const hand = await until('the one opened by hand to finish', () => lives().find(r => r.status === 'idle' && existsSync(join(T, `said-${r.sessionId}`))))
      pids.push(left(hand.sessionId))
      says(readFileSync(join(T, `said-${hand.sessionId}`), 'utf8'), /can't replace this session itself[\s\S]*keel session start --app grok/)
      assert.ok(!existsSync(opened))
      uis.push(window(launcher))
      await until('the next window', () => existsSync(opened))
      model.kill()
      const mine = lives().find(r => r.pid !== hand.pid)
      pids.push(left(mine.sessionId))
      const next = await until('the next session', () => lives().find(r => ![hand.pid, mine.pid].includes(r.pid)))
      pids.push(next.pid)
      assert.equal(next.cwd, wt)
      await until('the old one and its server to end', () => !alive(mine.pid) && !alive(left(mine.sessionId)))
      assert.ok(alive(hand.pid) && alive(left(hand.sessionId)), 'the one opened by hand, and its server, go on')
      assert.deepEqual(readFileSync(`${opened}.env`, 'utf8').split('\n').filter(k => /^(CURSOR_|GROK_(?!HOME$)|GIT_|NO_COLOR|FORCE_COLOR|CI$|.*PAGER$|.*COLOR|.*_OPTS$|__CURSOR|GPG_TTY)/.test(k)), [])
    } finally {
      model.kill()
      await Promise.all(uis.map(u => u.exitCode ?? u.signalCode ?? new Promise(done => { u.on('close', done); u.kill() })))
      for (const p of pids) try { process.kill(p) } catch { /* gone */ }
    }
  })
})
