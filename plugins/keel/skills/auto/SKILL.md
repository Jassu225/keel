---
name: auto
description: Turn auto-mode on or off for this ticket, or show its state. Argument on, off or status. Triggers - auto-mode, turn auto on, turn auto off, auto status.
argument-hint: on|off|status
allowed-tools: Bash(keel-board:*)
---

# Auto-mode

Turns auto-mode on or off for the ticket (or unit) of this checkout, or shows it. Argument: `$ARGUMENTS` (`on`, `off` or `status`; no argument means `status`).

Run `keel-board auto $ARGUMENTS` (its own Bash command, first word `keel-board`; no argument: `keel-board auto status`). It acts on this checkout's unit and prints the result; say it back in one line. If it finds no unit here, say so and stop. If it refuses (`on` can be refused with the reason and what to do about it), say the reason and stop.

- `on` sets the top-level `auto` block in the unit's live `state.yaml` (`on: true`, `since`, `by: you`).
- `off` sets `on: false`.
- `status` prints `on` or `off` (absent is off), with `since` and `by`.

Don't edit `state.yaml` for this by hand. Auto-mode changes no permission settings. The flag survives restarts and `keel start`, and the board card shows **AUTO**.

## What changes while it is on

Phase 1 (context) stays with the user. After it, nobody waits on the user:
- No questions, no plan mode, no "Mark as COMPLETED?", no pauses in Phase 4.
- Questions, phase-skip proposals and the plan go to the project's master, which answers (it asks the user in the Plannotator Inbox only when it is unsure). With no reachable master they go to the Inbox. The channel is in keel-rules.md, "Auto-mode: asking the master".
- The master can skip Phase 2 and Phase 3 when the change is clearly small. Otherwise the plan is approved by the master before Phase 4.
- The plan and the implementation each run in a fresh session; auto restarts on its own at those boundaries and, where Keel gives it, at the 50% context nudge (with Remote Control, where the app has it).
- Phase 4 ends with the finish: the PR, the project's review loop if it has one, the P0 tests recorded on video with keel-browser (except those the plan marks `(no video)`), and a report in the Plannotator Inbox. It then stops. Merging, releasing, deploying and the Slack review request stay with the user.

`off` hands every one of those back to the user from the next step. Turning it off does not undo a phase skip.

## After `on`

If no text that begins "# Auto-mode page" is in your context, read `references/auto-mode.md` of `/keel:project-manager` in full now.

Run `keel-board master-address --json` and say in one line how this session reaches the master, from its `reachable`, `why` and `restartHelps`:
- `reachable` true: say so.
- `restartHelps` true: a restart will happen before Phase 4 starts (auto permits it). Do not restart now.
- Neither: say `why`, and where questions will go, from its `next` lines.

If the agent-browser tools are missing from yours, keel-browser isn't installed or enabled in this project: say so in one line (the P0 tests need it) rather than restart for it.
