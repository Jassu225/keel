// Run: node --import tsx --test lib/plugin-refs.spec.ts
// References from a profile into plugins (docs/project-layers-contract.md, section 3):
// which plugins a project has switched on, a prompt file `<plugin>:<path>.md`, a
// command `<plugin>:<name>`. Generic fake plugins only; nothing of this Mac's Keel setup.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { parseRef, pluginOn, pluginsOn, resolveCommandRef, resolvePromptRef, unappliedList } from './plugin-refs.js'

function fixture() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-plugin-refs-')))
  const home = join(base, 'home')
  const root = join(base, 'project')
  mkdirSync(join(home, '.claude'), { recursive: true })
  mkdirSync(join(root, '.claude'), { recursive: true })
  const folders: Record<string, string> = {}
  const opts = {
    home,
    env: { HOME: home, KEEL_CONFIG_DIR: join(home, 'cfg') } as NodeJS.ProcessEnv,
    pluginRoot: (name: string) => folders[name] ?? null,
  }
  const put = (more: Record<string, unknown>) => {
    mkdirSync(join(home, 'cfg'), { recursive: true })
    writeFileSync(join(home, 'cfg', 'projects.json'), JSON.stringify({ v: 1, projects: { p: { id: 'p', name: 'p', roots: [root], remotes: [], ...more } } }))
  }
  return {
    base,
    home,
    root,
    opts,
    /** A plugin folder, found by `pluginRoot`. */
    plugin(name: string, files: Record<string, string | { body: string; mode: number }> = {}) {
      const dir = join(base, 'plugins', name)
      mkdirSync(dir, { recursive: true })
      for (const [rel, v] of Object.entries(files)) {
        const body = typeof v === 'string' ? v : v.body
        mkdirSync(join(dir, rel, '..'), { recursive: true })
        writeFileSync(join(dir, rel), body)
        if (typeof v !== 'string') chmodSync(join(dir, rel), v.mode)
      }
      folders[name] = dir
      return dir
    },
    /** The project's shared plugin list as this Mac applied it: the ones set to true. */
    switchOn(enabled: Record<string, boolean>) {
      put({ keelPluginsApplied: Object.keys(enabled).filter((k) => enabled[k]) })
    },
    /** The project's entry in projects.json. */
    entry: (more: Record<string, unknown>) => put(more),
  }
}

test("pluginsOn: the shared list as this Mac applied it; keel always counts; Claude Code's switches never do", () => {
  const f = fixture()
  writeFileSync(join(f.root, '.claude', 'settings.local.json'), JSON.stringify({ enabledPlugins: { 'claude-only@mkt': true } }))
  writeFileSync(join(f.home, '.claude', 'settings.json'), JSON.stringify({ enabledPlugins: { 'user-only@mkt': true } }))
  assert.deepEqual(pluginsOn(f.root, f.opts), ['keel'], 'no project list')
  f.entry({})
  assert.deepEqual(pluginsOn(f.root, f.opts), ['keel'], 'no plugin list')
  f.switchOn({ 'c@other': true, 'a@mkt': true, 'b@mkt': false })
  assert.deepEqual(pluginsOn(f.root, f.opts), ['a', 'c', 'keel'])
  assert.equal(pluginOn('a', f.root, f.opts), true)
  assert.equal(pluginOn('keel', f.root, f.opts), true)
  assert.equal(pluginOn('b', f.root, f.opts), false)
})

test('unappliedList: a shared list never applied here, unless it is empty; not in try mode', () => {
  const f = fixture()
  assert.equal(unappliedList(f.root, f.opts), null, 'no project')
  f.entry({ settings: { keelPlugins: ['a@mkt'] } })
  assert.match(unappliedList(f.root, f.opts) ?? '', /Run `keel setup sync`/)
  assert.equal(unappliedList(f.root, { ...f.opts, env: { ...f.opts.env, KEEL_TRY: '1' } }), null)
  f.entry({ settings: { keelPlugins: ['a@mkt'] }, keelPluginsApplied: [] })
  assert.equal(unappliedList(f.root, f.opts), null, 'applied once: the change since is on its way')
  f.entry({ settings: { keelPlugins: [] } })
  assert.equal(unappliedList(f.root, f.opts), null, 'an empty list: only keel either way')
})

test('parseRef: <plugin>:<rest>', () => {
  assert.deepEqual(parseRef('ks-x:rules/a.md'), { plugin: 'ks-x', rest: 'rules/a.md' })
  assert.deepEqual(parseRef('keel:start-ticket'), { plugin: 'keel', rest: 'start-ticket' })
  for (const bad of ['', 'nocolon', ':x', 'x:', '-a:b.md', 'a b:c.md', 5, null, undefined]) assert.equal(parseRef(bad), null, String(bad))
})

test('resolvePromptRef: a .md file inside a plugin that is switched on and found', () => {
  const f = fixture()
  const dir = f.plugin('rp', { 'rules/a.md': '# A\n', 'rules/not-md.txt': 'x', 'top.md': 'top\n' })
  f.switchOn({ 'rp@mkt': true })
  assert.equal(resolvePromptRef('rp:rules/a.md', f.root, f.opts), join(dir, 'rules', 'a.md'))
  assert.equal(resolvePromptRef('rp:top.md', f.root, f.opts), join(dir, 'top.md'))
  assert.equal(resolvePromptRef('rp:rules/missing.md', f.root, f.opts), null, 'no such file')
  assert.equal(resolvePromptRef('rp:rules/not-md.txt', f.root, f.opts), null, 'not .md')
  assert.equal(resolvePromptRef('rp:rules', f.root, f.opts), null, 'not .md, and a folder')
  assert.equal(resolvePromptRef('rp:/etc/passwd.md', f.root, f.opts), null, 'absolute')
  assert.equal(resolvePromptRef('rp:../x.md', f.root, f.opts), null, 'dot-dot')
  assert.equal(resolvePromptRef('rp:rules/../rules/a.md', f.root, f.opts), null, 'dot-dot anywhere')
  assert.equal(resolvePromptRef('rules/a.md', f.root, f.opts), null, 'no plugin')
  assert.equal(resolvePromptRef('unknown:rules/a.md', f.root, f.opts), null, 'plugin not on and not found')
})

test('resolvePromptRef: the plugin must be switched on in the project, and found', () => {
  const f = fixture()
  f.plugin('rp', { 'a.md': 'a' })
  assert.equal(resolvePromptRef('rp:a.md', f.root, f.opts), null, 'not switched on')
  f.switchOn({ 'rp@mkt': false })
  assert.equal(resolvePromptRef('rp:a.md', f.root, f.opts), null, 'switched off')
  f.switchOn({ 'rp@mkt': true })
  assert.ok(resolvePromptRef('rp:a.md', f.root, f.opts))
  f.switchOn({ 'gone@mkt': true })
  assert.equal(resolvePromptRef('gone:a.md', f.root, f.opts), null, 'on, but its folder is not found')
  // keel itself counts as switched on
  const keel = f.plugin('keel', { 'rules/k.md': 'k' })
  assert.equal(resolvePromptRef('keel:rules/k.md', f.root, f.opts), join(keel, 'rules', 'k.md'))
})

test('resolvePromptRef: a symlink leading out of the plugin does not resolve; one inside does', () => {
  const f = fixture()
  const dir = f.plugin('rp', { 'real.md': 'real' })
  f.switchOn({ 'rp@mkt': true })
  writeFileSync(join(f.base, 'outside.md'), 'secret')
  symlinkSync(join(f.base, 'outside.md'), join(dir, 'leak.md'))
  mkdirSync(join(dir, 'sub'))
  symlinkSync(join(dir, 'real.md'), join(dir, 'sub', 'alias.md'))
  symlinkSync(f.base, join(dir, 'linkdir'))
  assert.equal(resolvePromptRef('rp:leak.md', f.root, f.opts), null, 'file symlink out')
  assert.equal(resolvePromptRef('rp:linkdir/outside.md', f.root, f.opts), null, 'folder symlink out')
  assert.equal(resolvePromptRef('rp:sub/alias.md', f.root, f.opts), join(dir, 'real.md'), 'inside: the real path')
})

test('resolveCommandRef: a command the plugin declares, executable, inside the plugin', () => {
  const f = fixture()
  const dir = f.plugin('cp', {
    'keel-plugin.json': JSON.stringify({
      commands: { go: 'scripts/go', 'not-exec': 'scripts/plain', out: '../elsewhere', abs: '/bin/ls', ghost: 'scripts/ghost', leak: 'scripts/leak' },
    }),
    'scripts/go': { body: '#!/bin/bash\necho hi\n', mode: 0o755 },
    'scripts/plain': { body: 'x', mode: 0o644 },
  })
  f.switchOn({ 'cp@mkt': true })
  writeFileSync(join(f.base, 'bad-script'), '#!/bin/bash\n', { mode: 0o755 })
  symlinkSync(join(f.base, 'bad-script'), join(dir, 'scripts', 'leak'))
  assert.equal(resolveCommandRef('cp:go', f.root, f.opts), join(dir, 'scripts', 'go'))
  assert.equal(resolveCommandRef('cp:not-exec', f.root, f.opts), null, 'not executable')
  assert.equal(resolveCommandRef('cp:out', f.root, f.opts), null, 'dot-dot')
  assert.equal(resolveCommandRef('cp:abs', f.root, f.opts), null, 'absolute')
  assert.equal(resolveCommandRef('cp:ghost', f.root, f.opts), null, 'file missing')
  assert.equal(resolveCommandRef('cp:leak', f.root, f.opts), null, 'symlink out')
  assert.equal(resolveCommandRef('cp:undeclared', f.root, f.opts), null, 'not declared')
  assert.equal(resolveCommandRef('cp:constructor', f.root, f.opts), null, 'not an own entry')
  assert.equal(resolveCommandRef('go', f.root, f.opts), null, 'no plugin')
})

test('resolveCommandRef: needs the plugin switched on and a keel-plugin.json', () => {
  const f = fixture()
  f.plugin('cp', { 'keel-plugin.json': JSON.stringify({ commands: { go: 'go' } }), go: { body: '#!/bin/bash\n', mode: 0o755 } })
  assert.equal(resolveCommandRef('cp:go', f.root, f.opts), null, 'not switched on')
  f.switchOn({ 'cp@mkt': true })
  assert.ok(resolveCommandRef('cp:go', f.root, f.opts))
  f.plugin('bare', { go: { body: '#!/bin/bash\n', mode: 0o755 } })
  f.switchOn({ 'cp@mkt': true, 'bare@mkt': true })
  assert.equal(resolveCommandRef('bare:go', f.root, f.opts), null, 'no keel-plugin.json')
  f.plugin('broken', { 'keel-plugin.json': 'nope' })
  f.switchOn({ 'broken@mkt': true })
  assert.equal(resolveCommandRef('broken:go', f.root, f.opts), null, 'broken keel-plugin.json')
})

test("the folder is found the way keel-root finds it (KEEL_ROOT_<NAME>), from the project's folder", () => {
  const f = fixture()
  const dir = join(f.base, 'somewhere', 'my-plugin')
  mkdirSync(join(dir, 'rules'), { recursive: true })
  writeFileSync(join(dir, 'rules', 'a.md'), 'a')
  f.switchOn({ 'my-plugin@mkt': true })
  const env = { HOME: f.home, PATH: process.env.PATH ?? '', KEEL_ROOT_MY_PLUGIN: dir, KEEL_CONFIG_DIR: join(f.home, 'cfg') }
  assert.equal(resolvePromptRef('my-plugin:rules/a.md', f.root, { home: f.home, env }), join(dir, 'rules', 'a.md'))
  assert.equal(resolvePromptRef('my-plugin:rules/a.md', f.root, { home: f.home, env: { ...env, KEEL_ROOT_MY_PLUGIN: join(f.base, 'nope') } }), null)
})
