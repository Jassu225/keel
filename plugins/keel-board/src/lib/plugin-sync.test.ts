// When the daemon runs keel setup sync (lib/plugin-sync.ts).
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { hasCheckoutHere, parseSyncOutput, projectsDue as due } from './plugin-sync.js';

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

test('hasCheckoutHere: a root on this Mac, ~ expanded', () => {
  const exists = (p: string) => p === '/h/proj';
  assert.equal(hasCheckoutHere({ roots: ['~/proj'] }, '/h', exists), true);
  assert.equal(hasCheckoutHere({ roots: ['~/other'] }, '/h', exists), false);
  assert.equal(hasCheckoutHere({}, '/h', exists), false);
});
