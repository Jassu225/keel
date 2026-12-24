---
date: 2026-12-24T08:25:04+05:30
git_commit: 619fee4435de415e290f00650c02502fca63daf3
branch: main
task: Claude Code and Codex on par in Keel; next is the backlog's "Use the list of sessions each phase now has"
---

# Handoff: every phase command records itself (keel 2.48.2); next is the session list

> See docs/claude-code-vs-codex.md for the parity state, docs/backlog.md for what is open, plugins/keel/RELEASES.md for what shipped, and CLAUDE.md for dev guidance.

## What Happened

Four releases since `c14eff8` (keel-board 0.49.0), all pushed to `main`:

- **`7bc775b`** (keel 2.47.1, keel-board 0.49.1, keel-master 0.9.2): a session moved to the background can be messaged again; plans keep a changed view consistent.
- **`a97f4e6`** (keel 2.48.0, keel-board 0.50.0, keel-master 0.10.0, keel-messaging 0.2.6): the start texts are less than half their size. CLAUDE.md, "What a session gets at its start", has the design. A Fable agent reviewed it and then its fixes.
- **`725b708`** (keel 2.48.1): `implement-plan` records its own start and end; its auto-mode part moved to `skills/implement-plan/references/auto-mode.md`.
- **`619fee4`** (keel 2.48.2): the context, research and plan commands do the same. The steps are written once: `skills/project-manager/references/state.md`, "A phase's command run by itself".

`ec031e3` stashed the improved architect and added its backlog entry.

## Key Decisions Made

- **Build for all apps, always** (user): every Keel change is designed and checked for Claude Code and Codex. Saved as a memory.
- **The architect is not connected to anything** (user: think about it later). Draft in `plugins/keel/stash/skills/architect/SKILL.md`; test results and the proposal are in the backlog, second to last. Don't start on it unasked.
- **Leave KarmaSuite alone from here.** While testing the architect I went on to check KarmaSuite's current code and brought up ticket questions; the user called that a sidetrack. Don't bring those findings up again unless asked.
- **The "real try" of the smaller rules is struck off the task list** (user).

## Deviations from Plan

None in the shipped work.

## Uncommitted Changes

Only this handoff. It stays uncommitted and rides the next commit (user's rule).

## Known Issues

- **Codex has no usage left** (user, 2026-12-24), so no real Codex model has tried the texts of 2.48.0 to 2.48.2. The Codex suite with a fake model still runs: 73 tests, 67 pass, 4 "fail", which are the three checks this sandbox always blocks and their parent. Don't edit plugin files while it runs (about 2.5 minutes).
- Whether the start texts survive a compaction in Codex isn't tested; in Claude Code they do.
- `create_plan` is at 7,989 bytes, `implement-plan` at 7,968, of the 8,000 Codex shows. New text there means moving something to a reference.
- Running shell commands with `cd` into a folder leaves an empty `.claude/.cc-writes` there. In `skills/implement-plan/references/` it broke `plugin-files.spec.ts`. Remove with `rmdir`; better, run from the repo root.
- `claude plugin test plugins/keel` shows one "fail": `scripts/codex-test/codex-only.test.ts` can't be loaded by that tester. Not a regression.
- Mac A had keel 2.48.1 when this was written; the keel-board daemon brings 2.48.2 by itself, or `keel update`. Mac B's version wasn't confirmed. A master keeps the old rules until it is restarted from the board.

## Resume Point

1. Read the first entry of `docs/backlog.md`, "Use the list of sessions each phase now has". Two parts are left:
   - **How to go on with an earlier session** (`claude --resume <id>`, `codex resume <id>`).
   - **A warning when a second session starts in a worktree where one is running.**
   Out of scope there: sessions started with plain `claude` or `codex`. Keel assumes one app per ticket until this is built.
2. **Discuss the design with the user before building** (their standing wish). Points to settle:
   - Where resuming is offered: the card's details already list each session with its app and an id to copy, so a ready command to copy may be enough; or a `keel session` subcommand that opens it in a window.
   - How Keel's launchers resume, so the session keeps its rules, name and plugins. A bare `claude --resume` or `codex resume` skips `keel-claude` and `keel-codex`. `keel-claude` already recognises `--resume` for naming; what `keel-codex` does with `resume` wasn't checked.
   - Resuming a session of an earlier phase: the session rule (the plan and the implementation each in their own session) must still hold.
   - The warning: only a line, or a question; and where (both launchers, `keel start`, `device-run`). A restart starts the new session before the old one ends, so it must not warn.
3. Places to start reading: `plugins/keel/scripts/keel-claude` and `keel-codex`, `plugins/keel/scripts/lib/state-time.ts` (writes `phases[].sessions`), `plugins/keel-board/web/lib/cardDetails.ts` and `web/components/CardDetails.tsx`, `plugins/keel-board/src/lib/codex-sessions.ts` (live Codex sessions), `~/.claude/sessions/<pid>.json` (live Claude Code ones).
4. Release only when the user says "push": raise the version in `plugin.json`, `.claude-plugin/plugin.json` and the marketplace entry, add files by name, and add this handoff to that commit.
