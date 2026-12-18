// Keel inside the real Codex, without an account: a throwaway HOME and CODEX_HOME, and
// fake-model.mjs for the model. Run it after a Codex update: npm run test:codex
// Skipped when `codex` isn't installed. Your ~/.codex and ~/.keel are not touched.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ask, pluginEnabled } from '../codex-setup.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = dirname(HERE), KEEL = dirname(SCRIPTS), REPO = dirname(dirname(KEEL))
const skip = spawnSync('codex', ['--version']).status === 0 ? false : 'codex is not installed'
const psWorks = spawnSync('ps', ['-o', 'comm=', '-p', String(process.pid)]).status === 0

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), codexHome = join(home, '.codex'), main = join(T, 'repo'), wt = join(T, 'wt'), market = join(T, 'market')
const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, KEEL_ROOT_KEEL: KEEL, PATH: `${home}/.local/bin:${process.env.PATH}` }
for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CONFIG_DIR', 'KEEL_CONFIG_DIR', 'KEEL_TIME_DIR', 'KEEL_RULES_APPENDED', 'KEEL_TRY', 'KEEL_PROJECT_ROOT_PATH']) delete env[k]
const config = join(codexHome, 'config.toml'), hooksFile = join(codexHome, 'hooks.json')
const keel = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), ...args], { env, cwd: main, encoding: 'utf8' })
const git = (...args) => execFileSync('git', args, { cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
// codex-setup.mjs's ask() reads process.env.
const asked = async cwd => { const was = { ...process.env }; Object.assign(process.env, env); try { return await ask(cwd) } finally { process.env = was } }
const timeLog = () => { const d = join(home, '.keel/time/trial-abc'); return existsSync(d) ? readdirSync(d).flatMap(f => readFileSync(join(d, f), 'utf8').trim().split('\n').map(l => JSON.parse(l))) : [] }

function setUpHome() {
  mkdirSync(market, { recursive: true })
  execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', '.next', '--exclude', 'stash', `${REPO}/.agents`, `${REPO}/.claude-plugin`, market])
  for (const p of ['keel', 'keel-linear', 'keel-messaging']) { mkdirSync(join(market, 'plugins'), { recursive: true }); execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', 'stash', join(REPO, 'plugins', p), join(market, 'plugins')]) }
  mkdirSync(join(home, '.keel/time'), { recursive: true })
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, projects: { 'trial-abc': { id: 'trial-abc', name: 'trial', roots: [main], remotes: [] } } }))
  put(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'directory', path: market }, installLocation: market } }))
  execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/keel-root.sh" && ksr_write_shim keel keel`], { env })
  mkdirSync(main, { recursive: true })
  git('init', '-q')
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x')
  git('worktree', 'add', '-q', wt)
  put(join(wt, 'CLAUDE.md'), 'The project word is LARCH.\n')
  put(join(wt, 'workflow/me/units/t-1/state.yaml'), `version: 2\nunit:\n  identifier: T-1\n  name: "Trial"\n  url: null\nworktree_dir: "${wt}"\nphases:\n  - number: 2\n    name: codebase-research\n    status: IN_PROGRESS\n`)
  put(config, 'model = "fake"\nmodel_provider = "fake"\n\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:0/v1"\nwire_api = "responses"\n')
  put(hooksFile, JSON.stringify({ hooks: { Stop: [{ hooks: [{ type: 'command', command: '/usr/bin/true', timeout: 5 }] }] } }))
}
// What the person does with /hooks, in this throwaway home only.
async function approve() {
  const { hooks } = await asked(main)
  appendFileSync(config, hooks.filter(h => h.trustStatus !== 'trusted').map(h => `\n[hooks.state.${JSON.stringify(h.key)}]\ntrusted_hash = "${h.currentHash}"\n`).join(''))
}
async function codexExec(cwd, prompt, cmd, { edit, resume, flags = [] } = {}) {
  const out = mkdtempSync(join(T, 'run-'))
  const model = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...env, FAKE_CMD: cmd ?? '', FAKE_EDIT: edit ? JSON.stringify(edit) : '' }, stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise(r => model.stdout.once('data', d => r(String(d).trim())))
  writeFileSync(config, readFileSync(config, 'utf8').replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`))
  const p = spawn('codex', [...flags, 'exec', ...(resume ? ['resume', '--last'] : []), '--skip-git-repo-check', prompt], { env, cwd, stdio: ['ignore', 'pipe', 'pipe'] })
  let text = ''
  p.stdout.on('data', d => { text += d }); p.stderr.on('data', d => { text += d })
  const timer = setTimeout(() => p.kill(), 90_000)
  await new Promise(r => p.on('close', r))
  clearTimeout(timer); model.kill()
  const requests = readdirSync(out).filter(f => f.startsWith('req-')).sort().map(f => readFileSync(join(out, f), 'utf8'))
  return { text, requests }
}

test('Keel in Codex', { skip }, async t => {
  setUpHome()

  await t.test('setup only lists its changes without a terminal, makes them with --yes, and a second run finds nothing', () => {
    const before = readFileSync(config, 'utf8')
    const dry = keel('setup')
    assert.match(dry.stdout, /Nothing changed yet/)
    assert.equal(readFileSync(config, 'utf8'), before)
    const did = keel('setup', '--yes')
    assert.equal(did.status, 0, did.stdout + did.stderr)
    assert.match(did.stdout, /approve Keel's hooks/)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
    for (const id of ['keel@keel', 'keel-linear@keel']) assert.equal(pluginEnabled(readFileSync(config, 'utf8'), id), false, id)
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel-messaging@keel'), undefined, 'not installed for Claude Code: not installed here')
    assert.doesNotMatch(did.stdout, /keel-messaging/)
    assert.doesNotMatch(keel('doctor').stdout, /keel-messaging/)
    assert.ok(!existsSync(join(codexHome, 'rules/keel-messaging.rules')), 'no keel-messaging rules either')
    assert.doesNotMatch(readFileSync(join(codexHome, 'rules/keel.rules'), 'utf8'), /keel-messaging/, 'Keel\'s own rules never name it')
  })

  await t.test('keel-messaging goes into Codex once Claude Code has it installed, and stays off for the user', () => {
    // The marketplace folder (a clone) has the plugin either way; only Claude Code's install makes Codex want it.
    put(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: { 'keel-messaging@keel': [{ scope: 'user', installPath: join(market, 'plugins/keel-messaging'), version: '0.0.0' }] } }))
    assert.match(keel('doctor').stdout, /codex\twarn\t0\t.*install the plugin keel-messaging/)
    const r = keel('setup', '--yes')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(r.stdout, /done: install the plugin keel-messaging in Codex/)
    assert.match(r.stdout, /done: write .*keel-messaging\.rules/)
    assert.equal(readFileSync(join(codexHome, 'rules/keel-messaging.rules'), 'utf8'), readFileSync(join(market, 'plugins/keel-messaging/codex/keel-messaging.rules'), 'utf8'))
    assert.doesNotMatch(r.stdout, /install the plugin keel(-linear)? in Codex/)
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel-messaging@keel'), false)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
  })

  await t.test('a config Codex cannot read is named as the problem, and nothing is changed', () => {
    const was = readFileSync(config, 'utf8')
    writeFileSync(config, '[agents]\nmax_threads = 4\nnotify = ["a", "b"]\n')
    const r = keel('setup', '--yes')
    assert.equal(r.status, 1)
    assert.match(r.stderr, /can't read .*config\.toml.*agents/)
    assert.match(keel('doctor').stdout, /codex\terror\t0\t.*can't read/)
    writeFileSync(config, was)
  })

  await t.test("the other tool's hook keeps its place", () => {
    const stop = JSON.parse(readFileSync(hooksFile, 'utf8')).hooks.Stop
    assert.equal(stop[0].hooks[0].command, '/usr/bin/true')
    assert.equal(stop.length, 2)
  })

  await t.test('a worktree: not ready until the main checkout is trusted and the hooks are approved; git stays clean', async () => {
    assert.equal(keel('worktree', wt).status, 0)
    assert.equal(execFileSync('git', ['-C', wt, 'status', '--porcelain', '--', '.codex'], { encoding: 'utf8' }), '')
    assert.match(keel('ready', wt).stderr, /doesn't trust/)
    appendFileSync(config, `\n[projects."${main}"]\ntrust_level = "trusted"\n`)
    assert.match(keel('ready', wt).stderr, /not approved/)
    assert.match(keel('doctor').stdout, /codex:hooks\twarn\t0/)
    await approve()
    const r = keel('ready', wt)
    assert.equal(r.status, 0, r.stderr)
    assert.match(keel('doctor').stdout, /codex:hooks\twarn\t1/)
  })

  await t.test('Keel is on in the worktree only, without the Codex warnings of a bad manifest', async () => {
    const [inWt, inMain] = [await asked(wt), await asked(main)]
    for (const s of ['project-manager', 'create_plan', 'implement-plan', 'codebase-locator']) assert.ok(inWt.skills.includes(`keel:${s}`), s)
    assert.ok(!inMain.skills.some(s => s.startsWith('keel')))
    assert.ok(!inWt.hooks.some(h => h.pluginId), 'the plugins bring no hooks of their own')
  })

  await t.test('keel-messaging is on in a worktree only where it is switched on for Claude Code in the project', async () => {
    const settings = join(main, '.claude/settings.local.json'), file = join(wt, '.codex/config.toml')
    assert.ok(!(await asked(wt)).skills.includes('keel-messaging:messaging'), 'off by default')
    put(settings, JSON.stringify({ enabledPlugins: { 'keel-messaging@keel': true } }))
    assert.equal(keel('worktree', wt).status, 0)
    assert.match(readFileSync(file, 'utf8'), /\[plugins\."keel-messaging@keel"\]\nenabled = true/)
    assert.ok((await asked(wt)).skills.includes('keel-messaging:messaging'))
    assert.ok(!(await asked(main)).skills.includes('keel-messaging:messaging'), 'not in the main checkout')
    rmSync(settings)
    assert.equal(keel('worktree', wt).status, 0)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-messaging/)
  })

  await t.test('a session there gets the rules, the Codex page and CLAUDE.md, and its time is logged', async () => {
    const run = await codexExec(wt, 'hello')
    assert.equal(run.requests.length, 2, run.text)
    for (const part of ['# Keel in Codex', '# Keel Plugin Rules', 'In memory files, write paths', 'The project word is LARCH']) assert.ok(run.requests[0].includes(part), part)
    assert.ok(!run.requests[0].includes('Recommended route'), 'no keel-messaging lines where it is off')
    assert.ok(!/hook_outputs/.test(run.requests[0]), 'the rules were not cut')
    assert.ok(JSON.parse(run.requests[0]).tools.some(x => x.name === 'update_plan'), 'the plan list is on')
    assert.deepEqual(timeLog().map(e => e.event), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'])
    assert.equal(timeLog()[0].phase, '2')
  })

  await t.test('a running session has a live record (pid, start, cwd, busy during its turn) that is gone when it ends', async () => {
    const dir = join(home, '.keel/plugins/keel/data/codex-sessions')
    // Where ps isn't allowed (a sandbox), a stand-in that says every process is codex.
    const was = env.PATH
    if (!psWorks) {
      const fake = join(T, 'fake-ps'); mkdirSync(fake, { recursive: true })
      writeFileSync(join(fake, 'ps'), '#!/bin/bash\ncase "$*" in (*lstart*) echo "Thu Dec  8 04:58:06 2026" ;; (*) echo "1 /usr/local/bin/codex" ;; esac\n'); chmodSync(join(fake, 'ps'), 0o755)
      env.PATH = `${fake}:${was}`
    }
    try {
      // The tool call runs mid-turn: what it prints is the record while the turn is busy.
      const run = await codexExec(wt, 'hello', `cat ${dir}/*.live.json`, { flags: ['--sandbox', 'danger-full-access'] })
      const id = timeLog().at(-1).session
      const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? ''))
      const out = typeof item.output === 'string' ? item.output : JSON.stringify(item.output)
      const rec = JSON.parse(out.slice(out.indexOf('{'), out.lastIndexOf('}') + 1))
      assert.equal(rec.sessionId, id)
      assert.equal(rec.status, 'busy')
      assert.equal(rec.cwd, wt)
      assert.ok(Number.isInteger(rec.pid) && rec.pid > 0, 'the pid of the Codex process')
      assert.match(rec.procStart, /^\w{3} \w{3} \d+ \d\d:\d\d:\d\d \d{4}$/)
      assert.ok(rec.startedAt && rec.statusAt)
      assert.ok(!existsSync(join(dir, `${id}.live.json`)), 'SessionEnd removed it')
    } finally { env.PATH = was }
  })

  await t.test('the plan is refused in the session that did the research, opened by the agent or typed; a new session may open it', async () => {
    const state = join(wt, 'workflow/me/units/t-1/state.yaml'), was = readFileSync(state, 'utf8')
    writeFileSync(state, was.replace('IN_PROGRESS', 'NOT_STARTED'))
    const open = `cat ${join(codexHome, 'plugins/cache/keel/keel/1.0.0/skills/create_plan/SKILL.md')}`
    const refused = /This session ran Phase 2 \(research\)/
    const opened = await codexExec(wt, 'hello', open, { edit: { file: state, from: 'NOT_STARTED', to: 'IN_PROGRESS' } })
    assert.match(opened.requests.at(-1), refused)
    const inside = await codexExec(wt, 'hello', `cd ${join(codexHome, 'plugins/cache/keel/keel/1.0.0/skills/create_plan')} && cat SKILL.md`, { resume: true })
    assert.match(inside.requests.at(-1), refused)
    const named = await codexExec(wt, 'hello', 'grep -c create_plan ../project-manager/SKILL.md; cd /tmp && echo create_plan', { resume: true })
    assert.doesNotMatch(named.requests.at(-1).slice(-3000), refused, 'only naming it is fine')
    const typed = await codexExec(wt, '$keel:create_plan go', 'echo hi', { resume: true })
    assert.equal(typed.requests.length, 0, typed.text)
    const other = await codexExec(wt, 'hello', 'cat README.md', { resume: true })
    assert.ok(other.requests.length > 0, 'any other prompt goes on')
    const fresh = await codexExec(wt, '$keel:create_plan go', open)
    assert.ok(fresh.requests.length > 0, fresh.text)
    assert.doesNotMatch(fresh.requests.at(-1), refused)
    assert.match(fresh.requests.at(-1), /ask the user to type \/plan/)
    assert.doesNotMatch(other.requests.at(-1), /ask the user to type \/plan/, 'only where the plan starts')
    // time-log.sh notes a session's state.yaml at its start and forgets it at its end.
    const session = 'mode-check'
    put(join(home, '.keel/time/.sessions', session), `x\t${state}\n`)
    const hook = (mode, auto) => {
      writeFileSync(state, was.replace('IN_PROGRESS', 'NOT_STARTED').replace('phases:', `auto:\n  on: ${auto}\nphases:`))
      const log = join(T, 'log.jsonl')
      writeFileSync(log, ['plan', 'default', mode].map(m => JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', collaboration_mode_kind: m } })).join('\n'))
      const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command: open }, session_id: session, cwd: wt, permission_mode: 'default', transcript_path: log }
      return execFileSync('/bin/bash', [join(SCRIPTS, 'keel-hook'), 'event'], { env, input: JSON.stringify(input), encoding: 'utf8' })
    }
    assert.match(hook('default', false), /type \/plan/)
    assert.equal(hook('plan', false), '', 'plan mode is on already')
    assert.equal(hook('default', true), '', 'auto-mode has no plan mode')
    writeFileSync(state, was)
  })

  await t.test('the status line: Codex takes it from the command line, hides its tool from the model, and gets the figures', async () => {
    assert.doesNotMatch(readFileSync(config, 'utf8'), /statusline|status_line/)
    const flags = readFileSync(join(SCRIPTS, 'keel-codex'), 'utf8').match(/-c .*/g).map(l => l.replace(/ \\$/, '')).join(' ')
    const words0 = execFileSync('/bin/bash', ['-c', `SERVER="${join(SCRIPTS, 'keel')}"; printf '%s\\n' ${flags}`], { encoding: 'utf8' }).trim().split('\n')
    const server = await new Promise((done, fail) => {
      const p = spawn('codex', [...words0, 'app-server', '--stdio'], { env, cwd: wt, stdio: ['pipe', 'pipe', 'ignore'] })
      const timer = setTimeout(() => { p.kill(); fail(new Error('no answer')) }, 20_000)
      const got = {}
      let buf = ''
      const send = o => p.stdin.write(JSON.stringify(o) + '\n')
      p.stdout.on('data', d => {
        buf += d
        for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
          const m = JSON.parse(buf.slice(0, i))
          if (m.id === 1) { send({ method: 'initialized' }); send({ id: 2, method: 'config/read', params: { cwd: wt } }); send({ id: 3, method: 'mcpServerStatus/list', params: {} }) }
          if (m.id === 2) got.chosen = m.result.config.tui.status_line_provider
          if (m.id === 3) got.tools = m.result.data.find(s => s.name === 'keel_statusline')?.tools
          if (got.chosen && got.tools) { clearTimeout(timer); p.kill(); done(got) }
        }
      })
      send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'keel', version: '1' }, capabilities: { experimentalApi: true } } })
    })
    assert.deepEqual(server.chosen, { server: 'keel_statusline', tool: 'statusline' })
    assert.equal(server.tools.statusline._meta['openai/ui'].entrypoints[0].type, 'statusline')
    const run = await codexExec(wt, 'hello', undefined, { flags: words0 })
    assert.ok(!run.requests[0].includes('Draws the status line'), 'not offered to the model')
    const limit = (used_percent, window_minutes) => ({ used_percent, window_minutes, resets_at: Math.floor(Date.now() / 1000) + window_minutes * 30 })
    const state = { account: { rate_limits: [{ limit_id: 'codex', primary_limit: limit(12, 300), secondary_limit: limit(60, 10080) }] }, thread: { model: { display_name: 'gpt' }, workspace: { cwd: wt }, usage: { context: { context_window_size: 272000, used_tokens: 45000, used_percentage: 17 } } } }
    const ask = [['initialize', {}], ['tools/list', {}], ['resources/read', { uri: 'ui://keel/statusline', _meta: { 'com.openai/codex-statusline-state': state } }]].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n')
    const said = execFileSync(join(home, '.local/bin/keel'), ['codex-statusline'], { env, input: ask, encoding: 'utf8' }).trim().split('\n').map(l => JSON.parse(l).result)
    assert.equal(said[1].tools[0]._meta['openai/ui'].entrypoints[0].resourceUri, 'ui://keel/statusline')
    const words = []
    JSON.parse(said[2].contents[0].text, (key, v) => { if (typeof v === 'string' && /^\d+$/.test(key)) words.push(v); return v })
    for (const w of ['gpt', '45k/272k (17%)', '5h: 12%/50%', '7d: 60%/50%', 'T-1', 'Research phase', 'IN PROGRESS']) assert.ok(words.includes(w), `${w} in ${words}`)
    assert.deepEqual(JSON.parse(said[2].contents[0].text).children[0].children.map(c => c.children[0]), ['gpt', '|', '45k/272k (17%)', '|', 'wt'])
    const [first, second] = JSON.parse(said[2].contents[0].text).children.map(line => line.children.map(c => (c.type === 'spacer' ? '<->' : JSON.stringify(c))))
    assert.ok(!first.some(c => c.includes('5h:')))
    const gap = second.indexOf('<->')
    assert.ok(gap > 0 && second[gap + 1].includes('5h:') && second[gap + 2].includes('7d:') && second.length === gap + 3, 'the limits are last on the second line')
  })

  await t.test('a session gets the name Claude Code\'s would have; a newer one of the ticket takes it over; codex queue finds it', async () => {
    const names = () => { const m = new Map(); for (const l of readFileSync(join(codexHome, 'session_index.jsonl'), 'utf8').trim().split('\n')) { const e = JSON.parse(l); m.set(e.id, e.thread_name) } return m }
    const until = async (what, ok) => { for (let i = 0; i < 60; i++) { try { if (ok()) return } catch { /* not there yet */ } await new Promise(r => setTimeout(r, 250)) } assert.fail(what) }
    const start = async () => { await codexExec(wt, 'hello'); const id = timeLog().at(-1).session; await until(`the name of ${id}`, () => names().get(id) === 'T-1'); return id }
    const a = await start(), b = await start()
    assert.notEqual(a, b)
    await until('the older one gives the name up', () => names().get(a) === `T-1 · ${a.slice(-4)}`)
    assert.equal(readFileSync(join(home, '.keel/plugins/keel/data/codex-sessions', `${b}.name`), 'utf8').trim(), 'T-1')
    const shown = id => {
      const ask = [['initialize', {}], ['resources/read', { uri: 'ui://keel/statusline', _meta: { 'com.openai/codex-statusline-state': { thread: { id, workspace: { cwd: wt } } } } }]].map(([method, params], i) => JSON.stringify({ jsonrpc: '2.0', id: i, method, params })).join('\n')
      const said = JSON.parse(execFileSync(join(home, '.local/bin/keel'), ['codex-statusline'], { env, input: ask, encoding: 'utf8' }).trim().split('\n')[1]).result.contents[0].text
      return JSON.parse(said).children[0].children[0].children[0]
    }
    assert.equal(shown(b), '@T-1')
    assert.equal(shown('no-such-id'), '@no-such-id', 'no name yet: the id')
    const queued = spawnSync('codex', ['queue', '--thread', 'T-1', '--message', 'hi there'], { env, cwd: main, encoding: 'utf8' })
    assert.match(queued.stdout + queued.stderr, new RegExp(`Queued message .* for thread ${b}`))
    // The person's own name (what /rename stores) shows, and a resume leaves it.
    appendFileSync(join(codexHome, 'session_index.jsonl'), JSON.stringify({ id: b, thread_name: 'Mine', updated_at: new Date().toISOString() }) + '\n')
    assert.equal(shown(b), '@Mine')
    const hook = (event, id) => execFileSync('/bin/bash', [join(SCRIPTS, 'keel-hook'), 'event'], { env, input: JSON.stringify({ hook_event_name: event, session_id: id, cwd: wt }), stdio: ['pipe', 'ignore', 'ignore'] })
    hook('SessionStart', b); hook('UserPromptSubmit', b)
    await new Promise(r => setTimeout(r, 2000))
    assert.equal(names().get(b), 'Mine')
    hook('SessionStart', a); hook('UserPromptSubmit', a)
    await until('a resumed earlier session gets the name back', () => names().get(a) === 'T-1')
  })

  await t.test('in the main checkout, where Keel is off, its hooks do nothing', async () => {
    const before = timeLog().length
    const run = await codexExec(main, 'hello')
    assert.ok(!run.requests[0].includes('# Keel Plugin Rules'))
    assert.equal(timeLog().length, before)
  })

  await t.test('an older keel without `hook`, or none, never blocks a prompt', async () => {
    const shim = join(home, '.local/bin/keel'), was = readFileSync(shim, 'utf8')
    writeFileSync(shim, '#!/bin/bash\necho "keel: unknown command: hook" >&2\nexit 2\n'); chmodSync(shim, 0o755)
    assert.equal((await codexExec(wt, 'hello')).requests.length, 2)
    rmSync(shim)
    assert.equal((await codexExec(wt, 'hello')).requests.length, 2)
    writeFileSync(shim, was); chmodSync(shim, 0o755)
  })

  await t.test('keel session start --app codex: the ticket becomes Codex\'s, the first message names the skill, Codex runs by itself', () => {
    // The real codex for every question Keel asks it; only the session itself is printed, not run.
    const real = execFileSync('/bin/bash', ['-c', 'command -v codex'], { env, encoding: 'utf8' }).trim()
    put(join(home, 'bin/codex'), `#!/bin/bash\n[ "$1" = --no-daemon ] && { shift 5; printf 'CODEX|%s' "$@"; exit 0; }\nexec "${real}" "$@"\n`)
    chmodSync(join(home, 'bin/codex'), 0o755)
    const e = { ...env, PATH: `${home}/bin:${env.PATH}` }
    const start = (...a) => spawnSync(join(home, '.local/bin/keel'), ['session', 'start', ...a], { env: e, cwd: wt, encoding: 'utf8' })
    rmSync(join(wt, '.codex'), { recursive: true })
    const first = start('--app', 'codex', "/keel:project-manager Let's work on ./w/ project")
    assert.equal(first.stdout, "CODEX|$keel:project-manager Let's work on ./w/ project", first.stderr)
    assert.match(readFileSync(join(wt, 'workflow/me/units/t-1/state.yaml'), 'utf8'), /^app: codex$/m)
    assert.equal(start('next phase').stdout, 'CODEX|next phase', 'the ticket decides from now on')
    assert.equal(start('--', 'resume', 'abc').stdout, 'CODEX|resumeCODEX|abc', 'what is after -- is Codex\'s own')
    assert.equal(start('go on', '--', 'resume', 'abc').stdout, 'CODEX|resumeCODEX|abcCODEX|go on')
    put(join(wt, '.codex/config.toml'), 'model = "mine"\n')
    assert.match(start('x').stderr, /not Keel's, so it was left alone/)
    rmSync(join(wt, '.codex'), { recursive: true })
    assert.equal(keel('worktree', wt).status, 0)
  })

  await t.test('updating the Codex copy leaves it off', () => {
    writeFileSync(config, readFileSync(config, 'utf8').replace('[plugins."keel@keel"]\nenabled = false', '[plugins."keel@keel"]\nenabled = true'))
    assert.equal(keel('update').status, 0)
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel@keel'), false)
  })

  await t.test("Keel's plugin list moves to another place when Claude Code's does, and the plugins stay off", () => {
    const other = join(T, 'market2')
    execFileSync('cp', ['-R', market, other])
    put(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'directory', path: other }, installLocation: other } }))
    assert.match(keel('doctor').stdout, /codex\twarn\t0\t.*instead of/)
    const r = keel('setup', '--yes')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
    for (const id of ['keel@keel', 'keel-linear@keel', 'keel-messaging@keel']) assert.equal(pluginEnabled(readFileSync(config, 'utf8'), id), false, id)
    assert.equal(keel('ready', wt).status, 0)
  })

  await t.test('a skill changed in the folder Codex reads from, at the same version, is copied again', async () => {
    const skill = 'plugins/keel/skills/project-manager/SKILL.md', cache = join(codexHome, 'plugins/cache/keel/keel')
    appendFileSync(join(T, 'market2', skill), '\nPELICAN\n')
    assert.match(keel('setup', '--yes').stdout, /done: copy keel's skills into Codex again/)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
    const copies = readdirSync(cache).map(v => readFileSync(join(cache, v, skill.replace('plugins/keel/', '')), 'utf8'))
    assert.ok(copies.some(c => c.includes('PELICAN')))
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel@keel'), false)
  })

  await t.test('the rules: reading is allowed, changes ask', () => {
    const files = ['keel.rules', 'keel-messaging.rules'].flatMap(f => ['--rules', join(codexHome, 'rules', f)])
    const decision = line => JSON.parse(execFileSync('codex', ['execpolicy', 'check', ...files, ...line.split(' ')], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).decision ?? null
    for (const c of ['linear issue get ABC-1', 'linear issue list', 'keel time', 'keel project profile --json', 'slack message thread C1 1.2', 'keel-board peers --md', 'keel session restart', 'keel-messaging peers --md']) assert.equal(decision(c), 'allow', c)
    for (const c of ['linear issue update ABC-1 --state Done', 'linear comment create ABC-1 hi', 'slack message send C1 hi', 'codex queue --thread A:X-1 --message hi', 'keel-messaging send KAR-1 hi', 'keel worktree remove x', 'keel-board device-run self ping']) assert.equal(decision(c), 'prompt', c)
    for (const c of ['keel project profile --set /x', 'keel project profile set a b', 'keel project add']) assert.equal(decision(c), null, c)
  })

  await t.test('keel-messaging\'s rules go once Claude Code no longer has it installed', () => {
    const installed = join(home, '.claude/plugins/installed_plugins.json'), was = readFileSync(installed, 'utf8')
    try {
      put(installed, JSON.stringify({ version: 2, plugins: {} }))
      assert.match(keel('doctor').stdout, /codex\twarn\t0\t.*remove .*keel-messaging\.rules/)
      assert.match(keel('setup', '--yes').stdout, /done: remove .*keel-messaging\.rules/)
      assert.ok(!existsSync(join(codexHome, 'rules/keel-messaging.rules')))
      // A file of that name Keel didn't write is the person's: never removed.
      put(join(codexHome, 'rules/keel-messaging.rules'), '# my own rules\n')
      assert.doesNotMatch(keel('setup', '--yes').stdout, /keel-messaging\.rules/)
      assert.doesNotMatch(keel('update').stdout, /keel-messaging\.rules/)
      assert.equal(readFileSync(join(codexHome, 'rules/keel-messaging.rules'), 'utf8'), '# my own rules\n')
    } finally { put(installed, was) }
    // keel setup update brings it in line too, with no question.
    assert.match(keel('update').stdout, /Codex: write .*keel-messaging\.rules/)
    assert.equal(readFileSync(join(codexHome, 'rules/keel-messaging.rules'), 'utf8'), readFileSync(join(market, 'plugins/keel-messaging/codex/keel-messaging.rules'), 'utf8'))
    put(installed, JSON.stringify({ version: 2, plugins: {} }))
    try {
      assert.match(keel('update').stdout, /Codex: remove .*keel-messaging\.rules/)
      assert.ok(!existsSync(join(codexHome, 'rules/keel-messaging.rules')))
    } finally { put(installed, was) }
    assert.match(keel('setup', '--yes').stdout, /done: write .*keel-messaging\.rules/)
  })

  await t.test('a keel-messaging that is installed but can\'t be found right now leaves its rules alone', () => {
    const folder = join(market, 'plugins/keel-messaging'), away = join(T, 'keel-messaging-away')
    renameSync(folder, away)
    try {
      for (const args of [['update'], ['setup', '--yes']]) assert.doesNotMatch(keel(...args).stdout, /keel-messaging\.rules/, args.join(' '))
      assert.ok(existsSync(join(codexHome, 'rules/keel-messaging.rules')))
    } finally { renameSync(away, folder) }
  })
})

test('keel hook maps what only Codex sends, and never fails', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-hook-')))
  try {
    const fake = join(dir, 'scripts')
    mkdirSync(join(fake, 'lib'), { recursive: true })
    for (const f of ['keel-hook', 'lib/codex.sh', 'lib/keel-home.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
    writeFileSync(join(fake, 'time-log.sh'), `#!/bin/bash\ncat >>"${dir}/got"\n`)
    for (const f of ['keel-hook', 'time-log.sh']) chmodSync(join(fake, f), 0o755)
    put(join(dir, 'on/.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n'); mkdirSync(join(dir, 'on/.git'))
    put(join(dir, 'off/.codex/config.toml'), '[plugins."other@keel"]\nenabled = true\n[plugins."keel@keel"]\nenabled = false\n'); mkdirSync(join(dir, 'off/.git'))
    mkdirSync(join(dir, 'on/src'))
    const hook = (event, cwd, name = 'event') => spawnSync(join(fake, 'keel-hook'), [name], { input: JSON.stringify({ hook_event_name: event, session_id: 's', cwd: join(dir, cwd) }), encoding: 'utf8' }).status
    for (const e of ['PermissionRequest', 'Interrupt', 'Stop']) assert.equal(hook(e, 'on/src'), 0)
    assert.equal(hook('Stop', 'off'), 0)
    assert.equal(hook('Stop', 'gone'), 0)
    assert.equal(hook('Stop', 'on', 'nonsense'), 0)
    const got = readFileSync(join(dir, 'got'), 'utf8').trim().split('\n').map(l => JSON.parse(l))
    assert.deepEqual(got.map(g => [g.hook_event_name, g.notification_type]), [['Notification', 'permission_prompt'], ['Stop', undefined], ['Stop', undefined]])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('keel hook adds keel-messaging\'s lines at Codex SessionStart only where the worktree switches it on', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-msg-')))
  try {
    const fake = join(dir, 'scripts')
    mkdirSync(join(fake, 'lib'), { recursive: true })
    for (const f of ['keel-hook', 'lib/codex.sh', 'lib/keel-home.sh', 'lib/keel-root.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
    writeFileSync(join(fake, 'time-log.sh'), '#!/bin/bash\ncat >/dev/null\n')
    writeFileSync(join(fake, 'ensure-setup.sh'), '#!/bin/bash\ncat >/dev/null\n')
    for (const f of ['keel-hook', 'time-log.sh', 'ensure-setup.sh']) chmodSync(join(fake, f), 0o755)
    put(join(dir, 'rules/codex.md'), 'CODEX PAGE\n')
    const KEEL_ON = '[plugins."keel@keel"]\nenabled = true\n'
    const cases = {
      on: KEEL_ON + '[plugins."keel-messaging@keel"]\nenabled = true # on\n',
      other: KEEL_ON + '[plugins."keel-messaging@elsewhere"]\nenabled = true\n',
      off: KEEL_ON + '[plugins."keel-messaging@keel"]\nenabled = false\n',
      absent: KEEL_ON + '[plugins."keel-linear@keel"]\nenabled = true\n',
      // enabled = true of another table must not count
      mixed: KEEL_ON + '[plugins."keel-messaging@keel"]\nenabled = false\n[plugins."keel-linear@keel"]\nenabled = true\n',
    }
    for (const [name, toml] of Object.entries(cases)) { put(join(dir, name, '.codex/config.toml'), toml); mkdirSync(join(dir, name, '.git')); mkdirSync(join(dir, name, 'src')) }
    const MESSAGING = join(REPO, 'plugins/keel-messaging')
    const rule = readFileSync(join(MESSAGING, 'rules/messaging.md'), 'utf8').trim()
    const context = (event, cwd, extra = {}, root = MESSAGING) => {
      const r = spawnSync(join(fake, 'keel-hook'), ['event'], { input: JSON.stringify({ hook_event_name: event, session_id: 's', cwd: join(dir, cwd), ...extra }), encoding: 'utf8', env: { ...env, HOME: join(dir, 'home'), CODEX_HOME: join(dir, 'home/.codex'), KEEL_ROOT_KEEL_MESSAGING: root } })
      assert.equal(r.status, 0)
      return r.stdout.trim() ? JSON.parse(r.stdout).hookSpecificOutput.additionalContext : ''
    }
    for (const cwd of ['on', 'on/src', 'other']) {
      const c = context('SessionStart', cwd)
      assert.ok(c.startsWith('CODEX PAGE'), cwd)
      assert.ok(c.includes('`keel-messaging peers --md`') && c.includes('Recommended route') && c.includes('"SendMessage to the peer"'), cwd)
      assert.ok(c.endsWith(`\n\n${rule}`), "its rules/messaging.md, as it is")
    }
    assert.equal(context('SessionStart', 'on', {}, join(dir, 'nowhere')).trim(), 'CODEX PAGE', 'no copy of keel-messaging found: no lines, no failure')
    for (const cwd of ['off', 'absent', 'mixed']) assert.equal(context('SessionStart', cwd).trim(), 'CODEX PAGE', cwd)
    assert.equal(context('UserPromptSubmit', 'on'), '', 'only at SessionStart')
    // Claude Code's keel-messaging says the same file.
    const claude = JSON.parse(execFileSync('/bin/bash', [join(MESSAGING, 'hooks/session-start.sh')], { input: '', encoding: 'utf8' })).hookSpecificOutput.additionalContext
    assert.equal(claude, rule)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('keel hook keeps one live record per Codex session: busy and idle around a turn, name when known, gone at the end', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-live-')))
  try {
    const fake = join(dir, 'scripts'), home = join(dir, 'home'), bin = join(dir, 'bin'), wt = join(dir, 'wt')
    mkdirSync(join(fake, 'lib'), { recursive: true }); mkdirSync(bin, { recursive: true })
    for (const f of ['keel-hook', 'lib/codex.sh', 'lib/keel-home.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
    writeFileSync(join(fake, 'time-log.sh'), '#!/bin/bash\ncat >/dev/null\n')
    for (const f of ['keel-hook', 'time-log.sh']) chmodSync(join(fake, f), 0o755)
    put(join(wt, '.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n'); mkdirSync(join(wt, '.git'))
    // A fake ps over a made-up process table: this test process (the hook's parent) → a shell → codex.
    const table = join(dir, 'table'), calls = join(dir, 'ps-calls')
    const chain = codexLine => writeFileSync(table, `${process.pid} 500 /bin/zsh Thu Dec 18 04:00:00 2026\n500 ${codexLine ? '400' : '1'} -zsh Thu Dec 18 03:59:00 2026\n${codexLine ? `400 1 ${codexLine} Thu Dec  8 04:58:06 2026\n` : ''}`)
    writeFileSync(join(bin, 'ps'), `#!/bin/bash
echo x >>"${calls}"
pid="\${@: -1}"
row="$(awk -v p="$pid" '$1 == p' "${table}")" || exit 1
[ -n "$row" ] || exit 1
case "$*" in
  (*lstart*) echo "$row" | cut -d' ' -f4- ;;
  (*) echo "$row" | awk '{print $2, $3}' ;;
esac
`)
    chmodSync(join(bin, 'ps'), 0o755)
    const henv = { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), PATH: `${bin}:${process.env.PATH}` }
    for (const k of ['KEEL_TIME_DIR', 'KEEL_CONFIG_DIR']) delete henv[k]
    const hook = (event, id = 'live1', extra = {}) => spawnSync(join(fake, 'keel-hook'), ['event'], { env: henv, input: JSON.stringify({ hook_event_name: event, session_id: id, cwd: wt, ...extra }), encoding: 'utf8' }).status
    const file = id => join(home, '.keel/plugins/keel/data/codex-sessions', `${id}.live.json`)
    const rec = (id = 'live1') => JSON.parse(readFileSync(file(id), 'utf8'))
    const psCalls = () => existsSync(calls) ? readFileSync(calls, 'utf8').split('\n').filter(Boolean).length : 0

    chain('/Users/x/.local/bin/codex')
    assert.equal(hook('SessionStart'), 0)
    let r = rec()
    assert.deepEqual([r.sessionId, r.pid, r.procStart, r.cwd, r.status, r.name], ['live1', 400, 'Thu Dec 8 04:58:06 2026', wt, 'idle', null])
    assert.match(r.startedAt, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/)
    assert.equal(r.statusAt, r.startedAt)
    const calls0 = psCalls()
    assert.ok(calls0 > 0)
    assert.equal(hook('UserPromptSubmit'), 0)
    assert.equal(rec().status, 'busy')
    // The tool calls around a turn cost no ps and write nothing.
    const stamp = readFileSync(file('live1'), 'utf8')
    for (const e of ['PreToolUse', 'PostToolUse']) assert.equal(hook(e, 'live1', { tool_name: 'Bash', tool_input: { command: 'ls' } }), 0)
    assert.equal(readFileSync(file('live1'), 'utf8'), stamp)
    assert.equal(psCalls(), calls0, 'no ps while the status holds')
    // A subagent's Stop is not the session's.
    hook('Stop', 'live1', { agent_id: 'sub1' })
    assert.equal(rec().status, 'busy')
    // The name Codex shows, once there.
    put(join(home, '.codex/session_index.jsonl'), JSON.stringify({ id: 'live1', thread_name: 'A:T-1', updated_at: 'x' }) + '\n')
    assert.equal(hook('Stop'), 0)
    r = rec()
    assert.deepEqual([r.status, r.name], ['idle', 'A:T-1'])
    assert.equal(r.pid, 400)
    assert.equal(hook('Interrupt'), 0)
    assert.equal(rec().status, 'idle')
    assert.equal(hook('SessionEnd'), 0)
    assert.ok(!existsSync(file('live1')))
    assert.deepEqual(readdirSync(join(home, '.keel/plugins/keel/data/codex-sessions')).filter(f => f.endsWith('.tmp')), [])

    // A record can come from a later event (the file was cleaned up); a session with no Codex above it gets none.
    assert.equal(hook('UserPromptSubmit', 'live2'), 0)
    assert.equal(rec('live2').status, 'busy')
    chain(null)
    assert.equal(hook('SessionStart', 'live3'), 0)
    assert.ok(!existsSync(file('live3')))
    // A resumed session in a new process: the old record is replaced, or dropped when Codex isn't found.
    chain('/opt/codex')
    assert.equal(hook('SessionStart', 'live2'), 0)
    assert.equal(rec('live2').status, 'idle')
    chain(null)
    assert.equal(hook('SessionStart', 'live2'), 0)
    assert.ok(!existsSync(file('live2')))
    // Not Keel's checkout: nothing written.
    rmSync(join(wt, '.codex'), { recursive: true })
    chain('/opt/codex')
    assert.equal(hook('SessionStart', 'live4'), 0)
    assert.ok(!existsSync(file('live4')))
  } finally { rmSync(dir, { recursive: true, force: true }) }
})
