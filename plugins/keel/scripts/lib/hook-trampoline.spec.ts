// hooks/run.sh (docs/app-neutral-setup-plan.md, "Step 4"): Claude Code's hooks run Keel's own
// copy of a hook script. The same file in every plugin that has one; every hook entry but the
// CLI plugins' ensure-deps.sh (which installs the app copy's own dependencies) goes through it.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

import { SCRIPTS_DIR } from './env.js'

const PLUGINS = join(SCRIPTS_DIR, '..', '..')
const RUN = join(PLUGINS, 'keel', 'hooks', 'run.sh')

test('hooks/run.sh is the same file in every plugin that has one', () => {
  const text = readFileSync(RUN, 'utf8')
  assert.equal(readFileSync(join(PLUGINS, 'keel-messaging', 'hooks', 'run.sh'), 'utf8'), text, 'keel-messaging')
})

test('every command hook goes through hooks/run.sh with its own plugin name, except ensure-deps.sh', () => {
  for (const p of ['keel', 'keel-messaging', 'keel-linear', 'keel-slack', 'keel-grain']) {
    const j = JSON.parse(readFileSync(join(PLUGINS, p, 'hooks', 'hooks.json'), 'utf8')) as { hooks?: Record<string, { hooks: { command?: string }[] }[]> }
    for (const groups of Object.values(j.hooks ?? {})) {
      for (const h of groups.flatMap((g) => g.hooks)) {
        const c = h.command ?? ''
        if (c.includes('ensure-deps.sh')) continue
        const m = /"\$\{CLAUDE_PLUGIN_ROOT\}\/hooks\/run\.sh" (\S+) (\S+)/.exec(c)
        assert.ok(m, `${p}: ${c}`)
        assert.equal(m[1], p, c)
        assert.ok(readFileSync(join(PLUGINS, p, m[2])).length > 0, `${p}/${m[2]} exists`)
      }
    }
  }
})

/** An app copy (what Claude Code loaded) of plugin `p` with this run.sh and a script that says where it ran. */
function world() {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-run-')))
  const script = (root: string, label: string) => {
    const f = join(root, 'scripts', 'hello.sh')
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, `#!/bin/bash\nprintf '%s|%s|' '${label}' "$*"; cat; exit 7\n`)
    chmodSync(f, 0o755)
  }
  const app = join(home, '.claude', 'plugins', 'cache', 'keel', 'kp', '1.0.0')
  mkdirSync(join(app, 'hooks'), { recursive: true })
  writeFileSync(join(app, 'hooks', 'run.sh'), readFileSync(RUN))
  chmodSync(join(app, 'hooks', 'run.sh'), 0o755)
  script(app, 'app')
  const run = (env: Record<string, string> = {}) =>
    spawnSync(join(app, 'hooks', 'run.sh'), ['kp', 'scripts/hello.sh', 'a b', 'c'], { input: 'IN', encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home, CLAUDE_PLUGIN_ROOT: app, ...env } })
  return { home, app, script, run }
}

test('run.sh: the app copy when Keel has none; stdin, arguments and the exit code pass through', () => {
  const w = world()
  const r = w.run()
  assert.equal(r.stdout, 'app|a b c|IN')
  assert.equal(r.status, 7)
})

test('run.sh: Keel\'s copy (its real folder), before the app copy; a copy without the script falls back', () => {
  const w = world()
  const v = join(w.home, '.keel', 'plugins', 'kp', 'code', '1.1.0')
  mkdirSync(v, { recursive: true })
  symlinkSync('1.1.0', join(w.home, '.keel', 'plugins', 'kp', 'code', 'current'))
  assert.equal(w.run().stdout, 'app|a b c|IN', 'the copy has no such script')
  w.script(v, 'copy')
  writeFileSync(join(v, 'scripts', 'hello.sh'), `#!/bin/bash\nprintf '%s|' "$(cd "$(dirname "$0")" && pwd)"; cat\n`)
  assert.equal(w.run().stdout, `${join(v, 'scripts')}|IN`, 'runs from the version folder, not through current')
})

test('run.sh: the dev marker before the copy, KEEL_ROOT_<PLUGIN> before both', () => {
  const w = world()
  const v = join(w.home, '.keel', 'plugins', 'kp', 'code', '1.1.0')
  w.script(v, 'copy')
  symlinkSync('1.1.0', join(w.home, '.keel', 'plugins', 'kp', 'code', 'current'))
  const clone = join(w.home, 'git', 'keel')
  w.script(join(clone, 'plugins', 'kp'), 'dev')
  mkdirSync(join(w.home, '.keel', 'config'), { recursive: true })
  writeFileSync(join(w.home, '.keel', 'config', 'dev.json'), JSON.stringify({ root: clone, since: 'x', by: 'y' }, null, 2))
  assert.equal(w.run().stdout, 'dev|a b c|IN')
  const own = join(w.home, 'mine')
  w.script(own, 'env')
  assert.equal(w.run({ KEEL_ROOT_KP: own }).stdout, 'env|a b c|IN')
  writeFileSync(join(w.home, '.keel', 'config', 'dev.json'), JSON.stringify({ root: join(w.home, 'gone') }))
  assert.equal(w.run().stdout, 'copy|a b c|IN', 'a marker naming no such folder is skipped')
})

test('run.sh: a copy older than the plugin Claude Code loaded is skipped; same or newer runs', () => {
  const w = world()
  const ver = (root: string, v: string) => {
    mkdirSync(join(root, '.claude-plugin'), { recursive: true })
    writeFileSync(join(root, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'kp', version: v }, null, 2))
  }
  ver(w.app, '1.10.0')
  const base = join(w.home, '.keel', 'plugins', 'kp', 'code')
  for (const v of ['1.9.3', '1.10.0', '1.10.1']) {
    w.script(join(base, v), `copy ${v}`)
    ver(join(base, v), v)
  }
  const point = (v: string) => {
    spawnSync('ln', ['-sfn', v, join(base, 'current')])
  }
  point('1.9.3')
  assert.equal(w.run().stdout, 'app|a b c|IN', '1.9.3 < 1.10.0 (numbers, not text)')
  point('1.10.0')
  assert.equal(w.run().stdout, 'copy 1.10.0|a b c|IN')
  point('1.10.1')
  assert.equal(w.run().stdout, 'copy 1.10.1|a b c|IN')
  writeFileSync(join(base, '1.10.1', '.claude-plugin', 'plugin.json'), '{}')
  assert.equal(w.run().stdout, 'copy 1.10.1|a b c|IN', 'an unknown version is not older')
})

test("run.sh, keel-board: the dev clone's keel/board before its plugins/keel-board; keel's copy's board/ before keel-board's own copy", () => {
  const home = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-run-')))
  const script = (root: string, label: string) => {
    const f = join(root, 'scripts', 'hello.sh')
    mkdirSync(dirname(f), { recursive: true })
    writeFileSync(f, `#!/bin/bash\necho '${label}'\n`)
    chmodSync(f, 0o755)
  }
  const app = join(home, '.claude', 'plugins', 'cache', 'keel', 'keel-board', '0.53.1')
  mkdirSync(join(app, 'hooks'), { recursive: true })
  writeFileSync(join(app, 'hooks', 'run.sh'), readFileSync(RUN))
  chmodSync(join(app, 'hooks', 'run.sh'), 0o755)
  script(app, 'app')
  const run = () => spawnSync(join(app, 'hooks', 'run.sh'), ['keel-board', 'scripts/hello.sh'], { encoding: 'utf8', env: { PATH: process.env.PATH, HOME: home } }).stdout.trim()
  const code = (p: string) => join(home, '.keel', 'plugins', p, 'code')
  const copy = (p: string, v: string, sub: string, label: string) => {
    script(join(code(p), v, sub), label)
    spawnSync('ln', ['-sfn', v, join(code(p), 'current')])
  }
  assert.equal(run(), 'app')
  copy('keel-board', '0.53.1', '', 'own copy')
  assert.equal(run(), 'own copy')
  copy('keel', '2.54.0', 'board', 'board copy')
  assert.equal(run(), 'board copy')
  const clone = join(home, 'git', 'keel')
  mkdirSync(join(home, '.keel', 'config'), { recursive: true })
  writeFileSync(join(home, '.keel', 'config', 'dev.json'), JSON.stringify({ root: clone }))
  script(join(clone, 'plugins', 'keel-board'), 'old clone')
  assert.equal(run(), 'old clone')
  script(join(clone, 'plugins', 'keel', 'board'), 'clone board')
  assert.equal(run(), 'clone board')
})
