// The two one-off scripts of ks-flow 0.9 refuse to run on 0.10 (its first start
// copies a store's data), with one sentence and exit 1, before they read a
// config or open a store. The test runs them under a throwaway home and data
// folder; nothing real is touched either way.
import { strict as assert } from 'node:assert';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const SRC = join(dirname(fileURLToPath(import.meta.url)), '..');

for (const script of ['backfill-devices.ts', 'retag-device.ts']) {
  test(`${script}: refuses to run on 0.10 with one sentence, exit 1, before touching anything`, () => {
    const home = mkdtempSync(join(tmpdir(), 'ks-oneoff-'));
    try {
      const r = spawnSync(process.execPath, ['--import', 'tsx', join(SRC, '..', 'scripts', 'one-off', script), '--from', 'x', '--dry-run'], {
        cwd: SRC,
        encoding: 'utf8',
        timeout: 60_000,
        env: { PATH: process.env.PATH ?? '', HOME: home, KS_CONFIG_DIR: join(home, 'cfg'), KS_FLOW_DATA: join(home, 'data'), KS_MEMORY_DIR: '' },
      });
      assert.equal(r.status, 1, r.stderr);
      assert.equal(r.stdout, '');
      assert.match(r.stderr, /does not need it/);
      assert.match(r.stderr, /first start/);
      assert.equal(r.stderr.trim().split('\n').length, 1, 'one sentence, nothing else');
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
}
