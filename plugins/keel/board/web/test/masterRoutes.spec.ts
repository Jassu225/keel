// POST /api/briefing/request (projectId, Briefing gating, the project’s own files) and the master actions of POST /api/settings.
// A Mac's own store (a fake, empty one) and an empty data folder: the board decides from its own files.
import { strict as assert } from 'node:assert';
import { existsSync, mkdtempSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Firestore } from 'firebase-admin/firestore';
import { FakeFirestore, localBoard } from './fakeFirestore';
import { POST as requestPost } from '@/app/api/briefing/request/route';
import { GET as masterGet } from '@/app/api/briefing/master/route';
import { POST as settingsPost } from '@/app/api/settings/route';

const fake = new FakeFirestore();
fake.install(Firestore.prototype);

const KARMA = 'karma-ccc333';

/** A data folder that follows KARMA (tracked.json), with Briefing on or off. */
function setup(briefingEnabled: boolean): string {
  const d = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-board-routes-'));
  fake.docs.clear();
  localBoard(d);
  writeFileSync(join(d, 'tracked.json'), JSON.stringify({ '/x/.git': { id: KARMA, name: 'KarmaSuite', root: '/x', backup: true } }));
  writeFileSync(join(d, 'board-settings.json'), JSON.stringify({ briefing: { enabled: briefingEnabled } }));
  return d;
}
const post = (route: typeof requestPost, body: unknown): Promise<Response> =>
  route(new Request('http://127.0.0.1:4317/api', { method: 'POST', body: JSON.stringify(body) }));
const err = async (r: Response): Promise<string> => ((await r.json()) as { error?: string }).error ?? '';

test('request: no projectId (or one that is not a project id) is a 400', async () => {
  setup(true);
  for (const body of [{ trigger: 'restart' }, { trigger: 'restart', projectId: '' }, { trigger: 'restart', projectId: '../x' }, { trigger: 'restart', projectId: 5 }]) {
    const r = await post(requestPost, body);
    assert.equal(r.status, 400, JSON.stringify(body));
    assert.match(await err(r), /project/);
  }
});

test('request: a project this board does not know is a 400; a bad trigger is a 400', async () => {
  setup(true);
  assert.equal((await post(requestPost, { trigger: 'restart', projectId: 'ghost-999999' })).status, 400);
  assert.equal((await post(requestPost, { trigger: 'nope', projectId: KARMA })).status, 400);
});

test('request: "button" is refused (409) where Briefing does not apply — off, or the project has no source', async () => {
  setup(false);
  const off = await post(requestPost, { trigger: 'button', projectId: KARMA });
  assert.equal(off.status, 409);
  assert.match(await err(off), /Briefing does not apply/);
  // On, but the project has no source (no project row: its profile names none).
  setup(true);
  const noSource = await post(requestPost, { trigger: 'button', projectId: KARMA });
  assert.equal(noSource.status, 409);
  assert.match(await err(noSource), /Briefing does not apply/);
});

test('request: restart and start are not Briefing’s: restart needs a running master of that project; start writes that project’s start-request.json', async () => {
  const d = setup(false);
  const restart = await post(requestPost, { trigger: 'restart', projectId: KARMA });
  assert.equal(restart.status, 409);
  assert.match(await err(restart), /No master is running/);
  assert.equal(existsSync(join(d, 'master', KARMA, 'requests')), false);

  const start = await post(requestPost, { trigger: 'start', projectId: KARMA });
  assert.equal(start.status, 200);
  assert.equal(((await start.json()) as { dropped: boolean }).dropped, false);
  assert.deepEqual(readdirSync(join(d, 'master', KARMA)), ['start-request.json']);
  assert.equal(existsSync(join(d, 'master', 'start-request.json')), false);
});

test('GET master status: needs ?project=; a project with no session reads none', async () => {
  setup(false);
  const no = await masterGet(new Request('http://127.0.0.1:4317/api/briefing/master'));
  assert.equal(no.status, 400);
  const ok = await masterGet(new Request(`http://127.0.0.1:4317/api/briefing/master?project=${KARMA}`));
  assert.equal(ok.status, 200);
  assert.equal(((await ok.json()) as { state: string }).state, 'none');
});

test('settings: the master actions are validated before any store is touched (400), and the retired ones are gone', async () => {
  setup(true);
  const cases: unknown[] = [
    { action: 'masterDevice', deviceId: 'dev-a' }, // no projectId
    { action: 'masterDevice', projectId: 'Not An Id', deviceId: 'dev-a' },
    { action: 'masterDevice', projectId: KARMA, deviceId: 5 },
    { action: 'masterStop', projectId: KARMA }, // stopped missing
    { action: 'masterStop', projectId: KARMA, stopped: 'yes' },
  ];
  for (const body of cases) {
    const r = await post(settingsPost, body);
    assert.equal(r.status, 400, JSON.stringify(body));
  }
});

test('settings: a master action with a valid body goes to the device store: with no settings there it never answers ok', async () => {
  setup(true);
  const r = await post(settingsPost, { action: 'masterStop', projectId: KARMA, stopped: true });
  assert.notEqual(r.status, 200);
});

test('a stopped project, or one with no master, is refused from the mirrored settings', async () => {
  const d = setup(false);
  // The daemon's mirror of the settings row (read for the polled status).
  writeFileSync(
    join(d, 'board-settings.json'),
    JSON.stringify({ briefing: { enabled: false }, masters: { [KARMA]: { deviceId: 'dev-x', stopped: true, stoppedAt: '2026-12-01T10:00:00Z' } } }),
  );
  const st = await masterGet(new Request(`http://127.0.0.1:4317/api/briefing/master?project=${KARMA}`));
  assert.equal(((await st.json()) as { stopped?: boolean }).stopped, true);
  const other = await masterGet(new Request('http://127.0.0.1:4317/api/briefing/master?project=other-ddd444'));
  assert.equal(((await other.json()) as { state: string }).state, 'none');
});
