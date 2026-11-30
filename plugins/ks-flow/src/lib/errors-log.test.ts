// The problem entries (lib/errors-log.ts) the daemon clears at start, and the
// job titles a person reads. Throwaway data folders only.
import { strict as assert } from 'node:assert';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { deadProblemKeys, openErrors, recordError, resolveError } from './errors-log.js';
import { JOB_TITLES } from './job-titles.js';
import { scheduler } from './schedule.js';

const made: string[] = [];
after(() => {
  for (const d of made.splice(0)) rmSync(d, { recursive: true, force: true });
});

test('deadProblemKeys: only keys of a job or listener that is not registered; other kinds are left alone', () => {
  const open = ['job:masterRequests', 'job:linear', 'listener:settings', 'listener:devices', 'listener:foreignCards', 'listener:masterRequests', 'listener:deviceCommands', 'listener:reminders', 'store:copy', 'door:open', 'job:person'];
  const dead = deadProblemKeys(open, { jobs: ['linear', 'person', 'door'], listeners: ['reminders', 'openItems'] });
  assert.deepEqual(dead, ['job:masterRequests', 'listener:settings', 'listener:devices', 'listener:foreignCards', 'listener:masterRequests', 'listener:deviceCommands']);
  assert.deepEqual(deadProblemKeys(open, { jobs: open.filter((k) => k.startsWith('job:')).map((k) => k.slice(4)), listeners: open.filter((k) => k.startsWith('listener:')).map((k) => k.slice(9)) }), [], 'everything registered: nothing dead');
});

test('the set comes from the scheduler’s own table, so a job added later is never "dead"', () => {
  const clock = scheduler({ linear: { every: 1, run: () => {} }, person: { every: 1, run: () => {} } });
  assert.deepEqual(clock.names(), ['linear', 'person']);
  assert.deepEqual(deadProblemKeys(['job:linear', 'job:person', 'job:masterRequests'], { jobs: clock.names(), listeners: [] }), ['job:masterRequests']);
});

test('an entry left open by the old version is resolved on disk', () => {
  const dir = mkdtempSync(join(tmpdir(), 'ksf-errs-'));
  made.push(dir);
  recordError(dir, { key: 'job:masterRequests', title: 'Master requests', message: 'boom' });
  recordError(dir, { key: 'job:linear', title: 'Linear refresh', message: 'boom' });
  for (const key of deadProblemKeys(openErrors(dir).map((e) => e.key), { jobs: ['linear'], listeners: [] })) resolveError(dir, key);
  assert.deepEqual(openErrors(dir).map((e) => e.key), ['job:linear']);
});

test('no job title talks about linked devices: a Mac with no link has none', () => {
  for (const [name, title] of Object.entries(JOB_TITLES)) assert.doesNotMatch(title, /link/i, `${name}: ${title}`);
  assert.equal(JOB_TITLES.person, 'Notes and Briefing data');
});
