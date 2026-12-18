---
date: 2026-12-17T23:30:31+05:30
git_commit: edec13e (nothing of this session is committed)
branch: main
task: The second Codex try (AGW-5) is in Phase 4 and going well; status line, session names, `--` for the agent's arguments and the pending list are in; next, review the try, then the Claude Code and KarmaSuite tries and the release
---

# Handoff: second Codex try in Phase 4, then the last tries and the release

> See CLAUDE.md ("Codex"), `docs/codex-v1-plan.md` ("As built") and `docs/codex-support.md` ("Still pending", the one list of open work). The first half of this session (three skills shortened and checked, the review of AGW-4, the `/plan` reminder) is in `2026-12-17_22-05-00_codex-second-try-ready.md`.

## What Happened
- **The second try, AGW-5** (expense search in the database, in agent-works), was started by the user. Phases 1 to 3 are complete, each recorded right, the plan and the implementation in their own sessions. Phase 4 is `IN_PROGRESS` in session `01a28516` with many files changed and nothing committed yet. The user: "looking good".
- **Seen working for real:** session names and handing them on (`A:agent-works/AGW-5`; this Mac follows two projects, so the project is in the name), `/plan`, Plannotator opening the proposed plan in the browser, subagents started with `fork_turns: "none"` (all five in Phase 4), and Codex's task list (`update_plan`) filled with 14 tasks before the code, also as boxes in the plan file (`rules/codex.md` now asks for that always). What that list lacks is in "Still pending".
- **Status line** (`scripts/codex-statusline.ts`): first line `@name | model | context | branch`, second line the unit, phase and AUTO, with the 5h and 7d limits at the far right. The name is read from Codex's own `session_index.jsonl`, so a `/rename` shows too.
- **Session names:** `keel-hook` names a session once, at its first message (`codex-setup.mjs name`). The newest session of a ticket holds the name, an earlier one gets ` · <last 4 of its id>`. `codex queue --thread "<name>" --message "…"` reaches it; `rules/codex.md` tells agents how, and `codex/keel.rules` asks the user first.
- **`--`:** `keel session start [Keel's options] ["<first message>"] -- <agent args>`, with `--dir` too, and `keel start … -- <agent args>`. Anything else before `--` stops with a hint, for both agents.
- **`keel setup codex`** says when Codex can't read its `config.toml`, and why, instead of offering to install plugins.
- **`codex-try.sh`** in the repo's root, temporary and ignored through `.git/info/exclude`: `source ~/git/keel/codex-try.sh` (or `… env` for the variables only).
- **`docs/codex-support.md`** has "Still pending"; the backlog points to it.

## Key Decisions Made
- **No branch for the old argument forms** (user): `keel session start -c` is now `keel session start -- -c`.
- **No `--` in `keel session restart` and `keel master`:** agents run those unasked, and it would let one start its next session with its permissions off. So a permission mode given at a start is lost at a restart; it has to become a setting ("Still pending", 1).
- **The user's own `/rename` stays,** also after a resume.
- **Order after the release** (my proposal, the user asked for the list to be written down): permissions, messages between both apps, Codex sessions on the board, auto-mode.

## Deviations from Plan
- The status line and session names were planned for the next version; the user asked for them now.

## Uncommitted Changes
101 paths, this session's and the earlier ones' Codex work: `plugins/keel`, `plugins/keel-linear`, `plugins/keel-board`, `.agents/`, `docs/`, `CLAUDE.md`, `.claude-plugin/marketplace.json` and the handoffs. Not committed on purpose: the tries come first. Untracked files to add at the commit are in `git status`; `codex-try.sh` is not among them and must not be committed.

## Known Issues
- **Tests:** with the real Codex 18 of 18 after the last change. Keel's full `npm test` passed (378) before the last change to `codex-setup.mjs` (`configError`); run it again. keel-board: daemon 867 (1 skipped), board 185. The mod: 100.
- **Not yet seen or not confirmed by the user:** "Step N of 6" in Phase 1; the skip offer; ticked boxes in Phase 4 (none of 63 yet, right so far: nothing is committed); one question for lint and type check; P0 results before the PR; the window staying open after `/quit`; a message from one Codex session to another.
- **None of the shortened skills has run in Claude Code.**
- **Phase 3 of AGW-5:** Codex stopped once without a question, and the user had to ask whether something was blocking it.
- **Plannotator Inbox isn't in Codex's MCP list.** The user said they will add it: `codex mcp add plannotator-inbox -- ~/.local/bin/plannotator inbox mcp`.
- The user's `~/.codex/config.toml` has `model_context_window = 1000000`; Codex lists at most 872,000 for `gpt-6.3-astra`. They know.
- AGW-4 is discarded, but its worktree and branch are still there: the user's to remove.
- Dev mode of keel-board is on since 23:06 (`keel-board-dev off` goes back).

## Resume Point
1. **Ask the user how AGW-5's Phase 4 went,** then review the try as AGW-4's was: `~/.codex/sessions/2026/12/17/`, sessions `01a284e0` (Phases 1-2), `01a284f2` (Phase 3), `01a2850e` (started between them; find out why), `01a28516` (Phase 4). Go through "Not yet seen" above. The unit: `~/git/agent-works-worktree/agw-5/workflow/jaswanth-sai-sattenapalli/units/agw-5/`. AGW-4's review, for the form, was in the scratchpad and may be gone.
2. Fix what it shows, including the Phase 3 stall (`create_plan` or `rules/codex.md`: go on unless there is a question for the user).
3. `npm test` in `plugins/keel/scripts`.
4. **One small ticket in Claude Code** through all four phases, for the shortened skills. The terminal needs the variables (`source ~/git/keel/codex-try.sh env`).
5. **A KarmaSuite ticket in Codex** that doesn't touch the database: its Neon guard doesn't run there.
6. **The release, after the user's yes:** step 4 of the Resume Point in `2026-12-17_18-22-00_codex-v1-built-next-real-tries.md` (dev mode off, commit, push, `keel setup update` on both Macs, `keel setup codex` without `--source`). Then delete `codex-try.sh`.
7. Keep the checklist in the Inbox thread "Keel in Codex" (`msg_01MA1AF16KGGGQTGM6NKBH46BY`) current.
