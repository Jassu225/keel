// What the board shows of one project's master (lib/masterView.ts): where it runs, whose status, stopped / offline / none.
import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { masterView, MASTER_DEVICE_OFFLINE_MS } from '@/lib/masterView';
import type { DeviceDoc, MasterSetting, MasterStatus } from '@/lib/types';

const NOW = Date.parse('2026-12-01T12:00:00Z');
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const dev = (deviceId: string, extra: Partial<DeviceDoc> = {}): DeviceDoc =>
  ({ deviceId, defaultName: deviceId, lastSeenAt: ago(10_000), worktreePaths: [], ...extra }) as DeviceDoc;
const set = (deviceId: string | null, stopped = false): MasterSetting => ({ deviceId, stopped, stoppedAt: stopped ? ago(60_000) : null });
const served = (state: MasterStatus['state'], alive = true): MasterStatus =>
  ({ state, alive, session: null, heartbeat: null, heartbeatAgeMs: 1000, bridgeSessionId: null, pending: [], briefing: { enabled: false, schedule: [] } }) as MasterStatus;
const published = (state: string): DeviceDoc['masters'] => ({ 'karma-ccc333': { state, heartbeatAt: ago(5_000), bridgeSessionId: null, pid: 7 } });

test('no master device: shown none, no status', () => {
  const v = masterView({ setting: set(null), projectId: 'karma-ccc333', self: 'A', devices: [dev('A')], served: served('live'), now: NOW });
  assert.equal(v.shown, 'none');
  assert.equal(v.status, null);
  assert.equal(v.remote, false);
});

test('a master on this device: the server’s answer (its files) is the status', () => {
  const v = masterView({ setting: set('A'), projectId: 'karma-ccc333', self: 'A', devices: [dev('A')], served: served('busy'), now: NOW });
  assert.equal(v.remote, false);
  assert.equal(v.shown, 'busy');
});

test('a master on another device: its published masters[projectId] status, else the server’s answer', () => {
  const b = dev('B', { masters: published('live') });
  const v = masterView({ setting: set('B'), projectId: 'karma-ccc333', self: 'A', devices: [dev('A'), b], served: served('down'), now: NOW });
  assert.equal(v.remote, true);
  assert.equal(v.shown, 'live');
  assert.equal(v.status?.alive, true);
  // Another project's status on that device is not this project's.
  const other = masterView({ setting: set('B'), projectId: 'zeta-aaa111', self: 'A', devices: [dev('A'), b], served: served('down'), now: NOW });
  assert.equal(other.shown, 'down');
  // Nothing published: the server's answer.
  const none = masterView({ setting: set('B'), projectId: 'karma-ccc333', self: 'A', devices: [dev('A'), dev('B')], served: served('starting', false), now: NOW });
  assert.equal(none.shown, 'starting');
});

test('stopped wins over everything; an asleep master device shows offline', () => {
  const b = dev('B', { masters: published('live') });
  assert.equal(masterView({ setting: set('B', true), projectId: 'karma-ccc333', self: 'A', devices: [b], served: null, now: NOW }).shown, 'stopped');
  const asleep = dev('B', { masters: published('live'), lastSeenAt: ago(MASTER_DEVICE_OFFLINE_MS + 1000) });
  const v = masterView({ setting: set('B'), projectId: 'karma-ccc333', self: 'A', devices: [asleep], served: null, now: NOW });
  assert.equal(v.offline, true);
  assert.equal(v.shown, 'offline');
  // This device's own master is never "offline".
  assert.equal(masterView({ setting: set('A'), projectId: 'karma-ccc333', self: 'A', devices: [dev('A', { lastSeenAt: ago(3_600_000) })], served: served('live'), now: NOW }).offline, false);
});

test('status unknown while nothing was read yet', () => {
  const v = masterView({ setting: set('A'), projectId: 'karma-ccc333', self: 'A', devices: [dev('A')], served: null, now: NOW });
  assert.equal(v.shown, null);
});
