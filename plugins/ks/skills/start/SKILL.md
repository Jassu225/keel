---
name: start
description: Start a unit of work in this project from plain words or a backlog entry — name it, write its workflow state.yaml, create (or reuse) its git worktree, and open a Claude session there that runs /ks:project-manager. Use when asked to start, pick up or begin work that is described in words or sits in the project's backlog file ("start work on …", "pick up the backlog entry …"), or runs /ks:start. For a Linear ticket (a URL or KAR-123) use /ks:start-ticket.
argument-hint: <what to do> | --backlog "<entry title or #n>"
---

# Start a unit of work

1. Prepare the unit and its worktree without launching:

   ```bash
   ks-start "<what to do, in the user's words>" --no-launch
   ks-start --backlog "<entry title or #n>" --no-launch     # an entry of docs/backlog.md
   ```

   `ks-start --list-backlog` prints the entries with their numbers. Pass the
   user's words as they gave them: they become the unit's description, and the
   first sentence its title (`--name "<title>"` sets another).

   It names the unit, writes `workflow/<user>/units/<id>/state.yaml`, creates
   or reuses the worktree, and ends with two lines: `KS_WORKTREE=<path>` and
   `KS_PROMPT=<prompt>`. A `KS_WARNING=` line means the worktree exists but its
   setup did not finish: open the session anyway and tell the user what it says.

   If it answers that the folder is not in a project on this Mac, the user adds
   it themselves, once: `! ks-project add` in the project's folder.

2. Open the session there:
   - tmux running: `claude-ks --dir <KS_WORKTREE> "<KS_PROMPT>"` — a new
     tmux window named after the unit, opened in the background. This
     session keeps running: never end it or run `claude-ks-restart` for this.
   - otherwise give the user the command:
     `cd <KS_WORKTREE> && claude-ks "<KS_PROMPT>"`
     (or open that folder in the Claude desktop app and send the prompt).

3. Report the unit's id, the worktree path, the branch and where the session runs.
