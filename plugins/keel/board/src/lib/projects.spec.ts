// Tests for lib/projects.ts: card ids, contexts from `keel-project list --json`
// (pure), loadContexts with an injected runner, tracked.json, colours.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  cardUid,
  contextsFromList,
  hasLinearSource,
  loadContexts,
  loadContextsAsync,
  mayWriteProjectRows,
  PROJECT_COLOURS,
  pickColour,
  readTracked,
  splitUid,
  TRACKED_FILE,
  trackedFrom,
  unitPrefixAction,
  keepTracked,
  registryRetryMs,
  writeTracked,
  type ProjectContext,
  diffContexts,
  findProjectByRemotes,
  firstTrackedRoot,
  normalizeRemote,
  projectForCli,
  projectOfFolder,
  registryFile,
  registryStamp,
  resolveProjectArg,
  rowsSharingRemote,
  safeCardUid,
} from './projects.js';

const HOME = '/Users/x';
const entry = (over: Record<string, unknown> = {}) => ({
  id: 'karmasuite-k3f9x2',
  name: 'karmasuite',
  roots: ['~/karmasuite/karmasuite'],
  remotes: ['github.com/acme/karmasuite'],
  board: true,
  backup: true,
  addedAt: '2026-11-01T00:00:00Z',
  ...over,
});
const present = (...paths: string[]) => (p: string) => paths.includes(p);
const commonOf = (p: string) => (p.startsWith('/') ? `${p}/.git` : null);

// ── card ids ────────────────────────────────────────────────────────────────

test('cardUid and splitUid round-trip', () => {
  const uid = cardUid('karmasuite-k3f9x2', 'KAR-123');
  assert.equal(uid, 'karmasuite-k3f9x2~KAR-123');
  assert.deepEqual(splitUid(uid), { projectId: 'karmasuite-k3f9x2', unit: 'KAR-123' });
});

test('splitUid: splits on the first ~; no ~ (or no project id) has no project', () => {
  assert.deepEqual(splitUid('KAR-123'), { projectId: null, unit: 'KAR-123' });
  assert.deepEqual(splitUid('proj-a~x~y'), { projectId: 'proj-a', unit: 'x~y' });
  assert.deepEqual(splitUid('~KAR-1'), { projectId: null, unit: '~KAR-1' });
  assert.deepEqual(splitUid('Bad Id~KAR-1'), { projectId: null, unit: 'Bad Id~KAR-1' });
  assert.deepEqual(splitUid('proj-a~'), { projectId: null, unit: 'proj-a~' });
});

test('cardUid refuses a project id that is not one, and an empty or ~-holding unit', () => {
  for (const bad of ['', 'a', 'Upper-case', '-lead', 'has space', 'x'.repeat(65), 'a~b']) {
    assert.throws(() => cardUid(bad, 'KAR-1'), /not a project id/, bad);
  }
  assert.throws(() => cardUid('proj-a', ''), /not a unit id/);
  assert.throws(() => cardUid('proj-a', 'a~b'), /not a unit id/);
  assert.equal(cardUid('x'.repeat(64), 'u'), `${'x'.repeat(64)}~u`);
});

// ── contexts ────────────────────────────────────────────────────────────────

test('contextsFromList: expands ~/, keeps a project with an existing root, fills the fields', () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const out = contextsFromList([entry()], {}, present(root), commonOf, HOME);
  assert.deepEqual(out, [
    {
      id: 'karmasuite-k3f9x2',
      name: 'karmasuite',
      roots: [{ root, commonDir: `${root}/.git` }],
      worktreePaths: [],
      backup: true,
      linear: false,
      remotes: ['github.com/acme/karmasuite'],
    },
  ]);
});

test('contextsFromList: the registry\'s unitPrefix comes along when it is a valid prefix', () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const out = contextsFromList([entry({ unitPrefix: 'AGW' }), entry({ id: 'bad-aaaaaa', unitPrefix: 'agw-1' })], {}, present(root), commonOf, HOME);
  assert.deepEqual(out.map((c) => [c.id, c.unitPrefix]), [['karmasuite-k3f9x2', 'AGW'], ['bad-aaaaaa', undefined]]);
});

test('contextsFromList: board off, no root on disk, not a git repo, bad id: dropped', () => {
  const root = `${HOME}/a`;
  const list = [
    entry({ id: 'off-aaaaaa', board: false, roots: ['~/a'] }),
    entry({ id: 'gone-bbbbbb', roots: ['~/missing'] }),
    entry({ id: 'nogit-cccccc', roots: ['~/a'] }),
    entry({ id: 'Bad Id', roots: ['~/a'] }),
    entry({ id: 'ok-dddddd', roots: ['~/a'] }),
  ];
  const out = contextsFromList(list, {}, present(root), (p) => (p === root ? null : commonOf(p)), HOME);
  assert.deepEqual(out, []);
  const out2 = contextsFromList(list, {}, present(root), commonOf, HOME);
  assert.deepEqual(out2.map((c) => c.id), ['nogit-cccccc', 'ok-dddddd']);
});

test('contextsFromList: only roots that exist are kept; a second clone is a second root; same commonDir once', () => {
  const a = `${HOME}/a`;
  const b = `${HOME}/b`;
  const out = contextsFromList(
    [entry({ roots: ['~/a', '~/gone', '~/b', '~/a'], backup: false })],
    {},
    present(a, b),
    (p) => (p === b ? `${a}/.git` : commonOf(p)),
    HOME,
  );
  assert.equal(out.length, 1);
  assert.deepEqual(out[0].roots.map((r) => r.root), [a, b]);
  assert.equal(out[0].backup, false);
  // tracked.json: one key per commonDir, the later root of a shared common dir wins.
  assert.deepEqual(Object.keys(trackedFrom(out)), [`${a}/.git`]);
});

test('contextsFromList: linear = the profile has a linear source (name or kind)', () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const list = [entry(), entry({ id: 'other-eeeeee', roots: ['~/karmasuite/karmasuite'] }), entry({ id: 'third-ffffff' }), entry({ id: 'fourth-gggg' })];
  const profiles = {
    'karmasuite-k3f9x2': { dir: '/p', file: '/p/profile.json', profile: { sources: [{ name: 'slack' }, { name: 'linear', can: ['start'] }] } },
    'other-eeeeee': { profile: { sources: [{ name: 'slack' }, { name: 'grain' }] } },
    'third-ffffff': {},
    'fourth-gggg': { sources: [{ kind: 'Linear' }] },
  };
  const out = contextsFromList(list, profiles, present(root), commonOf, HOME);
  assert.deepEqual(out.map((c) => [c.id, c.linear]), [
    ['karmasuite-k3f9x2', true],
    ['other-eeeeee', false],
    ['third-ffffff', false],
    ['fourth-gggg', true],
  ]);
  assert.equal(hasLinearSource(null), false);
  assert.equal(hasLinearSource({ profile: { sources: 'linear' } }), false);
});

test('contextsFromList: not an array gives none', () => {
  assert.deepEqual(contextsFromList({ projects: [] }, {}, () => true, commonOf, HOME), []);
  assert.deepEqual(contextsFromList(null, {}, () => true, commonOf, HOME), []);
});

// ── loadContexts (injected runner) ──────────────────────────────────────────

test('loadContexts: list, then profile per kept project with a root as the cwd', () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const calls: Array<[string[], string]> = [];
  const out = loadContexts({
    home: HOME,
    exists: present(root),
    gitCommonDir: commonOf,
    run: (args, cwd) => {
      calls.push([args, cwd]);
      if (args[0] === 'list') return JSON.stringify([entry(), entry({ id: 'off-aaaaaa', board: false })]);
      return JSON.stringify({ profile: { sources: [{ name: 'linear' }] } });
    },
  });
  assert.deepEqual(calls, [
    [['list', '--json'], HOME],
    [['profile', '--json'], root],
  ]);
  assert.equal(out.length, 1);
  assert.equal(out[0].linear, true);
});

test('loadContexts: a profile that fails or is not JSON counts as none; a list that fails throws', () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const out = loadContexts({
    home: HOME,
    exists: present(root),
    gitCommonDir: commonOf,
    run: (args) => (args[0] === 'list' ? JSON.stringify([entry()]) : 'Project karmasuite has no profile: nothing of its own to run.'),
  });
  assert.equal(out[0].linear, false);
  assert.throws(() => loadContexts({ run: () => null }), /keel project list --json failed/);
  assert.throws(() => loadContexts({ run: () => 'not json' }), /did not print JSON/);
});

test('loadContextsAsync: the same contexts and calls as loadContexts, without blocking; the same errors', async () => {
  const root = `${HOME}/karmasuite/karmasuite`;
  const list = JSON.stringify([entry(), entry({ id: 'off-aaaaaa', board: false })]);
  const profile = JSON.stringify({ profile: { sources: [{ name: 'linear' }] } });
  const calls: Array<[string[], string]> = [];
  const gitAsked: string[] = [];
  const out = await loadContextsAsync({
    home: HOME,
    exists: present(root),
    gitCommonDir: async (r) => {
      gitAsked.push(r);
      return commonOf(r);
    },
    run: async (args, cwd) => {
      calls.push([args, cwd]);
      return args[0] === 'list' ? list : profile;
    },
  });
  const sync = loadContexts({ home: HOME, exists: present(root), gitCommonDir: commonOf, run: (args) => (args[0] === 'list' ? list : profile) });
  assert.deepEqual(out, sync);
  assert.deepEqual(calls, [
    [['list', '--json'], HOME],
    [['profile', '--json'], root],
  ]);
  assert.deepEqual(gitAsked, [root], 'each root once; none for a project with its board off');
  await assert.rejects(loadContextsAsync({ run: async () => null }), /keel project list --json failed/);
  await assert.rejects(loadContextsAsync({ run: async () => 'not json' }), /did not print JSON/);
});

// ── tracked.json ────────────────────────────────────────────────────────────

const ctx = (over: Partial<ProjectContext> = {}): ProjectContext => ({
  id: 'karmasuite-k3f9x2',
  name: 'karmasuite',
  roots: [{ root: '/r/karmasuite', commonDir: '/r/karmasuite/.git' }],
  worktreePaths: [],
  backup: true,
  linear: true,
  ...over,
});

test('tracked.json: written atomically, read back, one key per root commonDir', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-tracked-'));
  assert.deepEqual(readTracked(dir), {}, 'missing file: none');
  const two = ctx({ roots: [{ root: '/r/a', commonDir: '/r/a/.git' }, { root: '/r/b', commonDir: '/r/b/.git' }] });
  writeTracked(dir, [two, ctx({ id: 'other-aaaaaa', name: 'other', backup: false, roots: [{ root: '/o', commonDir: '/o/.git' }] })]);
  assert.deepEqual(readdirSync(dir), [TRACKED_FILE], 'no tmp file left behind');
  assert.deepEqual(JSON.parse(readFileSync(join(dir, TRACKED_FILE), 'utf8')), {
    '/r/a/.git': { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: '/r/a', backup: true },
    '/r/b/.git': { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: '/r/b', backup: true },
    '/o/.git': { id: 'other-aaaaaa', name: 'other', root: '/o', backup: false },
  });
  assert.deepEqual(readTracked(dir), trackedFrom([two, ctx({ id: 'other-aaaaaa', name: 'other', backup: false, roots: [{ root: '/o', commonDir: '/o/.git' }] })]));
  // A rewrite replaces it whole.
  writeTracked(dir, []);
  assert.deepEqual(readTracked(dir), {});
});

test('readTracked: garbage gives none; bad entries are dropped', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-tracked-'));
  writeFileSync(join(dir, TRACKED_FILE), '{not json');
  assert.deepEqual(readTracked(dir), {});
  writeFileSync(join(dir, TRACKED_FILE), JSON.stringify({ '/a/.git': { id: 'Bad', name: 'x', root: '/a' }, '/b/.git': { id: 'ok-bbbb', name: 'b', root: '/b' } }));
  assert.deepEqual(readTracked(dir), { '/b/.git': { id: 'ok-bbbb', name: 'b', root: '/b', backup: true } });
  writeFileSync(join(dir, TRACKED_FILE), '[]');
  assert.deepEqual(readTracked(dir), {});
});

// ── colours ─────────────────────────────────────────────────────────────────

test('PROJECT_COLOURS: eight distinct hex colours', () => {
  assert.equal(PROJECT_COLOURS.length, 8);
  assert.equal(new Set(PROJECT_COLOURS).size, 8);
  for (const c of PROJECT_COLOURS) assert.match(c, /^#[0-9a-f]{6}$/);
});

test('pickColour: the first one not used, ignoring case; cycles when all are used', () => {
  assert.equal(pickColour([]), PROJECT_COLOURS[0]);
  assert.equal(pickColour([PROJECT_COLOURS[0]]), PROJECT_COLOURS[1]);
  assert.equal(pickColour([PROJECT_COLOURS[1]]), PROJECT_COLOURS[0], 'a gap is filled first');
  assert.equal(pickColour([PROJECT_COLOURS[0].toUpperCase(), '#123456']), PROJECT_COLOURS[1]);
  assert.equal(pickColour([...PROJECT_COLOURS]), PROJECT_COLOURS[0], 'all used: cycles');
  assert.equal(pickColour([...PROJECT_COLOURS, '#111111', '#222222']), PROJECT_COLOURS[2]);
});


// ── P2: the registry file, context changes, folders, remotes, CLI project ────

const pctx = (over: Partial<ProjectContext> = {}): ProjectContext => ({
  id: 'karmasuite-k3f9x2',
  name: 'karmasuite',
  roots: [{ root: '/k', commonDir: '/k/.git' }],
  worktreePaths: ['/k', '/wt/KAR-1'],
  backup: true,
  linear: true,
  remotes: ['github.com/acme/karmasuite'],
  ...over,
});

test('registryFile: KEEL_CONFIG_DIR, else ~/.keel/config', () => {
  assert.equal(registryFile({ KEEL_CONFIG_DIR: '/cfg' }, '/h'), '/cfg/projects.json');
  assert.equal(registryFile({}, '/h'), '/h/.keel/config/projects.json');
});

test('registryStamp: changes with the file, "none" when missing (the daemon reloads on a change)', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-reg-'));
  const file = join(dir, 'projects.json');
  assert.equal(registryStamp(file), 'none');
  writeFileSync(file, '{"v":1}');
  const a = registryStamp(file);
  assert.notEqual(a, 'none');
  assert.equal(registryStamp(file), a, 'unchanged file, same stamp: no reload');
  writeFileSync(file, '{"v":1,"projects":{}}');
  assert.notEqual(registryStamp(file), a, 'size changed: reload');
  // mtime alone counts too
  const st = (m: number) => () => ({ mtimeMs: m, size: 5 });
  assert.notEqual(registryStamp('x', st(1)), registryStamp('x', st(2)));
});

test('diffContexts: added, removed, changed (worktrees alone are no change)', () => {
  const a = pctx();
  const b = pctx({ id: 'other-a1b2c3', name: 'other', roots: [{ root: '/o', commonDir: '/o/.git' }] });
  assert.deepEqual(diffContexts([], [a]), { added: [a.id], removed: [], changed: [] });
  assert.deepEqual(diffContexts([a, b], [a]), { added: [], removed: [b.id], changed: [] });
  assert.deepEqual(diffContexts([a], [{ ...a, worktreePaths: ['/elsewhere'] }]), { added: [], removed: [], changed: [] });
  assert.deepEqual(diffContexts([a], [{ ...a, backup: false }]), { added: [], removed: [], changed: [a.id] });
  assert.deepEqual(diffContexts([a], [{ ...a, name: 'ks' }]), { added: [], removed: [], changed: [a.id] });
  assert.deepEqual(diffContexts([a], [{ ...a, remotes: ['github.com/x/y'] }]).changed, [a.id]);
});

test('projectOfFolder: by common dir among the roots; a gone folder by its worktree prefix; else null', () => {
  const a = pctx();
  const b = pctx({ id: 'other-a1b2c3', roots: [{ root: '/o', commonDir: '/o/.git' }], worktreePaths: ['/o', '/owt/X-1'] });
  assert.equal(projectOfFolder('/wt/KAR-1/src', '/k/.git', [a, b]), a.id);
  assert.equal(projectOfFolder('/o/sub', '/o/.git', [a, b]), b.id);
  assert.equal(projectOfFolder('/x', '/x/.git', [a, b]), null, 'a repository nobody follows');
  assert.equal(projectOfFolder('/owt/X-1/deep', null, [a, b]), b.id, 'gone: worktree prefix');
  assert.equal(projectOfFolder('/owt/X-10', null, [a, b]), null, 'a prefix is a whole folder');
  assert.equal(projectOfFolder('/k', '/k/.git', []), null, 'no project followed');
});

test('safeCardUid: a uid, or null where cardUid would throw', () => {
  assert.equal(safeCardUid('karmasuite-k3f9x2', 'KAR-1'), 'karmasuite-k3f9x2~KAR-1');
  assert.equal(safeCardUid(null, 'KAR-1'), null);
  assert.equal(safeCardUid('Bad Id', 'KAR-1'), null);
  assert.equal(safeCardUid('karmasuite-k3f9x2', 'a~b'), null);
});

test('normalizeRemote: ssh, https and already-normal forms compare equal; local paths are none', () => {
  for (const r of ['git@github.com:Acme/KarmaSuite.git', 'https://github.com/acme/karmasuite', 'ssh://git@github.com:22/acme/karmasuite.git/', 'github.com/acme/karmasuite']) {
    assert.equal(normalizeRemote(r), 'github.com/acme/karmasuite', r);
  }
  assert.equal(normalizeRemote('/srv/repo.git'), null);
  assert.equal(normalizeRemote('file:///srv/repo.git'), null);
  assert.equal(normalizeRemote(''), null);
});

test('projects find: the oldest store row sharing a remote, or none', () => {
  const rows = [
    { uid: 'b-proj', name: 'b', remotes: ['github.com/acme/karmasuite'], createdAt: '2026-11-02T00:00:00Z' },
    { uid: 'a-proj', name: 'a', remotes: ['git@github.com:acme/karmasuite.git'], createdAt: '2026-11-01T00:00:00Z' },
    { uid: 'c-proj', name: 'c', remotes: ['github.com/acme/other'], createdAt: '2026-10-01T00:00:00Z' },
  ];
  assert.deepEqual(rowsSharingRemote(rows, ['https://github.com/acme/karmasuite.git']).map((r) => r.uid), ['b-proj', 'a-proj']);
  assert.equal(findProjectByRemotes(rows, ['https://github.com/acme/karmasuite.git'])?.uid, 'a-proj');
  assert.equal(findProjectByRemotes(rows, ['github.com/acme/nothing']), null);
  assert.equal(findProjectByRemotes(rows, []), null);
  assert.equal(findProjectByRemotes([{ uid: 'x' }], ['github.com/acme/karmasuite']), null, 'a row without remotes');
});

test('resolveProjectArg: an id, else a unique name (ignoring case)', () => {
  const known = [
    { id: 'karmasuite-k3f9x2', name: 'karmasuite' },
    { id: 'web-1', name: 'Web' },
    { id: 'web-2', name: 'web' },
  ];
  assert.equal(resolveProjectArg('karmasuite-k3f9x2', known)?.id, 'karmasuite-k3f9x2');
  assert.equal(resolveProjectArg('KarmaSuite', known)?.id, 'karmasuite-k3f9x2');
  assert.equal(resolveProjectArg('web', known), null, 'a name two projects share');
  assert.equal(resolveProjectArg('web-2', known)?.id, 'web-2');
  assert.equal(resolveProjectArg('nope', known), null);
});

test('projectForCli: --project, else the cwd (tracked.json), else the only project; else a reason', () => {
  const tracked = {
    '/k/.git': { id: 'karmasuite-k3f9x2', name: 'karmasuite', root: '/k', backup: true },
    '/o/.git': { id: 'other-a1b2c3', name: 'other', root: '/o', backup: true },
  };
  assert.deepEqual(projectForCli({ cwdCommonDir: '/o/.git', tracked }), { id: 'other-a1b2c3', name: 'other', why: 'the current folder' });
  assert.equal((projectForCli({ arg: 'karmasuite', cwdCommonDir: '/o/.git', tracked }) as { id: string }).id, 'karmasuite-k3f9x2');
  // A project only the store knows (another Mac's), by name.
  assert.equal((projectForCli({ arg: 'remote-only', cwdCommonDir: null, tracked, rows: [{ id: 'rem-9', name: 'remote-only' }] }) as { id: string }).id, 'rem-9');
  assert.match((projectForCli({ arg: 'nope', cwdCommonDir: null, tracked }) as { error: string }).error, /no project "nope"/);
  assert.match((projectForCli({ cwdCommonDir: '/elsewhere/.git', tracked }) as { error: string }).error, /none of the projects this Mac follows/);
  assert.match((projectForCli({ cwdCommonDir: null, tracked: {} }) as { error: string }).error, /follows no project/);
  const one = { '/k/.git': tracked['/k/.git'] };
  assert.equal((projectForCli({ cwdCommonDir: null, tracked: one }) as { why: string }).why, 'the only project this Mac follows');
});

test('firstTrackedRoot: the first tracked root that exists, else null', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-first-'));
  assert.equal(firstTrackedRoot(dir), null);
  writeTracked(dir, [pctx({ roots: [{ root: '/nonexistent/x', commonDir: '/n/.git' }] }), pctx({ id: 'here-1', roots: [{ root: dir, commonDir: `${dir}/.git` }] })]);
  assert.equal(firstTrackedRoot(dir), dir);
});

test('mayWriteProjectRows: nothing before the first meta/settings read (M2), nothing while read-only on any store (H3), D2 rows confirmed', () => {
  const ok = { followed: true, settingsRead: true, readOnly: false, rowsApply: true, confirmed: true };
  assert.equal(mayWriteProjectRows(ok), true);
  assert.equal(mayWriteProjectRows({ ...ok, settingsRead: false }), false, 'not before the first read, whatever the last status said');
  assert.equal(mayWriteProjectRows({ ...ok, readOnly: true }), false, 'read-only: behind, or waiting for the project move');
  assert.equal(mayWriteProjectRows({ ...ok, followed: false }), false);
  assert.equal(mayWriteProjectRows({ ...ok, confirmed: false }), false, 'its store row not confirmed yet');
  assert.equal(mayWriteProjectRows({ ...ok, rowsApply: false, confirmed: false }), true, 'no project rows on this store (before the backfill)');
});

test('unitPrefixAction: set when the row has none, differs when it has another (never overwritten), none otherwise', () => {
  assert.equal(unitPrefixAction('AGW', undefined), 'set');
  assert.equal(unitPrefixAction('AGW', ''), 'set');
  assert.equal(unitPrefixAction('AGW', 'agw'), 'none');
  assert.equal(unitPrefixAction('AGW', 'BEE'), 'differs');
  assert.equal(unitPrefixAction(undefined, 'BEE'), 'none');
  assert.equal(unitPrefixAction(undefined, undefined), 'none');
});

test('a failed first read keeps the tracked.json of the last run, so update still finds the checkout; none there: an empty one', () => {
  const dir = mkdtempSync(join(tmpdir(), 'kb-keep-'));
  keepTracked(dir);
  assert.deepEqual(readTracked(dir), {});
  writeTracked(dir, [pctx({ roots: [{ root: dir, commonDir: `${dir}/.git` }] })]);
  keepTracked(dir);
  assert.equal(firstTrackedRoot(dir), dir);
  assert.equal(registryRetryMs(false), 30_000);
  assert.equal(registryRetryMs(true), 300_000);
});
