// Run: node --import tsx --test lib/profile-edit.spec.ts
// lib/profile-edit.ts: the legacy profile.json → keelProfile conversion (`keel-project profile
// import`), the dotted-path edits (`profile set|unset`), the override keys and the stdin of
// `sync-write`. Plugins here are throwaway folders; nothing of any real project is in them.
import assert from 'node:assert/strict'
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import { checkOverrideKey, convertLegacyProfile, parseReplace, parseSyncWrite, parseValue, profilePluginName, setAt, splitPath, unsetAt } from './profile-edit.js'

function put(dir: string, rel: string, body: string, mode = 0o644) {
  mkdirSync(join(dir, rel, '..'), { recursive: true })
  writeFileSync(join(dir, rel), body, { mode })
  chmodSync(join(dir, rel), mode)
}

/** A project checkout, a profile plugin (folder `ks-leg`, plugin.json name `leg-plugin`) and a keel with its two commands. */
function world() {
  const base = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-profile-edit-')))
  const root = join(base, 'project')
  const home = join(base, 'home')
  mkdirSync(home, { recursive: true })
  const plugin = join(base, 'plugins', 'ks-leg')
  const keel = join(base, 'plugins', 'keel')
  put(plugin, '.claude-plugin/plugin.json', JSON.stringify({ name: 'leg-plugin' }))
  put(plugin, 'rules/a.md', '# A\n')
  put(plugin, 'rules/master.md', '# M\n')
  put(plugin, 'rules/sources/tracker.md', '# tracker\n')
  put(plugin, 'rules/sources/chat.md', '# chat\n')
  put(plugin, 'keel-plugin.json', JSON.stringify({ events: { 'worktree-setup': { after: 'scripts/s.sh' } }, masterPlugins: ['m'] }))
  put(plugin, 'scripts/s.sh', '#!/bin/bash\n', 0o755)
  put(keel, 'keel-plugin.json', JSON.stringify({ commands: { 'start-ticket': 'scripts/keel-start-ticket', start: 'scripts/keel-start' } }))
  put(keel, 'scripts/keel-start-ticket', '#!/bin/bash\n', 0o755)
  put(keel, 'scripts/keel-start', '#!/bin/bash\n', 0o755)
  mkdirSync(root, { recursive: true })
  const applied = (...keys: string[]) => put(base, 'cfg/projects.json', JSON.stringify({ v: 1, projects: { p: { id: 'p', name: 'p', roots: [root], remotes: [], keelPluginsApplied: keys } } }))
  applied('leg-plugin@mkt')
  const folders: Record<string, string> = { 'leg-plugin': plugin, keel }
  const opts = { home, env: { KEEL_CONFIG_DIR: join(base, 'cfg') }, pluginRoot: (name: string) => folders[name] ?? null }
  return { base, root, plugin, keel, opts, folders, applied }
}

const legacy = () => ({
  name: 'Leg',
  project: { remotes: ['github.com/acme/leg'] },
  neon: { x: 1 },
  ticketPrefixes: ['LEG'],
  worktree: { dir: '../leg-trees', ticket_names: true, before: ['a'], copy: ['.env'], setup: ['b'] },
  rules: ['rules/a.md'],
  sources: [
    { name: 'tracker', can: ['start', 'context'], recognises: '^LEG-[0-9]+$', start: 'keel-start-ticket', use: 'Tickets live in the tracker.' },
    { name: 'chat', can: ['context'], use: 'Ask in the chat.' },
    'plain',
  ],
  master: { plugins: ['m'], rules: ['rules/master.md'] },
  review: { loop: 'greploop', rerequest: '@bot' },
  knowledge: { path: '~/kb' },
})

test('convertLegacyProfile: drops what moved, prefixes rules, turns each `use` into its rules file and a bare start into a declared command', () => {
  const w = world()
  const r = convertLegacyProfile(legacy(), w.plugin, w.root, w.opts)
  assert.deepEqual(r.problems, [])
  assert.equal(r.plugin, 'leg-plugin', 'the name the plugin is switched on under, not its folder')
  assert.deepEqual(r.profile, {
    ticketPrefixes: ['LEG'],
    worktree: { dir: '../leg-trees', ticket_names: true, copy: ['.env'] },
    rules: ['leg-plugin:rules/a.md', 'leg-plugin:rules/sources/tracker.md', 'leg-plugin:rules/sources/chat.md'],
    sources: [
      { name: 'tracker', can: ['start', 'context'], recognises: '^LEG-[0-9]+$', start: 'keel:start-ticket' },
      { name: 'chat', can: ['context'] },
      { name: 'plain' },
    ],
    master: { plugins: ['m'], rules: ['leg-plugin:rules/master.md'] },
    review: { loop: 'greploop', rerequest: '@bot' },
    knowledge: { path: '~/kb' },
  })
  // The input is not changed.
  assert.equal(legacy().sources.length, 3)
})

test('convertLegacyProfile: a bare start names a declared command, by its name or by the file it runs; nothing else is a start', () => {
  const w = world()
  const base = { sources: [{ name: 's', start: 'keel-start' }] }
  assert.equal((convertLegacyProfile(base, w.plugin, w.root, w.opts).profile.sources?.[0] as { start: string }).start, 'keel:start', 'by file name')
  const byName = convertLegacyProfile({ sources: [{ name: 's', start: 'start-ticket' }] }, w.plugin, w.root, w.opts)
  assert.equal((byName.profile.sources?.[0] as { start: string }).start, 'keel:start-ticket', 'by command name')
  const kept = convertLegacyProfile({ sources: [{ name: 's', start: 'keel:start' }] }, w.plugin, w.root, w.opts)
  assert.deepEqual(kept.problems, [])
  assert.equal((kept.profile.sources?.[0] as { start: string }).start, 'keel:start', 'a reference stays')
  const none = convertLegacyProfile({ sources: [{ name: 's', start: 'some-other-tool' }] }, w.plugin, w.root, w.opts)
  assert.match(none.problems.join('\n'), /sources\[0\]\.start: no plugin switched on in this project declares a command "some-other-tool"/)
  const args = convertLegacyProfile({ sources: [{ name: 's', start: 'keel-start --all' }] }, w.plugin, w.root, w.opts)
  assert.match(args.problems.join('\n'), /sources\[0\]\.start: "keel-start --all" is more than a bare command/)
  // A command of a plugin that is not switched on in the project does not count.
  put(w.plugin, 'keel-plugin.json', JSON.stringify({ commands: { 'leg-start': 'scripts/s.sh' } }))
  const own = convertLegacyProfile({ sources: [{ name: 's', start: 'leg-start' }] }, w.plugin, w.root, w.opts)
  assert.equal((own.profile.sources?.[0] as { start: string }).start, 'leg-plugin:leg-start', 'switched on: found')
  w.applied()
  const off = convertLegacyProfile({ sources: [{ name: 's', start: 'leg-start' }] }, w.plugin, w.root, w.opts)
  assert.match(off.problems.join('\n'), /no plugin switched on in this project declares a command "leg-start"/)
})

test('convertLegacyProfile: refuses, with the field named, until every `use` has its file, every reference resolves and the setup has a plugin to do it', () => {
  const w = world()
  const noFile = legacy()
  noFile.sources.push({ name: 'extra', can: ['context'], use: 'text' } as never)
  const missing = convertLegacyProfile(noFile, w.plugin, w.root, w.opts)
  assert.match(missing.problems.join('\n'), /sources\[3\]: has a `use` text, but leg-plugin:rules\/sources\/extra\.md does not exist/)

  const badRule = convertLegacyProfile({ rules: ['rules/missing.md', '../up.md', 'rules/a.txt'] }, w.plugin, w.root, w.opts)
  assert.equal(badRule.problems.length, 3)
  assert.match(badRule.problems[0], /rules\[0\]: .*does not exist/)

  const unknownKey = convertLegacyProfile({ rules: [], extraThing: true }, w.plugin, w.root, w.opts)
  assert.match(unknownKey.problems.join('\n'), /extraThing: not a field of a profile/)

  // Setup commands with no plugin that answers worktree-setup: nothing would do them.
  const none = { ...w.opts, pluginRoot: (n: string) => (n === 'keel' ? w.keel : null) }
  const bare = convertLegacyProfile({ worktree: { setup: ['pnpm i'] } }, w.plugin, w.root, none)
  assert.match(bare.problems.join('\n'), /no plugin switched on in this project declares events\.worktree-setup/)
  // Without setup commands there is nothing to carry over, so no such plugin is needed; an empty list is none.
  assert.deepEqual(convertLegacyProfile({ worktree: { before: [], setup: [], dir: 'x' } }, w.plugin, w.root, none).problems, [])
  // With the plugin (leg-plugin declares events) the same profile is fine.
  assert.deepEqual(convertLegacyProfile({ worktree: { before: ['a'], setup: ['pnpm i'] } }, w.plugin, w.root, w.opts).problems, [])

  assert.deepEqual(convertLegacyProfile([], w.plugin, w.root, w.opts).problems, ['profile.json: must hold one JSON object'])
  const bad = convertLegacyProfile({ sources: [{ name: '../x', use: 't' }] }, w.plugin, w.root, w.opts)
  assert.match(bad.problems.join('\n'), /sources\[0\]: has a `use` text but no name its file can be named after/)
})

test('profilePluginName: plugin.json name, else the folder name', () => {
  const w = world()
  assert.equal(profilePluginName(w.plugin), 'leg-plugin')
  assert.equal(profilePluginName(w.keel), 'keel')
})

test('setAt and unsetAt: dotted paths into objects and lists, on a copy; nothing reaches a prototype', () => {
  const p = { worktree: { copy: ['a', 'b'] }, sources: [{ name: 'x' }] }
  const set = setAt(p, 'worktree.dir', '../t')
  assert.deepEqual(set, { worktree: { copy: ['a', 'b'], dir: '../t' }, sources: [{ name: 'x' }] })
  assert.deepEqual(p.worktree, { copy: ['a', 'b'] }, 'the input is not changed')
  assert.deepEqual(setAt({}, 'review.loop', 'greploop'), { review: { loop: 'greploop' } }, 'objects are made on the way')
  assert.deepEqual(setAt(p, 'sources.0.start', 'keel:start').sources, [{ name: 'x', start: 'keel:start' }])
  assert.deepEqual(setAt(p, 'sources.1', { name: 'y' }).sources, [{ name: 'x' }, { name: 'y' }], 'one past the end appends')
  assert.deepEqual(setAt(p, 'worktree.copy', ['z']).worktree.copy, ['z'], 'a whole list')
  assert.throws(() => setAt(p, 'sources.5', {}), /past its end/)
  assert.throws(() => setAt(p, 'sources.name', 'x'), /is a list: step into it with a number/)
  assert.throws(() => setAt(set, 'worktree.dir.deeper', 1), /is not an object or a list/)
  for (const bad of ['', 'a..b', '__proto__.x', 'a.constructor.b', 'prototype']) assert.throws(() => splitPath(bad), /not a path of the profile/, bad)
  assert.equal(({} as Record<string, unknown>).x, undefined)

  const un = unsetAt(p, 'worktree.copy')
  assert.deepEqual(un, { profile: { sources: [{ name: 'x' }] }, removed: true }, 'the object it leaves empty goes too')
  assert.deepEqual(unsetAt(p, 'sources.0').profile.sources, [], 'a list item is taken out of its list')
  assert.equal(unsetAt(p, 'worktree.nothing').removed, false)
  assert.equal(unsetAt(p, 'nothing.at.all').removed, false)
  assert.equal(unsetAt(p, 'sources.9').removed, false)
  assert.deepEqual(unsetAt(p, 'worktree.copy.0').profile.worktree.copy, ['b'])
})

test('unsetAt: objects left empty are pruned up the path, never a list or the profile itself', () => {
  assert.deepEqual(unsetAt({ review: { loop: 'x' }, rules: ['a'] }, 'review.loop'), { profile: { rules: ['a'] }, removed: true })
  assert.deepEqual(unsetAt({ review: { loop: 'x', rerequest: 'y' } }, 'review.loop').profile, { review: { rerequest: 'y' } }, 'a sibling keeps its parent')
  assert.deepEqual(unsetAt({ a: { b: { c: 1 } }, k: 1 }, 'a.b.c').profile, { k: 1 }, 'all the way up')
  assert.deepEqual(unsetAt({ a: { b: { c: 1 }, d: 2 } }, 'a.b.c').profile, { a: { d: 2 } }, 'up to the first parent that still holds something')
  assert.deepEqual(unsetAt({ review: { loop: 'x' } }, 'review.loop').profile, {}, 'the profile stays, empty')
  assert.deepEqual(unsetAt({ ticketPrefixes: ['KAR'] }, 'ticketPrefixes.0').profile, { ticketPrefixes: [] }, 'a list left empty stays')
  assert.deepEqual(unsetAt({ sources: [{ name: 'x', start: 'a:b' }] }, 'sources.0.start').profile, { sources: [{ name: 'x' }] })
  assert.deepEqual(unsetAt({ sources: [{ start: 'a:b' }] }, 'sources.0.start').profile, { sources: [{}] }, 'an object inside a list is not pruned')
  assert.deepEqual(unsetAt({ w: {} }, 'w.nothing'), { profile: { w: {} }, removed: false }, 'nothing removed, nothing pruned')
})

test('parseReplace: one JSON object, nothing else', () => {
  assert.deepEqual(parseReplace('{"review":{"loop":"x"}}'), { review: { loop: 'x' } })
  assert.deepEqual(parseReplace('{}'), {}, 'an empty profile')
  for (const bad of ['', 'not json', '[]', '"x"', '5', 'null']) assert.throws(() => parseReplace(bad), /profile replace: /, bad)
})

test('parseValue: JSON when it is JSON, else the text itself', () => {
  assert.equal(parseValue('true'), true)
  assert.deepEqual(parseValue('["a","b"]'), ['a', 'b'])
  assert.equal(parseValue('"x y"'), 'x y')
  assert.equal(parseValue('../kar-trees'), '../kar-trees')
  assert.equal(parseValue('KAR'), 'KAR')
  assert.equal(parseValue('12'), 12)
})

test('checkOverrideKey: worktree.dir, knowledge.path and plugins.<plugin>.<key…>, nothing else', () => {
  for (const ok of ['worktree.dir', 'knowledge.path', 'plugins.ks-x.memory.dir', 'plugins.p.k']) assert.equal(checkOverrideKey(ok), null, ok)
  for (const bad of ['worktree', 'rules', 'worktree.copy', 'plugins', 'plugins.p', 'plugins..k', 'plugins.p.__proto__', 'settings.board', '']) {
    assert.match(checkOverrideKey(bad) ?? '', /is not a key of this Mac's overrides/, bad)
  }
})

test('parseSyncWrite: the id, and only objects for the profile and settings, strings for the two stamps', () => {
  assert.deepEqual(parseSyncWrite('{"id":"p-1","keelProfile":{"rules":[]},"keelProfileUpdatedAt":"t","keelProfileUpdatedBy":"d","settings":{"board":true},"ignored":1}'), {
    id: 'p-1',
    fields: { keelProfile: { rules: [] }, keelProfileUpdatedAt: 't', keelProfileUpdatedBy: 'd', settings: { board: true } },
  })
  assert.deepEqual(parseSyncWrite('{"id":"p-1"}'), { id: 'p-1', fields: {} }, 'fields it does not name are not touched')
  assert.deepEqual(parseSyncWrite('{"id":"p-1","keelProfile":{}}').fields, { keelProfile: {} }, 'an empty profile is an object')
  // expectKeelProfile: what the caller compared; null means "the entry had none"
  assert.deepEqual(parseSyncWrite('{"id":"p-1","expectKeelProfile":null}'), { id: 'p-1', fields: {}, expect: { keelProfile: null } })
  assert.deepEqual(parseSyncWrite('{"id":"p-1","keelProfile":{"a":1},"expectKeelProfile":{"rules":[]}}'), {
    id: 'p-1',
    fields: { keelProfile: { a: 1 } },
    expect: { keelProfile: { rules: [] } },
  })
  for (const [text, why] of [
    ['{"id":"p","expectKeelProfile":[]}', /"expectKeelProfile" must be a JSON object, or null/],
    ['{"id":"p","expectKeelProfile":"x"}', /"expectKeelProfile" must be a JSON object, or null/],
    ['nope', /not JSON/],
    ['[]', /one JSON object/],
    ['{}', /"id" must be/],
    ['{"id":""}', /"id" must be/],
    ['{"id":"p","keelProfile":[]}', /"keelProfile" must be a JSON object/],
    ['{"id":"p","keelProfile":"x"}', /"keelProfile" must be a JSON object/],
    ['{"id":"p","keelProfile":null}', /"keelProfile" must be a JSON object/],
    ['{"id":"p","settings":1}', /"settings" must be a JSON object/],
    ['{"id":"p","keelProfileUpdatedAt":5}', /"keelProfileUpdatedAt" must be a string/],
    ['{"id":"p","keelProfileUpdatedBy":{}}', /"keelProfileUpdatedBy" must be a string/],
  ] as const) {
    assert.throws(() => parseSyncWrite(text), why, text)
  }
})
