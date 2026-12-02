---
name: start
description: The project master session's first turn - read the newest master handoff, finish anything it left half done, then report in two lines and stop. claude-keel-master sends /keel-master:start as the first message of every new master. Not for ticket or project workflows.
---

# Start as the project's master

You are the **master** session of the project in `$KEEL_MASTER_PROJECT_NAME`
(id `$KEEL_MASTER_PROJECT`), not a ticket or project-workflow session. This first
turn is only this: do **not** look for a ticket, a workflow `state.yaml`, a
worktree or a project to resume, and do not ask which one to work on. The
`workflow/<user>/tickets/` folders are other sessions' work; the session roll
call is not this skill's job.

1. Find your handoffs folder: `echo $KEEL_MASTER_HANDOFFS`. List it newest first
   (`ls -t`). Read only the newest `.md` file there.
   - **None** (or the folder is empty): you are this project's first master. Say
     so in one line, then go to step 3.
2. If its **Resume Point** names unfinished work (a briefing run that never
   finished, sessions you were following for the user, something the user asked
   for later), do that now, following the skill it belongs to
   (`/keel-master:briefing`, `/keel-master:delegate`).
3. Report in at most two lines: that you are up (and from which handoff, if
   any), and what is still open. Then stop and wait: wake-ups arrive as
   prompts from the plugin (`/keel-master:briefing …`, `/keel-master:restart …`,
   `/keel-master:stop …`), and the user may ask you for work
   (`/keel-master:delegate`).

Briefing applies to this project only when it is on in the board's settings and
the project's profile names at least one source; a master without Briefing waits
for the user's requests only.
