---
date: 2026-12-22T13:14:51+05:30
git_commit: 08cdb0026a80d5eeb434178365234687860c3d54
branch: main
task: App-neutral setup, stage 1 complete; next the stage 2 design note
---

# Handoff: Stage 1 done, next the stage 2 design

> See docs/app-neutral-setup-plan.md for the plan ("Design" §3 and the "Stage 2" line are what stage 2 has so far) and CLAUDE.md for dev guidance.

## What Happened
- Step 6 released and pushed: keel 2.32.1 (`08cdb00`; keel-board stays 0.42.0). With it stage 1 is complete.
- `plugins/keel/scripts/lib/upgrade.spec.ts`: a fake Mac set up by the real code of keel 2.28.1 / keel-board 0.39.0 (`9571a46`, from git history), upgraded by its own old updater; a session still on the old release; the next release in `keel` mode. It fails when the copy step is broken (tried once).
- `plugins/keel/scripts/codex-test/codex-only.test.ts` (part of `npm run test:codex`): the real Codex with a fake model and no `~/.claude`, from first install to a unit's session, then an update.
- `lib/spec-remote.ts` is the shared helper that makes the "remote" repository for these specs.
- Fixed: messages offered `--app claude` on a Mac without Claude Code (`codex-setup.mjs`, `lib/auto-ready.mjs`).
- Reported in the Inbox thread "App-neutral setup" (msg_01MABZRZM9H6A284PC6VDRTXT1) before the push, as not yet released; checklist 7 of 7.

## Key Decisions Made
- `ks-suite` is retired (user, 2026-12-22), only once stage 2's Claude Code adapter installs from the shared list and that has worked on both Macs. Recorded in the plan under "Decided"; no open decisions are left there.
- Taking Codex's network proxy out of Keel is a backlog entry (`docs/backlog.md`, "Codex"), not to be done before stage 2 (user). The user was given commands to turn it off in their own `~/.codex/config.toml`; whether they ran them is not known. If they also deleted the host list, `keel setup doctor` names the hosts as missing and `keel setup codex` offers to add them back.

## Deviations from Plan
Step 6 put the Codex-only run in its own file, `codex-only.test.ts`, not in `codex.test.mjs`.

## Uncommitted Changes
- `docs/app-neutral-setup-plan.md` (the `ks-suite` decision)
- This handoff (both go with the next commit)

## Known Issues
- `npm run test:codex` run from a Claude Code session: three older subtests of `codex.test.mjs` fail (an allow rule under a permission profile with the proxy; a knowledge base pulled in the sandbox; a worktree's `git add`/`commit`). The same three fail on unmodified `177694c`. Two were stopped by that session's own sandbox; the cause of the first is not confirmed. A run in a plain terminal would tell.
- The new tests stub launchd, `claude` and GitHub. No real Codex-only Mac has run Keel yet.
- Still open from step 5b's handoff (`2026-12-22_11-30-47_…`, "Known Issues"): all of its list; nothing there was touched.

## Resume Point
1. `keel setup version`: this Mac should have taken keel 2.32.1 by itself.
2. Write the stage 2 design note in docs/app-neutral-setup-plan.md, before any code. Its parts: app adapters (Design §3), installs for the whole user in Claude Code and removal of today's local records (Design §1), the master's app choice with its turns through keel-messaging ("Decided"), whether both apps read Keel's clone, dropping the Claude Code fallbacks, keel-master from Keel's copy, and retiring `ks-suite` last. Split it into steps that each release alone, as in stage 1.
3. Then one review of the design (Fable: a big architectural change), its fixes, and the steps on a new Inbox checklist before building.
