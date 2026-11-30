// The store move in a process of its own (lib/fixtures/store-switch-child.fixture.ts):
// stopped with SIGINT or SIGTERM at a step or at a prompt (its handler undoes the
// move and it exits non-zero with a sentence), and killed with SIGKILL at a
// journal act (no handler runs; `--back` from another process then undoes it).
// The child's stop and start are fakes that write a line into <data>/calls.log,
// its stores are files in a temp folder, and every child runs with a throwaway
// HOME, KS_CONFIG_DIR and KS_FLOW_DATA and KS_MEMORY_DIR empty. Each test waits
// for its child to end. Nothing here touches launchd, a real store, a real data
// folder or a real .env.
import { strict as assert } from 'node:assert';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { after, afterEach, test } from 'node:test';
import type { MemoryDocDb } from './db/docdb.js';
import type { Outbox } from './db/outbox.js';
import { directWrites } from './db/providers/firestore.js';
import { createMemoryProvider } from './db/providers/memory.js';
import { DEFAULT_FIRESTORE_ROOT, devicePrefix } from './db/rooted.js';
import type { WorkUnitDoc } from './db/types.js';
import { forgetOwnLocks, readLock } from './move-lock.js';
import { cleanTmp, tmpDir } from './peer/peer-kit.test.js';
import { envPlace, parseEnv, readSwitch, runBack } from './store-switch.js';
import { bytes, FS, mac, P, PB, rows, seed, SELF, stores } from './fixtures/move-kit.test.js';

after(cleanTmp);
afterEach(() => forgetOwnLocks());

const SRC = join(import.meta.dirname, '..');
const CHILD = join('lib', 'fixtures', 'store-switch-child.fixture.ts');

interface Child {
  proc: ChildProcess;
  out: string[];
  err: string[];
  /** Resolves when a line of stdout matches. */
  line(re: RegExp): Promise<string>;
  exit: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
}

function spawnMove(dir: string, storesDir: string, argv: string[], pause = ''): Child {
  const proc = spawn(process.execPath, ['--import', 'tsx', CHILD, ...argv], {
    cwd: SRC,
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: tmpDir(), KS_CONFIG_DIR: tmpDir(), KS_FLOW_DATA: dir, KS_MEMORY_DIR: '', MOVE_DATA: dir, MOVE_STORES: storesDir, MOVE_PAUSE: pause },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const out: string[] = [];
  const err: string[] = [];
  const waiters: Array<{ re: RegExp; done: (l: string) => void }> = [];
  let buf = '';
  proc.stdout!.on('data', (d: Buffer) => {
    buf += d.toString();
    let i: number;
    while ((i = buf.indexOf('\n')) >= 0) {
      const l = buf.slice(0, i);
      buf = buf.slice(i + 1);
      out.push(l);
      // The child's last line: its result; what it says to the person goes with its stderr.
      if (l.startsWith('RESULT ')) {
        const r = JSON.parse(l.slice(7)) as { out: string[]; err: string[] };
        out.push(...r.out);
        err.push(...r.err);
      }
      for (const w of waiters.splice(0)) (w.re.test(l) ? w.done(l) : waiters.push(w));
    }
  });
  proc.stderr!.on('data', (d: Buffer) => err.push(...d.toString().split('\n').filter(Boolean)));
  const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((r) => proc.on('exit', (code, signal) => r({ code, signal })));
  return {
    proc,
    out,
    err,
    line: (re) => {
      const seen = out.find((l) => re.test(l));
      if (seen) return Promise.resolve(seen);
      return Promise.race([
        new Promise<string>((done) => waiters.push({ re, done })),
        exit.then(() => {
          throw new Error(`the child ended before ${re}: ${[...out, ...err].join('\n')}`);
        }),
        new Promise<string>((_, reject) => setTimeout(() => reject(new Error(`no ${re} in 30 s: ${[...out, ...err].join('\n')}`)), 30_000).unref()),
      ]);
    },
    exit,
  };
}

/** A Mac on PocketBase with its rows, its stores in files; the part holds a stale card of its own. */
async function setup(): Promise<{ dir: string; storesDir: string; oldBytes: string }> {
  const dir = tmpDir();
  const storesDir = tmpDir();
  const s = stores(storesDir);
  await seed(s.plain);
  await s.part.writer().upsertWorkUnit(P, { unitId: 'KAR-OLD', deviceId: SELF, title: 'stale', updatedAt: '2026-11-30T09:00:02.000Z' } as unknown as WorkUnitDoc);
  mac({ dir, s });
  return { dir, storesDir, oldBytes: bytes(s.plainDb) };
}

const calls = (dir: string): string[] => (existsSync(join(dir, 'calls.log')) ? readFileSync(join(dir, 'calls.log'), 'utf8').split('\n').filter(Boolean) : []);
const envOf = (dir: string) => envPlace(parseEnv(readFileSync(join(dir, '.env'), 'utf8')));

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  for (const [step, pause] of [
    [3, 'stopped:about'],
    [4, 'exported:done'],
    [5, 'envRewritten:done'],
    [6, 'importStarted:done'],
    [6, 'sourceLeftWritten:done'],
  ] as const) {
    test(`${sig} at step ${step} (${pause}): undone, a sentence, a non-zero exit; the old store as it was, the lock gone, started once`, async () => {
      const { dir, storesDir, oldBytes } = await setup();
      const c = spawnMove(dir, storesDir, ['--go'], pause);
      await c.line(new RegExp(`^PAUSED ${pause}$`));
      assert.equal(readLock(dir).state, 'held');
      c.proc.kill(sig);
      const end = await c.exit;
      assert.equal(end.code, sig === 'SIGINT' ? 130 : 143, [...c.out, ...c.err].join('\n'));
      assert.ok(c.err.includes(`The move to Firestore (project ks-flow-test) was stopped by ${sig} and undone.`), c.err.join('\n'));
      assert.ok(c.err.includes('ks-flow was started on PocketBase.'), c.err.join('\n'));
      assert.equal(readLock(dir).state, 'none');
      assert.deepEqual(envOf(dir), PB);
      const s = stores(storesDir);
      assert.equal(bytes(s.plainDb), oldBytes);
      assert.equal(calls(dir).filter((l) => l === 'start').length, 1);
      assert.equal(readSwitch(dir)?.state, 'undone');
    });
  }
}

test('SIGINT at the first question (before the lock): nothing was changed, exit 130', async () => {
  const { dir, storesDir, oldBytes } = await setup();
  const c = spawnMove(dir, storesDir, ['--go'], 'prompt:confirm');
  await c.line(/^PAUSED prompt:confirm$/);
  c.proc.kill('SIGINT');
  const end = await c.exit;
  assert.equal(end.code, 130);
  assert.ok(c.err.includes('Stopped by SIGINT. Nothing was changed.'), c.err.join('\n'));
  assert.deepEqual(calls(dir), []);
  assert.equal(readLock(dir).state, 'none');
  assert.equal(existsSync(join(dir, 'store-switch.json')), false);
  assert.equal(bytes(stores(storesDir).plainDb), oldBytes);
});

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  test(`${sig} at the counts question (after the export, ks-flow stopped): undone, exit non-zero, started once`, async () => {
    const { dir, storesDir, oldBytes } = await setup();
    // The part holds five cards of this Mac the move would remove: the move asks.
    const s = stores(storesDir);
    for (let i = 10; i < 15; i++) await s.part.writer().upsertWorkUnit(P, { unitId: `KAR-${i}`, deviceId: SELF, title: 'old', updatedAt: '2026-11-30T09:00:00.000Z' } as unknown as WorkUnitDoc);
    const partBefore = bytes(s.db);
    const c = spawnMove(dir, storesDir, ['--go'], 'prompt:ask');
    await c.line(/^PAUSED prompt:ask$/);
    c.proc.kill(sig);
    const end = await c.exit;
    assert.equal(end.code, sig === 'SIGINT' ? 130 : 143);
    assert.ok(c.err.some((l) => l.startsWith(`The move to Firestore (project ks-flow-test) was stopped by ${sig} and undone.`)), c.err.join('\n'));
    assert.deepEqual(calls(dir), ['stop', 'start']);
    assert.equal(readLock(dir).state, 'none');
    assert.deepEqual(envOf(dir), PB);
    const after = stores(storesDir);
    assert.equal(bytes(after.plainDb), oldBytes);
    assert.equal(bytes(after.db), partBefore, 'nothing was imported');
  });
}

test('SIGINT after started is recorded done: nothing is undone; the Mac runs on the new store', async () => {
  const { dir, storesDir } = await setup();
  const c = spawnMove(dir, storesDir, ['--go'], 'started:done');
  await c.line(/^PAUSED started:done$/);
  c.proc.kill('SIGINT');
  const end = await c.exit;
  assert.equal(end.code, 130);
  assert.ok(c.err.includes('Stopped by SIGINT after the move was done: nothing was undone. This Mac runs on Firestore (project ks-flow-test).'), c.err.join('\n'));
  assert.deepEqual(envOf(dir), FS);
  assert.equal(readLock(dir).state, 'none');
  assert.equal(readSwitch(dir)?.state, 'done');
  assert.deepEqual(calls(dir), ['stop', 'start']);
  const s = stores(storesDir);
  assert.deepEqual(await rows(s.part), await rows(s.plain));
});

for (const pause of ['stopped:done', 'envRewritten:done', 'importStarted:done', 'sourceLeftWritten:done']) {
  test(`SIGKILL at ${pause}: the lock stays with the dead process; --back from another process undoes it; a second --back changes nothing; --go then completes`, async () => {
    const { dir, storesDir, oldBytes } = await setup();
    const c = spawnMove(dir, storesDir, ['--go'], pause);
    await c.line(new RegExp(`^PAUSED ${pause}$`));
    c.proc.kill('SIGKILL');
    const end = await c.exit;
    assert.equal(end.signal, 'SIGKILL');
    const lock = readLock(dir);
    assert.equal(lock.state, 'held');
    assert.equal((lock as { lock: { pid: number } }).lock.pid, c.proc.pid);
    // --back here (another process: the lock's process is gone).
    const m = mac({ dir, s: stores(storesDir), fresh: false });
    m.deps.alive = undefined;
    m.deps.now = () => new Date();
    const r = await runBack(m.deps);
    assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
    assert.equal(readLock(dir).state, 'none');
    assert.deepEqual(envOf(dir), PB);
    assert.equal(bytes(m.s.plainDb), oldBytes);
    assert.deepEqual(m.log.filter((l) => l !== 'writeEnv' && !l.startsWith('open ') && !l.startsWith('close ')), ['start'], 'started once, nothing stopped (ks-flow never started on the new store)');
    assert.equal(m.log.at(-1), 'start');
    // Again: nothing.
    m.log.length = 0;
    assert.equal((await runBack(m.deps)).code, 1);
    assert.deepEqual(m.log, []);
    // A new --go completes; the target holds exactly the source's rows (the stale card is gone).
    const go = await runGo(m);
    assert.equal(go.code, 0, go.err.join('\n'));
    assert.deepEqual(await rows(m.s.part), await rows(m.s.plain));
  });
}

/** Both stores, as files, written the way the move writes Firestore (`directWrites`: held by a lock this process does not own). */
function gatedOpen(m: ReturnType<typeof mac>): void {
  const gated = (db: MemoryDocDb, prefix?: string) => createMemoryProvider({ db, prefix, outbox: directWrites({ apply: (ops) => db.write(ops) }, m.dir) as unknown as Outbox });
  const plain = gated(m.s.plainDb);
  const part = gated(m.s.db, devicePrefix(DEFAULT_FIRESTORE_ROOT, SELF));
  m.deps.open = async (place) => {
    m.log.push(`open ${place.kind}`);
    return place.kind === 'firestore' ? { provider: part, identity: m.s.partId, close: async () => undefined } : { provider: plain, identity: m.s.plainId, close: async () => undefined };
  };
}

for (const pause of ['targetPortWritten:done', 'sourceLeftWritten:done']) {
  test(`SIGKILL at ${pause}, then --back in another process over stores gated like directWrites: it takes the dead lock over, the notes are put back, the lock goes`, async () => {
    const { dir, storesDir, oldBytes } = await setup();
    const partBefore = await (async () => {
      const s = stores(storesDir);
      return { left: await s.part.devices().getMeta('left'), port: await s.part.devices().getMeta('port') };
    })();
    const c = spawnMove(dir, storesDir, ['--go'], pause);
    await c.line(new RegExp(`^PAUSED ${pause}$`));
    c.proc.kill('SIGKILL');
    assert.equal((await c.exit).signal, 'SIGKILL');
    assert.equal((readLock(dir) as { lock: { pid: number } }).lock.pid, c.proc.pid);
    const m = mac({ dir, s: stores(storesDir), fresh: false });
    assert.notEqual((await m.s.part.devices().getMeta('port')) as unknown, null, 'the dead move wrote its meta/port');
    gatedOpen(m);
    m.deps.alive = undefined;
    m.deps.now = () => new Date();
    const r = await runBack(m.deps);
    assert.equal(r.code, 0, [...r.out, ...r.err].join('\n'));
    assert.equal(readLock(dir).state, 'none');
    assert.deepEqual(envOf(dir), PB);
    const after = stores(storesDir);
    assert.equal(bytes(after.plainDb), oldBytes, 'no meta/left in the store it left');
    assert.deepEqual({ left: await after.part.devices().getMeta('left'), port: await after.part.devices().getMeta('port') }, partBefore, 'the target\'s notes are as before');
    assert.equal(readSwitch(dir)?.state, 'undone');
  });
}

test('two --go at once, two processes: one takes the lock, the other refuses; the move ends whole', async () => {
  const { dir, storesDir } = await setup();
  const a = spawnMove(dir, storesDir, ['--go'], 'exported:done');
  await a.line(/^PAUSED exported:done$/);
  const b = spawnMove(dir, storesDir, ['--go']);
  const endB = await b.exit;
  assert.equal(endB.code, 1);
  assert.ok(b.err.some((l) => l.startsWith('A store move is already running on this Mac (started ')), b.err.join('\n'));
  assert.deepEqual(calls(dir), ['stop'], 'the second never stopped or started anything');
  a.proc.kill('SIGTERM');
  assert.equal((await a.exit).code, 143);
  assert.equal(readLock(dir).state, 'none');
  assert.deepEqual(envOf(dir), PB);
});

async function runGo(m: ReturnType<typeof mac>) {
  const { runGo: go } = await import('./store-switch.js');
  return go(m.deps, { carry: false });
}
