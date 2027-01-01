// lib/localstore.ts: the real program on a throwaway folder (it is a pinned
// dependency), through the store code the daemon uses. Nothing leaves this Mac.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { createServer as httpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Config } from './config.js';
import { directFirestoreDocDb } from './db/providers/firestore.js';
import { localStoreArgs, localProject, localStoreBin, startLocalStore } from './localstore.js';

const freePort = (): Promise<number> =>
  new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => res(port));
    });
  });
const folder = (): string => mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), 'keel-store-'));
const answers = (port: number): Promise<boolean> =>
  fetch(`http://127.0.0.1:${port}/`).then(
    (r) => r.ok,
    () => false,
  );
const until = async (what: () => Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await what())) {
    assert.ok(Date.now() < end, 'in time');
    await new Promise((r) => setTimeout(r, 50));
  }
};

test('the program is the package of this Mac\'s processor; one that is not installed says what to do', () => {
  assert.ok(existsSync(localStoreBin()));
  assert.throws(() => localStoreBin('riscv'), /@firenook\/cli-darwin-riscv\) is not installed: run keel board start/);
});

test('it listens on this Mac only; its project id is a secret made once, readable by this user only', () => {
  const dir = join(folder(), 'store');
  const id = localProject(dir);
  assert.match(id, /^demo-[0-9a-f]{24}$/);
  assert.equal(localProject(dir), id, 'kept');
  assert.notEqual(localProject(join(folder(), 'store')), id);
  assert.equal(statSync(join(dir, 'project-id')).mode & 0o777, 0o600);
  assert.deepEqual(readdirSync(dir), ['project-id'], 'nothing left beside it');
  const broken = folder();
  writeFileSync(join(broken, 'project-id'), '');
  assert.throws(() => localProject(broken), /project-id is damaged/, 'never replaced: the data is under the id that was there');
  const args = localStoreArgs(1, dir);
  assert.deepEqual(args.slice(0, 5), ['firestore', '--host', '127.0.0.1', '--port', '1']);
  assert.equal(args.at(-1), id);
});

test('the store code writes and reads through it; a killed store is started again with everything in it; stop ends it', async () => {
  process.env.KEEL_BOARD_DATA = folder();
  const dir = join(process.env.KEEL_BOARD_DATA, 'store');
  const port = await freePort();
  const said: string[] = [];
  const store = await startLocalStore(port, dir, (...a) => said.push(a.join(' ')), { respawnMs: 50 });
  try {
    const cfg = { storeMode: 'local', storePort: port } as Config;
    const docs = directFirestoreDocDb(cfg);
    assert.equal(process.env.FIRESTORE_EMULATOR_HOST, undefined, 'the address is not left in the environment');
    assert.equal(await docs.get('meta/settings'), null);
    await docs.write(Array.from({ length: 100 }, (_, i) => ({ op: 'set' as const, path: `workUnits/u${i}`, data: { n: i } })));
    const numbers = await Promise.all(Array.from({ length: 5 }, () => docs.transact!('meta/count', (cur) => ({ n: Number(cur?.n ?? 0) + 1 }))));
    assert.deepEqual(numbers.map((d) => d?.n).sort(), [1, 2, 3, 4, 5]);

    process.kill(store.pid()!, 'SIGKILL');
    await until(async () => said.some((l) => l.includes('starting it again')) && (await answers(port)));
    assert.equal((await docs.list('workUnits')).length, 100);

    // A web page can send anything to it, but doesn't know the id: under another one it finds nothing, and clearing that leaves ours.
    const at = (project: string, path: string, init: RequestInit = {}) => fetch(`http://127.0.0.1:${port}${path.replace('<p>', project)}`, { headers: { authorization: 'Bearer owner', origin: 'https://example.com' }, ...init });
    const doc = '/v1/projects/<p>/databases/(default)/documents/workUnits/u1';
    const all = '/emulator/v1/projects/<p>/databases/(default)/documents';
    assert.equal((await at('demo-keel-board', doc)).status, 404);
    await at('demo-keel-board', all, { method: 'DELETE' });
    assert.equal((await at(localProject(dir), doc)).status, 200);
    for (const p of ['/', '/emulator/v1/projects', '/v1/projects', doc, all]) assert.ok(!(await (await at('x', p)).text()).includes(localProject(dir)), `${p} does not name the id`);
    // A cloud client made in the same process is not pointed at this Mac.
    assert.throws(() => directFirestoreDocDb({ storeMode: 'cloud' } as Config), /needs a project id/);
  } finally {
    store.stop();
  }
  await until(async () => !(await answers(port)));
});

test('a store that never answers: an error naming the port, and nothing left running', async () => {
  const dir = folder();
  const bin = join(dir, 'silent');
  writeFileSync(bin, `#!/bin/bash\necho $$ > ${dir}/pid\nexec sleep 30\n`, { mode: 0o755 });
  const port = await freePort();
  await assert.rejects(startLocalStore(port, join(dir, 's'), () => {}, { bin, timeoutMs: 600 }), new RegExp(`127\\.0\\.0\\.1:${port} within 0\\.6 s`));
  await until(async () => {
    try {
      process.kill(Number(readFileSync(join(dir, 'pid'), 'utf8')), 0);
      return false;
    } catch {
      return true;
    }
  });
});

test('another program on the port is never taken for the store: an error names the port, nothing is started; one that ends in time is waited for', async () => {
  const port = await freePort();
  const other = httpServer((_q, r) => r.end('Ok'));
  await new Promise<void>((r) => other.listen(port, '127.0.0.1', r));
  const dir = folder();
  const said: string[] = [];
  await assert.rejects(startLocalStore(port, join(dir, 's'), (...a) => said.push(a.join(' ')), { timeoutMs: 300 }), new RegExp(`port ${port} is taken`));
  assert.deepEqual(said, []);
  setTimeout(() => (other.close(), other.closeAllConnections()), 300);
  const store = await startLocalStore(port, join(dir, 's'), () => {});
  assert.ok(store.pid());
  store.stop();
});
