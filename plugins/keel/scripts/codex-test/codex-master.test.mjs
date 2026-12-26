// A project's master in the real Codex, without an account (docs/app-neutral-setup-plan.md, step 9b):
// keel master start --app codex in a throwaway HOME, fake-model.mjs for the model. The one stand-in is
// a `codex` in front of the real one that turns the launcher's full-screen start into `codex exec`,
// with the same flags: a test has no terminal. Part of npm run test:codex.
import assert from 'node:assert/strict'
import { execFileSync, spawn, spawnSync } from 'node:child_process'
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { after, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { ask, pluginEnabled } from '../codex-setup.mjs'

// Node's test runner sets this in a terminal, and what the tests read (Codex's output too) would come coloured.
delete process.env.FORCE_COLOR

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = dirname(HERE), KEEL = dirname(SCRIPTS), REPO = dirname(dirname(KEEL))
const real = spawnSync('/bin/sh', ['-c', 'command -v codex'], { encoding: 'utf8' }).stdout.trim()
const skip = real ? false : 'codex is not installed'

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-master-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), codexHome = join(home, '.codex'), main = join(T, 'repo'), market = join(T, 'market'), bin = join(T, 'bin')
const config = join(codexHome, 'config.toml'), masterDir = join(home, '.keel/plugins/keel-master/data/trial-abc')
const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, KEEL_ROOT_KEEL: KEEL, KEEL_ROOT_KEEL_MASTER: join(REPO, 'plugins/keel-master'), KEEL_ROOT_KEEL_BOARD: join(REPO, 'plugins/keel/board'), KEEL_APPS: 'codex', PATH: `${bin}:${home}/.local/bin:${process.env.PATH}` }
for (const k of Object.keys(env)) if (/^(CLAUDE|CODEX_THREAD|KEEL_(MASTER|CONFIG|TIME|TRY|RULES|PROJECT|BOARD_DATA))/.test(k)) delete env[k]
const put = (p, text, mode) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); if (mode) chmodSync(p, mode) }
const session = () => JSON.parse(readFileSync(join(masterDir, 'session.json'), 'utf8'))

async function start(model = {}) {
  const out = mkdtempSync(join(T, 'run-'))
  const m = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...env, FAKE_CMD: `cat ${masterDir}/session.json`, ...model }, stdio: ['ignore', 'pipe', 'inherit'] })
  const port = await new Promise(r => m.stdout.once('data', d => r(String(d).trim())))
  writeFileSync(config, readFileSync(config, 'utf8').replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`))
  const r = spawnSync(join(SCRIPTS, 'claude-keel-master'), ['--project', 'trial-abc', '--app', 'codex', '--here'], { env, cwd: main, encoding: 'utf8', timeout: 40_000 })
  m.kill()
  const requests = readdirSync(out).filter(f => f.startsWith('req-')).sort().map(f => JSON.parse(readFileSync(join(out, f), 'utf8')))
  return { ...r, requests, args: existsSync(join(T, 'args')) ? readFileSync(join(T, 'args'), 'utf8').split('\0') : [] }
}
const texts = req => req.input.flatMap(i => (Array.isArray(i.content) ? i.content : []).map(c => c.text ?? ''))

test('a master in Codex', { skip }, async t => {
  put(join(bin, 'codex'), `#!/bin/bash
[ "$1" = --no-daemon ] || exec "${real}" "$@"
printf '%s\\0' "$@" >"${T}/args"
n=$#; exec "${real}" --sandbox danger-full-access "\${@:2:n-2}" exec --skip-git-repo-check "\${@:n}" </dev/null
`, 0o755)
  // ps is not allowed in every sandbox: every process is codex, started at one time.
  put(join(bin, 'ps'), '#!/bin/bash\ncase "$*" in (*lstart*) echo "Thu Dec  8 04:58:06 2026" ;; (*) echo "1 /usr/local/bin/codex" ;; esac\n', 0o755)
  mkdirSync(join(market, 'plugins'), { recursive: true })
  execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', 'stash', `${REPO}/.agents`, `${REPO}/.claude-plugin`, market])
  for (const { name } of JSON.parse(readFileSync(join(REPO, '.agents/plugins/marketplace.json'), 'utf8')).plugins) execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', 'stash', join(REPO, 'plugins', name), join(market, 'plugins')])
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, projects: { 'trial-abc': { id: 'trial-abc', name: 'trial', roots: [main], remotes: [] } } }))
  put(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'directory', path: market }, installLocation: market } }))
  execFileSync('/bin/bash', ['-c', `. "${SCRIPTS}/lib/keel-root.sh" && ksr_write_shim keel keel`], { env })
  mkdirSync(main, { recursive: true })
  for (const a of [['init', '-q'], ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'x']]) execFileSync('git', a, { cwd: main, env })
  put(config, `model = "fake"\nmodel_context_window = 100000\nmodel_provider = "fake"\n\n[model_providers.fake]\nname = "fake"\nbase_url = "http://127.0.0.1:0/v1"\nwire_api = "responses"\n\n[projects."${main}"]\ntrust_level = "trusted"\n`)
  const setup = (...a) => spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), ...a], { env, cwd: main, encoding: 'utf8' })
  assert.equal(setup('setup', '--yes').status, 0)
  assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel-master@keel'), undefined, 'nobody asked for a Codex master yet')

  await t.test("hooks not approved: it does not start, and the master's record stays as it was", async () => {
    put(join(masterDir, 'session.json'), '{"v":1,"sessionId":"old","pid":null,"cwd":"x","startedAt":"2026-01-01T00:00:00.000Z","handoff":"/h.md"}')
    for (const how of ['--here', '--check']) {
    const r = spawnSync(join(SCRIPTS, 'claude-keel-master'), ['--project', 'trial-abc', '--app', 'codex', how], { env, cwd: main, encoding: 'utf8', timeout: 40_000 })
    assert.notEqual(r.status, 0)
    assert.match(r.stderr, /not approved/)
    }
    assert.equal(session().sessionId, 'old')
  })

  const was = { ...process.env }
  Object.assign(process.env, env)
  const { hooks } = await ask(main)
  process.env = was
  appendFileSync(config, hooks.filter(h => h.trustStatus !== 'trusted').map(h => `\n[hooks.state.${JSON.stringify(h.key)}]\ntrusted_hash = "${h.currentHash}"\n`).join(''))

  await t.test('it starts with its skill, its instructions, one more writable folder, and becomes the recorded master', async () => {
    const r = await start()
    assert.equal(r.status, 0, r.stderr)
    assert.equal(r.args[r.args.indexOf('--add-dir') + 1], join(masterDir, 'handoffs'))
    const said = texts(r.requests[0])
    assert.ok(said.some(x => x.startsWith('<skill>') && x.includes('keel-master:start')), 'the first message opens the start skill')
    const all = said.join('\n')
    assert.match(all, /# You are trial-master/)
    assert.match(all, /# This master runs in Codex/)
    assert.ok(all.includes(`${masterDir}/handoffs`) && !all.includes('{{'), 'every placeholder is filled')
    // What the record said while the turn ran (the tool call prints it).
    const out = r.requests.at(-1).input.find(i => /call_output/.test(i.type ?? '')).output
    const text = typeof out === 'string' ? out : JSON.stringify(out)
    const mid = JSON.parse(text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1))
    assert.equal(mid.app, 'codex')
    assert.notEqual(mid.sessionId, mid.launch, "the thread's own id, not the launch id")
    assert.ok(mid.pid > 0)
    assert.equal(mid.handoff, '/h.md', 'the handoff carries over')
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel-master@keel'), false, 'off for the user')
  })

  await t.test("the project's own master-only plugin: its skills are told, only when a plugin of the project declares it", async () => {
    const mk = join(T, 'own'), list = join(home, '.keel/config/projects.json'), was = readFileSync(list, 'utf8')
    const known = join(home, '.claude/plugins/known_marketplaces.json'), knownWas = readFileSync(known, 'utf8')
    put(join(mk, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'own', plugins: ['own-base', 'own-master', 'own-sly'].map(name => ({ name, source: `./plugins/${name}` })) }))
    for (const n of ['own-base', 'own-master', 'own-sly']) put(join(mk, 'plugins', n, '.claude-plugin/plugin.json'), JSON.stringify({ name: n, version: '1.0.0', dependencies: ['keel@keel'] }))
    put(join(mk, 'plugins/own-base/keel-plugin.json'), JSON.stringify({ masterPlugins: ['own-master'] }))
    const skill = n => join(mk, 'plugins', n, 'skills/look/SKILL.md')
    for (const n of ['own-master', 'own-sly']) put(skill(n), `---\nname: look\ndescription: >-\n  Look at a pull\n  request.\nargument-hint: <link>\n---\n\nSay ${n}.\n`)
    put(known, JSON.stringify({ ...JSON.parse(knownWas), own: { source: { source: 'directory', path: mk }, installLocation: mk } }))
    put(list, JSON.stringify({ v: 1, projects: { 'trial-abc': { ...JSON.parse(was).projects['trial-abc'], keelProfile: { v: 1, master: { plugins: ['own-master', 'own-sly'] } }, keelPluginsApplied: ['own-base@own'] } } }))
    const r = await start({ FAKE_CMD: `cat ${skill('own-master')}` })
    assert.equal(r.status, 0, r.stderr)
    const said = texts(r.requests[0]).join('\n')
    assert.ok(said.includes(`- own-master:look: Look at a pull request. (file: ${skill('own-master')})`), r.stderr)
    assert.ok(!said.includes('own-sly:look'), 'a plugin nothing in the project declares is never loaded')
    assert.match(JSON.stringify(r.requests.at(-1).input), /Say own-master/)
    put(list, was); put(known, knownWas)
  })

  await t.test('past 70 % it is told once to hand off and restart', async () => {
    const r = await start({ FAKE_TOKENS: '75000' })
    assert.equal(r.status, 0, r.stderr)
    assert.equal(texts(r.requests.at(-1)).filter(x => /\$keel-master:restart now/.test(x)).length, 1)
  })

  await t.test('its own restart: the command leaves the ask in the handoffs folder, and is refused outside a master', async () => {
    put(join(masterDir, 'handoffs/h.md'), 'open: nothing')
    const r = await start({ FAKE_CMD: `keel master restart --handoff ${masterDir}/handoffs/h.md` })
    const out = JSON.stringify(r.requests.at(-1).input.find(i => /call_output/.test(i.type ?? '')).output)
    assert.match(out, /Asked keel-board's daemon to restart this master/)
    const { what, handoff } = JSON.parse(readFileSync(join(masterDir, 'handoffs/.ask.json'), 'utf8'))
    assert.deepEqual([what, handoff], ['restart', 'h.md'])
    assert.equal(JSON.parse(readFileSync(join(masterDir, 'handoffs/.ask.json'), 'utf8')).launch, session().launch)
    const other = spawnSync(join(SCRIPTS, 'claude-keel-restart'), ['--master', '--handoff', `${masterDir}/handoffs/h.md`], { env: { ...env, CODEX_THREAD_ID: 'x' }, cwd: main, encoding: 'utf8' })
    assert.equal(other.status, 2)
    assert.match(other.stderr, /not a project's master/)
  })

  await t.test('its restart asked to run outside the sandbox: turned down with what to do, no question', async () => {
    const wrapper = join(bin, 'codex'), was = readFileSync(wrapper, 'utf8')
    put(wrapper, was.replace('--sandbox danger-full-access', `--sandbox workspace-write -c 'approval_policy="on-request"'`), 0o755)
    const ask = FAKE_CMD => start({ FAKE_CMD, FAKE_ARGS: JSON.stringify({ sandbox_permissions: 'require_escalated', justification: 'open a window' }) })
    const out = r => JSON.stringify(r.requests.at(-1).input.find(i => /call_output/.test(i.type ?? '')).output)
    assert.match(out(await ask(`keel master restart --handoff ${masterDir}/handoffs/h.md`)), /run the same command again without asking for permissions/)
    assert.doesNotMatch(out(await ask('keel worktree remove x')), /run the same command again/)
    put(wrapper, was, 0o755)
  })

  await t.test('a turn that fails leaves the live record with the log that says it is over', async () => {
    const r = await start({ FAKE_FAIL: '2', FAKE_CMD: `cat ${home}/.keel/plugins/keel/data/codex-sessions/*.live.json` })
    const said = JSON.stringify(r.requests.at(-1).input.find(i => /call_output/.test(i.type ?? '')).output).replaceAll('\\', '')
    const log = said.match(/"log":"([^"]+\.jsonl)"/)[1]
    assert.match(said, /"status":"busy"/)
    assert.match(readFileSync(log, 'utf8').trim().split('\n').at(-1), /"type":"event_msg","payload":\{"type":"task_complete"/)
  })

  await t.test('the live record: a compaction changes nothing, a new turn after a failed one moves its time', () => {
    const live = join(home, '.keel/plugins/keel/data/codex-sessions/th9.live.json')
    const rec = () => JSON.parse(readFileSync(live, 'utf8'))
    const event = (name, more = {}) => spawnSync(join(SCRIPTS, 'keel-hook'), ['event'], { env, cwd: main, encoding: 'utf8', input: JSON.stringify({ hook_event_name: name, session_id: 'th9', cwd: main, transcript_path: join(T, 'none.jsonl'), ...more }) })
    event('SessionStart', { source: 'startup' })
    assert.equal(rec().status, 'idle')
    event('UserPromptSubmit', { prompt: 'x' })
    assert.equal(rec().status, 'busy')
    put(live, JSON.stringify({ ...rec(), statusAt: '2026-01-01T00:00:00Z' }))
    event('SessionStart', { source: 'compact' })
    assert.deepEqual([rec().status, rec().statusAt], ['busy', '2026-01-01T00:00:00Z'])
    event('UserPromptSubmit', { prompt: 'x' })
    assert.notEqual(rec().statusAt, '2026-01-01T00:00:00Z')
    event('Stop')
    assert.equal(rec().status, 'idle')
  })

  await t.test('a window another master has replaced is told to do nothing', () => {
    const say = launch => spawnSync(process.execPath, [join(SCRIPTS, 'codex-master.mjs'), 'context', main], { env: { ...env, KEEL_MASTER_DIR: masterDir, KEEL_MASTER_LAUNCH: launch }, encoding: 'utf8' }).stdout
    assert.match(say('older'), /not the master any more/)
    assert.doesNotMatch(say(session().launch), /not the master any more/)
  })

  await t.test('without --app it takes the setting the daemon keeps in its settings file', () => {
    const dry = () => spawnSync(join(SCRIPTS, 'claude-keel-master'), ['--project', 'trial-abc', '--dry-run'], { env: { ...env, KEEL_APPS: 'claude,codex' }, cwd: main, encoding: 'utf8' })
    put(join(home, '.keel/plugins/keel-board/config/board-settings.json'), JSON.stringify({ masters: { 'trial-abc': { deviceId: 'd', app: 'codex' } } }))
    assert.match(dry().stdout, /app: +Codex/)
    put(join(home, '.keel/plugins/keel-board/config/board-settings.json'), JSON.stringify({ masters: { 'trial-abc': { deviceId: 'd', app: 'other' } } }))
    assert.doesNotMatch(dry().stdout, /app: +Codex/)
  })

  await t.test('keel-master stays in Codex while a master here runs there, and goes after', () => {
    assert.doesNotMatch(setup('setup', '--yes').stdout, /remove the plugin keel-master/)
    put(join(masterDir, 'session.json'), JSON.stringify({ ...session(), app: 'claude' }))
    put(join(home, '.claude/plugins/installed_plugins.json'), JSON.stringify({ version: 2, plugins: {} }))
    assert.match(setup('setup', '--yes').stdout, /remove the plugin keel-master from Codex/)
  })
})
