// The projects this Mac follows: tracked.json (the daemon writes it), read by the board (lib/projects.ts parseTracked, lib/trackedFile.ts).
import { strict as assert } from 'node:assert';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseTracked } from '@/lib/projects';
import { projectRoot, readTrackedProjects } from '@/lib/trackedFile';

const entry = (id: string, name: string, root: string, backup?: boolean): Record<string, unknown> => ({ id, name, root, ...(backup === undefined ? {} : { backup }) });

test('parseTracked: one entry per project, two clones of one project join', () => {
  const t = parseTracked({
    '/r/a/.git': entry('karma-ccc333', 'KarmaSuite', '/r/a', true),
    '/r/b/.git': entry('alpha-bbb222', 'Alpha', '/r/b', false),
    '/r/c/.git': entry('karma-ccc333', 'KarmaSuite', '/r/c', true),
  });
  assert.deepEqual(t, [
    { id: 'karma-ccc333', name: 'KarmaSuite', roots: ['/r/a', '/r/c'], backup: true },
    { id: 'alpha-bbb222', name: 'Alpha', roots: ['/r/b'], backup: false },
  ]);
});

test('parseTracked: bad entries are dropped, backup defaults to on, junk is []', () => {
  const t = parseTracked({
    '/a': entry('good-111', 'Good', '/a'),
    '/b': entry('Bad Id', 'Bad', '/b'),
    '/c': { id: 'no-root-1', name: 'x' },
    '/d': 'nope',
    '/e': null,
  });
  assert.deepEqual(t, [{ id: 'good-111', name: 'Good', roots: ['/a'], backup: true }]);
  assert.deepEqual(parseTracked(null), []);
  assert.deepEqual(parseTracked([entry('good-111', 'G', '/a')]), []);
  assert.deepEqual(parseTracked('x'), []);
});

test('readTrackedProjects / projectRoot read <dataDir>/tracked.json; a missing or broken file is []', () => {
  const dir = mkdtempSync(join(tmpdir(), 'keel-board-tracked-'));
  try {
    assert.deepEqual(readTrackedProjects(dir), []);
    assert.equal(projectRoot(dir, 'karma-ccc333'), undefined);
    writeFileSync(join(dir, 'tracked.json'), '{ not json');
    assert.deepEqual(readTrackedProjects(dir), []);

    const real = join(dir, 'checkout');
    mkdirSync(real);
    writeFileSync(
      join(dir, 'tracked.json'),
      JSON.stringify({
        '/gone/.git': entry('karma-ccc333', 'KarmaSuite', join(dir, 'gone')),
        [`${real}/.git`]: entry('karma-ccc333', 'KarmaSuite', real),
        '/x/.git': entry('alpha-bbb222', 'Alpha', join(dir, 'nowhere')),
      }),
    );
    assert.equal(readTrackedProjects(dir).length, 2);
    assert.equal(projectRoot(dir, 'karma-ccc333'), real, 'the first root that exists');
    assert.equal(projectRoot(dir, 'alpha-bbb222'), undefined, 'its root is gone');
    assert.equal(projectRoot(dir, 'unknown-999'), undefined);
    assert.equal(projectRoot(dir, null), undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
