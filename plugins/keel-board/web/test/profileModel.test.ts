// Settings → "Profile and this Mac": the pure model (lib/profileModel.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import {
  editArgs,
  flattenPlugins,
  formToSource,
  isOverrideKey,
  isProfilePath,
  linesToList,
  newestVersions,
  parseEdit,
  parseFailure,
  parseRef,
  pluginSettingRows,
  restorePlan,
  sameJson,
  shownValue,
  sourceToForm,
} from '@/lib/profileModel';

test('shownValue: an override wins and the profile’s own value is kept to say what it overrides', () => {
  const profile = { worktree: { dir: '../x-worktree' }, knowledge: {} };
  assert.deepEqual(shownValue(profile, { 'worktree.dir': '~/wt/x' }, 'worktree.dir'), { value: '~/wt/x', from: 'device', overridden: '../x-worktree' });
  assert.deepEqual(shownValue(profile, {}, 'worktree.dir'), { value: '../x-worktree', from: 'profile' });
  assert.deepEqual(shownValue(profile, {}, 'knowledge.path'), { value: undefined, from: 'none' });
  // An override of a field the profile lacks: nothing is overridden.
  assert.deepEqual(shownValue(profile, { 'knowledge.path': '~/k' }, 'knowledge.path'), { value: '~/k', from: 'device' });
  assert.deepEqual(shownValue(null, {}, 'worktree.dir'), { value: undefined, from: 'none' });
});

test('plugin settings: the store’s leaves with this Mac’s overrides on top, and overrides of keys the store lacks', () => {
  const store = { 'ks-plugin': { memory: { dir: '~/git/mem', mode: 'sync' } }, other: { on: true } };
  assert.deepEqual(flattenPlugins(store).map((r) => r.key), ['plugins.ks-plugin.memory.dir', 'plugins.ks-plugin.memory.mode', 'plugins.other.on']);
  const rows = pluginSettingRows(store, { 'plugins.ks-plugin.memory.dir': '/elsewhere', 'plugins.new.k': 'v', 'worktree.dir': 'ignored' });
  assert.deepEqual(rows, [
    { key: 'plugins.ks-plugin.memory.dir', store: '~/git/mem', override: '/elsewhere' },
    { key: 'plugins.ks-plugin.memory.mode', store: 'sync' },
    { key: 'plugins.new.k', store: undefined, override: 'v' },
    { key: 'plugins.other.on', store: true },
  ]);
  assert.deepEqual(pluginSettingRows(undefined, {}), []);
});

test('paths and keys: what keel-project takes', () => {
  assert.ok(isProfilePath('worktree.dir') && isProfilePath('sources.0.start') && isProfilePath('rules'));
  for (const bad of ['', 'a..b', '.a', 'a.', '__proto__.x', 'a.constructor', 'a b', 'a;rm', 'a/b']) assert.ok(!isProfilePath(bad), bad);
  assert.ok(isOverrideKey('worktree.dir') && isOverrideKey('knowledge.path') && isOverrideKey('agent') && isOverrideKey('plugins.ks-x.memory.dir'));
  for (const bad of ['plugins.x', 'plugins', 'rules', 'worktree.copy', 'plugins..x', 'plugins.__proto__.x', 'plugins.a b.c']) assert.ok(!isOverrideKey(bad), bad);
  assert.deepEqual(parseRef('ks:rules/a.md'), { plugin: 'ks', rest: 'rules/a.md' });
  assert.equal(parseRef('nocolon'), null);
});

test('parseFailure: a refused edit lists its problems, any other failure is an error', () => {
  const refused = parseFailure(1, 'keel-project: rules = ["x:a.md"]: the profile would fail its checks; nothing was written:\n  - rules[0]: plugin x is not switched on in this project\n  - rules[1]: nope\n');
  assert.equal(refused.kind, 'refused');
  assert.match(refused.message, /^rules = .*nothing was written:$/);
  assert.deepEqual(refused.problems, ['rules[0]: plugin x is not switched on in this project', 'rules[1]: nope']);
  assert.deepEqual(parseFailure(2, 'keel-project: cannot write /x from here'), { kind: 'error', message: 'cannot write /x from here', problems: [] });
  assert.equal(parseFailure(1, 'keel-project: No project p on this Mac.').kind, 'error');
  assert.match(parseFailure(null, '').message, /did not finish/);
});

test('parseEdit and editArgs: every value is passed as an argument, a profile value as JSON, after -- so a dash is not an option', () => {
  const set = parseEdit({ action: 'set', path: 'worktree.dir', value: '--weird "q" $(x)' });
  assert.ok(!('error' in set));
  assert.deepEqual(editArgs('p-abc123', set as never), ['profile', 'set', '--project', 'p-abc123', '--', 'worktree.dir', '"--weird \\"q\\" $(x)"']);
  // a string that looks like a number stays a string
  assert.deepEqual(editArgs('p', { action: 'set', path: 'review.loop', value: '123' }), ['profile', 'set', '--project', 'p', '--', 'review.loop', '"123"']);
  assert.deepEqual(editArgs('p', { action: 'set', path: 'worktree.copy', value: ['a', 'b'] }), ['profile', 'set', '--project', 'p', '--', 'worktree.copy', '["a","b"]']);
  assert.deepEqual(editArgs('p', { action: 'unset', path: 'rules' }), ['profile', 'unset', '--project', 'p', '--', 'rules']);
  assert.deepEqual(editArgs('p', { action: 'override-set', key: 'worktree.dir', value: '-weird' }), ['override', 'set', '--project', 'p', '--', 'worktree.dir', '-weird']);
  assert.deepEqual(editArgs('p', { action: 'override-unset', key: 'knowledge.path' }), ['override', 'unset', '--project', 'p', '--', 'knowledge.path']);

  // this Mac's agent: an override of the list's agents only
  assert.deepEqual(parseEdit({ action: 'override-set', key: 'agent', value: 'codex' }), { action: 'override-set', key: 'agent', value: 'codex' });
  assert.deepEqual(editArgs('p', { action: 'override-set', key: 'agent', value: 'codex' }), ['override', 'set', '--project', 'p', '--', 'agent', 'codex']);
  assert.deepEqual(parseEdit({ action: 'override-unset', key: 'agent' }), { action: 'override-unset', key: 'agent' });
  assert.ok('error' in (parseEdit({ action: 'override-set', key: 'agent', value: 'gemini' }) as object));

  for (const bad of [null, 'x', {}, { action: 'drop' }, { action: 'set', path: 'a b', value: 1 }, { action: 'set', path: 'a' }, { action: 'unset', path: '' }, { action: 'override-set', key: 'rules', value: 'x' }, { action: 'override-set', key: 'worktree.dir', value: '  ' }, { action: 'override-set', key: 'worktree.dir', value: 5 }, { action: 'override-unset', key: 'x' }]) {
    assert.ok('error' in (parseEdit(bad) as object), JSON.stringify(bad));
  }
});

test('restorePlan: unset what the version lacks, then set what differs; keys that match are left alone', () => {
  const current = { ticketPrefixes: ['KAR'], worktree: { dir: 'a', copy: ['x'] }, rules: ['p:r.md'], review: { loop: 'l' } };
  const target = { worktree: { copy: ['x'], dir: 'a' }, rules: ['p:r.md', 'p:s.md'], knowledge: { path: '~/k' } };
  assert.deepEqual(restorePlan(current, target), [
    { op: 'unset', path: 'ticketPrefixes' },
    { op: 'unset', path: 'review' },
    { op: 'set', path: 'rules', value: ['p:r.md', 'p:s.md'] },
    { op: 'set', path: 'knowledge', value: { path: '~/k' } },
  ]);
  assert.deepEqual(restorePlan(target, target), []);
  assert.deepEqual(restorePlan(null, { a: 1 }), [{ op: 'set', path: 'a', value: 1 }]);
  assert.deepEqual(restorePlan({ a: 1 }, {}), [{ op: 'unset', path: 'a' }]);
  assert.ok(sameJson({ a: [1, { b: 2 }] }, { a: [1, { b: 2 }] }) && !sameJson({ a: [1] }, { a: [1, 2] }) && !sameJson({ a: 1 }, { b: 1 }));
});

test('newestVersions: newest first, at most the limit, rows without a profile are left out', () => {
  const rows = [
    { uid: 'p-1', projectId: 'p', profile: { a: 1 }, updatedAt: '2026-12-01T10:00:00.000Z', updatedBy: 'A' },
    { uid: 'p-3', projectId: 'p', profile: { a: 3 }, updatedAt: '2026-12-03T10:00:00.000Z', updatedBy: 'B', replaced: true },
    { uid: 'p-2', projectId: 'p', profile: { a: 2 }, updatedAt: '2026-12-02T10:00:00.000Z', updatedBy: 'A' },
    { uid: 'bad', profile: 'nope', updatedAt: '2027-01-01T00:00:00.000Z' },
    'junk',
  ];
  assert.deepEqual(newestVersions(rows).map((v) => v.uid), ['p-3', 'p-2', 'p-1']);
  assert.equal(newestVersions(rows)[0].replaced, true);
  assert.equal(newestVersions(rows)[1].replaced, false);
  assert.deepEqual(newestVersions(rows, 2).map((v) => v.uid), ['p-3', 'p-2']);
});

test('source form: fields as text and back; empty optional fields are left out', () => {
  const src = { name: 'linear', can: ['start', 'context'], recognises: '^[A-Z]+-[0-9]+$', start: 'keel:start-ticket' };
  assert.deepEqual(sourceToForm(src), { name: 'linear', can: 'start, context', recognises: '^[A-Z]+-[0-9]+$', start: 'keel:start-ticket' });
  assert.deepEqual(formToSource(sourceToForm(src)), src);
  assert.deepEqual(formToSource({ name: ' slack ', can: 'context  updates', recognises: '', start: '' }), { name: 'slack', can: ['context', 'updates'] });
  assert.deepEqual(linesToList(' a \n\nb\na\n'), ['a', 'b']);
});
