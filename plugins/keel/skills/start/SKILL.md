---
name: start
description: DEPRECATED (keel 2.14.0, to be removed) — use only when the user runs /keel:start by name. Starts a unit of work from plain words or a backlog entry. New sessions are the project master's job (keel-master's delegate skill); the user can type `keel start …` themselves.
argument-hint: <what to do> | --backlog "<entry title or #n>"
---

# Start a unit of work

Deprecated: new sessions are the project master's job (keel-master `delegate`); you can type `keel start …` yourself. The steps below still work.

1. Prepare the unit and its worktree without launching:

   ```bash
   keel start "<what to do, in the user's words>" --no-launch
   keel start --backlog "<entry title or #n>" --no-launch     # an entry of docs/backlog.md
   ```

   `keel start --list-backlog` prints the entries with their numbers. Pass the
   user's words as they gave them: they become the unit's description, and the
   first sentence its title (`--name "<title>"` sets another).

   It names the unit, writes `workflow/<user>/units/<id>/state.yaml`, creates
   or reuses the worktree, and ends with two lines: `KEEL_WORKTREE=<path>` and
   `KEEL_PROMPT=<prompt>`. A `KEEL_WARNING=` line means the worktree exists but its
   setup did not finish: open the session anyway and tell the user what it says.

   If it answers that the folder is not in a project on this Mac, the user adds
   it themselves, once: `! keel project add` in the project's folder.

2. Open the session there:
   - `keel session start --dir <KEEL_WORKTREE> "<KEEL_PROMPT>"` — a new terminal
     window named after the unit. This
     session keeps running: never end it or run `keel session restart` for this.
   - if it can't open a window (no desktop session), give the user the command:
     `cd <KEEL_WORKTREE> && keel session start "<KEEL_PROMPT>"`
     (or open that folder in the Claude desktop app and send the prompt).

3. Report the unit's id, the worktree path, the branch and where the session runs.
