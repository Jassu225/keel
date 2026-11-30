import { strict as assert } from 'node:assert';
import { test } from 'node:test';
import { createMemoryProvider } from '../db/providers/memory.js';
import type { BriefingItemDoc, DailyLogDoc, DeviceCommandDoc, DeviceDoc, MasterEventDoc, SessionDoc, WorkUnitDoc } from '../db/types.js';
import {
  briefingItemDocs,
  byId,
  commandStoreWithTopic,
  dailyLogDocs,
  DeviceRecord,
  masterEventsWithTopic,
  newest,
  sessionDocs,
  TOPICS,
  topicWriter,
  trimTopic,
} from './publish.js';
import { Topics } from './topics.js';

const NOW = Date.parse('2026-11-29T12:00:00.000Z');

test('DeviceRecord: the topic holds the whole record without store-only fields; the store gets the changes', async () => {
  const topics = new Topics();
  const writes: Partial<DeviceDoc>[] = [];
  const r = new DeviceRecord({ self: 'dev-a', topics, write: async (p) => void writes.push(p) });
  r.seed({ deviceId: 'dev-a', defaultName: 'Mac', name: 'Studio', lastSeenAt: 'x', liveSessionNames: ['old'], forgotten: true, memoryHead: 'abc' });
  assert.deepEqual(topics.get('device', 'dev-a'), { deviceId: 'dev-a', defaultName: 'Mac', name: 'Studio', memoryHead: 'abc' });
  assert.equal(writes.length, 0, 'a seed writes nothing');
  assert.equal(r.name(), 'Studio');
  r.seed({ memoryHead: 'older', inboxId: 'ibx' });
  assert.equal(r.get().memoryHead, 'abc', 'a field already set is kept');
  assert.equal(r.get().inboxId, 'ibx', 'a missing one is filled');

  assert.equal(await r.patch({ worktreePaths: ['/w'], memoryHead: 'abc' }), true);
  assert.deepEqual(writes, [{ worktreePaths: ['/w'] }], 'only what changed');
  assert.equal(await r.patch({ worktreePaths: ['/w'] }), false);
  assert.equal(writes.length, 1, 'nothing changed: nothing written');
  await r.patch({}, { extra: { lastSeenAt: 'now' } });
  assert.deepEqual(writes[1], { lastSeenAt: 'now' }, 'a heartbeat writes its store-only field');
  await r.patch({ master: null, lastSeenAt: 'ignored' } as Partial<DeviceDoc>);
  assert.deepEqual(writes[2], { master: null });
  assert.equal(topics.get('device', 'dev-a')?.master, null);
  assert.equal('lastSeenAt' in (topics.get('device', 'dev-a') ?? {}), false);
});

test('DeviceRecord: a failed store write is kept and written by the next one', async () => {
  const topics = new Topics();
  let fail = true;
  const writes: Partial<DeviceDoc>[] = [];
  const r = new DeviceRecord({
    self: 'dev-a',
    topics,
    write: async (p) => {
      if (fail) throw new Error('offline');
      writes.push(p);
    },
  });
  await assert.rejects(r.patch({ sessions: [] }), /offline/);
  assert.deepEqual(topics.get('device', 'dev-a')?.sessions, [], 'published all the same');
  assert.deepEqual(r.unwritten(), ['sessions']);
  fail = false;
  await r.patch({ inboxRunning: true });
  assert.deepEqual(writes, [{ inboxRunning: true, sessions: [] }]);
  assert.deepEqual(r.unwritten(), []);
});

test('DeviceRecord.absorb: name and label from the row, nothing written', async () => {
  const topics = new Topics();
  const writes: unknown[] = [];
  const r = new DeviceRecord({ self: 'dev-a', topics, write: async (p) => void writes.push(p) });
  assert.equal(r.absorb({ name: 'Air', label: 'C' }), true);
  assert.equal(r.absorb({ name: 'Air', label: 'C' }), false);
  assert.equal(r.absorb(null), false);
  assert.equal(topics.get('device', 'dev-a')?.label, 'C');
  assert.equal(writes.length, 0);
  assert.equal(r.absorb({ name: null }), true);
  assert.equal(r.name(), 'dev-a', 'no name and no default: the id');
});

test('helpers: byId, newest, the 60-day topics, sessions in the project', () => {
  assert.deepEqual(Object.keys(byId([{ u: 'a' }, { u: '' }, { u: '__proto__' }, { u: 'b' }], (r) => r.u)), ['a', 'b']);
  assert.deepEqual(newest([{ t: '1' }, { t: '3' }, {}, { t: '2' }] as Array<{ t?: string }>, 2, (r) => r.t), [{ t: '3' }, { t: '2' }]);
  const items = [
    { uid: 'open', status: 'open', archivedAt: null },
    { uid: 'recent', status: 'archived', archivedAt: '2026-11-20T00:00:00Z' },
    { uid: 'old', status: 'archived', archivedAt: '2026-08-01T00:00:00Z' },
  ] as unknown as BriefingItemDoc[];
  assert.deepEqual(Object.keys(briefingItemDocs(items, NOW)), ['open', 'recent']);
  const logs = [{ uid: '2026-11-28', date: '2026-11-28' }, { uid: '2026-08-01', date: '2026-08-01' }] as unknown as DailyLogDoc[];
  assert.deepEqual(Object.keys(dailyLogDocs(logs, NOW)), ['2026-11-28']);
  const s = [{ sessionId: 's1', inProject: true }, { sessionId: 's2', inProject: false }] as unknown as SessionDoc[];
  assert.deepEqual(Object.keys(sessionDocs(s)), ['s1']);
});

test('trimTopic keeps the newest n', () => {
  const t = new Topics();
  for (const [id, at] of [['a', '1'], ['b', '3'], ['c', '2']]) t.set('masterEvents', id, { at });
  trimTopic(t, 'masterEvents', 2, (d) => d.at);
  assert.deepEqual(Object.keys(t.docs('masterEvents')).sort(), ['b', 'c']);
});

test('topicWriter: cards and sessions land in their topics; archived flips the flag', async () => {
  const p = createMemoryProvider();
  const t = new Topics();
  const w = topicWriter(p.writer(), t);
  await w.upsertWorkUnit('p', { unitId: 'KAR-1', title: 't' } as unknown as WorkUnitDoc);
  await w.upsertSession('p', { sessionId: 's1', inProject: true, archived: false } as unknown as SessionDoc);
  await w.upsertMany('p', [{ sessionId: 's2', inProject: true } as unknown as SessionDoc, { sessionId: 's3', inProject: false } as unknown as SessionDoc]);
  await w.markArchived('p', 's1');
  await w.markArchived('p', 'unknown');
  assert.deepEqual(Object.keys(t.docs(TOPICS.cards)), ['KAR-1']);
  assert.deepEqual(Object.keys(t.docs(TOPICS.sessions)).sort(), ['s1', 's2']);
  assert.equal(t.get(TOPICS.sessions, 's1')?.archived, true);
  assert.ok(await p.devices().getWorkUnit('KAR-1'), 'and in the store');
});

test('commandStoreWithTopic: each step of a command shows in the topic once the store took it', async () => {
  const p = createMemoryProvider();
  const t = new Topics();
  const s = commandStoreWithTopic(p.devices(), t);
  const doc: DeviceCommandDoc = { uid: 'c1', to: 'dev-a', from: { deviceId: 'dev-b', by: 'cli' }, command: 'ping', args: {}, createdAt: '2026-11-29T10:00:00Z', status: 'queued' };
  assert.equal(await s.addDeviceCommandOnce(doc), true);
  assert.equal(await s.addDeviceCommandOnce({ ...doc, status: 'ok' }), false);
  assert.equal(t.get(TOPICS.commands, 'c1')?.status, 'queued');
  assert.equal(await s.claimDeviceCommand('c1', 'T'), true);
  assert.equal(t.get(TOPICS.commands, 'c1')?.status, 'running');
  assert.equal(await s.claimDeviceCommand('c1', 'T'), false);
  await s.updateDeviceCommand('c1', { status: 'ok', message: 'fine' });
  assert.equal(t.get(TOPICS.commands, 'c1')?.message, 'fine');
  t.set(TOPICS.commands, 'stray', { uid: 'stray' });
  await s.getDeviceCommands('dev-a');
  assert.deepEqual(Object.keys(t.docs(TOPICS.commands)), ['c1'], 'a read replaces the topic with the store’s rows');
  await s.deleteDeviceCommand('c1');
  assert.deepEqual(t.docs(TOPICS.commands), {});
});

test('masterEventsWithTopic: the topic keeps the newest 200', async () => {
  const p = createMemoryProvider();
  const t = new Topics();
  const s = masterEventsWithTopic(p.briefing(), t);
  for (let i = 0; i < 205; i++) {
    const at = new Date(NOW + i * 1000).toISOString();
    await s.upsertMasterEvent('p', { uid: `e${i}`, at, kind: 'request', reason: 'r', by: 'daemon' } as MasterEventDoc);
  }
  const ids = Object.keys(t.docs(TOPICS.masterEvents));
  assert.equal(ids.length, 200);
  assert.equal(ids.includes('e0'), false);
  assert.equal(ids.includes('e204'), true);
  assert.equal((await p.briefing().getMasterEvents('p', 500)).length, 205, 'the store keeps them all');
});
