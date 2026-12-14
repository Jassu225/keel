---
name: start-ticket
description: DEPRECATED (keel 2.14.0, to be removed) — use only when the user runs /keel:start-ticket by name. Starts work on a Linear ticket. New sessions are the project master's job (keel-master's delegate skill: keel-board device-run … start-ticket); the user can type `keel start KAR-123` themselves.
argument-hint: <linear issue URL or KAR-123>
---

Deprecated: new sessions are the project master's job (keel-master `delegate`); you can type `keel start KAR-123` yourself. The steps below still work.

# Start a ticket

1. Prepare the ticket and its worktree without launching:

   ```bash
   keel start <linear issue URL or KAR-123> --no-launch
   ```

   Run it from the KarmaSuite main checkout (`keel config get keel.KEEL_PROJECT_ROOT_PATH`).
   It fetches the ticket, writes `workflow/<user>/tickets/<id>/state.yaml`,
   creates or reuses the worktree, and ends with two lines:
   `KEEL_WORKTREE=<path>` and `KEEL_PROMPT=<prompt>`. A `KEEL_WARNING=` line means the
   worktree exists but its setup did not finish (say, pnpm missing): open the
   session anyway and tell the user the command it names. A backup restore it can't ask
   about without a terminal is skipped; mention `keel-board restore --unit <id>`.

2. Open the session there:
   - `keel session start --dir <KEEL_WORKTREE> "<KEEL_PROMPT>"` — a new terminal
     window named after the ticket. This
     session keeps running: never end it or run `keel session restart` for this.
   - if it can't open a window (no desktop session), give the user the command:
     `cd <KEEL_WORKTREE> && keel session start "<KEEL_PROMPT>"`
     (or open that folder in the Claude desktop app and send the prompt).

3. Report the worktree path, the branch and where the session runs.
