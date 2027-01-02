// Keel's status line in Grok Build and the window's title: the settings in ~/.grok/config.toml (lib/grok-config.mjs, grok-setup.mjs)
// and what the script draws. That Grok shows it is in grok-test/grok.test.mjs.
import test, { after } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync, spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { statusLineIn, titleIn, withStatusLine, withTitleBack, withTitleOff, withoutStatusLine } from './grok-config.mjs'
import { SCRIPTS } from './spec-remote.js'

const T = realpathSync(mkdtempSync(join(tmpdir(), 'keel-grok-line-')))
after(() => rmSync(T, { recursive: true, force: true }))
const put = (p: string, text: string, mode = 0o644) => { mkdirSync(dirname(p), { recursive: true }); writeFileSync(p, text); chmodSync(p, mode) }
const OWN = '[ui.status_line] # mine\ntype = "builtin"\nitems = ["cwd"]'

test('the section: added at the end, in place of another one, and out again, every other line as it was', () => {
  for (const text of ['', '[cli]\nauto_update = false\n', '# note\n[ui]\npermission_mode = "auto"']) {
    assert.equal(statusLineIn(text).kind, 'none')
    const on = withStatusLine(text)
    assert.ok(on.startsWith(text)); assert.equal(statusLineIn(on).kind, 'keel'); assert.equal(withStatusLine(on), on)
    assert.equal(withoutStatusLine(on).trimEnd(), text.trimEnd())
  }
  const mine = `[cli]\na = 1\n\n${OWN}\n\n# about models\n[models]\ndefault = "x"\n`, at = statusLineIn(mine)
  assert.deepEqual([at.kind, at.section], ['other', OWN])
  const on = withStatusLine(mine)
  assert.match(on, /^\[cli\]\na = 1\n\n\[ui\.status_line\]\ntype = "command"\n.*\n\n# about models\n\[models\]\ndefault = "x"\n$/)
  assert.equal(withoutStatusLine(on, at.section), mine)
  assert.equal(withoutStatusLine(mine, 'x'), mine, 'not Keel\'s: untouched')
})

test('what is set in another way is left alone', () => {
  for (const text of ['ui.status_line.type = "builtin"\n', '[ui]\nstatus_line = { type = "builtin" }\n', 'ui = { theme = "x" }\n', `${OWN}\ncommand = """\n[ -n "$x" ]\n"""\n`]) assert.equal(statusLineIn(text).kind, 'unclear', text)
  assert.equal(statusLineIn('# [ui.status_line]\n').kind, 'none')
})

test("Grok's own window title: off, and back as it was", () => {
  const cases: [string, string, string][] = [
    ['', 'unset', 'section'], ['[cli]\na = 1\n', 'unset', 'section'], ['[ui.notifications]\nmethod = "bel"\n', 'unset', 'section'],
    ['[ui.notifications.title]\nitems = ["cwd"]\n\n[x]\na = 1\n', 'unset', 'line'], ['[ui.notifications.title] # t\nitems = []\nenabled = true # yes\n[x]\nenabled = true\n', 'on', 'on'],
  ]
  for (const [text, kind, undo] of cases) {
    assert.equal(titleIn(text).kind, kind, text)
    const off = withTitleOff(text)
    assert.deepEqual([titleIn(off.text).kind, off.undo], ['off', undo], text)
    assert.equal(withTitleBack(off.text, undo), text)
    // With Keel's status line put in before it, and taken out after it.
    assert.equal(withoutStatusLine(withTitleBack(withTitleOff(withStatusLine(text)).text, undo)).trimEnd(), text.trimEnd())
  }
  assert.equal(withTitleBack('[ui.notifications.title]\nenabled = true\n', 'section'), '[ui.notifications.title]\nenabled = true\n')
  for (const text of ['[ui.notifications]\ntitle = { enabled = true }\n', '[ui.notifications]\ntitle.enabled = true\n', '[ui]\nnotifications = {}\n', '[ui]\nnotifications.title.enabled = true\n']) assert.equal(titleIn(text).kind, 'unclear', text)
  assert.equal(titleIn('[book]\ntitle = "x"\n').kind, 'unset')
})

const home = join(T, 'home'), config = join(home, '.grok/config.toml'), apps = join(home, '.keel/config/apps.json'), bin = join(T, 'bin')
put(join(bin, 'grok'), `#!/bin/bash\ncase "$1" in (--version) echo "grok 2.0.31 (x)" ;; (inspect) cat "${T}/seen" ;; esac\n`, 0o755)
const env = { HOME: home, PATH: `${bin}:${dirname(process.execPath)}:/opt/homebrew/bin:/usr/bin:/bin`, TMPDIR: tmpdir() } as NodeJS.ProcessEnv
const setup = (...a: string[]) => spawnSync(process.execPath, [join(SCRIPTS, 'grok-setup.mjs'), 'setup', ...a], { env, encoding: 'utf8', input: '' })
/** The same in a terminal, answering `key`. */
const typed = (key: string) => spawnSync('python3', ['-c', `import pty,os,sys
pid,fd=pty.fork()
if pid==0: os.execv(sys.argv[1],sys.argv[1:])
out=b''; said=False
while True:
    try: got=os.read(fd,4096)
    except OSError: break
    if not got: break
    out+=got
    if not said and b'[y/N]' in out: said=True; os.write(fd,b'${key}\\r')
os.waitpid(pid,0); sys.stdout.buffer.write(out)`, process.execPath, join(SCRIPTS, 'grok-setup.mjs'), 'setup'], { env, encoding: 'utf8' }).stdout

test("keel setup grok: another status line stays unless the person says yes at the terminal; --remove brings it back", () => {
  // Their own title setting is off already: nothing of Keel's to do or undo there.
  const mine = `[cli]\na = 1\n\n${OWN}\n\n[ui.notifications.title]\nenabled = false\n`
  put(config, mine, 0o600); put(join(T, 'seen'), '{"projectTrusted":true,"configWarnings":[]}')
  assert.match(setup('--yes').stdout, /has your own, left alone:\n {4}\[ui\.status_line\] # mine/)
  assert.equal(readFileSync(config, 'utf8'), mine)
  assert.match(typed('n'), /yours is left alone/); assert.equal(readFileSync(config, 'utf8'), mine)
  // Grok doesn't take it: everything as before.
  put(join(T, 'seen'), '{"configWarnings":[{"key":"ui.status_line","message":"no"}]}')
  assert.match(typed('y'), /not set, Grok Build didn't take it/); assert.equal(readFileSync(config, 'utf8'), mine)
  put(join(T, 'seen'), 'no json')
  assert.match(typed('y'), /not set/); assert.equal(readFileSync(config, 'utf8'), mine)
  put(join(T, 'seen'), '{"projectTrusted":true}')
  assert.match(typed('y'), /Keel's is set in/)
  assert.equal(statusLineIn(readFileSync(config, 'utf8')).kind, 'keel'); assert.equal(statSync(config).mode & 0o777, 0o600)
  assert.match(setup().stdout, /Keel's is on/)
  assert.match(setup('--remove').stdout, /and yours is back/)
  assert.equal(readFileSync(config, 'utf8'), mine); assert.deepEqual(JSON.parse(readFileSync(apps, 'utf8')), { grok: { on: false } })
})

test('what it draws: two lines in a Keel worktree, one in its main checkout, nothing elsewhere', () => {
  const main = join(T, 'main'), wt = join(T, 'ABC-1'), git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', ...a], { cwd: main })
  mkdirSync(main); git('init', '-q', '-b', 'main'); git('commit', '-q', '--allow-empty', '-m', 'x'); git('worktree', 'add', '-q', wt, '-b', 'work')
  put(join(home, '.keel/config/projects.json'), JSON.stringify({ v: 1, legacyImported: 'x', projects: { p: { id: 'p', name: 'P', roots: [main], remotes: [], board: false } } }))
  const state = (auto: boolean) => put(join(wt, 'workflow/me/units/abc-1/state.yaml'), `version: 2\napp: grok\nauto:\n  on: ${auto}\n  since: null\n  by: null\nunit:\n  identifier: ABC-1\n  name: "T"\n  url: null\nworktree_dir: "${wt}"\nphases:\n  - number: 1\n    name: context-creation\n    status: IN_PROGRESS\n    started_at: null\n    ended_at: null\n    iterations: []\n`)
  state(false)
  put(join(home, '.keel/plugins/keel/data/grok-sessions/s-1.live.json'), '{"sessionId":"s-1","name":"A:ABC-1"}')
  const draw = (dir: string, more: object = {}) => {
    const r = spawnSync(join(SCRIPTS, 'keel'), ['grok-statusline'], { cwd: '/', env, encoding: 'utf8', input: `${JSON.stringify({ session_id: 's-1', session_name: 'title', model: { display_name: 'Grok 4.5' }, effort: { level: 'high' }, workspace: { current_dir: dir, branch: 'work' }, context_window: { context_window_size: 200000, context_tokens: 24500, used_percentage: 12 }, ...more })}\n` })
    assert.equal(r.status, 0); assert.equal(r.stderr, '')
    return r.stdout.replace(/\u001b\[[0-9;]*m/g, '')
  }
  assert.equal(draw(wt), '@A:ABC-1 | Grok 4.5 high | 24k/200k (12%) | work\nABC-1  Context phase  IN PROGRESS\n')
  state(true)
  assert.match(draw(wt), /\nABC-1  AUTO  Context phase/)
  assert.equal(draw(main, { session_id: '../x', context_window: {}, model: undefined, session_name: 'a\u001b]0;x\u0007b' }), '@a]0;xb | work\n')
  assert.equal(draw(T), ''); assert.equal(draw('/nonexistent'), '')
})
