// Dev mode on the board server (lib/devMode.ts, bin/keel-board-dev): the marker
// in the data folder names the clone the board runs from.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEV_MODE_FILE, readDevMode } from '@/lib/devMode';

test('dev mode: on with a marker that names a root, off otherwise', () => {
  const dir = mkdtempSync(join(tmpdir(), 'devmode-'));
  assert.equal(readDevMode(dir), null);
  writeFileSync(join(dir, DEV_MODE_FILE), 'not json');
  assert.equal(readDevMode(dir), null);
  writeFileSync(join(dir, DEV_MODE_FILE), JSON.stringify({ since: '2026-12-10T00:00:00Z' }));
  assert.equal(readDevMode(dir), null);
  const root = mkdtempSync(join(tmpdir(), 'devmode-clone-'));
  writeFileSync(join(dir, DEV_MODE_FILE), JSON.stringify({ root }));
  // Its clone has no bin/keel-board (moved, deleted): no dev mode, as bin/keel-board decides.
  assert.equal(readDevMode(dir), null);
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(root, 'bin', 'keel-board'), '#!/bin/bash\n');
  assert.deepEqual(readDevMode(dir), { root, since: null });
  writeFileSync(join(dir, DEV_MODE_FILE), JSON.stringify({ root, since: '2026-12-10T00:00:00Z' }));
  assert.deepEqual(readDevMode(dir), { root, since: '2026-12-10T00:00:00Z' });
});
