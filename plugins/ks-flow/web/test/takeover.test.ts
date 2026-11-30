// This Mac became the master device and its daemon still takes the notes and
// Briefing over from the old one (src/lib/master-takeover.ts): the board's
// person-level writes answer 409 with the line the pages show, the settings key
// of the live feed carries it, and the sentence and file name are the
// daemon's (its own code, loaded by path as the other cross-checks do).
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { after, before, test } from 'node:test';
import { peersFeedKeys } from '@/lib/peersFeed';
import { TAKEOVER_FILE, readTakeoverView, takeoverBlock, takingOverSentence } from '@/lib/readonly';
import { tempDataDir, writeJson } from './helpers';

const t = tempDataDir();
const saved: Record<string, string | undefined> = {};
const ENV = {
  KS_FLOW_DATA: t.dir,
  KS_DEVICE_ID: 'A',
  DB_PROVIDER: 'pocketbase',
  // No PocketBase answers here: a write that got past the gate would fail with a 500, not a 409.
  POCKETBASE_URL: 'http://127.0.0.1:9',
  KS_SECURITY_BIN: '/usr/bin/false',
  KS_CONFIG_DIR: join(t.dir, 'ks-config'),
};

before(() => {
  for (const [k, v] of Object.entries(ENV)) {
    saved[k] = process.env[k];
    process.env[k] = v;
  }
  writeJson(join(t.dir, 'board-settings.json'), { masterDeviceId: 'A', masterAt: '2026-11-29T10:00:00.000Z' });
});

after(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  t.done();
});

const taking = { v: 1, master: 'A', from: 'B', fromName: 'Mac B', state: 'taking', via: 'link', at: '2026-11-29T10:00:01.000Z', error: null, note: null };
const req = (method: string, body: unknown): Request =>
  new Request('http://127.0.0.1/api/x', { method, headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });

test('while taking over: a reminder or note written on the board answers 409 with the line the pages show', async () => {
  writeJson(join(t.dir, TAKEOVER_FILE), taking);
  const { POST, DELETE } = await import('@/app/api/reminders/route');
  for (const res of [await POST(req('POST', { unitId: 'u1', relative: '30m' })), await DELETE(req('DELETE', { uid: 'r1' }))]) {
    assert.equal(res.status, 409);
    assert.deepEqual(await res.json(), { error: 'Taking over the notes and Briefing from Mac B…' });
  }
  const notes = await import('@/app/api/notes/route');
  const res = await notes.POST(req('POST', { section: 'generic', workType: 'professional', text: 'hello' }));
  assert.equal(res.status, 409);
  assert.equal(((await res.json()) as { error: string }).error, 'Taking over the notes and Briefing from Mac B…');
});

test('the gate opens once it is done; another device’s take-over is not this one’s', () => {
  writeJson(join(t.dir, TAKEOVER_FILE), taking);
  assert.equal(takeoverBlock('A', t.dir), 'Taking over the notes and Briefing from Mac B…');
  assert.equal(takeoverBlock('B', t.dir), null);
  writeJson(join(t.dir, TAKEOVER_FILE), { ...taking, state: 'done' });
  assert.equal(takeoverBlock('A', t.dir), null);
  writeJson(join(t.dir, TAKEOVER_FILE), { ...taking, state: 'none', note: 'The old master device (Mac B) could not be reached. This Mac starts with the notes and Briefing it has.' });
  assert.equal(takeoverBlock('A', t.dir), null);
  assert.match(String(readTakeoverView(t.dir)?.note), /could not be reached/);
});

test('the live feed’s settings key carries the take-over (no counts, no paths)', () => {
  writeJson(join(t.dir, TAKEOVER_FILE), { ...taking, counts: { reminders: 3 } });
  const settings = peersFeedKeys(t.dir, 'A').find((k) => k.key === 'settings');
  const doc = settings?.docs[0] as { masterDeviceId: string; takeover: Record<string, unknown> };
  assert.equal(doc.masterDeviceId, 'A');
  assert.deepEqual(doc.takeover, { master: 'A', state: 'taking', from: 'B', fromName: 'Mac B', error: null, note: null });
});

test('the board’s file name and sentences are the daemon’s', async () => {
  const src = (await import(pathToFileURL(join(process.cwd(), '..', 'src', 'lib', 'master-takeover.ts')).href)) as { TAKEOVER_FILE: string; takingOverSentence: (n: string) => string };
  assert.equal(TAKEOVER_FILE, src.TAKEOVER_FILE);
  assert.equal(takingOverSentence('Mac B'), src.takingOverSentence('Mac B'));
});
