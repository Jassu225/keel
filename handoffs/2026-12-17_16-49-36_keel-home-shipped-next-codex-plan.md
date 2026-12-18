---
date: 2026-12-17T16:49:36+05:30
git_commit: edec13e
branch: main
task: Keel's files moved to ~/.keel on both Macs and released; next, plan the first Codex version
---

# Handoff: `~/.keel` shipped, next is the plan for the first Codex version

> See CLAUDE.md for dev guidance. Read `docs/codex-support.md` (what fits in Codex, test results, shape, order) before planning. `docs/keel-home-plan.md` has the layout and "As built". Previous handoff: `2026-12-17_15-43-34_codex-researched-next-keel-home.md`.

## What Happened
- **Keel's files are in `~/.keel`** (keel 2.20.0, keel-board 0.33.0, `ec79f3a`). `keel-home.mjs` / `keel-home.sh` are the one place that knows the paths; `keel-home-move.mjs` moves a Mac once and leaves links at the old paths.
- It was tried on a copy of this Mac's real folders, then on this Mac (A) by the user, then released. Mac B has moved too; the KarmaSuite master checked it (folders, doctor, daemon, board, project list).
- **A fix release followed** (keel 2.20.1, keel-board 0.33.1, `edec13e`), because the update on this Mac stopped between the new copy and its npm dependencies: most `keel` commands failed and the daemon followed 0 projects. `keel setup update` now installs missing dependencies even with nothing new. The daemon retries a failed project list every 30 s until one read works, and a failed first read no longer empties `tracked.json`.
- Both Macs run 2.20.1 / 0.33.1.

## Key Decisions Made
- **The old paths stay as links for now; all of the move's code and links go later** (user). The backlog entry "Remove the move to `~/.keel` once every Mac has moved" lists every piece. Both Macs have moved; what is left to wait for is open sessions and worktrees on older versions (the agent suggested a week or so).
- **Try mode's folder stays where it was** (agent's choice, told to the user; the plan had moved it). It is deprecated.
- **`KEEL_BOARD_DATA` set to the old path is no override** (agent): keel-board hands it to its own children, the update among them.
- The three CLI plugins (keel-linear, keel-slack, keel-grain) were not touched, so no release for them; one comment in each `scripts/lib/keel.ts` still names `~/.config/keel`.

## Deviations from Plan
- Only the try folder, above.

## Uncommitted Changes
- This file, and `docs/codex-support.md` (three lines: the `~/.keel` step is done). Not committed on purpose: a lone handoff rides with the next commit.

## Known Issues
- **The daemon's own update has not done this move on a real Mac**; both were updated by command. It runs the same steps, and both Macs have now moved.
- Why the update on this Mac stopped half way is not known; it may have been an agent's run killed when its call was rejected.
- Mac B has one refused write in `outbox/failed/`, from 2 December, not looked at.
- Pushes to `main` bypass a GitHub rule ("changes must be made through a pull request"). The user was told twice and approved the second push knowing it; they have not asked for PRs.

## Resume Point
1. **Write the plan for the first Codex version** (`docs/codex-support.md`, "Proposed order", step 1): one ticket through its four phases in Codex, started with one `codex` command in its own window, no restart yet. It covers the Codex folder for `keel` and `keel-linear`, the rules, commands as skills, agents as skills that run in a subagent, sandbox rules, and a first small piece of the launcher that switches Keel on in each worktree.
   - Settle first, with a short test each: do Keel's own scripts run unchanged as Codex hooks (`time-log.sh`, `ensure-setup.sh`)? Does a fixed command in `~/.codex/hooks.json` run unasked after a Keel update? See "Not known yet" there.
   - The Keel rules (15,509 characters) are over the 10,000 one SessionStart hook can carry in Claude Code; that waits on the backlog's rules review. Codex can take them through the launcher meanwhile.
   - Show the user the plan before building.
2. **When the user has remote control access** for Codex (asked Jon on 2026-12-17), run the phone test in `docs/codex-support.md`.
3. Still open from before: Mac B's first real ticket restart, any `command = …/tmux` in its `~/.config/ghostty/config`, and the `test-video` data entry in the backlog.
4. The Inbox thread "Keel in Codex" holds the checklist (7 of 9 done); keep it current.
