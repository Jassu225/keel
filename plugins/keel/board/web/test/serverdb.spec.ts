// The board server's store writes (lib/serverdb.ts): held, queued or refused
// while this device is read-only, and a local store that isn't there yet.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { adminFirestore, queuedWriteRefusal } from '@/lib/serverdb';
import { isNetworkError, SCHEMA_VERSION, writeOrQueue } from '@/lib/outbox';
import { localBoard } from './fakeFirestore';

const dir = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-serverdb-'));

const status = (d: string, s: Record<string, unknown>): void => writeFileSync(join(d, 'version-status.json'), JSON.stringify(s));

test('M6: under settings-unread writeOrQueue queues (reason held) without writing; behind or waiting for the move it refuses', async () => {
  const d = dir();
  status(d, { readOnly: true, readOnlyWhy: 'settings-unread', schemaVersion: 2, storeSchemaVersion: 0 });
  let applied = 0;
  await writeOrQueue(d, [{ op: 'set', path: 'reminders/r1', data: { a: 1 } }], async () => {
    applied++;
  });
  assert.equal(applied, 0);
  const files = readdirSync(join(d, 'outbox')).filter((f) => f.endsWith('.json'));
  assert.equal(files.length, 1);
  const e = JSON.parse(readFileSync(join(d, 'outbox', files[0]), 'utf8'));
  assert.deepEqual([e.reason, e.path, e.schemaVersion], ['held', 'reminders/r1', SCHEMA_VERSION]);
  for (const st of [{ readOnly: true, needsProjectMove: true, readOnlyWhy: 'needs-project-move' }, { readOnly: true, readOnlyWhy: 'schema-behind', schemaVersion: 2, storeSchemaVersion: 3 }]) {
    const d2 = dir();
    status(d2, st);
    await assert.rejects(writeOrQueue(d2, [{ op: 'set', path: 'reminders/r1', data: {} }], async () => {}), (x: unknown) => (x as { status?: number }).status === 409);
    assert.equal(existsSync(join(d2, 'outbox')), false);
  }
});

test('queuedWriteRefusal lets an outbox route through while the daemon starts; the other reasons get the 409', () => {
  const d = dir();
  status(d, { readOnly: true, readOnlyWhy: 'settings-unread' });
  assert.equal(queuedWriteRefusal({ dataDir: d }), null);
  status(d, { readOnly: true, needsProjectMove: true, readOnlyWhy: 'needs-project-move' });
  assert.equal(queuedWriteRefusal({ dataDir: d })?.status, 409);
  status(d, { readOnly: false });
  assert.equal(queuedWriteRefusal({ dataDir: d }), null);
});

test("a local store the daemon has not started yet: reads fall back at once as when offline, and the board finds it once it is there", async () => {
  const d = dir();
  Object.assign(process.env, { KEEL_BOARD_DATA: d, DB_PROVIDER: 'local', KEEL_TRY: '' });
  await assert.rejects(adminFirestore(), (e: unknown) => isNetworkError(e) && /keel board start/.test((e as Error).message));
  localBoard(d);
  assert.equal(((await adminFirestore()) as unknown as { projectId: string }).projectId, 'demo-test');
  assert.equal(process.env.FIRESTORE_EMULATOR_HOST, undefined, 'the address is not left for what the board starts');
});
