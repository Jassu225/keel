---
date: 2026-12-17T20:55:41+05:30
git_commit: edec13e (nothing of this session is committed)
branch: main
task: First real Codex try reached Phase 4; project-manager shortened; next, shorten implement-plan and create_plan with two Fable agents and review the Codex session
---

# Handoff: Codex try in Phase 4, next are the two long skills and a review of the try

> See CLAUDE.md for dev guidance (its "Codex" section) and `docs/codex-v1-plan.md` for the approved plan and "As built". Previous handoff: `2026-12-17_18-22-00_codex-v1-built-next-real-tries.md`.

## What Happened
- **The first real Codex try is running:** unit AGW-4 in agent-works ("Update README.md so its setup steps and folder list match the repo"), through Phases 1 to 4. Phases 1-3 are complete; `state.yaml`, the resources and three handoffs were checked and are right, with the plan and the implementation each in their own session. Phase 4 has changed only `README.md`, lint and type check pass, and **Codex is waiting for the user's yes to commit and open the PR** (since 20:16).
- **Fixed from what the try showed** (all in the working tree):
  - **A Codex session replaces itself:** `keel session restart` ends the `codex --no-daemon` above it and opens the next one in a new window. Never Codex's shared server or the ChatGPT app: there it prints the line to type. One flow for both agents, Codex's part in `scripts/lib/codex.sh`. Worked twice for real.
  - **No colours after a restart:** Codex sets `NO_COLOR` and more for its commands; `lib/terminal.sh` strips them. Confirmed by the user.
  - **A window Keel opened stays open** at a shell when its session ends, in both apps; only a restart or Stop master closes it (`keel-window`, `session-procs.mjs end`). Not yet seen in a real window.
  - **Doctor:** no wrong warning while Codex reads Keel from this clone, and `keel setup codex` without `--source` stays on the clone then.
  - **Separate-session check:** `cd …/create_plan && cat SKILL.md` is refused too (`scripts/keel-hook`).
  - **`rules/codex.md`:** read long skills in full, plan mode, restarts.
- **`project-manager` shortened** by a Fable agent: `SKILL.md` 24,507 → 7,353 bytes, with `references/` (state, unit, revisit-and-iterate, auto-mode). A second Fable agent compared old and new (140 items); its real findings are fixed. A test in `lib/plugin-files.spec.ts` holds it under 8,000 bytes. No real session has used it yet.

## Key Decisions Made
- **8,000 bytes is the limit** for a skill named in a message: Codex drops the rest. A skill the agent opens itself is read whole.
- **Plan mode in Codex:** the agent can't switch it on (openai/codex#11180 asks for it), so it asks the user to type `/plan`. This is said in `rules/codex.md` only, because the skills are shared with Claude Code. The user skipped it for AGW-4; untried.
- **No skill hook exists in Codex** (openai/codex#17132), so Keel keeps watching commands for `SKILL.md`. Claude Code still uses the real Skill tool hook.
- **No local install scope in Codex** (openai/codex#18115): installed for the user, switched off, switched on per worktree stays.
- **Window stays open after a session ends, in both apps** (user's decision; in memory).
- The user set `model_reasoning_effort = "medium"` in `~/.codex/config.toml`. Plan mode's built-in default is medium already.

## Deviations from Plan
- The restart was planned for the next version; the user asked for it now. `docs/codex-v1-plan.md` says so.
- The skills are being shortened before the release; not in the plan.

## Uncommitted Changes
Everything of this session and the previous ones: 93 paths in `git status`, under `plugins/keel`, `plugins/keel-linear`, `plugins/keel-board`, `.agents/`, `docs/`, `CLAUDE.md`, `.claude-plugin/marketplace.json` and three handoffs. Nothing is committed on purpose: the tries come first, then the release. `plugins/keel/skills/project-manager/references/` is untracked: add it.

## Known Issues
- **Tests:** keel's full `npm test` passed (373) before the last edits to `keel-hook`, `codex-setup.mjs`, `rules/codex.md`, `project-manager` and `plugin-files.spec.ts`; run it again. After those edits these passed: `npm run test:codex` (14), the mod's tests (100), `plugin-files.spec.ts` (5).
- **The board running now** is the dev build without the logo colours and the drawer logo, unless the user has run `keel-board-dev on` again (an action item in the Inbox).
- **Codex still has the old, long `project-manager`:** its copy is cached at 2.21.0, and setup updates only when the version changes. Probably `codex plugin add keel@keel`, then `keel setup codex --source ~/git/keel` to switch it off again; untested.
- `rules/codex.md` still lists `project-manager` among the skills that arrive cut off. Take it out once Codex has the new copy, and the other two once they are short.
- **In the old skill texts, not fixed:** skipping the plan outside auto-mode leaves `implement-plan` without a plan file; auto-mode's "no questions to the user" conflicts with asking whether a change is released. Fix both while shortening `implement-plan`.
- AGW-4's Phase 3 handoff says the plan was reviewed "in plan mode". It wasn't: Codex claimed it.

## Resume Point
1. **Shorten `implement-plan` (33,291 bytes) and `create_plan` (22,271) with two Fable agents on high, one per skill,** as the user asked (`Agent` with `model: fable`, `effort: high`). Brief as for `project-manager`:
   - `SKILL.md` at most 8,000 bytes (`wc -c`), short sentences, each rule once; read online guidance on writing skills first.
   - List every rule before rewriting and check each one after. Examples and parts most sessions don't need go to `references/`, one level deep, each with when to read it, each under 8,000 bytes.
   - Keep Claude Code's terms, nothing about Codex in the skill. Keep the section names other files point to (`git grep`). Touch no scripts, hooks or `rules/codex.md`; commit nothing.
   - Use `skills/project-manager/` as the example.
   - Then a fresh Fable agent on high compares old and new for each, report only, without seeing the first one's report. The old text: `git show HEAD:plugins/keel/commands/implement-plan.md` and `…/create_plan.md`. Check its findings, fix the real ones, and extend the size test.
2. **Review the sample Codex session** (AGW-4): how well Codex followed the phase texts, what it skipped or claimed wrongly, which commands asked for permission. The sessions are in `~/.codex/sessions/2026/12/17/`: `01a28418` (Phases 1-2), `01a28436` (Phase 3, replaced), `01a2843e` (Phase 3), `01a28460` (Phase 4). The time log is `~/.keel/time/agent-works-zdpbax/AGW-4.jsonl`; the unit is `~/git/agent-works-worktree/agw-4/workflow/jaswanth-sai-sattenapalli/units/agw-4/`. Seen already: none of the plan's 13 checkboxes was ticked as of 19:55, and it claimed plan mode was on.
3. **Other fixes before the release:**
   - a new card within about 15 s (`keel-board/src/daemon.ts`: the worktree list is re-read only every 60 s)
   - "no sessions running" on a Codex card: say that Codex sessions aren't shown yet
   - open the plan in Plannotator in Codex when it is installed
   - refuse changes outside the unit's folder until the plan is approved, if Codex's hooks can do it reliably
   - `[tools.update_plan] enabled = true` in the worktree's `.codex/config.toml` (check that Codex takes it from there), and ticking the plan's checkboxes required
4. Then a KarmaSuite ticket in Codex, and the release after the user's yes: steps 4 and 5 of the previous handoff's Resume Point still hold.
5. Keep the checklist in the Inbox thread "Keel in Codex" (`msg_01MA1AF16KGGGQTGM6NKBH46BY`) current.

A terminal that should use this clone needs `export KEEL_ROOT_KEEL="$HOME/git/keel/plugins/keel"` and `export KEEL_ROOT_KEEL_LINEAR="$HOME/git/keel/plugins/keel-linear"` until the release.
