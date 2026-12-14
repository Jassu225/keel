// /api/run-command — run the user's configured worktree-removal command and
// STREAM its output back to the board.
//
// POST { path, identifier?, title?, projectId? }
//   If GCS archiving is enabled (board-settings.json gcsArchive.enabled), FIRST
//   runs `dist/archive.js <path> <identifier> <title>` to zip the worktree's
//   transcript + workflow folders and push them to GCS — and ABORTS the removal
//   if that fails (so nothing is deleted un-archived). Then loads the stored
//   removeCommand, replaces the {{path}} / {{identifier}} / {{title}}
//   placeholders by quoted references to KEEL_WORKTREE / KEEL_IDENTIFIER / KEEL_TITLE
//   (lib/removeCommand.ts; the values never enter the command text), and runs it via `zsh -c` from the card's project root (tracked.json).
//   Output is streamed as newline-delimited JSON (NDJSON):
//     {"type":"stdout","data":"…"}  {"type":"stderr","data":"…"}
//     {"type":"exit","code":0}
//   Pre-exec failures (no command configured) still return a normal JSON 400.
//
// TRUST BOUNDARY: this executes a shell command authored by the user in their
// own Settings page, on their own machine, against a localhost single-user
// board. It is intentionally arbitrary — the user is running their own command.
// The placeholder values reach the command only as env vars (KEEL_WORKTREE /
// KEEL_IDENTIFIER / KEEL_TITLE): a ticket title is not trusted text. KEEL_BOARD_BACKED_UP=1
// is set when step 1 archived the worktree, so a command that backs up on its
// own (keel worktree remove) skips a second upload.
import { spawn, type SpawnOptions } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { NextResponse } from 'next/server';
import { readOnlyResponse } from '@/lib/readonly';
import { isProjectId } from '@/lib/projects';
import { DEFAULT_REMOVE_COMMAND, normalizeRemoveCommand, substitutePlaceholders } from '@/lib/removeCommand';
import { projectBlock, removeCommandFor } from '@/lib/projectSettings';
import { projectRoot } from '@/lib/trackedFile';
import { defaultDataDir } from '@/lib/tryMode';

/** The remove command when Settings has none: the keel plugin's worktree remover. */

export const dynamic = 'force-dynamic';

function dataDir(): string {
  return (
    process.env.KEEL_BOARD_DATA ||
    process.env.CLAUDE_PLUGIN_DATA ||
    defaultDataDir()
  );
}

function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}

type Send = (obj: unknown) => void;

/** Spawn a child, stream its stdout/stderr as NDJSON via `send`, resolve with
 * the exit code (-1 on spawn error or timeout). */
function runStreaming(
  send: Send,
  cmd: string,
  args: string[],
  opts: SpawnOptions,
  timeoutMs: number,
): Promise<number> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, opts);
    let settled = false;
    const done = (code: number): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(code);
    };
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      send({ type: 'stderr', data: `\n[keel-board] command timed out after ${Math.round(timeoutMs / 1000)}s\n` });
      done(-1);
    }, timeoutMs);
    child.stdout?.on('data', (d: Buffer) => send({ type: 'stdout', data: d.toString() }));
    child.stderr?.on('data', (d: Buffer) => send({ type: 'stderr', data: d.toString() }));
    child.on('error', (e) => {
      send({ type: 'stderr', data: `\n[keel-board] ${e.message}\n` });
      done(-1);
    });
    child.on('close', (code) => done(code ?? 0));
  });
}

export async function POST(req: Request): Promise<Response> {
  // Read-only while this device is behind the store's data format (lib/readonly.ts).
  const readOnly = readOnlyResponse();
  if (readOnly) return readOnly;
  let body: { path?: string; identifier?: string; title?: string; projectId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json({ error: 'invalid request body' }, { status: 400 });
  }

  const worktree = (body.path ?? '').trim();
  if (!worktree) {
    return NextResponse.json({ error: 'A worktree path is required.' }, { status: 400 });
  }

  // cwd = the card's project root on this Mac (tracked.json) so relative git invocations resolve.
  const projectId = (body.projectId ?? '').trim();
  const cwd = isProjectId(projectId) ? projectRoot(dataDir(), projectId) : undefined;

  // The card's project's settings (lib/projectSettings.ts): this device's removal
  // command for it, and its own archive switch.
  const settings = readJson<Record<string, unknown>>(join(dataDir(), 'board-settings.json'), {});
  const pid = isProjectId(projectId) ? projectId : null;
  // Unset → the keel plugin's `keel worktree remove` (on PATH through the Keel shim),
  // run from the project root below; no personal alias needed.
  const removeCommand = normalizeRemoveCommand(removeCommandFor(settings, pid) || DEFAULT_REMOVE_COMMAND);
  const archiveEnabled = projectBlock(settings, pid, 'gcsArchive')?.enabled === true;

  const identifier = (body.identifier ?? '').trim();
  const title = (body.title ?? '').trim();
  // Never the raw values: each placeholder becomes a quoted reference to its
  // environment variable (set below), so a title cannot run shell.
  const command = substitutePlaceholders(removeCommand);

  // Compiled backup entrypoint (bootstrap copies src → $CLAUDE_PLUGIN_DATA/daemon).
  // One uploader for everything: --worktree archives this single worktree in the
  // same per-file layout the daily sweep and the manual buttons produce, so the
  // board's Restore can read it back. (It replaced dist/archive.js, which wrote a
  // whole-directory tarball nothing could restore from.)
  const archiveScript = join(dataDir(), 'daemon', 'dist', 'transcript-backup.js');

  // `zsh -c` is non-interactive + non-login, so it loads only ~/.zshenv — not
  // ~/.zprofile/.zshrc, where the user's PATH, aliases, and shell functions
  // usually live. Source them manually (login order: zprofile then zshrc) so
  // the command behaves like it would in their terminal. The command runs
  // through `eval "$KEEL_CMD"` so aliases (a parse-time substitution) resolve
  // after sourcing rather than before.
  const prelude =
    '{ [ -f "$HOME/.zprofile" ] && source "$HOME/.zprofile"; ' +
    '[ -f "$HOME/.zshrc" ] && source "$HOME/.zshrc"; } 2>/dev/null; ';

  const enc = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      let closed = false;
      const send: Send = (obj) => {
        if (!closed) controller.enqueue(enc.encode(JSON.stringify(obj) + '\n'));
      };
      const finish = (code: number): void => {
        if (closed) return;
        send({ type: 'exit', code });
        closed = true;
        controller.close();
      };

      void (async () => {
        // 1) Archive to GCS first. A non-zero exit aborts the whole operation —
        //    we never delete a worktree we failed to archive.
        if (archiveEnabled) {
          send({ type: 'stdout', data: '[keel-board] archiving transcript + workflow to GCS…\n' });
          const code = await runStreaming(
            send,
            process.execPath, // the board's own node
            [archiveScript, '--worktree', worktree, '--identifier', identifier, ...(cwd ? ['--project', projectId] : []), '--force'],
            { cwd, env: process.env },
            600_000, // compressing a long transcript can take minutes
          );
          if (code !== 0) {
            send({
              type: 'stderr',
              data: `\n[keel-board] archive failed (exit ${code}) — removal ABORTED. Fix GCS settings/creds (or disable archiving), then retry.\n`,
            });
            finish(code || -1);
            return;
          }
          send({ type: 'stdout', data: '[keel-board] archive complete.\n\n' });
        }

        // 2) Run the user's remove command (echo it first).
        send({ type: 'stdout', data: `$ ${command}\n` });
        const code = await runStreaming(
          send,
          '/bin/zsh',
          ['-c', prelude + 'eval "$KEEL_CMD"'],
          {
            cwd,
            env: {
              ...process.env,
              KEEL_CMD: command,
              KEEL_WORKTREE: worktree,
              KEEL_IDENTIFIER: identifier,
              KEEL_TITLE: title,
              // Tells keel worktree remove its own cloud backup already ran here.
              ...(archiveEnabled ? { KEEL_BOARD_BACKED_UP: '1' } : {}),
            },
          },
          120_000,
        );
        finish(code);
      })();
    },
  });

  return new Response(stream, {
    headers: {
      'Content-Type': 'application/x-ndjson; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
    },
  });
}
