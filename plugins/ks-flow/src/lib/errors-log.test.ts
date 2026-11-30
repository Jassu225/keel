// The problem entries (lib/errors-log.ts) the daemon clears at start. Throwaway data folders only.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { deadProblemKeys, openErrors, recordError, resolveError } from './errors-log.js';
import { scheduler } from './schedule.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('deadProblemKeys: only keys of a job or listener that is not registered; other kinds are left alone', () => {
  const open = ['job:masterRequests', 'job:linear', 'listener:settings', 'listener:devices', 'listener:foreignCards', 'listener:reminders', 'store:copy', 'door:open', 'job:inbox'];
  const dead = deadProblemKeys(open, { jobs: ['linear', 'inbox', 'door'], listeners: ['reminders', 'openItems'] });
  assert.deepEqual(dead, ['job:masterRequests', 'listener:settings', 'listener:devices', 'listener:foreignCards']);
  assert.deepEqual(deadProblemKeys(open, { jobs: open.filter((k) => k.startsWith('job:')).map((k) => k.slice(4)), listeners: open.filter((k) => k.startsWith('listener:')).map((k) => k.slice(9)) }), [], 'everything registered: nothing dead');
});

test('the set comes from the scheduler’s own table, so a job added later is never "dead"', () => {
  const clock = scheduler({ linear: { every: 1, run: () => {} }, inbox: { every: 1, run: () => {} } });
  assert.deepEqual(clock.names(), ['linear', 'inbox']);
  assert.deepEqual(deadProblemKeys(['job:linear', 'job:inbox', 'job:gone'], { jobs: clock.names(), listeners: [] }), ['job:gone']);
});

test('an entry left open by an earlier version is resolved on disk', () => {
  const dir = mkdtempSync(join(process.env.TMPDIR || tmpdir(), 'ksf-errs-'));
  made.push(dir);
  recordError(dir, { key: 'job:gone', title: 'A job that is gone', message: 'boom' });
  recordError(dir, { key: 'job:linear', title: 'Linear refresh', message: 'boom' });
  for (const key of deadProblemKeys(openErrors(dir).map((e) => e.key), { jobs: ['linear'], listeners: [] })) resolveError(dir, key);
  assert.deepEqual(openErrors(dir).map((e) => e.key), ['job:linear']);
});

test('deadProblemKeys: a per-project key (job:<name>:<projectId>) lives as long as its job does', () => {
  const open = ['job:linear:karmasuite-k3f9x2', 'job:backup:other-a1b2c3', 'job:gone:karmasuite-k3f9x2'];
  assert.deepEqual(deadProblemKeys(open, { jobs: ['linear', 'backup'], listeners: [] }), ['job:gone:karmasuite-k3f9x2']);
});
