---
date: 2026-12-17T01:40:00+05:30
git_commit: ccc3dd8 (the work below is in the commit that adds this file)
branch: main
task: tmux removed from Keel; sessions in windows; a session's leftover shells stopped; one context nudge — next, watch the first real ticket restart on Mac B
---

# Handoff: no tmux, every session in a window, leftover shells stopped, one nudge

> See CLAUDE.md for dev guidance ("Sessions and windows") and `plugins/keel/scripts/README.md` ("Sessions", "What a session leaves running"). Previous handoff: `2026-12-16_22-58-09_four-phase-workflow-versioning-no-video-mark.md`.

## What Happened
- **No tmux** (keel 2.19.0, keel-board 0.32.0, keel-master 0.7.0). Every session, the master included, runs in a terminal window. A restart opens a new window, which ends the old session from outside it, stops what its shells left running and becomes the new session; the old window closes, hand-opened ones too (only the shell it was typed in). No window possible: the old session is left as it is. `keel-master-view` and `--pane` are gone.
- **Leftover shells** (`session-procs.mjs`): a watcher beside every session (started by `keel-claude`) stops them however the session ends. Agents run `keel session restart --stop-shells` before the handoff and list what it printed under "Was Running".
- **One nudge** at 50% per session: the repeat every 10 points and the stop note are gone.
- **A window no longer inherits the caller's `CLAUDE*` / `KEEL_*` / `TMUX*`** (macOS `open` passes the environment on: a ticket opened by the master could act as the master).

## Key Decisions Made
- Never a background session; closing the master's window ends it (user). No `claude --bg`, no parent process.
- `keel session restart` stays separate from `keel session start` (user).
- Hand-opened windows close on a restart (user); **Stop master** leaves a hand-opened one open.
- Cleanup stops only what the session's own shells started, never an MCP server or another plugin's hook job: a test run had stopped a tokeneconomizer job.
- The stop note's old reason (KAR-13450 ended its turn without restarting) is accepted as a risk (user).

## Tried For Real (Mac A, no tmux server running)
- agent-works' master: start, restart, stop. A window typed in, and an old tmux window: closed. A real auto-mode agent in a throwaway project (nudge lowered to 3%): one nudge, shells stopped, handoff, its own restart.

## After the Push
- Pushed as `04efd8f`. Mac A: keel 2.19.0, keel-board 0.32.0, keel-master 0.7.0, doctor clean. Mac B: its daemon answers as keel-board 0.32.0; keel and keel-master there not checked.
- tmux looks cleared on Mac B too: none of its sessions has a tmux pane any more. So there may be no old tmux window left to see closing on a first restart.

## Known Issues
- **Not tried:** a real ticket, Mac B, the nudge at the real 50%, and the hook-job exclusion on a live hook job (documented variables and a unit test only).
- Ghostty makes its window only once it is the active app, so a restart's window comes to the front for about a second before the focus goes back.
- Terminal.app (only used without Ghostty) keeps finished windows open unless its profile's "When the shell exits" says otherwise. Closing them from a script did not work and was dropped. Unknown whether Mac B has Ghostty.

## Uncommitted Changes
- This file's update after the push (it goes in with the next commit).

## Resume Point
1. On Mac B, `keel setup version`: keel 2.19.0 and keel-master 0.7.0 (keel-board is confirmed).
2. Watch the first real restart on Mac B (KAR-13739 or the master): new window, the old one closed, "Was Running" in the handoff, one nudge. Log: `~/Library/Logs/claude-keel-restart.log`.
3. Mac B's Ghostty may also have `command = …/tmux` in `~/.config/ghostty/config`: the user removes it there after the update.
4. Windows and Cursor support is the long-term aim. Cursor is now Grok Build (docs.grok.com; native Windows app, hooks through PowerShell; says it loads Claude Code plugins, hooks and CLAUDE.md). `docs/backlog.md`'s Cursor entry doesn't say so yet; offered to the user, not answered. Its cheap first step: run `grok` in a Keel project and see what loads. New scripts in Node/TypeScript, not bash.
5. From before, still open: the `test-video` data entry (top of `## ks` in `docs/backlog.md`).
