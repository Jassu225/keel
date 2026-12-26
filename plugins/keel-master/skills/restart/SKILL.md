---
name: restart
description: Gracefully restart this project's master session - write a handoff into the master handoffs folder, record it, and replace this session with a fresh master in a new window (keel master restart). Use when context is past ~70% or when a restart is requested from the board. Arguments - why (context N%, requested from the board).
argument-hint: <reason>
---

# Restart the master

You hand off and get replaced by a fresh master in a new window; this one closes. Reason:
`$ARGUMENTS`.

## 1. Finish or close what is running

- A Briefing run you started and have not finished (`run start` without `run
  finish`): finish it now — with its counts if the reader reported, else
  `keel board briefing run finish <run> --added 0 --updated 0 --failed "restart"`
  so the next pass reads the window again.
- Anything you were in the middle of with the user (a question): note it for the handoff; don't start new work.
- Sessions you started for the user and are following: list each (peer name, ticket or unit, what it does, what you are waiting for) in the handoff; don't stop or restart them.

- Last, stop what your shells left running: `keel session restart --stop-shells` (its
  own Bash call). It prints each one (command, folder, port) for the handoff. It never
  touches the sessions you started for the user.

## 2. Write the handoff

Write it into the master handoffs folder (`$KEEL_MASTER_HANDOFFS`, run
`echo $KEEL_MASTER_HANDOFFS`) as
`YYYY-MM-DD_HH-MM-SS_<kebab-description>.md` (local time, 24-hour), using the
`/keel:create_handoff` template's sections, but save it **here**, not under a
`resources/handoffs/` folder. Capture only what is not in the store already
(items, runs and cursor live in keel-board; don't copy them):

- **What Happened**: since the last handoff, in 1–3 sentences.
- **Open with the user**: questions you asked them and are waiting on, things they
  asked you to do later.
- **Sessions you follow**: the ones you started for the user that are not done.
- **Decisions they made** that change how you brief (a sender to treat as
  half-time, a channel or person to ignore, a wording they want).
- **Was running**: what `--stop-shells` stopped and why it ran, only what the next master should start again.
- **Resume Point**: the exact next action, or "Nothing open: wait for the next
  wake-up."

## 3. Restart

```bash
keel master restart --handoff <absolute path of the handoff>
```

The project is this master's own (`$KEEL_MASTER_PROJECT`); nothing else to name.
It records the handoff in `session.json`, opens a new window, ends this session in
about two seconds and starts a new master of the same project in that window, with the
same environment (`KEEL_MASTER_DIR`, `KEEL_MASTER_HANDOFFS`, `KEEL_MASTER_PROJECT`,
`KEEL_MASTER_PROJECT_NAME`). Its first message is
`/keel-master:start`, which reads your handoff first. Say one line
("Restarting: handoff <file>") and stop; do nothing after the command.

If the command fails (it prints why — for example, it can't run `ps` because
it was not the first word of the command), fix the call and run it again. Never
use `--force` yourself: it skips the handoff check, and only the user asks for that.
