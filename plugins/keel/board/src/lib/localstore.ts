// lib/localstore.ts — the store of a board on one Mac: Firenook, a program that
// answers as Firestore and keeps its data in a folder (<dataDir>/store). The
// daemon runs it as its child: started and answering before anything is
// written, started again when it ends, stopped with the daemon. Everything else
// uses the Firestore code (lib/db/providers/firestore.ts); only this file and
// the config know the store is local.
//
// The program is the npm package @firenook/cli-darwin-<arch>, pinned in
// package.json: run directly, so Firenook's own launcher (and its daily version
// check) is never used. It listens on 127.0.0.1 only,
// and its data is under an id only this user can read (localProject).
import { spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { randomBytes } from 'node:crypto';
import { existsSync, linkSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { join } from 'node:path';

/**
 * The project id this Mac's data is under: random, made once, in a file only
 * this user can read. It is the store's password: Firenook answers any web page
 * open on this Mac, with every right, but a page that doesn't know the id finds
 * nothing and can change nothing (no address of Firenook's names it). Never
 * print or log it. (`demo-`: an id that never reaches Google.)
 * Reader twin: web/lib/storeMode.ts.
 */
export function localProject(dir: string): string {
  const file = join(dir, 'project-id');
  if (!existsSync(file)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Written whole beside it, then linked: no one ever reads half an id, and of two writers the first wins.
    const tmp = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
    try {
      writeFileSync(tmp, `demo-${randomBytes(12).toString('hex')}\n`, { mode: 0o600, flag: 'wx' });
      linkSync(tmp, file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
    } finally {
      rmSync(tmp, { force: true });
    }
  }
  const id = readFileSync(file, 'utf8').trim();
  // Never replaced by itself: the data in the store is under the id that was here.
  if (!/^demo-[0-9a-f]{24}$/.test(id)) throw new Error(`${file} is damaged: put it back from a backup, or move ${dir} away for an empty store`);
  return id;
}

const START_TIMEOUT_MS = 30_000;
const RESPAWN_DELAY_MS = 2_000;

/** No client gets in by the rules; the Admin SDK is not bound by them. Same as ../firestore.rules. */
const DENY_ALL = `rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /{document=**} { allow read, write: if false; }
  }
}
`;

export interface LocalStore {
  /** The running program's process id (undefined while it is being started again). */
  pid(): number | undefined;
  stop(): void;
}

/** The program's path; throws when its package is not installed (an unsupported Mac, or npm skipped it). */
export function localStoreBin(arch: string = process.arch, resolve: (id: string) => string = createRequire(import.meta.url).resolve): string {
  const pkg = `@firenook/cli-darwin-${arch}`;
  try {
    return join(resolve(`${pkg}/package.json`), '..', 'bin', 'firenook');
  } catch {
    throw new Error(`the local store's program (${pkg}) is not installed: run keel board start`);
  }
}

export function localStoreArgs(port: number, dir: string): string[] {
  return ['firestore', '--host', '127.0.0.1', '--port', String(port), '--rules', join(dir, 'firestore.rules'), '--data-dir', join(dir, 'data'), '--project_id', localProject(dir)];
}

export async function startLocalStore(
  port: number,
  dir: string,
  log: (...a: unknown[]) => void,
  opts: { bin?: string; timeoutMs?: number; respawnMs?: number } = {},
): Promise<LocalStore> {
  const bin = opts.bin ?? localStoreBin();
  mkdirSync(join(dir, 'data'), { recursive: true, mode: 0o700 });
  writeFileSync(join(dir, 'firestore.rules'), DENY_ALL);

  let child: ChildProcess | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const run = (): void => {
    const c = (child = spawn(bin, localStoreArgs(port, dir), { stdio: ['ignore', 'pipe', 'pipe'] }));
    const forward = (buf: Buffer): void => {
      const s = buf.toString().trimEnd();
      if (s) log('[store]', s);
    };
    c.stdout?.on('data', forward);
    c.stderr?.on('data', forward);
    let ended = false;
    const again = (why: string): void => {
      if (ended) return;
      ended = true;
      if (child === c) child = null;
      if (stopped) return;
      log(`store: the local store ended (${why}); starting it again`);
      timer = setTimeout(run, opts.respawnMs ?? RESPAWN_DELAY_MS);
    };
    c.on('error', (e) => again(e.message));
    c.on('exit', (code, signal) => again(signal ?? `exit ${code}`));
  };
  const stop = (): void => {
    stopped = true;
    if (timer) clearTimeout(timer);
    child?.kill('SIGTERM');
  };
  const timeoutMs = opts.timeoutMs ?? START_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  // Another program on the port would answer in our place, and the board would
  // write into it. An earlier store of ours that is still ending is waited for.
  while (!(await portFree(port))) {
    if (Date.now() > deadline) throw new Error(`port ${port} is taken by another program, so this Mac's store can't start (keel board stop ends one of ours)`);
    await new Promise((res) => setTimeout(res, 200));
  }
  run();
  for (;;) {
    // Only our own child counts, still running after the answer.
    const c: ChildProcess | null = child;
    if (c && (await answers(port)) && child === c) break;
    if (Date.now() > deadline) {
      stop();
      throw new Error(`the local store did not answer on 127.0.0.1:${port} within ${timeoutMs / 1000} s`);
    }
    await new Promise((res) => setTimeout(res, 50));
  }
  log(`store: the local store answers on 127.0.0.1:${port} (data in ${dir})`);
  return { pid: () => child?.pid, stop };
}

function portFree(port: number): Promise<boolean> {
  return new Promise((res) => {
    const s = createServer();
    s.once('error', () => res(false));
    s.listen(port, '127.0.0.1', () => s.close(() => res(true)));
  });
}

async function answers(port: number): Promise<boolean> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(1_000) });
    return r.ok && (await r.text()).trim() === 'Ok';
  } catch {
    return false;
  }
}
