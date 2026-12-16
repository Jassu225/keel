---
name: stop
description: Stop this project's master session - when the user asks you to stop, keep the master stopped (keel-board master stop) and end the turn; when the board's stop request arrives (argument "requested from the board"), close any Briefing run, write a handoff into the master handoffs folder, and end this session without starting a new one (keel master stop). Arguments - why (requested from the board, or what the user asked).
argument-hint: <reason>
---

# Stop the master

You hand off and end this session; no new master starts, and none does until the
user starts this project's master again. Reason: `$ARGUMENTS`.

## 0. Who asked

- **The user asked you to stop** (in the conversation, from this terminal or Remote
  Control; `$ARGUMENTS` does not say "requested from the board"): stopping is the
  project's switch on the board, so the daemon does not restart you and no
  scheduled run comes. Run

  ```bash
  keel-board master stop
  ```

  (the project is this master's own, `$KEEL_MASTER_PROJECT`) and end the turn with
  one line ("Stopping: the board's stop request follows in about a minute").
  Do nothing else: the master device's daemon then sends the stop request, which
  arrives as `/keel-master:stop requested from the board`, and that turn does steps
  1-3 below. If the command refuses (the project has no master entry), say why and stop
  there; do not end the session yourself. Never run `keel session restart --stop`
  on the user's word alone: without the switch the daemon would start a new master
  at once.
- **The board's stop request** (`$ARGUMENTS` says "requested from the board"): the
  switch is already on. Go on with steps 1-3.

## 1. Finish or close what is running

- A Briefing run you started and have not finished (`run start` without `run
  finish`): finish it now — with its counts if the reader reported, else
  `keel-board briefing run finish <run> --added 0 --updated 0 --failed "stop"`
  so the next pass reads the window again.
- Anything you were in the middle of with the user (a question): note it for the handoff; don't start new work.
- Sessions you started and are following: list each (peer name, ticket or unit,
  what it does, what you are waiting for) in the handoff. Leave them running;
  never stop or restart them.
- Last, stop what your own shells left running: `keel session restart --stop-shells`
  (its own Bash call; it ends no session). Note in the handoff what should run again.

## 2. Write the handoff

Write it into the master handoffs folder (`$KEEL_MASTER_HANDOFFS`, run
`echo $KEEL_MASTER_HANDOFFS`) as
`YYYY-MM-DD_HH-MM-SS_<kebab-description>.md` (local time, 24-hour), using the
`/keel:create_handoff` template's sections, but save it **here**, not under a
`resources/handoffs/` folder. Capture only what is not in the store already:

- **What Happened**: since the last handoff, in 1–3 sentences.
- **Open with the user**: questions you asked them and are waiting on, things they
  asked you to do later.
- **Sessions you follow**: the ones you started for the user that are not done.
- **Decisions they made** that change how you work (a sender to treat as
  half-time, a channel or person to ignore, a wording they want).
- **Resume Point**: the exact next action, or "Nothing open: wait for the next
  wake-up." The next master of this project reads it first.

## 3. Stop

```bash
keel master stop --handoff <absolute path of the handoff>
```

The project is this master's own (`$KEEL_MASTER_PROJECT`). It records the handoff
in `session.json`, then ends this session in about two seconds, which closes its
window; it starts nothing. Say one line ("Stopped: handoff <file>") and stop; do
nothing after the command.

If the command fails (it prints why — for example, it can't run `ps` because it
was not the first word of the command), fix the call and run it again. Never use
`--force` yourself.
