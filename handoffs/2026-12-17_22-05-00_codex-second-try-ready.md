---
date: 2026-12-17T22:05:00+05:30
git_commit: edec13e (nothing of this session is committed)
branch: main
task: The three main skills are short and checked, the first Codex try is reviewed and its findings fixed, Codex has Keel's status line; next, the user's second small try
---

# Handoff: ready for the second Codex try

> See CLAUDE.md ("Codex") and `docs/codex-v1-plan.md` ("As built"). Previous handoff: `2026-12-17_20-55-41_codex-try-phase-4-next-shorten-two-skills.md`.

## What Happened
- **`implement-plan` (33,291 → 7,886 bytes) and `create_plan` (22,271 → 7,967)** shortened by two Fable agents, each with `references/`; two fresh Fable agents compared old and new. No rule was lost; their findings are fixed. KarmaSuite-only text of the plan is in `create_plan/references/karmasuite.md`.
- **AGW-4, the first try, is reviewed and discarded** (the user's word). Its worktree and branch are still there: theirs to remove. Codex did the project-manager steps well; it never offered the skip and once claimed plan mode was on.
- **Fixed from the review and the user's own notes:** Phase 1 shows "Step N of 6"; the question that ends a phase names the skip; P0 results are told to the user; ticking the plan is required; a skipped plan gets a short plan file in every mode; research isn't repeated in Phase 3; subagents start with `fork_turns: "none"`; Codex's `update_plan` is on in Keel worktrees; one question for all checks; `keel spec-metadata` exits 0.
- **Status line in Codex:** `scripts/codex-statusline.ts`, passed by `keel-codex` with two `-c`.
- **`/plan` reminder:** `keel-hook`, when the plan's skill is opened with plan mode and auto-mode off.
- **`keel setup codex`** copies the skills again when they changed in the clone Codex reads from.
- **keel-board:** worktrees are scanned every 15 s; a Codex card's details say its sessions aren't shown yet.

- **`--` for the agent's own arguments** (the user's idea): `keel session start [Keel's options] ["<first message>"] -- <args>`, with `--dir` too, and `keel start … -- <args>`. Before `--` only Keel's options and one message; anything else stops with a hint, for both agents (the user: no branch for the old forms). Not in `keel session restart` and `keel master`: agents run those unasked.

- **Codex sessions are named** like Claude's (`A:AGW-4`), first on the status line; `codex queue --thread <name>` reaches them (`keel-hook`, `codex-setup.mjs name`). The status line's first line has pipes; the usage limits are at the right of the second.

## Key Decisions Made
- **Status line by `-c`, not in the user's config:** Codex ignores one chosen in a project's config, and a user-wide one would be in every Codex session. A `-c` keeps a session off the shared server, so this changes when the phone comes.
- **Plan mode is read from the session log** (`collaboration_mode_kind`): Codex 0.178 never sends `plan` in a hook's `permission_mode`.
- **`create_plan`'s frontmatter lost `plan-mode: true`** (nothing in the repo reads it; if Claude Code did, it would block recording the phase's start) and "KarmaSuite" in its description.

## Uncommitted Changes
All of it, with the earlier sessions' work. New and untracked since the last handoff: `plugins/keel/scripts/codex-statusline.ts`, `plugins/keel/skills/implement-plan/references/`, `plugins/keel/skills/create_plan/references/`, this handoff.

## Not Tried in a Real Session
- The status line in a window; `/plan` asked for by the agent; the skip offer; the step numbers; `fork_turns: "none"` (does such a subagent find its skill and get Keel's rules?); the window staying open after `/quit`.
- **None of the shortened skills has run in Claude Code.** Run one small Claude Code ticket through all four phases before the release.

## Tests
keel 377, with the real Codex 16, the mod 100, keel-board daemon 867 (1 skipped), board 185: all passing.

## Resume Point
1. The user's second try in Codex (commands in the Inbox thread "Keel in Codex", `msg_01MA1AF16KGGGQTGM6NKBH46BY`). Once they ran `keel setup codex`, check with `wc -c ~/.codex/plugins/cache/keel/keel/2.21.0/skills/{project-manager,create_plan,implement-plan}/SKILL.md` that Codex has the short ones.
2. Fix what it shows. Left from the list: open the plan in Plannotator in Codex when it is installed; refuse changes outside the unit's folder until the plan is approved, if hooks can do it reliably.
3. A small ticket in Claude Code with the new skills, then a KarmaSuite ticket in Codex.
4. The release, after the user's yes: steps 4 and 5 of `2026-12-17_18-22-00_codex-v1-built-next-real-tries.md`.
