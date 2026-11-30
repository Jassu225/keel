// The board's Firestore paths (lib/fsroot.ts, lib/serverdb.ts projectPath) and
// the live route's listeners (app/api/store/live, planned by liveQueries): every
// path lies under this device's part of the database, and every query is one a
// single-field index answers. No Firestore is reached: the queries are built on
// a recorder.
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { DEFAULT_FIRESTORE_ROOT, devicePart, fsPath, liveQueries, toQuery, type LiveQuery, type LiveScope } from '@/lib/fsroot';
import { tempDataDir } from './helpers';

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
const ENV = {
  KS_FLOW_DATA: t.dir,
  KS_DEVICE_ID: 'dev-a',
  KS_SECURITY_BIN: '/usr/bin/false',
  KS_CONFIG_DIR: join(t.dir, 'ks-config'),
  CLAUDE_PLUGIN_OPTION_firestore_root: '',
  FIRESTORE_ROOT: '',
};
before(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
});
after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

const PART = 'ksFlowDevices/dev-a';
const NOW = Date.parse('2026-11-29T12:00:00.000Z');

test('devicePart / fsPath: <root>/<deviceId>/<path>; a root or id with a slash is refused', () => {
  assert.equal(DEFAULT_FIRESTORE_ROOT, 'ksFlowDevices');
  assert.equal(devicePart('ksFlowDevices', 'dev-a'), PART);
  assert.equal(fsPath(PART, 'reminders/r1'), 'ksFlowDevices/dev-a/reminders/r1');
  assert.throws(() => devicePart('ksFlowDevices', '../dev-b'));
  assert.throws(() => devicePart('a/b', 'dev-a'));
});

test('serverdb.projectPath: every board read and write path is under this device’s part (default root, and firestore_root)', async () => {
  const { projectPath, serverConfig } = await import('@/lib/serverdb');
  const cfg = serverConfig();
  assert.equal(cfg.firestoreRoot, 'ksFlowDevices');
  for (const name of ['reminders', 'briefingItems', 'masterEvents', 'slack_names', 'devices/dev-a']) {
    assert.equal(projectPath(cfg, name), `${PART}/${name}`);
  }
  process.env.CLAUDE_PLUGIN_OPTION_firestore_root = 'otherRoot';
  try {
    assert.equal(projectPath(serverConfig(), 'reminders'), 'otherRoot/dev-a/reminders');
  } finally {
    process.env.CLAUDE_PLUGIN_OPTION_firestore_root = '';
  }
});

/** A query recorder: what toQuery asked of Firestore. */
class Rec {
  calls: string[] = [];
  constructor(readonly path: string) {}
  where(field: string, op: string, value: string | boolean): Rec {
    this.calls.push(`where ${field} ${op} ${value}`);
    return this;
  }
  orderBy(field: string, dir: string): Rec {
    this.calls.push(`orderBy ${field} ${dir}`);
    return this;
  }
  limit(n: number): Rec {
    this.calls.push(`limit ${n}`);
    return this;
  }
}

const SCOPES: LiveScope[] = ['board', 'briefing', 'activity'];

test('the live route reads only this device’s part: every listener, on the master device and elsewhere', () => {
  for (const isMaster of [true, false]) {
    for (const scope of SCOPES) {
      for (const q of liveQueries(scope, PART, 'dev-a', isMaster, NOW)) {
        if (q.empty) continue;
        if (q.doc) assert.ok(q.doc.startsWith(`${PART}/`), q.doc);
        assert.ok(q.coll?.startsWith(`${PART}/`), `${scope}.${q.key}: ${q.coll}`);
      }
    }
  }
  // Off the master device, the person-level keys are not read at all.
  const off = SCOPES.flatMap((s) => liveQueries(s, PART, 'dev-a', false, NOW));
  for (const key of ['reminders', 'openItems', 'recentItems', 'runs', 'dailyLogs']) assert.equal(off.find((q) => q.key === key)?.empty, true, key);
});

test('the live route’s queries: one single-field where, or one ordering with its limit in the query; never both, never two wheres', () => {
  const built: Array<{ key: string; path: string; calls: string[] }> = [];
  for (const scope of SCOPES) {
    for (const q of liveQueries(scope, PART, 'dev-a', true, NOW)) {
      if (q.empty || q.doc) continue;
      const r = toQuery((p) => new Rec(p), q as LiveQuery);
      built.push({ key: `${scope}.${q.key}`, path: r.path, calls: r.calls });
      const wheres = r.calls.filter((c) => c.startsWith('where')).length;
      const orders = r.calls.filter((c) => c.startsWith('orderBy')).length;
      assert.ok(wheres <= 1 && orders <= 1 && !(wheres && orders), `${scope}.${q.key}: ${r.calls.join(', ')}`);
      if (orders) assert.match(r.calls.at(-1) ?? '', /^limit \d+$/, `${scope}.${q.key}: the limit is the query's`);
    }
  }
  const since = new Date(NOW - 60 * 86_400_000).toISOString();
  assert.deepEqual(built, [
    { key: 'board.workUnits', path: `${PART}/workUnits`, calls: [] },
    { key: 'board.sessions', path: `${PART}/sessions`, calls: ['where inProject == true'] },
    { key: 'board.reminders', path: `${PART}/reminders`, calls: [] },
    { key: 'briefing.openItems', path: `${PART}/briefingItems`, calls: ['where status == open'] },
    { key: 'briefing.recentItems', path: `${PART}/briefingItems`, calls: [`where archivedAt >= ${since}`] },
    { key: 'briefing.runs', path: `${PART}/briefingRuns`, calls: ['orderBy startedAt desc', 'limit 100'] },
    { key: 'briefing.dailyLogs', path: `${PART}/dailyLogs`, calls: [`where date >= ${since.slice(0, 10)}`] },
    { key: 'activity.masterEvents', path: `${PART}/masterEvents`, calls: ['orderBy at desc', 'limit 200'] },
    { key: 'activity.backupRuns', path: `${PART}/backupRuns`, calls: ['orderBy startedAt desc', 'limit 50'] },
    { key: 'activity.deviceCommands', path: `${PART}/deviceCommands`, calls: ['orderBy createdAt desc', 'limit 200'] },
  ]);
});
