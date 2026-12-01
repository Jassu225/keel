---
name: start-ticket
description: Start work on a Linear ticket — fetch it, write its workflow state.yaml, create (or reuse) its git worktree, and open a Claude session there that runs /keel:project-manager. Use when asked to start, pick up or open a ticket (a Linear URL or KAR-123), or runs /keel:start-ticket.
argument-hint: <linear issue URL or KAR-123>
---

# Start a ticket

1. Prepare the ticket and its worktree without launching:

   ```bash
   keel-start-ticket <linear issue URL or KAR-123> --no-launch
   ```

   Run it from the KarmaSuite main checkout (`keel-config get keel.KEEL_PROJECT_ROOT_PATH`).
   It fetches the ticket, writes `workflow/<user>/tickets/<id>/state.yaml`,
   creates or reuses the worktree, and ends with two lines:
   `KEEL_WORKTREE=<path>` and `KEEL_PROMPT=<prompt>`. A `KEEL_WARNING=` line means the
   worktree exists but its setup did not finish (say, pnpm missing): open the
   session anyway and tell the user the command it names. A backup restore it can't ask
   about without a terminal is skipped; mention `keel-board restore --unit <id>`.

2. Open the session there:
   - tmux running: `claude-keel --dir <KEEL_WORKTREE> "<KEEL_PROMPT>"` — a new
     tmux window named after the ticket, opened in the background. This
     session keeps running: never end it or run `claude-keel-restart` for this.
   - otherwise give the user the command:
     `cd <KEEL_WORKTREE> && claude-keel "<KEEL_PROMPT>"`
     (or open that folder in the Claude desktop app and send the prompt).

3. Report the worktree path, the branch and where the session runs.
