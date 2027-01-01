// When the daemon runs keel setup sync (lib/plugin-sync.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { appliedChanges, appliedLists, externalSig, hasCheckoutHere, messagingDue, parseSyncOutput, projectsDue as due, tasksDue } from './plugin-sync.js';

const projectsDue = (r: unknown, a: unknown, now: number) => due(r, a, now, () => true);

test('projectsDue: a list not applied here; not one backing off; a new list at once', () => {
  const reg = (applied: unknown) => ({ projects: { a: { settings: { keelPlugins: ['y@keel', 'x@keel'] }, keelPluginsApplied: applied }, b: { settings: {} } } });
  assert.deepEqual(projectsDue(reg(['x@keel', 'y@keel']), {}, 0), []);
  assert.deepEqual(projectsDue(reg(undefined), {}, 0), ['a']);
  const failed = { a: { ok: false, list: ['x@keel', 'y@keel'], nextTryAt: 100 } };
  assert.deepEqual(projectsDue(reg(undefined), failed, 50), []);
  assert.deepEqual(projectsDue(reg(undefined), failed, 100), ['a']);
  assert.deepEqual(projectsDue(reg(undefined), { a: { ok: false, list: ['x@keel'], nextTryAt: 100 } }, 50), ['a'], 'another list than the one that failed');
  assert.deepEqual(projectsDue(null, null, 0), []);
});

test('parseSyncOutput: the last JSON line', () => {
  assert.equal(parseSyncOutput('nothing\n'), null);
  const r = parseSyncOutput('a line\n{"state":"ok","projects":[{"id":"a","state":"applied"}]}\n');
  assert.equal(r?.state, 'ok');
  assert.equal(r?.projects[0].id, 'a');
});

test('appliedChanges: what was added and removed per project; nothing the first time or when the same', () => {
  const now = appliedLists({ projects: { a: { keelPluginsApplied: ['x@keel', 'y@other'] }, b: { keelPluginsApplied: ['z@keel'] }, c: {} } });
  assert.deepEqual(now, { a: ['x@keel', 'y@other'], b: ['z@keel'] });
  assert.deepEqual(appliedChanges(null, now), []);
  assert.deepEqual(appliedChanges(now, now), []);
  assert.deepEqual(appliedChanges({ a: ['x@keel', 'w@keel'] }, now), [
    { id: 'a', text: 'added y@other; removed w' },
    { id: 'b', text: 'added z' },
  ]);
});

test('hasCheckoutHere: a root on this Mac, ~ expanded', () => {
  const exists = (p: string) => p === '/h/proj';
  assert.equal(hasCheckoutHere({ roots: ['~/proj'] }, '/h', exists), true);
  assert.equal(hasCheckoutHere({ roots: ['~/other'] }, '/h', exists), false);
  assert.equal(hasCheckoutHere({}, '/h', exists), false);
});

test('messagingDue: a second Mac or Codex turns it on; a person\'s removal, no list and the board off leave it', () => {
  const reg = (settings: object, board?: boolean) => ({ projects: { a: { name: 'A', roots: ['~/a'], board, settings: { keelPlugins: [], ...settings } } } });
  const mac = (over: object = {}) => ({ projectPlugins: { a: ['keel-board'] }, apps: ['claude'], ...over });
  const why = (settings: object, devices: object[]) => messagingDue(reg(settings), devices, () => true).map((d) => d.why);
  assert.deepEqual(why({}, [mac()]), [], 'one Mac, Claude Code only');
  assert.deepEqual(why({}, [mac(), mac()]), ['it is on 2 Macs']);
  assert.deepEqual(why({}, [mac({ apps: ['codex'] })]), ['Codex can be used in it'], 'Codex alone, on one Mac');
  assert.deepEqual(why({}, [mac(), mac({ apps: ['claude', 'codex'] })]), ['it is on 2 Macs and Codex can be used in it']);
  assert.deepEqual(why({}, [mac(), mac({ forgotten: true })]), [], 'a forgotten Mac does not count');
  assert.deepEqual(why({}, [mac(), mac({ projectPlugins: { b: [] }, apps: ['codex'] })]), [], 'a Mac without this project does not count');
  assert.deepEqual(why({}, [mac({ apps: undefined }), {}]), [], 'an older Mac publishes neither');
  const two = [mac(), mac()];
  assert.deepEqual(why({ keelPlugins: ['keel-messaging@keel'] }, two), []);
  assert.deepEqual(why({ keelPluginsOff: ['keel-messaging@keel'] }, two), [], 'taken off by a person');
  assert.deepEqual(why({ keelPlugins: undefined }, two), []);
  assert.deepEqual(why({ keelPlugins: ['keel-board@keel'] }, two), ['it is on 2 Macs'], 'a list from before the merge');
  assert.deepEqual(messagingDue(reg({}, false), two, () => true), [], 'its board is off on this Mac');
  assert.deepEqual(messagingDue(reg({}), two, () => false), [], 'no checkout here');
});

test('tasksDue: only where Codex can be used, and never again once a person took it off', () => {
  const reg = (settings: object = {}) => ({ projects: { a: { name: 'A', roots: ['~/a'], settings: { keelPlugins: [], ...settings } } } });
  const mac = (...apps: string[]) => ({ projectPlugins: { a: [] }, apps });
  assert.deepEqual(tasksDue(reg(), [mac('claude'), mac('claude')], () => true), [], 'two Macs, no Codex');
  assert.deepEqual(tasksDue(reg(), [mac('claude'), mac('codex')], () => true), [{ id: 'a', name: 'A', why: 'Codex can be used in it' }]);
  assert.deepEqual(tasksDue(reg({ keelPluginsOff: ['keel-tasks@keel'] }), [mac('codex')], () => true), []);
  assert.deepEqual(tasksDue(reg({ keelPlugins: ['keel-tasks@keel'] }), [mac('codex')], () => true), []);
});

test('externalSig: changes with a project’s outside plugins and nothing else', () => {
  const reg = (settings: object) => ({ projects: { p: { settings } } });
  const one = externalSig(reg({ externalPlugins: { 'a@mk': { from: {} } } }));
  assert.equal(externalSig(reg({ externalPlugins: { 'a@mk': { from: {} } }, keelPlugins: ['x@keel'] })), one);
  assert.notEqual(externalSig(reg({ externalPlugins: {} })), one);
  assert.equal(externalSig(null), '[]');
});
