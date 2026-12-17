---
date: 2026-12-17T15:43:34+05:30
git_commit: b5979be (the docs below are in the commit that adds this file)
branch: main
task: Codex support researched and tested; next, move Keel's files to ~/.keel, then plan the first Codex version
---

# Handoff: Codex researched, next is `~/.keel`

> See CLAUDE.md for dev guidance. Read `docs/codex-support.md` (the compatibility table, test results, shape and order) and `docs/keel-home-plan.md` (the next thing to build). Previous handoff: `2026-12-17_11-27-07_desktop-explored-next-codex-support.md`.

## What Happened
- Codex CLI 0.178.0 is installed on this Mac. Its docs, Plannotator's source and Claude Code's docs were read, and the parts that mattered were tested: three real Codex sessions and two Claude Code ones, run by the user with trial scripts.
- Result: most of Keel can run in Codex. No Keel code changed.

## Key Decisions Made
- **One plugin, a folder per app**, scripts and skills shared (user liked it, asked to check Plannotator first; Plannotator is built much the same way). Each plugin gets a second manifest, `plugin.json`, and Keel its own Codex list, `.agents/plugins/marketplace.json` (agent's choice, told to the user).
- **One way for both apps is a goal, not a rule** (user). Claude Code keeps its mod for the pills, the pane and the reload; Codex gets its own status line and uses the board instead of the pane.
- **Agents become skills** that say at their top they must run in a subagent (user).
- **Hooks instead of mods** for the context nudge and the "plan and implementation in separate sessions" check, in both apps (user's idea; both work in Claude Code in the test). The session id is recorded by the hook when the plan skill loads.
- **Master wake-ups:** `codex queue` in Codex, today's mod in Claude Code (agent's recommendation after the test; the user hasn't objected).
- **`~/.keel` before the Codex version**, laid out by the user's rule: used by all at the top, each plugin's in `plugins/<plugin>/config` and `data`. The time logs stay at the top (agent's choice).
- **The rules cut-off** in plain `claude` waits for the backlog's rules review (user). Under 10,000 characters, one SessionStart hook can serve both apps.
- **Codex on the phone** is a goal (user): follow and approve from the phone, and a restarted session is there again by itself. Remote control is off in the ChatGPT workspace; the user has asked for access. Until then Codex starts without its shared server, but Keel passes no `-c` flags, so turning it on later stays one switch.

## Found Along the Way
- A Codex session without the shared server does not run its `SessionEnd` hook when its window is closed, so `keel-window` must clean up.
- A worktree does not inherit the main checkout's `.codex/config.toml`; it needs its own (trusting the main checkout is enough).
- Codex rejects a whole `hooks.json` that has Claude Code's `modules` key.
- Renaming `CLAUDE.md` to `AGENTS.md` alone would break KarmaSuite: Claude Code ignores `AGENTS.md` while a `CLAUDE.local.md` exists. Keep a `CLAUDE.md` holding only `@AGENTS.md`. The user said they will do the conversion.

## Deviations from Plan
- None: the previous handoff's steps 1 to 3 are done. Its backlog entry for Cursor now also names Gemini CLI and points to the Codex doc.

## Uncommitted Changes
None: this file, the two docs and the backlog change are in the commit that adds this file. Not pushed.

## Known Issues
- Keel's own scripts have not run inside Codex, only trial ones.
- The trial scripts were in a temporary folder and may be gone; `docs/codex-support.md` keeps what matters ("Details worth keeping from the tests").

## Resume Point
1. **Build `docs/keel-home-plan.md`**: start with the one shared place that knows the paths, then the move. It touches live data that keel-board is using, so try it on a copy first, then this Mac, then Mac B. Raise the versions of every plugin it changes.
2. **Write the plan for the first Codex version** (`docs/codex-support.md`, "Proposed order"): one ticket through its four phases, started in its own window.
3. **When the user has remote control access**, run the phone test described in `docs/codex-support.md`.
4. Still open from before: `keel setup version` on Mac B, its first real ticket restart, any `command = …/tmux` in its `~/.config/ghostty/config`, and the `test-video` data entry in the backlog.
5. The Inbox thread "Keel in Codex" holds the checklist; keep it current.
