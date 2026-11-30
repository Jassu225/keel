// What a device records when a reminder fires (lib/reminders-fired.ts): it goes
// into this device's own file and never into the reminder doc, so firing and
// re-nagging never change the doc's `updatedAt` (only a person's change does:
// a merged master take-over compares reminders by it).
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import type { ReminderDoc } from './db/types.js';
import { readFired, recordFired, shouldFire, writeFired } from './reminders-fired.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('firing and re-nagging read the reminder doc and change none of it: updatedAt (and every other field) stays, the record goes to this device’s file', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-fired-'));
  made.push(dir);
  const doc: ReminderDoc = Object.freeze({ uid: 'n1', projectId: 'p', kind: 'note', text: 't', dueAt: '2026-11-29T09:00:00.000Z', createdAt: '2026-11-01T00:00:00.000Z', updatedAt: '2026-11-20T00:00:00.000Z' }) as ReminderDoc;
  const before = JSON.stringify(doc);
  const day = 86_400_000;
  const t0 = Date.parse('2026-11-29T10:00:00.000Z');
  let map = readFired(dir);
  assert.equal(shouldFire(doc, map, t0), true, 'due and never fired');
  map = recordFired(map, doc, t0);
  writeFired(dir, map);
  assert.equal(shouldFire(doc, readFired(dir), t0 + 1000), false, 'fired just now');
  assert.equal(shouldFire(doc, readFired(dir), t0 + day + 1000), true, 're-nags after a day');
  map = recordFired(readFired(dir), doc, t0 + day + 1000);
  writeFired(dir, map);
  assert.equal(JSON.stringify(doc), before, 'the doc is exactly as it was');
  assert.equal(doc.updatedAt, '2026-11-20T00:00:00.000Z');
  assert.deepEqual(Object.keys(readFired(dir).n1).sort(), ['dueAt', 'firedAt'], 'the record holds the firing time and the due time it was for, nothing of the doc');
});
