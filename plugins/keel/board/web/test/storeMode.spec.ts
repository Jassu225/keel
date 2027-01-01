// Where the store is, decided twice: by the daemon (src/lib/config.ts, src/lib/localstore.ts) and by the board (lib/storeMode.ts).
import { strict as assert } from 'node:assert';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { storeMode, storeOf } from '@/lib/storeMode';

const src = '../../src/lib'; // the daemon's own, outside this TypeScript project
const { storeMode: daemonStoreMode } = (await import(`${src}/config.ts`)) as { storeMode: typeof storeMode };
const { localProject } = (await import(`${src}/localstore.ts`)) as { localProject: (dir: string) => string };

test('both decide the same for every setting', () => {
  const pick = [undefined, '', 'x'];
  for (const provider of [undefined, '', 'local', 'pocketbase', 'firestore'])
    for (const mode of [undefined, '', 'emulator', 'cloud'])
      for (const project of pick)
        for (const tryMode of [false, true]) {
          const v = { provider, mode, project, tryMode };
          assert.equal(storeMode(v), daemonStoreMode(v), JSON.stringify(v));
        }
  assert.equal(storeMode({}), 'local');
  assert.equal(storeMode({ mode: 'cloud', project: 'p' }), 'cloud');
});

test("the board reads the id the daemon made; '' before that", () => {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-mode-'));
  const env = { KEEL_BOARD_DATA: d, DB_PROVIDER: 'local' };
  assert.equal(storeOf(env).gcpProjectId, '');
  const id = localProject(join(d, 'store'));
  assert.equal(storeOf(env).gcpProjectId, id);
});
