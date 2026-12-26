// lib/detachedStream.ts — SERVER-only: run a command that may restart this very
// board, and stream its output as NDJSON (the lib/streamproc.ts line protocol).
//
// `keel board update` may end by restarting the board: the process serving this
// request is killed. A child on pipes would die with it (EPIPE on its next
// line) before the update is finished, so this child is detached and writes to a
// log file instead; the response tails the file. When the board goes down the
// stream simply ends, with no `exit` line: the page reads that as "restarting".
import { spawn } from 'node:child_process';
import { childEnv } from './child-env';
import { closeSync, mkdirSync, openSync, readSync, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { NextResponse } from 'next/server';

export interface DetachedOpts {
  command: string;
  args: string[];
  /** The child's combined output goes here (overwritten); the response tails it. */
  logFile: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  /** The whole process group is killed after this many ms. */
  timeoutMs: number;
}

const POLL_MS = 250;

/** Whether a process with this pid exists (signal 0). */
export function pidAlive(pid: number | null | undefined): boolean {
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Start the child and stream its log. Returns the response and the child's pid. */
export function streamDetached(opts: DetachedOpts): { response: NextResponse; pid: number | undefined } {
  mkdirSync(dirname(opts.logFile), { recursive: true });
  const fd = openSync(opts.logFile, 'w');
  const child = spawn(opts.command, opts.args, {
    cwd: opts.cwd,
    env: childEnv(opts.env ?? process.env),
    detached: true,
    stdio: ['ignore', fd, fd],
  });
  closeSync(fd); // the child keeps its own copy
  child.unref();

  const enc = new TextEncoder();
  let timer: ReturnType<typeof setInterval> | null = null;
  let killer: ReturnType<typeof setTimeout> | null = null;
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      let offset = 0;
      let exitCode: number | null | undefined; // undefined: still running
      const send = (obj: unknown): void => {
        if (!closed) controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
      };
      /** New bytes of the log since the last read. */
      const drain = (): void => {
        let size = 0;
        try {
          size = statSync(opts.logFile).size;
        } catch {
          return;
        }
        if (size <= offset) return;
        const buf = Buffer.alloc(size - offset);
        const rfd = openSync(opts.logFile, 'r');
        try {
          const n = readSync(rfd, buf, 0, buf.length, offset);
          offset += n;
          if (n > 0) send({ type: 'stdout', data: buf.subarray(0, n).toString() });
        } finally {
          closeSync(rfd);
        }
      };
      const finish = (): void => {
        if (closed) return;
        drain();
        send({ type: 'exit', code: exitCode ?? -1 });
        closed = true;
        if (timer) clearInterval(timer);
        if (killer) clearTimeout(killer);
        controller.close();
      };
      child.on('error', (e) => {
        send({ type: 'stderr', data: `\n[keel-board] could not start: ${e.message}\n` });
        exitCode = -1;
        finish();
      });
      child.on('exit', (code) => {
        exitCode = code ?? -1;
        finish();
      });
      timer = setInterval(drain, POLL_MS);
      killer = setTimeout(() => {
        send({ type: 'stderr', data: `\n[keel-board] timed out after ${Math.round(opts.timeoutMs / 60_000)} min: killing.\n` });
        try {
          if (child.pid) process.kill(-child.pid, 'SIGKILL');
        } catch {
          /* already gone */
        }
      }, opts.timeoutMs);
    },
    cancel() {
      // The page went away (or the board is stopping): the child carries on.
      if (timer) clearInterval(timer);
      if (killer) clearTimeout(killer);
    },
  });
  return {
    response: new NextResponse(stream, {
      headers: { 'Content-Type': 'application/x-ndjson; charset=utf-8', 'Cache-Control': 'no-store, no-transform' },
    }),
    pid: child.pid,
  };
}
