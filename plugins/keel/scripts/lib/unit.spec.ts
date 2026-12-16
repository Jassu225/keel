// Run: node --import tsx --test lib/unit.spec.ts
// lib/unit.ts: a backlog file's entries, a unit's id and title, and the state.yaml
// of a unit, which scripts/workflow-unit must read like a ticket's (the status
// line's and the pane's readers are tested beside them, in hooks/).
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import yaml from 'yaml'

import { SCRIPTS_DIR } from './env.js'
import {
  findBacklogEntry,
  findUnit,
  formatUnitYaml,
  freshUnitState,
  newUnitId,
  parseBacklog,
  slugify,
  takenUnitIds,
  titleOf,
  unitFoldersIn,
  workflowUser,
} from './unit.js'

const BACKLOG = `# Backlog

Ideas agreed on but not scheduled. Newest first.

## keel-board

- **Keep each Mac's ks-docs clone current.** Nothing pulls it today, so docs
  committed on one Mac stay invisible.
  - a nested point
- **Board tabs share one set of Firestore listeners.** Today every open tab
  attaches its own.

  Instead, the board server keeps one listener per query.

## ks

- **Board tabs share nothing.** A second title that starts the same way.
- a plain item without a lead sentence
- **One line only**
`

test('parseBacklog: top-level items with a bold lead sentence, under their heading', () => {
  const entries = parseBacklog(BACKLOG)
  assert.deepEqual(
    entries.map((e) => [e.title, e.section]),
    [
      ["Keep each Mac's ks-docs clone current", 'keel-board'],
      ['Board tabs share one set of Firestore listeners', 'keel-board'],
      ['Board tabs share nothing', 'ks'],
      ['One line only', 'ks'],
    ],
  )
  assert.equal(entries[0].line, 7)
  assert.match(entries[0].text, /^\*\*Keep each Mac's ks-docs clone current\.\*\* Nothing pulls it today/)
  assert.match(entries[0].text, /- a nested point$/)
  assert.match(entries[1].text, /Instead, the board server keeps one listener per query\.$/)
  assert.equal(entries[2].text, '**Board tabs share nothing.** A second title that starts the same way.')
  assert.deepEqual(parseBacklog('no entries here\n'), [])
})

test('findBacklogEntry: by title, by slug, by number; never a guess between two', () => {
  const entries = parseBacklog(BACKLOG)
  assert.equal(findBacklogEntry(entries, 'board tabs share nothing.')?.title, 'Board tabs share nothing')
  assert.equal(findBacklogEntry(entries, 'keep-each-mac-s-ks-docs-clone-current')?.line, 7)
  assert.equal(findBacklogEntry(entries, '#2')?.title, 'Board tabs share one set of Firestore listeners')
  assert.equal(findBacklogEntry(entries, '#9'), null)
  assert.equal(findBacklogEntry(entries, 'Keep each Mac')?.line, 7, 'the start of exactly one title')
  assert.equal(findBacklogEntry(entries, 'Board tabs share'), null, 'the start of two titles')
  assert.equal(findBacklogEntry(entries, 'Fix the login page'), null)
  assert.equal(findBacklogEntry(entries, 'One'), null, 'too short to mean an entry')
})

test('slugify, titleOf and newUnitId', () => {
  assert.equal(slugify('Board tabs share one set of Firestore listeners'), 'board-tabs-share-one-set-of-firestore')
  assert.equal(slugify('  Fix: the "login" page!  '), 'fix-the-login-page')
  assert.equal(slugify('x'.repeat(60)).length, 40)
  assert.equal(slugify('!!!'), '')

  assert.equal(titleOf('Add a dark mode toggle. It should remember the choice.\nMore detail.'), 'Add a dark mode toggle')
  assert.equal(titleOf('fix typo'), 'fix typo')
  assert.ok(titleOf(`${'word '.repeat(40)}`).length <= 80)

  assert.equal(newUnitId('Fix the login page', new Set()), 'fix-the-login-page')
  assert.equal(newUnitId('Fix the login page', new Set(['fix-the-login-page', 'fix-the-login-page-2'])), 'fix-the-login-page-3')
  assert.equal(newUnitId('!!!', new Set()), 'unit')
})

test('takenUnitIds and workflowUser read the checkout\'s workflow/ tree', () => {
  const dir = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-unit-')))
  assert.equal(workflowUser(dir, 'Ada Lovelace'), 'ada-lovelace')
  assert.deepEqual([...takenUnitIds(dir)], [])
  mkdirSync(join(dir, 'workflow', 'Ada', 'units', 'fix-login'), { recursive: true })
  mkdirSync(join(dir, 'workflow', 'Ada', 'tickets', 'kar-12'), { recursive: true })
  assert.equal(workflowUser(dir, 'someone else'), 'Ada', 'the one folder already there')
  assert.deepEqual([...takenUnitIds(dir)].sort(), ['fix-login', 'kar-12'])
  mkdirSync(join(dir, 'workflow', 'Bob'))
  assert.equal(workflowUser(dir, 'Cy Doe'), 'cy-doe', 'two folders: not a guess')
})

test('a unit\'s state.yaml is read like a ticket\'s by every reader', () => {
  const state = freshUnitState(
    {
      identifier: 'fix-the-login-page',
      name: 'Fix the "login" page: it breaks',
      description: 'Fix the "login" page: it breaks on Safari.\nSecond line.',
      source: { kind: 'backlog', ref: 'docs/backlog.md: Fix the login page', url: null },
      username: 'ada',
    },
    new Date('2026-11-28T10:00:00Z'),
  )
  state.worktree_dir = '~/code/app-worktree/fix-the-login-page'
  state.phases.push({ number: 1, name: 'user-context-generation', status: 'IN_PROGRESS', started_at: null, ended_at: null })
  const text = formatUnitYaml(state, '/x/unit-state.schema.json')

  // YAML: what was written comes back.
  const doc = yaml.parse(text)
  assert.equal(doc.version, 2, 'a new unit is started in the newest workflow version')
  assert.match(text, /^version: 2$/m)
  assert.deepEqual(doc.unit.source, { kind: 'backlog', ref: 'docs/backlog.md: Fix the login page', url: null })
  assert.equal(doc.unit.description, 'Fix the "login" page: it breaks on Safari.\nSecond line.')
  assert.equal(doc.unit.whoami.username, 'ada')
  assert.match(text, /^worktree_dir: "~\/code\/app-worktree\/fix-the-login-page"$/m)

  // scripts/workflow-unit (awk), in a checkout the state points back at.
  const repo = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-unit-')))
  spawnSync('git', ['init', '-q', '-b', 'main'], { cwd: repo })
  const dir = join(repo, 'workflow', 'ada', 'units', 'fix-the-login-page')
  mkdirSync(dir, { recursive: true })
  state.worktree_dir = repo
  writeFileSync(join(dir, 'state.yaml'), formatUnitYaml(state, '/x/unit-state.schema.json'))
  const r = spawnSync(join(SCRIPTS_DIR, 'workflow-unit'), [], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH ?? '', HOME: '/nonexistent' } })
  assert.equal(r.status, 0)
  assert.deepEqual(r.stdout.trimEnd().split('\t'), [
    join(dir, 'state.yaml'),
    'unit',
    'fix-the-login-page',
    '-',
    'Fix the "login" page: it breaks',
  ])
})

test('unitFoldersIn and findUnit: the unit folders of a checkout; a unit by its title or its identifier (any case), main checkout first', () => {
  const put = (checkout: string, id: string, identifier: string, name: string) => {
    const dir = join(checkout, 'workflow', 'ada', 'units', id)
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, 'state.yaml'), `unit:\n  identifier: "${identifier}"\n  name: "${name}"\n  source:\n    kind: prompt\nphases: []\n`)
  }
  const main = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-unit-')))
  const wt = realpathSync(mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'ks-unit-')))
  assert.deepEqual(unitFoldersIn(main), [])
  put(main, 'AGW-1', 'AGW-1', 'Add a dark mode toggle')
  put(main, 'fix-the-login-page', 'fix-the-login-page', 'Fix the login page')
  mkdirSync(join(main, 'workflow', 'ada', 'units', 'empty-folder'), { recursive: true })
  mkdirSync(join(main, 'workflow', 'ada', 'tickets', 'kar-1'), { recursive: true })
  put(wt, 'AGW-2', 'AGW-2', 'Only in a worktree')
  assert.deepEqual(unitFoldersIn(main).map((u) => u.id).sort(), ['AGW-1', 'empty-folder', 'fix-the-login-page'], 'units only: no tickets')
  assert.equal(findUnit([main, wt], { title: 'Add a dark mode toggle' })?.identifier, 'AGW-1')
  assert.equal(findUnit([main, wt], { title: 'Only in a worktree' })?.identifier, 'AGW-2', 'a worktree\'s unit is found too')
  assert.equal(findUnit([main, wt], { title: 'add a dark mode toggle' }), null, 'a title is exact')
  assert.equal(findUnit([main, wt], { id: 'agw-2' })?.identifier, 'AGW-2', 'an identifier in any case')
  assert.equal(findUnit([main, wt], { id: 'FIX-THE-LOGIN-PAGE' })?.identifier, 'fix-the-login-page')
  assert.equal(findUnit([main, wt], { id: 'AGW-3' }), null)
  assert.equal(findUnit([main, wt], { id: 'empty-folder' }), null, 'a folder with no state is no unit')
})
