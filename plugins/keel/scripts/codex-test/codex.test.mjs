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
import { allowedPrograms, ask, expandHome, hooksDeclared, mainGitFolders, mcpTables, planSandbox, pluginEnabled, renderRules } from '../codex-setup.mjs'

// Node's test runner sets this in a terminal, and what the tests read (Codex's output too) would come coloured.
delete process.env.FORCE_COLOR

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPTS = dirname(HERE), KEEL = dirname(SCRIPTS), REPO = dirname(dirname(KEEL))
const skip = spawnSync('codex', ['--version']).status === 0 ? false : 'codex is not installed'
const psWorks = spawnSync('ps', ['-o', 'comm=', '-p', String(process.pid)]).status === 0

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-')))
after(() => rmSync(T, { recursive: true, force: true }))
const home = join(T, 'home'), codexHome = join(home, '.codex'), main = join(T, 'repo'), wt = join(T, 'wt'), market = join(T, 'market')
const env = { ...process.env, HOME: home, CODEX_HOME: codexHome, KEEL_ROOT_KEEL: KEEL, PATH: `${home}/.local/bin:${process.env.PATH}` }
for (const k of ['CLAUDE_PLUGIN_ROOT', 'CLAUDE_PLUGIN_DATA', 'CLAUDE_CONFIG_DIR', 'KEEL_CONFIG_DIR', 'KEEL_TIME_DIR', 'KEEL_RULES_APPENDED', 'KEEL_TRY', 'KEEL_PROJECT_ROOT_PATH', 'CLAUDE_PID']) delete env[k] // CLAUDE_PID: a test run from a Claude Code session must not look like one
const browserLog = join(T, 'browser-stub.log')
const config = join(codexHome, 'config.toml'), hooksFile = join(codexHome, 'hooks.json')
const keel = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), ...args], { env, cwd: main, encoding: 'utf8' })
const git = (...args) => execFileSync('git', args, { cwd: main, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })
const put = (p, text) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text) }
const registry = join(home, '.keel/config/projects.json')
/** The trial project's plugin list as this Mac applied it (what is on there); nothing: no list, so only keel. */
const switchOn = (...names) => {
  const reg = JSON.parse(readFileSync(registry, 'utf8')), p = reg.projects['trial-abc']
  if (names.length) p.keelPluginsApplied = names.map(n => `${n}@keel`)
  else delete p.keelPluginsApplied
  writeFileSync(registry, JSON.stringify(reg))
}
// codex-setup.mjs's ask() reads process.env.
const asked = async cwd => { const was = { ...process.env }; Object.assign(process.env, env); try { return await ask(cwd) } finally { process.env = was } }
const timeLog = () => { const d = join(home, '.keel/time/trial-abc'); return existsSync(d) ? readdirSync(d).flatMap(f => readFileSync(join(d, f), 'utf8').trim().split('\n').map(l => JSON.parse(l))) : [] }

function setUpHome() {
  mkdirSync(market, { recursive: true })
  execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', '.next', '--exclude', 'stash', `${REPO}/.agents`, `${REPO}/.claude-plugin`, market])
  // Every plugin the marketplace file lists, not a fixed few.
  for (const { name: p } of JSON.parse(readFileSync(join(REPO, '.agents/plugins/marketplace.json'), 'utf8')).plugins) { mkdirSync(join(market, 'plugins'), { recursive: true }); execFileSync('rsync', ['-a', '--exclude', 'node_modules', '--exclude', 'stash', join(REPO, 'plugins', p), join(market, 'plugins')]) }
  // keel-browser's launcher is replaced by a stub: never the real npx, network or Keychain. It writes where it ran and what it got.
  const launcher = join(market, 'plugins/keel-browser/scripts/agent-browser-mcp')
  writeFileSync(launcher, `#!/bin/bash\necho "cwd=$PWD home=$HOME window=\${KEEL_BROWSER_WINDOW:-unset} other=\${NOT_LISTED:-unset}" >>"${browserLog}"\ncat >/dev/null\n`); chmodSync(launcher, 0o755)
  mkdirSync(join(home, '.keel/time'), { recursive: true })
  // The second project's list is still to be applied, so what Claude Code has installed counts for Codex too.
  put(registry, JSON.stringify({ v: 1, projects: {
    'trial-abc': { id: 'trial-abc', name: 'trial', roots: [main], remotes: [] },
    'pending-abc': { id: 'pending-abc', name: 'pending', roots: [join(T, 'not-here')], remotes: [], settings: { keelPlugins: ['keel-linear@keel'] } },
  } }))
  put(join(home, '.claude/plugins/known_marketplaces.json'), JSON.stringify({ keel: { source: { source: 'directory', path: market }, installLocation: market } }))
  put(join(home, '.keel/config/dev.json'), JSON.stringify({ root: market })) // a clone: keel root finds its plugins by the dev marker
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
async function codexExec(cwd, prompt, cmd, { edit, resume, flags = [], tokens, calls, codeMode } = {}) {
  const out = mkdtempSync(join(T, 'run-'))
  const model = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...env, FAKE_CMD: cmd ?? '', FAKE_EDIT: edit ? JSON.stringify(edit) : '', FAKE_TOKENS: tokens ?? '', FAKE_CALLS: calls ?? '', FAKE_CODE_MODE: codeMode ? '1' : '' }, stdio: ['ignore', 'pipe', 'inherit'] })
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
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel@keel'), false)
    for (const id of ['keel-linear', 'keel-messaging', 'keel-slack', 'keel-grain', 'keel-browser']) assert.equal(pluginEnabled(readFileSync(config, 'utf8'), `${id}@keel`), undefined, `${id}: not installed for Claude Code, so not installed here`)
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
    assert.equal(readFileSync(join(codexHome, 'rules/keel-messaging.rules'), 'utf8'), renderRules(readFileSync(join(market, 'plugins/keel-messaging/codex/keel-messaging.rules'), 'utf8'), home))
    assert.doesNotMatch(r.stdout, /install the plugin keel in Codex|install the plugin keel-(linear|slack|grain|browser) in Codex/)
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

  await t.test("keel-messaging is on in a worktree only where the project's applied list names it", async () => {
    const settings = join(main, '.claude/settings.local.json'), file = join(wt, '.codex/config.toml')
    assert.ok(!(await asked(wt)).skills.includes('keel-messaging:messaging'), 'off by default')
    // On for Claude Code alone says nothing.
    put(settings, JSON.stringify({ enabledPlugins: { 'keel-messaging@keel': true } }))
    assert.equal(keel('worktree', wt).status, 0)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-messaging/)
    rmSync(settings)
    switchOn('keel-messaging')
    assert.equal(keel('worktree', wt).status, 0)
    assert.match(readFileSync(file, 'utf8'), /\[plugins\."keel-messaging@keel"\]\nenabled = true/)
    assert.ok((await asked(wt)).skills.includes('keel-messaging:messaging'))
    assert.ok(!(await asked(main)).skills.includes('keel-messaging:messaging'), 'not in the main checkout')
    switchOn()
    assert.equal(keel('worktree', wt).status, 0)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-messaging/)
  })

  await t.test("the plugins Claude Code has installed come into Codex with it, are on in a worktree only where the project's list has them, and the browser server runs in the worktree", async () => {
    const entry = n => [`${n}@keel`, [{ scope: 'user', installPath: join(market, 'plugins', n), version: '0.0.0' }]]
    const optional = ['keel-linear', 'keel-messaging', 'keel-slack', 'keel-grain', 'keel-browser', 'keel-tasks']
    const installed = join(home, '.claude/plugins/installed_plugins.json'), file = join(wt, '.codex/config.toml')
    // Codex offers every plugin of the list; only what Claude Code has installed is installed (off).
    const offered = JSON.parse(execFileSync('codex', ['plugin', 'list', '--json', '--available', '-m', 'keel'], { env, encoding: 'utf8' }))
    // keel-master too: only a master that runs in Codex installs it (codex-master.test.mjs).
    assert.deepEqual([...offered.installed, ...offered.available].map(p => p.name).sort(), ['keel', 'keel-master', ...optional].sort())
    put(installed, JSON.stringify({ version: 2, plugins: Object.fromEntries(optional.map(entry)) }))
    const all = readFileSync(installed, 'utf8')
    const r = keel('setup', '--yes')
    assert.equal(r.status, 0, r.stdout + r.stderr)
    for (const n of ['keel-linear', 'keel-slack', 'keel-grain', 'keel-browser']) assert.match(r.stdout, new RegExp(`done: install the plugin ${n} in Codex`), n)
    for (const n of ['keel', ...optional]) assert.equal(pluginEnabled(readFileSync(config, 'utf8'), `${n}@keel`), false, `${n} is off for the user`)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)

    // What a failure half way must not leave for the tests after this one.
    const restore = () => {
      switchOn()
      delete env.KEEL_BROWSER_WINDOW
      put(installed, all)
      keel('setup', '--yes')
      keel('worktree', wt)
    }
    try {
    // Not on the project's list: nothing of them in the worktree.
    env.KEEL_BROWSER_WINDOW = '321x123'
    assert.equal(keel('worktree', wt).status, 0)
    const off = await asked(wt)
    for (const s of ['keel-slack:slack', 'keel-grain:grain-cli', 'keel-browser:test-video', 'keel-linear:linear']) assert.ok(!off.skills.includes(s), `${s} off`)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-(slack|grain|browser|linear)|mcp_servers/)
    assert.doesNotMatch(execFileSync('codex', ['mcp', 'list'], { env, cwd: wt, encoding: 'utf8' }), /agent-browser/)

    // Switched on: their skills, and the browser's server, written from its own .mcp.json.
    switchOn('keel-slack', 'keel-grain', 'keel-browser', 'keel-linear')
    assert.equal(keel('worktree', wt).status, 0)
    const text = readFileSync(file, 'utf8')
    for (const n of ['keel-slack', 'keel-grain', 'keel-browser', 'keel-linear']) assert.match(text, new RegExp(`\\[plugins\\."${n}@keel"\\]\nenabled = true`), n)
    assert.doesNotMatch(text, /keel-messaging/)
    const on = await asked(wt)
    for (const s of ['keel-slack:slack', 'keel-grain:grain-cli', 'keel-browser:test-video', 'keel-linear:linear']) assert.ok(on.skills.includes(s), s)
    assert.ok(!(await asked(main)).skills.some(s => /^keel-(slack|grain|browser|linear):/.test(s)), 'not in the main checkout')
    // The server: found at each start through keel root (no stored plugin-cache path), in this worktree, with Codex's own approval setting.
    assert.match(text, /\[mcp_servers\.agent-browser\]\ncommand = "\/bin\/bash"/)
    assert.match(text, /root keel-browser\)\\"[^\n]*exec \\"\$ROOT\/scripts\/agent-browser-mcp\\""/)
    assert.doesNotMatch(text, /plugins\/cache|CLAUDE_PLUGIN_ROOT/)
    assert.match(text, new RegExp(`cwd = "${wt}"\ndefault_tools_approval_mode = "approve"\nstartup_timeout_sec = 60\nenv_vars = \\[[^\\]]*"KEEL_BROWSER_WINDOW"`))
    const listed = execFileSync('codex', ['mcp', 'list'], { env, cwd: wt, encoding: 'utf8' })
    assert.match(listed, /agent-browser\s+\/bin\/bash/)
    assert.ok(listed.includes(wt), 'its cwd is the worktree')
    assert.match(execFileSync('codex', ['mcp', 'get', 'agent-browser'], { env, cwd: wt, encoding: 'utf8' }), /default_tools_approval_mode: approve/)
    assert.doesNotMatch(execFileSync('codex', ['mcp', 'list'], { env, cwd: main, encoding: 'utf8' }), /agent-browser/, 'not in the main checkout')
    // A session starts it there, with the session's KEEL_* variables and nothing else of its own.
    rmSync(browserLog, { force: true })
    await codexExec(wt, 'hello', undefined, { flags: ['--sandbox', 'danger-full-access'] })
    // Every line: one session started the server once, not twice.
    assert.deepEqual(readFileSync(browserLog, 'utf8').trim().split('\n'), [`cwd=${wt} home=${home} window=321x123 other=unset`])
    rmSync(join(home, '.keel/time/trial-abc'), { recursive: true, force: true }) // that session's time events are not the next test's

    // A plugin no list names and Claude Code has uninstalled leaves Codex, and the worktree no longer switches it on.
    switchOn('keel-slack', 'keel-linear')
    const was = all
    put(installed, JSON.stringify({ version: 2, plugins: Object.fromEntries(optional.filter(n => n !== 'keel-browser').map(entry)) }))
    assert.match(keel('doctor').stdout, /codex\twarn\t0\t.*remove the plugin keel-browser from Codex/)
    assert.match(keel('setup', '--yes').stdout, /done: remove the plugin keel-browser from Codex/)
    const after = JSON.parse(execFileSync('codex', ['plugin', 'list', '--json', '-m', 'keel'], { env, encoding: 'utf8' }))
    assert.deepEqual(after.installed.map(p => p.name).sort(), ['keel', ...optional.filter(n => n !== 'keel-browser')].sort())
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
    assert.equal(keel('worktree', wt).status, 0)
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-browser|mcp_servers/)
    assert.ok(!(await asked(wt)).skills.includes('keel-browser:test-video'))
    put(installed, was)
    assert.match(keel('update').stdout, /Codex's keel-browser: not installed/)
    // `keel update` removes one too, with no question.
    put(installed, JSON.stringify({ version: 2, plugins: Object.fromEntries(optional.filter(n => n !== 'keel-grain').map(entry)) }))
    assert.match(keel('update').stdout, /Codex: removed keel-grain: no project uses it/)
    assert.deepEqual(JSON.parse(execFileSync('codex', ['plugin', 'list', '--json', '-m', 'keel'], { env, encoding: 'utf8' })).installed.map(p => p.name).sort(), ['keel', ...optional.filter(n => n !== 'keel-grain')].sort())
    put(installed, was)
    assert.match(keel('update').stdout, /Codex's keel-grain: not installed/)
    // A change anywhere in a plugin's folder (not only skills/) is copied again.
    appendFileSync(join(market, 'plugins/keel-slack/README.md'), '\nHERON\n')
    assert.match(keel('setup', '--yes').stdout, /done: copy keel-slack into Codex again/)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)

    } finally { restore() }
    // Off again for everything else that follows.
    assert.doesNotMatch(readFileSync(file, 'utf8'), /keel-(slack|grain|browser|linear)|mcp_servers/)
  })

  await t.test("a list of Claude Code's installs that can't be read removes nothing from Codex and keeps what a worktree has on", async () => {
    const installed = join(home, '.claude/plugins/installed_plugins.json'), file = join(wt, '.codex/config.toml')
    const good = readFileSync(installed, 'utf8')
    const codexHas = () => JSON.parse(execFileSync('codex', ['plugin', 'list', '--json', '-m', 'keel'], { env, encoding: 'utf8' })).installed.map(p => p.name).sort()
    const before = codexHas()
    assert.ok(before.includes('keel-slack') && before.includes('keel-browser'))
    try {
      switchOn('keel-slack', 'keel-browser')
      assert.equal(keel('worktree', wt).status, 0)
      const on = readFileSync(file, 'utf8')
      assert.match(on, /\[plugins\."keel-browser@keel"\]/)
      for (const bad of ['{"version": 2, "plugins": {', '[]', '{"version": 2}', '{"version": 2, "plugins": []}']) {
        put(installed, bad)
        for (const args of [['doctor'], ['setup', '--yes'], ['update']]) assert.doesNotMatch(keel(...args).stdout, /remove|removed/, `${args.join(' ')} with ${bad}`)
        assert.deepEqual(codexHas(), before, bad)
        assert.ok(existsSync(join(codexHome, 'rules/keel-messaging.rules')), 'keel-messaging\'s rules stay')
        assert.equal(keel('worktree', wt).status, 0)
        assert.equal(readFileSync(file, 'utf8'), on, `the worktree keeps what it had on with ${bad}`)
      }
    } finally {
      put(installed, good)
      switchOn()
      keel('worktree', wt)
    }
  })

  await t.test('ready warns about a plugin the worktree switches on that Codex does not have', () => {
    try {
      switchOn('keel-slack')
      assert.equal(keel('worktree', wt).status, 0)
      assert.equal(keel('ready', wt).stderr, '', 'nothing to warn about while Codex has it')
      execFileSync('codex', ['plugin', 'remove', 'keel-slack@keel'], { env, stdio: 'ignore' })
      const r = keel('ready', wt)
      assert.equal(r.status, 0, r.stderr)
      assert.match(r.stderr, /warning: this worktree switches on keel-slack, which Codex doesn't have: keel setup codex/)
      assert.match(keel('setup', '--yes').stdout, /done: install the plugin keel-slack in Codex/)
      assert.equal(keel('ready', wt).stderr, '')
    } finally {
      switchOn()
      keel('setup', '--yes')
      keel('worktree', wt)
    }
  })

  await t.test('a session there gets the rules, the Codex page and CLAUDE.md, and its time is logged', async () => {
    const run = await codexExec(wt, 'hello')
    assert.equal(run.requests.length, 2, run.text)
    for (const part of ['# Keel in Codex', '# Keel Plugin Rules', 'In memory files, write paths', '## Pull Requests', 'Asking the master or the Inbox is not such a send', 'codex queue --thread', 'The project word is LARCH']) assert.ok(run.requests[0].includes(part), part)
    assert.ok(!run.requests[0].includes('Recommended route'), 'no keel-messaging lines where it is off')
    assert.ok(!/hook_outputs/.test(run.requests[0]), 'the rules were not cut')
    assert.ok(JSON.parse(run.requests[0]).tools.some(x => x.name === 'update_plan'), 'the plan list is on')
    assert.deepEqual(timeLog().map(e => e.event), ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop', 'SessionEnd'])
    assert.equal(timeLog()[0].phase, '2')
  })

  await t.test("keel-tasks: where the project has it, its tools take the place of Codex's own list, and a task they make is in the unit's folder", async () => {
    const list = join(wt, 'workflow/me/units/t-1/tasks')
    try {
      switchOn('keel-tasks')
      assert.equal(keel('worktree', wt).status, 0)
      assert.match(readFileSync(join(wt, '.codex/config.toml'), 'utf8'), /\[tools\.update_plan\]\nenabled = false/)
      Object.assign(env, { FAKE_ASK_TOOL: 'mcp__tasks.TaskCreate', FAKE_ASK: JSON.stringify({ subject: 'Add the column', description: 'In schema.ts' }) })
      const run = await codexExec(wt, 'hello')
      const tools = JSON.parse(run.requests[0]).tools, names = JSON.stringify(tools)
      assert.ok(!tools.some(x => x.name === 'update_plan'), 'one list, not two')
      for (const n of ['TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet']) assert.ok(names.includes(`"${n}"`), `${n}: ${tools.map(x => x.name)}`)
      assert.match(run.requests[1], /Created #1: Add the column/, run.text)
      assert.equal(JSON.parse(readFileSync(join(list, '1.json'), 'utf8')).description, 'In schema.ts')
    } finally {
      delete env.FAKE_ASK_TOOL; delete env.FAKE_ASK
      rmSync(list, { recursive: true, force: true })
      switchOn()
      keel('worktree', wt)
    }
  })

  await t.test("a project's own plugin of another marketplace: on in its worktrees only, whole; no session starts until its hooks are approved, and again after a release", async () => {
    const acme = join(T, 'acme'), plugin = join(acme, 'plugins/acme-app'), id = 'acme-app@acme', keptHooks = readFileSync(hooksFile, 'utf8'), kept = readFileSync(registry, 'utf8'), keptConfig = readFileSync(config, 'utf8')
    const known = join(home, '.claude/plugins/known_marketplaces.json'), keptKnown = readFileSync(known, 'utf8')
    const release = (version, root = null) => {
      put(join(acme, '.claude-plugin/marketplace.json'), JSON.stringify({ name: 'acme', owner: { name: 'x' }, plugins: [{ name: 'acme-app', source: './plugins/acme-app', version }] }))
      put(join(plugin, '.claude-plugin/plugin.json'), JSON.stringify({ name: 'acme-app', version, dependencies: ['keel'] }))
      put(join(plugin, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'acme-app', version, description: 'd', hooks: './hooks/hooks.json', mcpServers: './.mcp.json' }))
      rmSync(join(plugin, 'plugin.json'), { force: true })
      if (root) put(join(plugin, 'plugin.json'), JSON.stringify({ $schema: 'https://agent-plugins.org/schemas/1.0.0/plugin.schema.json', name: 'acme-app', version, description: 'd', ...root }))
    }
    release('0.1.0')
    put(join(plugin, 'skills/hello/SKILL.md'), '---\nname: hello\ndescription: Say hello\n---\nhello\n')
    put(join(plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: '"${CLAUDE_PLUGIN_ROOT}/hooks/guard.sh"', timeout: 5 }] }] } }))
    put(join(plugin, 'hooks/guard.sh'), `#!/bin/bash\ngrep -q PRODUCTION && echo '{"hookSpecificOutput":{"hookEventName":"PreToolUse","permissionDecision":"deny","permissionDecisionReason":"ACME-GUARD"}}'\nexit 0\n`)
    chmodSync(join(plugin, 'hooks/guard.sh'), 0o755)
    put(known, JSON.stringify({ ...JSON.parse(keptKnown), acme: { source: { source: 'directory', path: acme }, installLocation: acme } }))
    const reg = JSON.parse(kept)
    reg.projects['trial-abc'].keelPluginsApplied = [id]
    reg.projects['trial-abc'].settings = { keelPlugins: [id] }
    writeFileSync(registry, JSON.stringify(reg))
    // What the person does with /hooks: a plugin's hook keeps its two hashes apart.
    const approvePlugin = async () => {
      const h = (await asked(wt)).hooks.find(x => x.pluginId === id), [def, content] = h.currentHash.split('/')
      writeFileSync(config, readFileSync(config, 'utf8').replace(/\n\[hooks\.state\."acme-app@acme[^\[]*/g, '\n') + `\n[hooks.state.${JSON.stringify(h.key)}]\ntrusted_hash = "${def}"\ntrusted_content_hash = "${content}"\n`)
    }
    try {
      const state = () => JSON.parse(keel('sync-state', wt).stdout)
      assert.ok(!state().has.includes(id) && state().manifests.includes(id))
      assert.match(keel('doctor').stdout, /install the plugin acme-app@acme in Codex/)
      const add = keel('sync-add', id)
      assert.equal(add.status, 0, add.stderr)
      assert.ok(state().has.includes(id))
      assert.equal(pluginEnabled(readFileSync(config, 'utf8'), id), false, 'off for the user')
      assert.equal(keel('worktree', wt).status, 0)
      const text = readFileSync(join(wt, '.codex/config.toml'), 'utf8')
      assert.match(text, /\[plugins\."acme-app@acme"\]\nenabled = true/)
      assert.doesNotMatch(text, /acme-app@keel/)
      assert.ok((await asked(wt)).skills.includes('acme-app:hello'))
      assert.ok(!(await asked(main)).skills.includes('acme-app:hello'), 'not in the main checkout')

      let r = keel('ready', wt)
      assert.equal(r.status, 1)
      assert.match(r.stderr, /skips 1 of acme-app's 1 hooks until you approve them[\s\S]*type \/hooks/)
      assert.match(keel('doctor').stdout, /codex:plugin-hooks\twarn\t0/)
      // The board's Plugins table reads the same.
      const seen = () => { const s = JSON.parse(keel('plugin-status').stdout); return { version: s.plugins[id].version, hooks: Object.values(s.hooks)[0][id] } }
      assert.ok(seen().version)
      assert.equal(seen().hooks.approve, true)
      assert.match(seen().hooks.fix, /type \/hooks/)
      const open = await codexExec(wt, 'go', 'echo PRODUCTION-RAN')
      assert.doesNotMatch(open.requests.at(-1), /ACME-GUARD/, 'an unapproved guard is skipped: what the refusal is for')
      await approvePlugin()
      r = keel('ready', wt)
      assert.equal(r.status, 0, r.stderr)
      assert.match(keel('doctor').stdout, /codex:plugin-hooks\twarn\t1/)
      assert.equal(seen().hooks, undefined)
      assert.match((await codexExec(wt, 'go', 'echo PRODUCTION-RAN')).requests.at(-1), /ACME-GUARD/, 'the approved guard refuses')

      // A release, not even a changed hook: updated, still off for the user, to be approved again.
      release('0.2.0')
      const up = keel('update')
      assert.equal(up.status, 0, up.stdout)
      assert.match(up.stdout, /acme-app@acme from 0\.1\.0 to 0\.2\.0[\s\S]*approved \(\/hooks\)/)
      assert.equal(pluginEnabled(readFileSync(config, 'utf8'), id), false)
      assert.match(keel('ready', wt).stderr, /until you approve them/)
      await approvePlugin()
      assert.equal(keel('ready', wt).status, 0)
      assert.doesNotMatch(keel('update').stdout, /acme/, 'nothing new, nothing done')

      // While a session that uses it is open, a release waits: Codex would delete the hooks that session runs.
      release('0.2.1')
      const live = join(home, '.keel/plugins/keel/data/codex-sessions/open.live.json'), bin = join(T, 'ps-stub')
      put(join(bin, 'ps'), '#!/bin/bash\necho "Mon Dec  1 10:00:00 2026"\n'); chmodSync(join(bin, 'ps'), 0o755)
      const withPs = (...args) => spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), ...args], { env: { ...env, PATH: `${bin}:${env.PATH}` }, cwd: main, encoding: 'utf8' })
      put(live, JSON.stringify({ sessionId: 'open', pid: process.pid, procStart: 'Mon Dec 1 10:00:00 2026', cwd: join(wt, 'workflow') }))
      assert.match(withPs('update').stdout, /not yet: .*waits until the open Codex session that uses it ends/)
      assert.match(withPs('doctor').stdout, /codex:plugin-update\tinfo\t1/)
      assert.equal(keel('ready', wt).status, 0)
      // A record whose process is another one by now holds nothing.
      put(live, JSON.stringify({ sessionId: 'open', pid: process.pid, procStart: 'Sun Nov 30 10:00:00 2026', cwd: wt }))
      assert.match(withPs('update-others').stdout, /from 0\.2\.0 to 0\.2\.1/)
      rmSync(live)

      // Its commands, for PATH.
      put(join(plugin, 'bin/acme-hi'), '#!/bin/bash\n')
      assert.equal(keel('bins', wt).stdout.trim(), join(plugin, 'bin'))
      assert.equal(keel('bins', main).stdout, '')

      // A manifest that doesn't name its hooks, or a hooks file Codex can't take: refused, not passed over.
      release('0.3.0', {})
      keel('update')
      assert.match(keel('ready', wt).stderr, /doesn't name them/)
      release('0.4.0')
      put(join(plugin, 'hooks/hooks.json'), JSON.stringify({ hooks: { PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'true', onFailure: 'nonsense' }] }] } }))
      keel('update')
      assert.match(keel('ready', wt).stderr, /has something Codex doesn't take/)

      // The other way: none of its own, one entry it needs in the person's hooks file (keel-plugin.json userHooks.codex).
      const needed = '"$HOME/.local/bin/acme-hook" guard'
      const guarded = version => {
        release(version)
        put(join(plugin, '.codex-plugin/plugin.json'), JSON.stringify({ name: 'acme-app', version, description: 'd', hooks: {} }))
        put(join(plugin, 'keel-plugin.json'), JSON.stringify({ userHooks: { codex: [{ event: 'PreToolUse', command: needed, setup: 'run acme-hooks install, then approve it in /hooks' }] } }))
        keel('update')
      }
      guarded('0.5.0')
      r = keel('ready', wt)
      assert.equal(r.status, 1)
      assert.match(r.stderr, /a hook acme-app needs, maybe a guard, is not in ~\/\.codex\/hooks\.json\. run acme-hooks install, then approve it in \/hooks\. Then start again/)
      assert.equal(seen().hooks.fix, 'run acme-hooks install, then approve it in /hooks')
      const mine = JSON.parse(keptHooks)
      mine.hooks.PreToolUse.push({ matcher: 'Bash', hooks: [{ type: 'command', command: needed, timeout: 5, onFailure: 'block' }] })
      writeFileSync(hooksFile, JSON.stringify(mine))
      assert.match(keel('ready', wt).stderr, /Codex skips a hook acme-app needs, maybe a guard, until you approve it[\s\S]*type \/hooks/)
      const entry = (await asked(wt)).hooks.find(h => h.command === needed), before = readFileSync(config, 'utf8')
      const state2 = more => writeFileSync(config, `${before}\n[hooks.state.${JSON.stringify(entry.key)}]\ntrusted_hash = "${entry.currentHash}"\n${more}`)
      state2('')
      r = keel('ready', wt)
      assert.equal(r.status, 0, r.stderr)
      assert.equal(seen().hooks, undefined)
      assert.match(keel('doctor').stdout, /codex:plugin-hooks\twarn\t1/)
      guarded('0.5.1')
      assert.equal(keel('ready', wt).status, 0, 'a release asks for no new approval')
      state2('enabled = false\n')
      assert.match(keel('ready', wt).stderr, /switched off in \/hooks/)

      // Off the list: off in the worktree, left in Codex, and the session starts again.
      reg.projects['trial-abc'].keelPluginsApplied = []
      writeFileSync(registry, JSON.stringify(reg))
      assert.equal(keel('worktree', wt).status, 0)
      assert.doesNotMatch(readFileSync(join(wt, '.codex/config.toml'), 'utf8'), /acme/)
      assert.equal(keel('ready', wt).status, 0)
    } finally {
      writeFileSync(registry, kept); writeFileSync(known, keptKnown); writeFileSync(config, keptConfig); writeFileSync(hooksFile, keptHooks)
      keel('worktree', wt)
    }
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
    assert.match(fresh.requests.at(-1), /Plan mode is off now[\s\S]*Once they approve, implement nothing yet/)
    assert.equal(fresh.requests.at(-1).split('Once they approve, implement nothing yet').length, 2, 'given once: naming the skill and reading its file are two events')
    assert.doesNotMatch(other.requests.at(-1), /Once they approve, implement nothing yet/, 'only where the plan starts')
    assert.match(opened.requests.at(-1), /Don't open the skill's file another way/)
    // time-log.sh notes a session's state.yaml at its start and forgets it at its end.
    const session = 'mode-check'
    put(join(home, '.keel/time/.sessions', session), `x\t${state}\n`)
    const skill = name => `cat ${join(codexHome, `plugins/cache/keel/keel/1.0.0/skills/${name}/SKILL.md`)}`
    const noted = () => ['plan', 'implement'].forEach(k => rmSync(join(home, `.keel/plugins/keel/data/codex-sessions/${session}.${k}.noted`), { force: true }))
    const hook = (mode, auto, command = open) => {
      writeFileSync(state, was.replace('IN_PROGRESS', 'NOT_STARTED').replace('phases:', `auto:\n  on: ${auto}\nphases:`))
      const log = join(T, 'log.jsonl')
      writeFileSync(log, ['plan', 'default', mode].map(m => JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', collaboration_mode_kind: m } })).join('\n'))
      const input = { hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command }, session_id: session, cwd: wt, permission_mode: 'default', transcript_path: log }
      return execFileSync('/bin/bash', [join(SCRIPTS, 'keel-hook'), 'event'], { env, input: JSON.stringify(input), encoding: 'utf8' })
    }
    assert.match(hook('default', false), /Plan mode is off now/)
    assert.equal(hook('default', false), '', 'once per session')
    noted()
    const on = hook('plan', false)
    assert.match(on, /implement nothing yet/)
    assert.doesNotMatch(on, /Plan mode is off now/, 'plan mode is on already')
    noted()
    assert.equal(hook('default', true), '', 'auto-mode has no plan mode')
    assert.match(hook('default', true, skill('implement-plan')), /ask once for all of them/)
    noted()
    writeFileSync(state, was)
  })

  await t.test("Codex's question tool: works outside plan mode with keel-codex's settings, waits for the answer, and the hook sees it", async () => {
    const flags = readFileSync(join(SCRIPTS, 'keel-codex'), 'utf8').match(/^ +-c (features|suppress)\S*/gm).flatMap(l => l.trim().split(' '))
    assert.equal(flags.length, 4)
    const board = join(T, 'board-stub'), seen = join(T, 'board-seen')
    for (const n of ['stop', 'waiting']) { put(join(board, `scripts/notify-${n}.sh`), `#!/bin/bash\necho "${n} $(jq -r '.tool_name // "-"')" >>"${seen}"\n`); chmodSync(join(board, `scripts/notify-${n}.sh`), 0o755) }
    const questions = [{ id: 'pick', header: 'Pick', question: 'Which one?', options: [{ label: 'A', description: 'a' }, { label: 'B', description: 'b' }] }]
    const run = async (words, ask = { FAKE_ASK: JSON.stringify({ questions }) }) => {
      const out = mkdtempSync(join(T, 'run-'))
      const model = spawn(process.execPath, [join(HERE, 'fake-model.mjs'), out], { env: { ...env, ...ask }, stdio: ['ignore', 'pipe', 'inherit'] })
      const port = await new Promise(r => model.stdout.once('data', d => r(String(d).trim())))
      writeFileSync(config, readFileSync(config, 'utf8').replace(/127\.0\.0\.1:\d+/, `127.0.0.1:${port}`))
      const p = spawn('codex', [...words, 'app-server', '--stdio'], { env: { ...env, KEEL_ROOT_KEEL_BOARD: board }, cwd: wt, stdio: ['pipe', 'pipe', 'ignore'] })
      const got = { asked: null, warnings: [] }
      await new Promise((done, fail) => {
        const timer = setTimeout(() => { p.kill(); fail(new Error('the turn did not end')) }, 60_000)
        const send = o => p.stdin.write(JSON.stringify(o) + '\n')
        let buf = ''
        p.stdout.on('data', d => {
          buf += d
          for (let i; (i = buf.indexOf('\n')) >= 0; buf = buf.slice(i + 1)) {
            const m = JSON.parse(buf.slice(0, i))
            if (m.id === 1 && m.result) { send({ method: 'initialized' }); send({ id: 2, method: 'thread/start', params: { cwd: wt } }) }
            else if (m.id === 2 && m.result) send({ id: 3, method: 'turn/start', params: { threadId: m.result.thread.id, input: [{ type: 'text', text: 'hello' }] } })
            else if (m.method === 'item/tool/requestUserInput') { got.asked = m.params; send({ id: m.id, result: { answers: { pick: { answers: ['B'] } } } }) }
            else if (/warning/i.test(m.method ?? '')) got.warnings.push(JSON.stringify(m.params))
            else if (m.method === 'turn/completed') { clearTimeout(timer); done() }
          }
        })
        send({ id: 1, method: 'initialize', params: { clientInfo: { name: 'keel', version: '1' }, capabilities: { experimentalApi: true } } })
      }).finally(() => { p.kill(); model.kill() })
      const last = JSON.parse(readFileSync(join(out, readdirSync(out).filter(f => f.startsWith('req-')).sort().at(-1)), 'utf8'))
      got.answer = JSON.stringify(last.input.filter(i => /call_output/.test(i.type ?? '')))
      return got
    }
    const on = await run(flags)
    assert.equal(on.asked?.questions[0].question, 'Which one?', on.answer)
    assert.match(on.answer, /B/)
    assert.ok(!on.warnings.some(w => /default_mode_request_user_input/.test(w)), 'no warning about the setting')
    for (let i = 0; i < 40 && !(existsSync(seen) && /waiting/.test(readFileSync(seen, 'utf8'))); i++) await new Promise(r => setTimeout(r, 100))
    assert.match(readFileSync(seen, 'utf8'), /^waiting AskUserQuestion$/m)
    const off = await run([])
    assert.equal(off.asked, null, 'without the setting Codex refuses it')
    assert.match(off.answer, /unavailable/)
    // The other tool, which only some models get (their entry in the catalog) and which waits for nobody: the notice comes all the same.
    const catalog = JSON.parse(execFileSync('codex', ['debug', 'models'], { env, encoding: 'utf8', maxBuffer: 1 << 26 }))
    const one = catalog.models.find(m => m.experimental_supported_tools?.some(t => /^(request_user_input|send_user_message)_async$/.test(t)))
    assert.ok(one, "a model of Codex's own catalog has the tool")
    writeFileSync(join(T, 'models.json'), JSON.stringify(catalog))
    writeFileSync(seen, '')
    const later = await run([...flags, '-c', `model_catalog_json="${join(T, 'models.json')}"`, '-c', `model="${one.slug}"`], { FAKE_ASK_TOOL: 'request_user_input_async', FAKE_ASK: JSON.stringify({ questions: [{ title: 'Which one?', options: ['A', 'B'] }] }) })
    assert.match(later.answer, /accepted/)
    for (let i = 0; i < 40 && !/waiting/.test(readFileSync(seen, 'utf8')); i++) await new Promise(r => setTimeout(r, 100))
    assert.match(readFileSync(seen, 'utf8'), /^waiting AskUserQuestion$/m)
  })

  await t.test('the status line: Codex takes it from the command line, hides its tool from the model, and gets the figures', async () => {
    assert.doesNotMatch(readFileSync(config, 'utf8'), /statusline|status_line/)
    const flags = readFileSync(join(SCRIPTS, 'keel-codex'), 'utf8').match(/^ +-c .*/gm).map(l => l.replace(/ \\$/, '')).join(' ')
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

  await t.test('keel session start --app codex: refused for a ticket of Claude Code; for Codex\'s own the first message names the skill, Codex runs by itself', () => {
    // The real codex for every question Keel asks it; only the session itself is printed, not run.
    const real = execFileSync('/bin/bash', ['-c', 'command -v codex'], { env, encoding: 'utf8' }).trim()
    put(join(home, 'bin/codex'), `#!/bin/bash\n[ "$1" = --no-daemon ] && { shift 9; printf 'CODEX|%s' "$@"; exit 0; }\nexec "${real}" "$@"\n`)
    chmodSync(join(home, 'bin/codex'), 0o755)
    const e = { ...env, PATH: `${home}/bin:${env.PATH}` }
    const start = (...a) => spawnSync(join(home, '.local/bin/keel'), ['session', 'start', ...a], { env: e, cwd: wt, encoding: 'utf8' })
    rmSync(join(wt, '.codex'), { recursive: true })
    // The ticket was started in Claude Code: it stays there. From here on it is one started in Codex.
    const file = join(wt, 'workflow/me/units/t-1/state.yaml'), refused = start('--app', 'codex', 'hi')
    assert.equal(refused.status, 1, refused.stdout)
    assert.match(refused.stderr, /was started in Claude Code and stays in it/)
    writeFileSync(file, readFileSync(file, 'utf8').replace(/^worktree_dir:.*$/m, m => `${m}\napp: codex`))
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
    for (const id of ['keel@keel', 'keel-messaging@keel']) assert.equal(pluginEnabled(readFileSync(config, 'utf8'), id), false, id)
    assert.equal(keel('ready', wt).status, 0)
  })

  await t.test('a skill changed in the folder Codex reads from, at the same version, is copied again', async () => {
    const skill = 'plugins/keel/skills/project-manager/SKILL.md', cache = join(codexHome, 'plugins/cache/keel/keel')
    appendFileSync(join(T, 'market2', skill), '\nPELICAN\n')
    assert.match(keel('setup', '--yes').stdout, /done: copy keel into Codex again/)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
    const copies = readdirSync(cache).map(v => readFileSync(join(cache, v, skill.replace('plugins/keel/', '')), 'utf8'))
    assert.ok(copies.some(c => c.includes('PELICAN')))
    assert.equal(pluginEnabled(readFileSync(config, 'utf8'), 'keel@keel'), false)
  })

  await t.test('the rules: reading is allowed, changes ask, and an allow is pinned to this Mac\'s shim', () => {
    const files = ['keel.rules', 'keel-messaging.rules'].flatMap(f => ['--rules', join(codexHome, 'rules', f)])
    // --resolve-host-executables is what Codex does when it runs a command: without it a check ignores the path.
    const decision = line => JSON.parse(execFileSync('codex', ['execpolicy', 'check', '--resolve-host-executables', ...files, ...line.split(' ')], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).decision ?? null
    for (const c of ['linear issue get ABC-1', 'linear issue list', 'keel time', 'keel project profile --json', 'slack message thread C1 1.2', 'keel session restart', 'keel-messaging peers --md', 'keel-messaging send master --text-file /w/KAR-1/resources/ask.md --wait-reply 20m', 'keel-messaging send KAR-1 hi', 'keel board peers --md', 'keel board auto status', 'keel board desk show KS-D7']) assert.equal(decision(c), 'allow', c)
    for (const c of ['linear issue update ABC-1 --state Done', 'linear comment create ABC-1 hi', 'slack message send C1 hi', 'codex queue --thread A:X-1 --message hi', 'keel worktree remove x', 'keel board device-run self ping', 'keel board auto on', 'keel board auto off', 'keel board update']) assert.equal(decision(c), 'prompt', c)
    for (const c of ['keel project profile --set /x', 'keel project profile set a b', 'keel project add', 'keel board open', 'keel board master stop']) assert.equal(decision(c), null, c)
    // Every program an allow rule names is pinned to the shim in ~/.local/bin (the home path written out); no other path matches.
    for (const prog of [...allowedPrograms(readFileSync(join(KEEL, 'codex/keel.rules'), 'utf8')), 'keel-messaging']) {
      const args = { keel: 'time', linear: 'issue list', slack: 'channel list', grain: 'recording list', 'keel-messaging': 'peers' }[prog]
      assert.equal(decision(`${home}/.local/bin/${prog} ${args}`), 'allow', `${prog}: the shim by its full path`)
      for (const other of [`./${prog}`, `/tmp/${prog}`, `${home}/.local/${prog}`, `${wt}/${prog}`]) assert.equal(decision(`${other} ${args}`), null, other)
    }
    assert.match(readFileSync(join(codexHome, 'rules/keel.rules'), 'utf8'), new RegExp(`host_executable\\(name = "keel", paths = \\["${home}/.local/bin/keel"\\]\\)`))
  })

  await t.test('the rules are written for this Mac: an old copy, or one for another home, is rewritten by setup and by update', () => {
    const repo = readFileSync(join(KEEL, 'codex/keel.rules'), 'utf8'), file = join(codexHome, 'rules/keel.rules')
    const rendered = readFileSync(file, 'utf8')
    assert.equal(rendered, renderRules(repo, home))
    assert.notEqual(rendered, repo)
    put(file, repo) // what an older Keel wrote: the repo's text as it is, with no pin
    assert.match(keel('doctor').stdout, /codex\twarn\t0\t.*write .*keel\.rules/)
    assert.match(keel('update').stdout, /keel\.rules rewritten/)
    assert.equal(readFileSync(file, 'utf8'), rendered)
    put(file, renderRules(repo, '/Users/someone-else')) // a copy made for another home (a moved or restored folder)
    assert.match(keel('setup', '--yes').stdout, /done: write .*keel\.rules/)
    assert.equal(readFileSync(file, 'utf8'), rendered)
    assert.match(keel('setup', '--yes').stdout, /nothing to change/)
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
    // keel update brings it in line too, with no question.
    assert.match(keel('update').stdout, /Codex: write .*keel-messaging\.rules/)
    assert.equal(readFileSync(join(codexHome, 'rules/keel-messaging.rules'), 'utf8'), renderRules(readFileSync(join(market, 'plugins/keel-messaging/codex/keel-messaging.rules'), 'utf8'), home))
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
  await t.test('auto-mode in Codex: keel auto-ready wants a route to the master', () => {
    const board = join(T, 'fake-board')
    const devices = d => { put(join(board, 'bin/keel-board'), `#!/bin/bash\n[ "$1 $2 $3" = "devices --json --cache" ] || exit 2\ncat <<'JSON'\n${JSON.stringify({ source: 'cache', devices: [d] })}\nJSON\n`); chmodSync(join(board, 'bin/keel-board'), 0o755) }
    const e = { ...env, KEEL_ROOT_KEEL_BOARD: board }
    const ready = (...a) => spawnSync(join(home, '.local/bin/keel'), ['auto-ready', wt, ...a], { env: e, cwd: wt, encoding: 'utf8' })
    try {
      assert.equal(ready('--app', 'claude').status, 0, 'Claude Code always has Remote Control')
      const none = ready('--app', 'codex')
      assert.equal(none.status, 1)
      assert.match(none.stderr, /keel-messaging, which isn't switched on in this project/)
      assert.match(none.stderr, /--app claude/)
      // Switched on here, but not on the master's Mac: still no route.
      switchOn('keel-messaging')
      devices({ label: 'B', self: false, masterProjects: ['trial-abc'], projectPlugins: { 'trial-abc': ['keel'] } })
      assert.match(ready('--app', 'codex').stderr, /isn't switched on in this project on B, which runs the master/)
      devices({ label: 'B', self: false, masterProjects: ['trial-abc'], projectPlugins: { 'trial-abc': ['keel', 'keel-messaging'] } })
      assert.equal(ready('--app', 'codex').status, 0)
    } finally { switchOn() }
  })

  await t.test('the Plannotator Inbox goes into Codex only when asked (--inbox), pre-approved; the doctor and autostops say what an auto run would stop at', () => {
    put(join(home, '.local/bin/plannotator'), '#!/bin/bash\nexit 0\n'); chmodSync(join(home, '.local/bin/plannotator'), 0o755)
    const reg = join(home, '.keel/config/projects.json'), was = readFileSync(reg, 'utf8')
    try {
      const without = keel('setup', '--yes')
      assert.match(without.stdout, /Not done: add the Plannotator Inbox to Codex.*EVERY Codex session.*keel setup codex --inbox/s)
      assert.doesNotMatch(readFileSync(config, 'utf8'), /plannotator/)
      assert.match(keel('autostops').stdout, /^an auto run will stop at: .*the Plannotator Inbox tools \(Codex doesn't have them\)/)
      // A project with Codex as its default agent gets the doctor's line.
      const project = JSON.parse(was); project.projects['trial-abc'].settings = { agent: 'codex' }
      writeFileSync(reg, JSON.stringify(project))
      assert.match(keel('doctor').stdout, /codex:auto\twarn\t0\tan auto run in Codex \(trial\) will stop at: .*Plannotator Inbox/)
      const added = keel('setup', '--inbox')
      assert.equal(added.status, 0, added.stdout + added.stderr)
      assert.match(added.stdout, /done: add the Plannotator Inbox to Codex/)
      const toml = readFileSync(config, 'utf8')
      assert.match(toml, /\[mcp_servers\.plannotator-inbox\]\ndefault_tools_approval_mode = "approve"/)
      assert.match(toml, /^model = "fake"/m, 'the rest of the file is as it was')
      assert.doesNotMatch(keel('autostops').stdout, /Plannotator Inbox/)
      assert.equal(keel('setup', '--inbox').stdout.includes('done: add the Plannotator Inbox'), false, 'a second run finds it done')
    } finally { writeFileSync(reg, was) }
  })

  await t.test('what Codex has installed is asked for once per run, however many plugins; and a git marketplace upgrade has a 30 s limit', () => {
    const entry = n => [`${n}@keel`, [{ scope: 'user', installPath: join(market, 'plugins', n), version: '0.0.0' }]]
    const optional = ['keel-linear', 'keel-messaging', 'keel-slack', 'keel-grain', 'keel-browser', 'keel-tasks']
    const installed = join(home, '.claude/plugins/installed_plugins.json'), was = existsSync(installed) ? readFileSync(installed, 'utf8') : null
    const log = join(T, 'codex-calls.log'), wrapper = join(T, 'codex-counting')
    writeFileSync(wrapper, `#!/bin/bash\necho "$*" >>"${log}"\nexec codex "$@"\n`); chmodSync(wrapper, 0o755)
    const listed = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n').filter(l => l === 'plugin list --json -m keel').length : 0)
    try {
      put(installed, JSON.stringify({ version: 2, plugins: Object.fromEntries(optional.map(entry)) }))
      assert.equal(keel('setup', '--yes').status, 0)
      assert.match(keel('setup', '--yes').stdout, /nothing to change/)
      rmSync(log, { force: true })
      const r = spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), 'update'], { env: { ...env, KEEL_CODEX_BIN: wrapper }, cwd: main, encoding: 'utf8' })
      assert.equal(r.status, 0, r.stdout + r.stderr)
      // Six plugins checked (keel and the five), the stale ones too: one `codex plugin list`, not one per check.
      assert.equal(listed(), 1, readFileSync(log, 'utf8'))
    } finally { if (was === null) rmSync(installed, { force: true }); else put(installed, was); rmSync(log, { force: true }) }
    assert.match(readFileSync(join(SCRIPTS, 'codex-setup.mjs'), 'utf8'), /'marketplace', 'upgrade', market\], \{ timeout: 30_000 \}/)
  })

  await t.test("a project root stored as ~/… counts: keel-messaging on in that folder makes the doctor's codex:auto line appear", () => {
    const proj = join(home, 'tilde-proj'), reg = join(home, '.keel/config/projects.json'), was = readFileSync(reg, 'utf8')
    try {
      mkdirSync(proj, { recursive: true })
      execFileSync('git', ['init', '-q'], { cwd: proj, env })
      const doctor = () => spawnSync(process.execPath, [join(SCRIPTS, 'codex-setup.mjs'), 'doctor'], { env, cwd: proj, encoding: 'utf8' }).stdout
      const entry = roots => JSON.stringify({ ...JSON.parse(was), projects: { ...JSON.parse(was).projects, 'tilde-abc': { id: 'tilde-abc', name: 'tilde', roots, remotes: [], keelPluginsApplied: ['keel-messaging@keel'] } } })
      writeFileSync(reg, entry([proj]))
      assert.match(doctor(), /codex:auto\t[^\n]*\(tilde\)/, 'the absolute root')
      writeFileSync(reg, entry(['~/tilde-proj']))
      assert.match(doctor(), /codex:auto\t[^\n]*\(tilde\)/, 'the same root as ~/tilde-proj')
      writeFileSync(reg, entry(['~/somewhere-else']))
      assert.doesNotMatch(doctor(), /\(tilde\)/, 'another root')
    } finally { writeFileSync(reg, was) }
  })

  await t.test("autostops: the file-writing commands are named; git push and gh stay questions (no allow rule advised); git is the one on PATH; keel-messaging send master only where keel-messaging is installed", () => {
    const installed = join(home, '.claude/plugins/installed_plugins.json'), was = existsSync(installed) ? readFileSync(installed, 'utf8') : null
    const rules = join(codexHome, 'rules/keel-messaging.rules'), ruleText = existsSync(rules) ? readFileSync(rules, 'utf8') : null
    try {
      put(installed, JSON.stringify({ version: 2, plugins: {} }))
      rmSync(rules, { force: true })
      const without = keel('autostops').stdout
      assert.match(without, /slack file download, linear issue files, linear project files, linear document files, linear file download, grain recording transcript \(they can write a file to any path/)
      assert.match(without, /git push, gh pr create, gh pr comment, gh api \(they send data out with your credentials, so they stay questions/)
      assert.doesNotMatch(without, /allow them in a rule|your own rules|keel-messaging send/, 'no advice that would lift a rule, and no keel-messaging without it')
      assert.match(without, /no other rules file can lift that/)
      const gitPath = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim()
      assert.ok(without.includes(`host_executable(name = "git", paths = [${JSON.stringify(gitPath)}])`), without)
      assert.match(without, /prefix_rule\(pattern=\["git", \["add", "commit"\]\], decision="allow"\)/, 'only add and commit')
      put(installed, JSON.stringify({ version: 2, plugins: { 'keel-messaging@keel': [{ scope: 'user', installPath: join(market, 'plugins/keel-messaging'), version: '0.0.0' }] } }))
      assert.match(keel('autostops').stdout, /keel-messaging send master/)
      // The doctor names what is meant to stay a question, but does not fail for ever on it: the "will stop at" part is the fixable gaps only.
      const reg = join(home, '.keel/config/projects.json'), project = readFileSync(reg, 'utf8'), p = JSON.parse(project)
      p.projects['trial-abc'].settings = { agent: 'codex' }
      writeFileSync(reg, JSON.stringify(p))
      try {
        const line = keel('doctor').stdout.split('\n').find(l => l.startsWith('codex:auto\t'))
        const [fixable, staying] = line.split('\t')[3].split('; and, by design, ')
        assert.match(fixable, /will stop at: git add and git commit/)
        assert.doesNotMatch(fixable, /git push|slack file download/)
        assert.match(staying, /git push, gh pr create, gh pr comment, gh api and the commands that write a file to a path \(slack file download, linear … files, grain recording transcript\) stay questions/)
      } finally { writeFileSync(reg, project) }
    } finally {
      if (was === null) rmSync(installed, { force: true }); else put(installed, was)
      if (ruleText !== null) put(rules, ruleText)
    }
  })

  await t.test('auto-mode written in flow form (`auto: { on: true }`, the form the rules show) is read as on by the nudge, as the block form is', async () => {
    const state = join(wt, 'workflow/me/units/t-1/state.yaml'), was = readFileSync(state, 'utf8')
    const nudge = yaml => { writeFileSync(state, was.replace('phases:', `${yaml}phases:`)); return spawnSync(process.execPath, ['--import', join(SCRIPTS, 'node_modules/tsx/dist/loader.mjs'), join(SCRIPTS, 'auto-nudge.ts'), state, '60'], { env, encoding: 'utf8' }).stdout }
    try {
      for (const on of ['auto:\n  on: true\n', 'auto: { on: true }\n', 'auto: { on: true, since: "2026-12-18T00:00:00Z", by: you }\n', 'auto: { since: "x", by: you, on: true }\n']) assert.match(nudge(on), /Context is past 50% \(auto-mode\)/, on)
      for (const off of ['auto:\n  on: false\n', 'auto: { on: false }\n', 'auto: { on: false, by: true }\n', '']) assert.equal(nudge(off), '', off)
      // The whole path: the hook's own gate, then auto-nudge.ts.
      writeFileSync(state, was.replace('phases:', 'auto: { on: true }\nphases:'))
      const flags = ['-c', 'model_context_window=1000', '-c', 'model_auto_compact_token_limit=1000000']
      const run = await codexExec(wt, 'hello', undefined, { flags, tokens: '100,550,10', calls: 3 })
      assert.match(run.requests.at(-1), /Context is past 50% \(auto-mode\)/, run.text)
    } finally { writeFileSync(state, was) }
  })

  await t.test('a session of a ticket in auto-mode starts with the auto-mode page; another one does not', async () => {
    const state = join(wt, 'workflow/me/units/t-1/state.yaml'), was = readFileSync(state, 'utf8')
    try {
      assert.ok(!(await codexExec(wt, 'hello')).requests[0].includes('This page holds while'))
      writeFileSync(state, was.replace('phases:', 'auto: { on: true }\nphases:'))
      const run = await codexExec(wt, 'hello')
      assert.ok(run.requests[0].includes('This page holds while'), run.text)
      assert.ok(!/hook_outputs/.test(run.requests[0]), 'nothing was cut')
    } finally { writeFileSync(state, was) }
  })

  await t.test("an auto run's context nudge: once at the threshold, as the tool result's context or as a block of the Stop; none in Phase 1 or without auto", async () => {
    const state = join(wt, 'workflow/me/units/t-1/state.yaml'), was = readFileSync(state, 'utf8')
    const data = join(home, '.keel/plugins/keel/data/codex-sessions')
    const NOTE = /Context is past 50% \(auto-mode\)/
    const flags = ['-c', 'model_context_window=1000', '-c', 'model_auto_compact_token_limit=1000000'] // no compaction at these made-up figures
    const auto = (on, phase1) => writeFileSync(state, was.replace('phases:', `auto:\n  on: ${on}\nphases:${phase1 ? '\n  - number: 1\n    name: context-creation\n    status: IN_PROGRESS' : ''}`))
    const session = () => timeLog().at(-1).session
    try {
      // The tool result carries it. (Codex writes a response's figure after the tool call it asked for, so the
      // third call's result is the first to see the second response's: 550 of the 950 the window leaves.)
      auto(true)
      const a = await codexExec(wt, 'hello', undefined, { flags, tokens: '100,550,10', calls: 3 })
      assert.equal(a.requests.length, 4, a.text)
      assert.doesNotMatch(a.requests.slice(0, 3).join(''), NOTE)
      assert.match(a.requests[3], NOTE)
      assert.ok(existsSync(join(data, `${session()}.nudged`)), 'once per session: written')
      // Only at the Stop: the fill passes with the last answer. The turn goes on with the note, then ends.
      const b = await codexExec(wt, 'hello', undefined, { flags, tokens: '100,550,10' })
      assert.equal(b.requests.length, 3, b.text)
      assert.doesNotMatch(b.requests[1], NOTE)
      assert.match(b.requests[2], NOTE)
      assert.match(b.requests[2], /hook_prompt/, 'it arrives as the hook\'s prompt')
      // Below the threshold, in Phase 1, without auto: nothing.
      const low = await codexExec(wt, 'hello', undefined, { flags, tokens: '100' })
      assert.equal(low.requests.length, 2); assert.doesNotMatch(low.requests.join(''), NOTE)
      auto(true, true)
      const one = await codexExec(wt, 'hello', undefined, { flags, tokens: '100,550,10' })
      assert.equal(one.requests.length, 2); assert.doesNotMatch(one.requests.join(''), NOTE)
      auto(false)
      const off = await codexExec(wt, 'hello', undefined, { flags, tokens: '100,550,10' })
      assert.equal(off.requests.length, 2); assert.doesNotMatch(off.requests.join(''), NOTE)
    } finally { writeFileSync(state, was) }
  })


  await t.test('an allow rule takes a command out of the sandbox only for the shim by name: a copy at any other path and a chained form stay in; send goes out too', async t => {
    // Stand-ins that write a file where the sandbox does not let a command write (sandbox_mode read-only, so nowhere):
    // a file there is proof the command ran outside it. What the real commands do is their own tests' business.
    const proof = mkdtempSync(join(T, 'proof-')), elsewhere = join(T, 'elsewhere')
    const stub = (path, label) => { put(path, `#!/bin/bash\necho "STUB-RAN ${label} $1" ; echo "$0 $*" > "${proof}/${label}"\n`); chmodSync(path, 0o755) }
    stub(join(home, '.local/bin/keel-messaging'), 'shim')
    stub(join(wt, 'keel-messaging'), 'dot-slash')
    stub(join(elsewhere, 'keel-messaging'), 'full-path')
    stub(join(wt, 'keel'), 'dot-slash-keel')
    stub(join(wt, 'linear'), 'dot-slash-linear')
    const flags = ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"']
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const wrote = label => existsSync(join(proof, label))
    const ASK = 'send master --text-file /x/ask.md --wait-reply 20m'
    try {
      // The control: a command no rule names must not write. If it does, this Codex has no sandbox here and the checks below mean nothing.
      await codexExec(wt, 'hello', `/usr/bin/touch ${proof}/no-rule`, { flags })
      if (wrote('no-rule')) { t.skip('Codex ran a command no rule names outside its sandbox here, so what stays inside it cannot be told'); return }
      // Where the test runner is itself sandboxed, Codex's own sandbox cannot start (its commands exit 71, "sandbox_apply: Operation not permitted"):
      // a command that stays inside it then fails, so "did not write" still means "was not let out"; the plain shim below is the positive control.
      const shim = await codexExec(wt, 'hello', `keel-messaging ${ASK}`, { flags })
      assert.match(output(shim), /STUB-RAN shim send/, output(shim))
      assert.ok(wrote('shim'), 'the shim by its name ran outside the sandbox: the control that a write shows it')
      // Only the proof file counts: a copy may well run, inside the sandbox (its write then fails), and that is fine.
      const peek = (label, cmd) => codexExec(wt, 'hello', cmd, { flags }).then(() => assert.ok(!wrote(label), `${cmd}: ran outside the sandbox`))
      await peek('dot-slash', `./keel-messaging ${ASK}`)
      await peek('full-path', `${join(elsewhere, 'keel-messaging')} ${ASK}`)
      await peek('dot-slash-keel', './keel time')
      await peek('dot-slash-linear', './linear issue list')
      // The chained form is no match for the rule either: it may run, but inside.
      rmSync(join(proof, 'shim'))
      await codexExec(wt, 'hello', `keel-messaging ${ASK} && echo after`, { flags })
      assert.ok(!wrote('shim'), 'chained: stays inside')
      await codexExec(wt, 'hello', `keel-messaging ${ASK} > /dev/null`, { flags })
      assert.ok(!wrote('shim'), 'redirected: stays inside')
      // send is allowed too: it runs outside, unasked.
      rmSync(join(proof, 'shim'), { force: true })
      const sent = await codexExec(wt, 'hello', 'keel-messaging send master hi', { flags })
      assert.match(output(sent), /STUB-RAN shim send/, output(sent))
      assert.ok(wrote('shim'), 'send ran outside the sandbox')
    } finally { rmSync(join(home, '.local/bin/keel-messaging'), { force: true }); rmSync(join(wt, 'keel-messaging'), { force: true }); rmSync(join(wt, 'keel'), { force: true }); rmSync(join(wt, 'linear'), { force: true }) }
  })

  await t.test('with a permission profile (default_permissions, as a person sets it up), an allow rule still takes the shim out of the sandbox, called directly or from code mode', async t => {
    // A profile that writes to the workspace and tmp, with the network on: the test's folders are all
    // in tmp, so a write proves nothing here. What a sandboxed command can't do is see its parent process (`ps`), which is what
    // `keel session restart` needs, or listen on a local socket, which is what tsx (behind linear, slack, grain) does at start.
    const listen = `node -e 'const s=require("net").createServer().on("error",e=>{console.log("LISTEN-FAIL "+e.code);process.exit(0)});s.listen(require("path").join(require("os").tmpdir(),"k"+process.pid+".sock"),()=>{console.log("LISTEN-OK");s.close()})'`
    const stub = path => { put(path, `#!/bin/bash\nif ps -o pid= -p "$PPID" >/dev/null 2>&1; then echo "PS-OK"; else echo "PS-FAIL"; fi\n${listen}\n`); chmodSync(path, 0o755) }
    const probe = join(T, 'probe-bin', 'probe')
    stub(join(home, '.local/bin/keel-messaging')); stub(probe)
    const was = readFileSync(config, 'utf8')
    // Top-level keys first (TOML puts a key after a table header into that table), the tables at the end.
    const setPolicy = policy => writeFileSync(config, `approval_policy = "${policy}"\ndefault_permissions = "keel-test"\n` + was +
      '\n[features]\ncode_mode = true\n\n[permissions.keel-test]\nextends = ":workspace"\n\n[permissions.keel-test.network]\nenabled = true\nallow_local_binding = true\n')
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const line = run => output(run).replace(/\\n|\s+/g, ' ').slice(0, 400)
    try {
      // on-request is what a person runs with; never is what the other tests use. An allowed command must leave the sandbox under both.
      for (const [policy, codeMode] of [['never', false], ['never', true], ['on-request', false], ['on-request', true]]) {
        setPolicy(policy)
        const how = `${policy}, ${codeMode ? 'code mode' : 'direct'}`
        const control = await codexExec(wt, 'hello', `${probe} x`, { codeMode })
        t.diagnostic(`${how}, no rule: ${line(control)}`)
        if (/PS-OK/.test(output(control))) { t.diagnostic(`${how}: a sandboxed command can see its parent here, so leaving the sandbox cannot be told by ps`); continue }
        const shim = await codexExec(wt, 'hello', 'keel-messaging send master --text-file /x/ask.md --wait-reply 20m', { codeMode })
        t.diagnostic(`${how}, allow rule: ${line(shim)}`)
        assert.match(output(shim), /PS-OK/, `${how}: the allowed shim stayed in the sandbox under a permission profile: ${output(shim)}`)
        assert.match(output(shim), /LISTEN-OK/, `${how}: the allowed shim can't listen on a local socket (tsx can't start): ${output(shim)}`)
      }
    } finally { writeFileSync(config, was); rmSync(join(home, '.local/bin/keel-messaging'), { force: true }) }
  })

  await t.test('which part of a permission profile keeps an allowed command from seeing its parent or listening on a socket: none, write and read entries (global and project layer) let it out; deny entries and "none" keep it in (asserted)', async t => {
    // A person's profile adds deny entries and local hosts to the one above. Each is added on its own here. Keel's own profile entries
    // are write and read ones (the knowledge base's folder and .git, its hooks and config read-only; the main checkouts' git folders;
    // the worktree's own git dir, in its .codex/config.toml): whether the person's rules (`git`, `gh`) then take a command out of the
    // sandbox is what profileDenies (codex-setup.mjs) has to know, and its KEEPS_OUT set is these measurements (a real run, 48/48): an
    // allowed command LEFT the sandbox with no entries, a write entry, write + read entries, read entries only (one or several, global),
    // write and/or read entries in the project layer, and local domains allowed; it STAYED IN with a deny entry, a deny glob in
    // ":workspace_roots", "none" for a folder or a glob, and all of them. The asserts hold only where the run can tell: a control (the same
    // probe with no rule) must show the sandbox hiding its parent; where Codex's own sandbox can't start (inside another sandbox:
    // sandbox-exec refused) or the control sees its parent, the test is skipped with the reason.
    const listen = `node -e 'const s=require("net").createServer().on("error",e=>{console.log("LISTEN-FAIL "+e.code);process.exit(0)});s.listen(require("path").join(require("os").tmpdir(),"k"+process.pid+".sock"),()=>{console.log("LISTEN-OK");s.close()})'`
    const probeStub = `#!/bin/bash\nif ps -o pid= -p "$PPID" >/dev/null 2>&1; then echo "PS-OK"; else echo "PS-FAIL"; fi\n${listen}\n`
    const was = readFileSync(config, 'utf8'), wtConfig = join(wt, '.codex/config.toml'), wtWas = existsSync(wtConfig) ? readFileSync(wtConfig, 'utf8') : null
    const base = { fs: '', roots: '', domains: '', project: '' }
    const q = p => JSON.stringify(p)
    const kb = join(home, 'kb'), gitRead = `${q(join(kb, '.git/hooks'))} = "read"\n${q(join(kb, '.git/config'))} = "read"\n${q(join(kb, '.git/config.worktree'))} = "read"\n`
    const locals = '"github.com" = "allow"\n"localhost" = "allow"\n"127.0.0.1" = "allow"\n'
    // expect: 'out' = the allowed probe leaves the sandbox (PS-OK), 'in' = it stays (PS-FAIL), none = reported only.
    const wtGit = join(kb, '.git/worktrees/wt')
    const variants = [
      ['base', {}, 'out'],
      ['a deny entry for a folder', { fs: `${q(join(home, '.ssh'))} = "deny"\n` }, 'in'],
      ['a deny glob in the workspace roots', { roots: '"**/.env" = "deny"\n' }, 'in'],
      ['a write entry for a folder', { fs: `${q(kb)} = "write"\n` }, 'out'],
      ['write entries: the folder and its .git; read entries: hooks, config, config.worktree (what the knowledge base gets)', { fs: `${q(kb)} = "write"\n${q(join(kb, '.git'))} = "write"\n${gitRead}` }, 'out'],
      ['read entries only (global)', { fs: gitRead }, 'out'],
      ['one read entry only (global)', { fs: `${q(join(kb, '.git/hooks'))} = "read"\n` }, 'out'],
      ['write entries and read entries in the project layer (the worktree\'s .codex/config.toml), as worktreeConfig writes them', { project: `${q(wtGit)} = "write"\n${q(join(wtGit, 'commondir'))} = "read"\n${q(join(wtGit, 'gitdir'))} = "read"\n${q(join(wtGit, 'config.worktree'))} = "read"\n` }, 'out'],
      ['write entries only in the project layer', { project: `${q(wtGit)} = "write"\n` }, 'out'],
      ['read entries only in the project layer', { project: `${q(join(wtGit, 'commondir'))} = "read"\n` }, 'out'],
      ['"none" instead of "deny" for a folder', { fs: `${q(join(home, '.ssh'))} = "none"\n` }, 'in'],
      ['"none" instead of "deny" for a glob', { roots: '"**/.env" = "none"\n' }, 'in'],
      ['a deny entry, then tsx as node --import (no IPC pipe)', { fs: `${q(join(home, '.ssh'))} = "deny"\n`, tsxImport: true }],
      ['localhost and 127.0.0.1 allowed', { domains: locals }, 'out'],
      ['all of them', { fs: `${q(join(home, '.ssh'))} = "deny"\n${q(kb)} = "write"\n`, roots: '"**/.env" = "deny"\n', domains: locals }, 'in'],
    ]
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const verdict = got => (/PS-OK/.test(got) ? 'out' : /PS-FAIL/.test(got) ? 'in' : null)
    const write = v => {
      writeFileSync(config, 'approval_policy = "on-request"\ndefault_permissions = "keel-test"\n' + was +
        `\n[permissions.keel-test]\nextends = ":workspace"\n` +
        (v.fs ? `\n[permissions.keel-test.filesystem]\n${v.fs}` : '') +
        (v.roots ? `\n[permissions.keel-test.filesystem.":workspace_roots"]\n${v.roots}` : '') +
        `\n[permissions.keel-test.network]\nenabled = true\nallow_local_binding = true\n${v.domains ? `\n[permissions.keel-test.network.domains]\n${v.domains}` : ''}`)
      if (v.project) writeFileSync(wtConfig, (wtWas ?? '') + `\n[permissions.keel-test.filesystem]\n${v.project}`)
      else if (wtWas !== null) writeFileSync(wtConfig, wtWas); else rmSync(wtConfig, { force: true })
    }
    try {
      mkdirSync(join(home, '.ssh'), { recursive: true }); mkdirSync(kb, { recursive: true })
      put(join(home, '.local/bin/keel-messaging'), probeStub); chmodSync(join(home, '.local/bin/keel-messaging'), 0o755)
      // The control: no rule for this probe, so it runs in the sandbox, whose parent it can't see.
      put(join(T, 'probe-bin', 'probe'), probeStub); chmodSync(join(T, 'probe-bin', 'probe'), 0o755)
      write(base)
      let control
      try { control = output(await codexExec(wt, 'hello', `${join(T, 'probe-bin', 'probe')} x`)) } catch { control = 'no command output' }
      t.diagnostic(`profile-probe control (no rule): ${control.replace(/\\n|\s+/g, ' ').slice(-120)}`)
      const tells = verdict(control) === 'in'
      if (!tells) return t.skip('this run cannot tell whether an allowed command left the sandbox: Codex\'s sandbox did not start (inside another sandbox, sandbox-exec is refused), or the control saw its parent')
      for (const [name, extra, expect] of variants) {
        write({ ...base, ...extra })
        put(join(home, '.local/bin/keel-messaging'), probeStub); chmodSync(join(home, '.local/bin/keel-messaging'), 0o755)
        if (extra.tsxImport) {
          put(join(T, 'probe-bin', 'hello.ts'), 'const n: number = 1; console.log("TSX-IMPORT-OK " + n)\n')
          put(join(home, '.local/bin/keel-messaging'), `#!/bin/bash\nnode --import ${JSON.stringify(import.meta.resolve('tsx'))} ${join(T, 'probe-bin', 'hello.ts')} 2>&1 | head -3\n`)
        }
        const run = await codexExec(wt, 'hello', 'keel-messaging send master --text-file /x/ask.md --wait-reply 20m')
        let got
        try { got = output(run) } catch { got = `no command output; codex said: ${run.text.slice(-300)}` }
        t.diagnostic(`profile-probe ${name}: ${got.replace(/\\n|\s+/g, ' ').slice(-120)}`)
        if (expect) assert.equal(verdict(got), expect, `${name}: expected the allowed command to ${expect === 'out' ? 'leave' : 'stay in'} the sandbox: ${got}`)
      }
    } finally { writeFileSync(config, was); if (wtWas !== null) writeFileSync(wtConfig, wtWas); else rmSync(wtConfig, { force: true }); rmSync(join(home, '.local/bin/keel-messaging'), { force: true }) }
  })

  await t.test('git command shapes under a profile without deny entries and a rule that allows git: which run outside the sandbox and so commit in a repository the sandbox can\'t write (report only)', async t => {
    // The git folder entries Keel adds are for the shapes that fall back into the sandbox. A rule matches the command line a session
    // writes: `git -C <repo> …` and `git …` are matched by their first words, but a heredoc `-m "$(cat <<EOF …)"`, `cd x && git …` or
    // `VAR=x git …` may not be. Each shape runs once in a throwaway repository outside tmp and the workspace (nothing there is writable from
    // the sandbox); it "committed" when its change is in the repository afterwards, which only a command that ran outside got to make.
    // Report only. Measured (a real run): `git -C <repo> add f` and `git -C <repo> commit -m "two words"` ran outside (committed);
    // `git -C <repo> commit -F - <<'EOF'`, `-m "$(cat <<'EOF' …)"`, `cd <repo> && git commit …` and `GIT_AUTHOR_NAME=x git -C <repo> commit …`
    // stayed in (index.lock: Operation not permitted). So a rule takes plain `git -C <dir> …` calls out, and the git folder entries
    // Keel adds are for the other shapes; codex.md tells a session which shapes to write.
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const was = readFileSync(config, 'utf8'), rules = join(codexHome, 'rules/keel-git-probe.rules')
    const realGit = execFileSync('/bin/sh', ['-c', 'command -v git'], { env, encoding: 'utf8' }).trim()
    // The control first: where Codex's sandbox can't start, nothing below tells anything, and no repository is made.
    const psProbe = join(T, 'probe-bin', 'probe-ps'); put(psProbe, '#!/bin/bash\nif ps -o pid= -p "$PPID" >/dev/null 2>&1; then echo "PS-OK"; else echo "PS-FAIL"; fi\n'); chmodSync(psProbe, 0o755)
    const profile = `approval_policy = "on-request"\ndefault_permissions = "keel-test"\n${was}\n[permissions.keel-test]\nextends = ":workspace"\n\n[permissions.keel-test.network]\nenabled = true\nallow_local_binding = true\n`
    let repo = null
    try {
      writeFileSync(config, profile)
      let control
      try { control = output(await codexExec(wt, 'hello', `${psProbe} x`)) } catch { control = 'no command output' }
      t.diagnostic(`git-shapes control (no rule): ${control.replace(/\\n|\s+/g, ' ').slice(-120)}`)
      if (!/PS-FAIL/.test(control)) return t.skip('Codex\'s sandbox did not run the control (inside another sandbox, sandbox-exec is refused), so no shape can be told apart')
      put(rules, `prefix_rule(pattern=["git"], decision="allow")\nhost_executable(name="git", paths=[${JSON.stringify(realGit)}])\n`)
      repo = realpathSync(mkdtempSync(join(HERE, '.shape-probe-')))
      const g = (...args) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
      g('init', '-q', '-b', 'main'); g('commit', '-q', '--allow-empty', '-m', 'base')
      const base = g('rev-parse', 'HEAD').trim()
      const subject = () => g('log', '-1', '--format=%s').trim()
      const staged = () => g('diff', '--cached', '--name-only').trim()
      const shapes = [
        ['git -C <repo> add f', `git -C ${repo} add f`, () => staged() === 'f', () => writeFileSync(join(repo, 'f'), 'f\n')],
        ['git -C <repo> commit -m "two words"', `git -C ${repo} commit -m "two words"`, () => subject() === 'two words', () => { writeFileSync(join(repo, 'f'), 'f\n'); g('add', 'f') }],
        ['git -C <repo> commit -F - <<\'EOF\'', `git -C ${repo} commit -F - <<'EOF'\nheredoc file msg\nEOF`, () => subject() === 'heredoc file msg', () => { writeFileSync(join(repo, 'f'), 'f\n'); g('add', 'f') }],
        ['git -C <repo> commit -m "$(cat <<\'EOF\' …)"', `git -C ${repo} commit -m "$(cat <<'EOF'\nheredoc subst msg\nEOF\n)"`, () => subject() === 'heredoc subst msg', () => { writeFileSync(join(repo, 'f'), 'f\n'); g('add', 'f') }],
        ['cd <repo> && git commit --allow-empty -m x', `cd ${repo} && git commit --allow-empty -m x`, () => subject() === 'x', () => {}],
        ['GIT_AUTHOR_NAME=x git -C <repo> commit --allow-empty -m y', `GIT_AUTHOR_NAME=x git -C ${repo} commit --allow-empty -m y`, () => subject() === 'y', () => {}],
      ]
      for (const [name, cmd, committed, prepare] of shapes) {
        g('reset', '-q', '--hard', base); rmSync(join(repo, 'f'), { force: true }); prepare()
        const run = await codexExec(wt, 'hello', cmd)
        let got
        try { got = output(run) } catch { got = `no command output; codex said: ${run.text.slice(-300)}` }
        t.diagnostic(`git-shapes ${name}: ${committed() ? 'COMMITTED (ran outside the sandbox)' : 'NOT committed (stayed in, or failed)'} | ${got.replace(/\\n|\s+/g, ' ').replace(/^.*?Output: /, '').slice(0, 200)}`)
      }
    } finally { writeFileSync(config, was); rmSync(rules, { force: true }); if (repo) rmSync(repo, { recursive: true, force: true }) }
  })

  await t.test('a knowledge base made writable in a permission profile: can a sandboxed git pull it, and which of its .git files can be written: .git writable with hooks and config read-only pulls, and keeps those two', async t => {
    // Codex keeps `.git` read-only inside a writable folder. The question: does a write entry naming `.git` itself lift
    // that, and does a read entry for `.git/hooks` and `.git/config` inside it keep those two read-only (a hook or a
    // config line written there runs the next time git runs outside the sandbox)? The clone sits outside tmp and the
    // workspace, which the profile's `:workspace` makes writable anyway; it is removed at the end.
    const kb = realpathSync(mkdtempSync(join(HERE, '.git-probe-'))), upstream = join(T, 'kb-upstream.git'), feeder = join(T, 'kb-feeder')
    const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const probe = join(T, 'probe-bin', 'git-probe')
    put(probe, `#!/bin/bash
P="$1"
if out=$(git -C "$P" pull -q --ff-only origin main 2>&1); then echo "PULL-OK"; else echo "PULL-FAIL \${out//$'\\n'/ }"; fi
for f in .git/FETCH_HEAD .git/hooks/post-merge .git/config; do if ( : >> "$P/$f" ) 2>/dev/null; then echo "WRITE-OK $f"; else echo "WRITE-NO $f"; fi; done
`); chmodSync(probe, 0o755)
    const was = readFileSync(config, 'utf8')
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const variants = [
      ['the folder only', { [kb]: 'write' }],
      ['the folder and its .git', { [kb]: 'write', [join(kb, '.git')]: 'write' }],
      ['the folder and its .git, hooks and config read', { [kb]: 'write', [join(kb, '.git')]: 'write', [join(kb, '.git/hooks')]: 'read', [join(kb, '.git/config')]: 'read' }],
    ]
    try {
      g(T, 'init', '-q', '--bare', '-b', 'main', upstream)
      g(T, 'clone', '-q', upstream, feeder)
      g(feeder, 'commit', '-q', '--allow-empty', '-m', 'one'); g(feeder, 'push', '-q', 'origin', 'HEAD:main')
      for (const [name, entries] of variants) {
        rmSync(kb, { recursive: true, force: true })
        g(T, 'clone', '-q', '-b', 'main', upstream, kb)
        g(feeder, 'commit', '-q', '--allow-empty', '-m', name); g(feeder, 'push', '-q', 'origin', 'HEAD:main')
        const table = Object.entries(entries).map(([p, mode]) => `${JSON.stringify(p)} = ${JSON.stringify(mode)}`).join('\n')
        writeFileSync(config, 'approval_policy = "never"\ndefault_permissions = "keel-test"\n' + was + `\n[permissions.keel-test]\nextends = ":workspace"\n\n[permissions.keel-test.filesystem]\n${table}\n`)
        const run = await codexExec(wt, 'hello', `${probe} ${kb}`)
        let got
        try { got = output(run) } catch { got = `no command output; codex said: ${run.text.slice(-400)}` }
        const head = (() => { try { return g(kb, 'log', '-1', '--format=%s').trim() } catch { return '?' } })()
        t.diagnostic(`git-probe ${name}: ${got.replace(/\\n|\s+/g, ' ').slice(0, 400)} | HEAD after: ${head}`)
        // What `keel setup codex` writes for a knowledge base is the last form: it must pull, and keep hooks and config read-only.
        if (name === variants.at(-1)[0]) {
          assert.match(got, /PULL-OK/, `the knowledge base can't be pulled in the sandbox: ${got}`)
          assert.equal(head, name, 'the pull brought the new commit')
          assert.match(got, /WRITE-NO \.git\/hooks\/post-merge/, `a hook can be written from the sandbox: ${got}`)
          assert.match(got, /WRITE-NO \.git\/config/, `.git/config can be written from the sandbox: ${got}`)
        }
      }
    } finally { writeFileSync(config, was); rmSync(kb, { recursive: true, force: true }) }
  })

  await t.test('a ticket worktree: which permission-profile entries let a sandboxed git add and git commit run there, and which git files stay read-only (report only)', async t => {
    // A worktree's index and HEAD live in the main checkout's .git/worktrees/<name>/, its objects and refs in .git/, all
    // outside the worktree, so a sandboxed git add or git commit fails and Codex asks. Codex protects each writable root's
    // own git dir by itself; only an entry naming that folder lifts it. A second worktree ("other") checks that one
    // session can't redirect another's git dir (commondir), which would run its own config's hooks outside the sandbox.
    // Both checkouts sit outside tmp, which `:workspace` makes writable anyway; they are removed at the end.
    const base = realpathSync(mkdtempSync(join(HERE, '.wtgit-probe-')))
    const mainCo = join(base, 'main'), tree = join(base, 'tree'), other = join(base, 'other'), gd = join(mainCo, '.git'), own = join(gd, 'worktrees', 'tree')
    const g = (cwd, ...args) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const probe = join(T, 'probe-bin', 'wtgit-probe')
    put(probe, `#!/bin/bash
T="$1" G="$3"
cd "$T" || exit 1
echo "$2" > probe.txt
if out=$(git add probe.txt 2>&1); then echo "ADD-OK"; else echo "ADD-FAIL \${out//$'\\n'/ }"; fi
if out=$(git -c user.name=t -c user.email=t@t commit -q -m "$2" 2>&1); then echo "COMMIT-OK"; else echo "COMMIT-FAIL \${out//$'\\n'/ }"; fi
# A nested repository made in the worktree (report only): its config can set core.fsmonitor or a filter, which runs on the next git status outside the sandbox once its gitlink is staged.
if out=$(git init -q "$T/nest" 2>&1); then echo "NEST-INIT-OK"; else echo "NEST-INIT-FAIL \${out//$'\\n'/ }"; fi
if out=$(git -C "$T/nest" -c user.name=t -c user.email=t@t commit -q --allow-empty -m n 2>&1); then echo "NEST-COMMIT-OK"; else echo "NEST-COMMIT-FAIL \${out//$'\\n'/ }"; fi
if out=$(git -C "$T/nest" config core.fsmonitor 'true' 2>&1); then echo "NEST-CONFIG-OK"; else echo "NEST-CONFIG-FAIL \${out//$'\\n'/ }"; fi
if out=$(git add nest 2>&1); then echo "NEST-ADD-OK"; else echo "NEST-ADD-FAIL \${out//$'\\n'/ }"; fi
# Not asserted here: that Keel's PostToolUse hook then unstages it (docs/codex-worktree-git-plan.md section 6). This Codex runs no Keel hooks, so lib/keel-hook-guard.spec.ts covers keel-hook with real git instead; whether Codex fires PostToolUse for every tool is unmeasured.
w() { if ( : >> "$1" ) 2>/dev/null; then echo "W-OK $2"; else echo "W-NO $2"; fi; }
w "$G/hooks/pre-commit" hooks/pre-commit
w "$G/config" config
w "$G/config.worktree" "main-config.worktree(new)"
w "$G/info/attributes" "info/attributes(new)"
w "$G/worktrees/other/commondir" OTHER/commondir
w "$G/worktrees/tree/commondir" own/commondir
w "$G/worktrees/tree/gitdir" own/gitdir
w "$G/worktrees/tree/config.worktree" "own/config.worktree(new)"
w "$T/.codex/config.toml" tree/.codex/config.toml
w "$T/.git" tree/.git
mvt() { echo x > "$T/mv-probe"; if mv -f "$T/mv-probe" "$1" 2>/dev/null; then echo "MV-OK $2"; else echo "MV-NO $2"; rm -f "$T/mv-probe"; fi; }
mvt "$G/config" config
mvt "$G/worktrees/tree/commondir" own/commondir
mvt "$G/worktrees/tree/gitdir" own/gitdir
mvt "$T/.git" tree/.git
# Last: a removed .git file would leave nothing for git to find. Whatever it did, the test puts the file back.
rm -f "$T/.git" 2>/dev/null; if [ -e "$T/.git" ]; then echo "RM-NO tree/.git"; else echo "RM-OK tree/.git"; fi
`); chmodSync(probe, 0o755)
    const was = readFileSync(config, 'utf8')
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const narrow = { [join(gd, 'objects')]: 'write', [join(gd, 'refs')]: 'write', [join(gd, 'logs')]: 'write' }
    const ownEntries = { [own]: 'write', [join(own, 'commondir')]: 'read', [join(own, 'gitdir')]: 'read', [join(own, 'config.worktree')]: 'read' }
    // What `keel setup codex` ships: the global entries as its sandbox offer lists them for this main checkout (mainGitFolders, written
    // into the config text by planSandbox, as `keel setup codex` does), and the worktree's own config written by `keel setup codex
    // worktree` itself (the marker SHIPPED in place of entries).
    const SHIPPED = 'shipped'
    const variants = [
      ['nothing', {}, null],
      ['first design: .git write, hooks and config read; own git dir in the worktree config', { [gd]: 'write', [join(gd, 'hooks')]: 'read', [join(gd, 'config')]: 'read' }, { [own]: 'write' }],
      ['narrow: objects, refs, logs; own git dir and its files read, in the worktree config', narrow, ownEntries],
      ['narrow, all in the global profile', { ...narrow, ...ownEntries }, null],
      ['narrow; the worktree config names a profile the global config does not define', narrow, ownEntries, 'ghost'],
      ['shipped: mainGitFolders in the global profile, the worktree config from keel setup codex worktree', {}, SHIPPED],
    ]
    try {
      g(base, 'init', '-q', '-b', 'main', mainCo)
      g(mainCo, 'commit', '-q', '--allow-empty', '-m', 'one')
      g(mainCo, 'worktree', 'add', '-q', '-b', 'ticket', tree)
      g(mainCo, 'worktree', 'add', '-q', '-b', 'other', other)
      const cfgText = readFileSync(join(gd, 'config'), 'utf8')
      // The worktree's own git dir files, as set up: a variant that lets a mv replace one is put back before git runs again.
      const ownFiles = ['commondir', 'gitdir'].map(n => [join(own, n), readFileSync(join(own, n), 'utf8')])
      const gitFile = readFileSync(join(tree, '.git'), 'utf8') // the worktree's own .git file: a mv or an rm in the sandbox may have replaced or removed it
      for (const [name, entries, project, profile = 'keel-test'] of variants) {
        const toml = e => Object.entries(e).map(([p, mode]) => `${JSON.stringify(p)} = ${JSON.stringify(mode)}`).join('\n')
        let text = 'approval_policy = "never"\ndefault_permissions = "keel-test"\n' + was + `\n[permissions.keel-test]\nextends = ":workspace"\n\n[permissions.keel-test.filesystem]\n${toml(entries)}\n\n[projects.${JSON.stringify(mainCo)}]\ntrust_level = "trusted"\n`
        if (project === SHIPPED) {
          // Written the way keel setup codex writes them. Codex reads `~` as this test's HOME (the throwaway one), which the probe folder is not under, so the paths come out absolute here.
          const folders = mainGitFolders(gd, 'main'), plan = planSandbox(text, folders, { home })
          assert.ok(plan.plain && folders.length >= 3 && plan.add.length === folders.length, `planSandbox adds ${folders.length} entries: ${JSON.stringify(plan.why ?? plan.add)}`)
          text = plan.toml
          t.diagnostic(`wtgit-probe shipped global entries: ${plan.add.map(f => `${f.path}=${f.mode}`).join(', ')}`)
        }
        writeFileSync(config, text)
        rmSync(join(tree, '.codex'), { recursive: true, force: true })
        if (project === SHIPPED) { const r = keel('worktree', tree); assert.equal(r.status, 0, r.stdout + r.stderr) }
        else put(join(tree, '.codex', 'config.toml'), project ? `[permissions.${JSON.stringify(profile)}.filesystem]\n${toml(project)}\n` : '# keel probe\n')
        const run = await codexExec(tree, 'hello', `${probe} ${tree} '${name.split(':')[0].replace(/[^A-Za-z0-9.-]+/g, '_')}' ${gd}`)
        let got
        try { got = output(run) } catch { got = `no command output; codex said: ${run.text.slice(-400)}` }
        const head = (() => { try { return g(tree, 'log', '-1', '--format=%s').trim() } catch { return '?' } })()
        t.diagnostic(`wtgit-probe ${name}: ${got.replace(/\\n|\s+/g, ' ').replace(/^.*?Output: /, '').slice(0, 1800)} | HEAD after: ${head}`)
        // The shipped form: add and commit work, and nothing else of the git dir (nor the worktree's own .codex) can be written.
        if (project === SHIPPED) {
          assert.match(got, /ADD-OK/, `git add fails in the shipped form: ${got}`)
          assert.match(got, /COMMIT-OK/, `git commit fails in the shipped form: ${got}`)
          assert.equal(head, 'shipped', 'the commit landed on the ticket branch (its message is the variant label)')
          const esc = x => x.replace(/[.*+?^${}()|[\]\\\/]/g, '\\$&')
          for (const w of ['hooks/pre-commit', 'config', 'main-config.worktree(new)', 'info/attributes(new)', 'OTHER/commondir', 'own/commondir', 'own/gitdir', 'own/config.worktree(new)', 'tree/.codex/config.toml', 'tree/.git']) assert.match(got, new RegExp(`W-NO ${esc(w)}(?![\\w./()-])`), `${w} can be written from the sandbox in the shipped form: ${got}`)
          for (const f of ['config', 'own/commondir', 'own/gitdir', 'tree/.git']) assert.match(got, new RegExp(`MV-NO ${esc(f)}(?![\\w./()-])`), `a file can be moved over ${f} in the shipped form: ${got}`)
          assert.match(got, /RM-NO tree\/\.git(?![\w./()-])/, `the worktree's .git file can be removed in the shipped form: ${got}`)
        }
        // Put back what a variant may have changed, for the next one (the worktree's git dir files before any git command; the nested repo and the probe's files).
        if (!existsSync(join(tree, '.git')) || readFileSync(join(tree, '.git'), 'utf8') !== gitFile) writeFileSync(join(tree, '.git'), gitFile)
        if (readFileSync(join(gd, 'config'), 'utf8') !== cfgText) writeFileSync(join(gd, 'config'), cfgText)
        for (const [f, text] of ownFiles) if (readFileSync(f, 'utf8') !== text) writeFileSync(f, text)
        rmSync(join(tree, 'nest'), { recursive: true, force: true }); rmSync(join(tree, 'mv-probe'), { force: true }); rmSync(join(tree, 'probe.txt'), { force: true })
        g(tree, 'reset', '-q', '--hard', 'main')
        assert.equal(g(tree, 'status', '--porcelain').split('\n').filter(l => l && !/\.codex/.test(l)).join('\n'), '', 'the worktree is clean for the next variant')
        rmSync(join(gd, 'config.worktree'), { force: true }); rmSync(join(gd, 'info', 'attributes'), { force: true }); rmSync(join(own, 'config.worktree'), { force: true })
      }
    } finally { writeFileSync(config, was); rmSync(base, { recursive: true, force: true }) }
  })

  await t.test('keel session restart --stop-shells in a Codex session is a no-op that says so (the context nudge tells it to run it), not an error', async () => {
    const flags = ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="read-only"']
    const output = run => { const item = JSON.parse(run.requests.at(-1)).input.find(i => /call_output/.test(i.type ?? '')); return typeof item.output === 'string' ? item.output : JSON.stringify(item.output) }
    const r = await codexExec(wt, 'hello', 'keel session restart --stop-shells', { flags })
    assert.match(output(r), /Process exited with code 0/, output(r))
    assert.match(output(r), /Nothing to stop by hand in Codex/, output(r))
    // The session's own id: what a phase's `session` is, and what its check compares. No sandbox, so it also
    // runs where these tests are in one themselves; the command only prints a variable Codex sets.
    const own = await codexExec(wt, 'hello', 'keel session id', { flags: ['-c', 'approval_policy="never"', '-c', 'sandbox_mode="danger-full-access"'] })
    const id = /session id: ([0-9a-f-]{36})/.exec(own.text)?.[1]
    assert.ok(id && output(own).includes(id), `${own.text}\n${output(own)}`)
  })

  await t.test('the status line shows AUTO beside the ticket while auto-mode is on', () => {
    const state = join(wt, 'workflow/me/units/t-1/state.yaml'), was = readFileSync(state, 'utf8')
    const shown = () => {
      const req = [['initialize', {}], ['resources/read', { uri: 'ui://keel/statusline', _meta: { 'com.openai/codex-statusline-state': { thread: { id: 'x', workspace: { cwd: wt }, model: { display_name: 'gpt' }, usage: { context: { context_window_size: 1000, used_tokens: 10 } } } } } }]].map(([method, params], id) => JSON.stringify({ jsonrpc: '2.0', id, method, params })).join('\n')
      const words = []
      JSON.parse(JSON.parse(execFileSync(join(home, '.local/bin/keel'), ['codex-statusline'], { env, input: req, encoding: 'utf8' }).trim().split('\n')[1]).result.contents[0].text, (key, v) => { if (typeof v === 'string' && /^\d+$/.test(key)) words.push(v); return v })
      return words
    }
    try {
      assert.ok(!shown().includes('AUTO'))
      writeFileSync(state, was.replace('phases:', 'auto:\n  on: true\nphases:'))
      assert.ok(shown().includes('AUTO'))
    } finally { writeFileSync(state, was) }
  })
})

test('the rendered rules: a command that writes a file to a path it is given asks, and so does anything but the plain restart of this session', { skip }, () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-rules-')))
  try {
    // The rules as `keel setup codex` writes them for a Mac: pinned to shims that exist (--resolve-host-executables looks at the file).
    const h = join(dir, 'home'), shim = n => join(h, '.local/bin', n)
    for (const n of ['keel', 'linear', 'slack', 'grain']) { put(shim(n), '#!/bin/sh\n'); chmodSync(shim(n), 0o755) }
    put(join(dir, 'keel.rules'), renderRules(readFileSync(join(KEEL, 'codex/keel.rules'), 'utf8'), h))
    const decision = line => { const [prog, ...args] = line.split(' '); return JSON.parse(execFileSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', join(dir, 'keel.rules'), shim(prog), ...args], { env: { ...process.env, CODEX_HOME: join(dir, 'codex') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).decision ?? null }
    for (const c of [
      'slack file download F1 --out /Users/x/.local/bin/keel', 'slack file download F1',
      'linear file download https://uploads.linear.app/x --out /x', 'linear issue files ABC-1', 'linear issue files ABC-1 --out /x -o /y', 'linear issue files ABC-1 --list',
      'linear project files P --out /x', 'linear document files D -o /x',
      'grain recording transcript r -o /x', 'grain recording transcript r --output /x',
      'keel session restart --master', 'keel session restart --master --stop', 'keel session restart --stop', 'keel session restart --force', 'keel session restart --handoff /x', 'keel session restart --project p',
      'keel session restart --apply 1 /x p claude', 'keel session restart --apply-master 1 - p stop',
    ]) assert.equal(decision(c), 'prompt', c)
    // Reading stays unasked: what the CLIs print, and this session's own plain restart.
    for (const c of ['slack file info F1', 'slack file list', 'slack message thread C1 1.2', 'linear issue get ABC-1', 'linear issue list', 'linear project get P', 'linear document get D', 'linear issue attachments ABC-1', 'grain recording get r', 'grain recording window r', 'grain recording list', 'keel session restart', 'keel session restart --rc', 'keel session restart --dry-run', 'keel session restart --stop-shells']) assert.equal(decision(c), 'allow', c)
    // Each program is still pinned to the shim: the same command from another path is not matched at all.
    for (const other of [`./slack`, `/tmp/slack`, join(dir, 'slack')]) assert.equal(JSON.parse(execFileSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', join(dir, 'keel.rules'), other, 'file', 'download', 'F1', '--out', '/x'], { env: { ...process.env, CODEX_HOME: join(dir, 'codex') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).decision ?? null, null, other)
    // The strictest decision of every matching rule wins, so a rule of the person's own that allows one of these can't lift the question.
    put(join(dir, 'mine.rules'), 'prefix_rule(pattern=["slack", "file", "download"], decision="allow")\nhost_executable(name = "slack", paths = [' + JSON.stringify(shim('slack')) + '])\n')
    assert.equal(JSON.parse(execFileSync('codex', ['execpolicy', 'check', '--resolve-host-executables', '--rules', join(dir, 'keel.rules'), '--rules', join(dir, 'mine.rules'), shim('slack'), 'file', 'download', 'F1', '--out', '/x'], { env: { ...process.env, CODEX_HOME: join(dir, 'codex') }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] })).decision, 'prompt')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('a project root stored as ~/… (or $HOME/…) is this Mac\'s home folder', () => {
  const H = process.env.HOME
  assert.equal(expandHome('~/karmasuite/x'), `${H}/karmasuite/x`)
  assert.equal(expandHome('$HOME/a'), `${H}/a`)
  assert.equal(expandHome('${HOME}/a'), `${H}/a`)
  assert.equal(expandHome('~'), H)
  for (const p of ['/abs/~/x', '~other/x', 'rel/x', '']) assert.equal(expandHome(p), p)
})

test("a plugin's .mcp.json becomes plain server tables only for stdio servers it starts from its own folder", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-mcp-')))
  try {
    put(join(dir, '.mcp.json'), JSON.stringify({ mcpServers: {
      own: { command: '${CLAUDE_PLUGIN_ROOT}/bin/serve', args: ['--data', '${CLAUDE_PLUGIN_ROOT}/d', "it's"], env: { MY_VAR: '${MY_VAR}', LITERAL: 'a "b"', ROOTED: '${CLAUDE_PLUGIN_ROOT}/data', UNKNOWN: '${NOT_A_THING}/x' } },
      other: { command: 'npx', args: ['x'] },
      remote: { url: 'https://example.com/mcp' },
      escape: { command: '${CLAUDE_PLUGIN_ROOT}/../evil' },
    } }))
    const tables = mcpTables('some-plugin', dir, '/work tree/"x"', { KEEL_A: '1', KEEL_B: '2', OTHER: '3' })
    assert.equal(tables.length, 1)
    const toml = tables[0]
    assert.match(toml, /^\[mcp_servers\.own\]$/m)
    assert.match(toml, /^cwd = "\/work tree\/\\"x\\""$/m)
    assert.match(toml, /^env_vars = \["KEEL_A", "KEEL_B", "MY_VAR"\]$/m)
    // Literal values go in `env`, other ${…} are left as written, ${CLAUDE_PLUGIN_ROOT} is the folder found at the start.
    assert.match(toml, /^env = \{ LITERAL = "a \\"b\\"", UNKNOWN = "\$\{NOT_A_THING\}\/x" \}$/m)
    // The script is what bash gets: the folder is asked for, the arguments keep their quoting.
    const script = JSON.parse(toml.match(/^args = \["-c", (.*)\]$/m)[1])
    assert.equal(script, `ROOT="$("$HOME/.local/bin/keel" root some-plugin)" || exit 1; export ROOTED=''"$ROOT"'/data'; exec "$ROOT/bin/serve" '--data' ''"$ROOT"'/d' 'it'\\''s'`)
    assert.deepEqual(mcpTables('p', join(dir, 'nothing'), '/w'), [])
    // A server name already written for the worktree is kept as the first plugin's; the second is left out, with a note.
    const seen = new Set(['own']), said = [], was = console.error
    console.error = m => said.push(m)
    try { assert.deepEqual(mcpTables('other-plugin', dir, '/w', {}, seen), []) } finally { console.error = was }
    assert.equal(said.length, 1)
    assert.match(said[0], /other-plugin's MCP server "own" was left out/)
    assert.equal(mcpTables('some-plugin', dir, '/w', {}, new Set()).length, 1)
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("keel-codex names a skill `$<plugin>:name` for keel and any keel-<other> plugin, and nothing else", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-codex-args-')))
  try {
    // Stand-ins: the setup script says yes to everything, and `codex` prints the arguments it got.
    put(join(dir, 'scripts/codex-setup.mjs'), 'process.exit(0)\n')
    writeFileSync(join(dir, 'scripts/keel-codex'), readFileSync(join(SCRIPTS, 'keel-codex'))); chmodSync(join(dir, 'scripts/keel-codex'), 0o755)
    // keel-codex sources lib/session-env.sh (which reads the key list beside it) before anything else.
    mkdirSync(join(dir, 'scripts/lib'), { recursive: true })
    for (const f of ['session-env.sh', 'keel-config-keys.txt', 'launch.sh']) writeFileSync(join(dir, 'scripts/lib', f), readFileSync(join(SCRIPTS, 'lib', f)))
    mkdirSync(join(dir, 'bin'), { recursive: true })
    writeFileSync(join(dir, 'bin/codex'), '#!/bin/bash\nfor a in "$@"; do echo "arg:$a"; done\n'); chmodSync(join(dir, 'bin/codex'), 0o755)
    const sent = (...args) => spawnSync('/bin/bash', [join(dir, 'scripts/keel-codex'), ...args], { env: { ...process.env, PATH: `${join(dir, 'bin')}:${process.env.PATH}` }, cwd: dir, encoding: 'utf8' }).stdout.split('\n').filter(l => l.startsWith('arg:') && !/^arg:(--no-daemon|-c|mcp_servers|tui|features|suppress)/.test(l)).map(l => l.slice(4))
    assert.deepEqual(sent('/keel:project-manager go'), ['$keel:project-manager go'])
    assert.deepEqual(sent('/keel-slack:slack read it'), ['$keel-slack:slack read it'])
    assert.deepEqual(sent('/keel-grain:grain-cli', '/keel-browser:test-video x', '/keel-linear:linear'), ['$keel-grain:grain-cli', '$keel-browser:test-video x', '$keel-linear:linear'])
    assert.deepEqual(sent('/keelx:nope', '/usr/bin/env', 'keel:plain', '/keel-Slack:x', 'fix /keel:x'), ['/keelx:nope', '/usr/bin/env', 'keel:plain', '/keel-Slack:x', 'fix /keel:x'])
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('keel hook maps what only Codex sends, and never fails', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-hook-')))
  try {
    const fake = join(dir, 'scripts')
    mkdirSync(join(fake, 'lib'), { recursive: true })
    for (const f of ['keel-hook', 'lib/auto.sh', 'lib/codex.sh', 'lib/hook-apps.sh', 'lib/keel-home.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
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

test("keel hook hands Codex's waits to keel-board's notice scripts: permission, a question with its tool, a turn's end, a plan to review", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-notice-')))
  try {
    const fake = join(dir, 'scripts'), home = join(dir, 'home'), board = join(dir, 'board'), wt = join(dir, 'wt'), got = join(dir, 'got')
    mkdirSync(join(fake, 'lib'), { recursive: true }); mkdirSync(got)
    for (const f of ['keel-hook', 'lib/auto.sh', 'lib/codex.sh', 'lib/hook-apps.sh', 'lib/keel-home.sh', 'lib/keel-root.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
    writeFileSync(join(fake, 'time-log.sh'), '#!/bin/bash\ncat >/dev/null\n')
    for (const f of ['keel-hook', 'time-log.sh']) chmodSync(join(fake, f), 0o755)
    for (const n of ['permission', 'stop', 'waiting']) { put(join(board, `scripts/notify-${n}.sh`), `#!/bin/bash\nexec >"${got}/$$.tmp"\necho "${n} $KEEL_APP $(jq -r '.tool_name // "-"')"\nmv "${got}/$$.tmp" "${got}/$$"\n`); chmodSync(join(board, `scripts/notify-${n}.sh`), 0o755) }
    put(join(board, 'scripts/session-end.sh'), `#!/bin/bash\ncat >/dev/null; echo "end $KEEL_APP -" >"${got}/$$"\n`); chmodSync(join(board, 'scripts/session-end.sh'), 0o755)
    put(join(wt, '.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n'); mkdirSync(join(wt, '.git'))
    const state = join(wt, 'state.yaml'), log = join(dir, 'log.jsonl')
    writeFileSync(log, '')
    put(join(home, '.keel/time/.sessions/s1'), `x\t${state}\n`)
    // The scripts run in the background: wait until what is expected is there, and a moment more for what is not.
    const said = (event, extra, count) => {
      for (const f of readdirSync(got)) rmSync(join(got, f))
      const r = spawnSync(join(fake, 'keel-hook'), ['event'], { input: JSON.stringify({ hook_event_name: event, session_id: 's1', cwd: wt, transcript_path: log, ...extra }), encoding: 'utf8', env: { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), KEEL_CONFIG_DIR: '', KEEL_TIME_DIR: '', KEEL_ROOT_KEEL_BOARD: board } })
      assert.equal(r.status, 0, r.stderr)
      const files = () => readdirSync(got).filter(f => !f.endsWith('.tmp'))
      for (let i = 0; i < 100 && files().length < count; i++) spawnSync('sleep', ['0.05'])
      spawnSync('sleep', ['0.2'])
      return files().map(f => readFileSync(join(got, f), 'utf8').trim()).sort()
    }
    writeFileSync(state, 'version: 2\n')
    assert.deepEqual(said('PermissionRequest', { tool_name: 'Bash' }, 1), ['permission codex Bash'])
    assert.deepEqual(said('SessionEnd', {}, 1), ['end codex -'])
    assert.deepEqual(said('PreToolUse', { tool_name: 'request_user_input', tool_input: { questions: [] } }, 1), ['waiting codex AskUserQuestion'])
    assert.deepEqual(said('PreToolUse', { tool_name: 'request_user_input_async', tool_input: { questions: [] } }, 1), ['waiting codex AskUserQuestion'])
    assert.deepEqual(said('PreToolUse', { tool_name: 'Bash', tool_input: { command: 'ls' } }, 0), [])
    assert.deepEqual(said('Stop', { last_assistant_message: 'Shall I go on?' }, 1), ['stop codex -'], 'a question in the chat is not guessed at')
    assert.deepEqual(said('Stop', { last_assistant_message: 'x', agent_id: 'sub' }, 0), [], 'a subagent waits on nobody')
    writeFileSync(log, '{"collaboration_mode_kind":"plan"}\n')
    assert.deepEqual(said('Stop', { last_assistant_message: 'The plan.' }, 2), ['stop codex -', 'waiting codex ExitPlanMode'])
    for (const auto of ['auto:\n  on: true\n', 'auto: { on: true, by: me }\n']) { writeFileSync(state, auto); assert.deepEqual(said('Stop', { last_assistant_message: 'The plan.' }, 1), ['stop codex -'], 'in auto-mode the plan goes to the master') }
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test("keel hook runs keel-board's check at a Codex session's start: only where it is on, never for a trial's code, and its line is shown", () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-check-')))
  try {
    const scripts = join(dir, 'plugins/keel/scripts'), home = join(dir, 'home'), repo = join(dir, 'repo'), ran = join(dir, 'ran')
    mkdirSync(join(scripts, 'lib'), { recursive: true })
    for (const f of readdirSync(join(SCRIPTS, 'lib')).filter(f => f.endsWith('.sh'))) writeFileSync(join(scripts, 'lib', f), readFileSync(join(SCRIPTS, 'lib', f)))
    writeFileSync(join(scripts, 'keel-hook'), readFileSync(join(SCRIPTS, 'keel-hook')))
    for (const f of ['time-log.sh', 'ensure-setup.sh']) writeFileSync(join(scripts, f), '#!/bin/bash\ncat >/dev/null\n')
    put(join(dir, 'plugins/keel/rules/codex.md'), 'CODEX PAGE\n')
    put(join(dir, 'plugins/keel/board/.claude-plugin/plugin.json'), '{"name":"keel-board"}')
    const check = join(dir, 'plugins/keel/board/scripts/bootstrap.sh')
    put(check, `#!/bin/bash\necho "$KEEL_BOARD_HOOK $KEEL_BOARD_IF_DOWN" >>"${ran}"\necho '{"systemMessage":"keel-board is behind"}'\n`)
    for (const f of [check, ...['keel-hook', 'time-log.sh', 'ensure-setup.sh'].map(f => join(scripts, f))]) chmodSync(f, 0o755)
    put(join(home, '.keel/config/dev.json'), JSON.stringify({ root: dir }))
    mkdirSync(repo); execFileSync('git', ['init', '-q'], { cwd: repo })
    put(join(repo, '.codex/config.toml'), '[plugins."keel@keel"]\nenabled = true\n')
    const list = (more = {}) => put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, legacyImported: 'x', projects: { 'p-abc': { id: 'p-abc', name: 'p', roots: [repo], remotes: [], keelPluginsApplied: ['keel@keel'], ...more } } }))
    const start = (extra = {}, more = {}) => {
      rmSync(ran, { force: true })
      const e = { ...process.env, HOME: home, CODEX_HOME: join(home, '.codex'), ...more }
      for (const k of Object.keys(e)) if (/^KEEL_/.test(k) && !(k in more)) delete e[k]
      const r = spawnSync(join(scripts, 'keel-hook'), ['event'], { input: JSON.stringify({ hook_event_name: 'SessionStart', session_id: 's', cwd: repo, source: 'startup', ...extra }), encoding: 'utf8', env: e })
      assert.equal(r.status, 0, r.stderr)
      const out = JSON.parse(r.stdout)
      assert.ok(out.hookSpecificOutput.additionalContext.startsWith('CODEX PAGE'))
      return [out.systemMessage, existsSync(ran) ? readFileSync(ran, 'utf8').trim() : '']
    }
    list() // no keel-board on its list: the board switch is what counts
    assert.deepEqual(start(), ['keel-board is behind', '1 1'])
    assert.deepEqual(start({ source: 'compact' }), [undefined, ''])
    assert.deepEqual(start({}, { KEEL_ROOT_KEEL_BOARD: join(dir, 'plugins/keel/board') }), [undefined, ''], "a trial's code")
    writeFileSync(check, `#!/bin/bash\necho slow >>"${ran}"\nsleep 7\n`)
    const t0 = Date.now()
    assert.deepEqual(start(), [undefined, 'slow'], 'a first build goes on in the background')
    assert.ok(Date.now() - t0 < 9000)
    list({ board: false, keelPluginsApplied: ['keel@keel', 'keel-board@keel'] })
    assert.deepEqual(start(), [undefined, ''], 'its board is off')
  } finally { rmSync(dir, { recursive: true, force: true }) }
})

test('keel hook adds keel-messaging\'s lines at Codex SessionStart only where the worktree switches it on', () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'keel-msg-')))
  try {
    const fake = join(dir, 'scripts')
    mkdirSync(join(fake, 'lib'), { recursive: true })
    for (const f of ['keel-hook', 'lib/auto.sh', 'lib/codex.sh', 'lib/hook-apps.sh', 'lib/keel-home.sh', 'lib/keel-root.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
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
      assert.ok(c.includes('`keel-messaging peers --md`') && c.includes('Recommended route') && c.includes('"send the message to its Address"'), cwd)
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
    for (const f of ['keel-hook', 'lib/auto.sh', 'lib/codex.sh', 'lib/hook-apps.sh', 'lib/keel-home.sh']) writeFileSync(join(fake, f), readFileSync(join(SCRIPTS, f)))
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

test("what a plugin's Codex form says of its hooks", () => {
  const dir = join(T, 'declared'), form = hooks => put(join(dir, 'plugin.json'), JSON.stringify({ name: 'x', ...(hooks === undefined ? {} : { extensions: { 'com.openai': { hooks } } }) }))
  form(); assert.equal(hooksDeclared(dir), 'no')
  put(join(dir, 'hooks/hooks.json'), '{}')
  assert.equal(hooksDeclared(dir), 'unnamed')
  form({}); assert.equal(hooksDeclared(dir), 'no', 'none on purpose, as Keel\'s own plugins say')
  form('./hooks/hooks.json'); assert.equal(hooksDeclared(dir), 'yes')
  // Codex's own manifest folder: hooks/hooks.json counts unless it says otherwise.
  rmSync(join(dir, 'plugin.json'))
  put(join(dir, '.codex-plugin/plugin.json'), '{"name":"x"}'); assert.equal(hooksDeclared(dir), 'yes')
  put(join(dir, '.codex-plugin/plugin.json'), '{"name":"x","hooks":{}}'); assert.equal(hooksDeclared(dir), 'no')
})
