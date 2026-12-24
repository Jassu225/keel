---
date: 2026-12-24T23:11:38+05:30
git_commit: 4c02a37 (this handoff rides the commit after it, keel 2.53.3)
branch: main
task: External plugins shipped, the 50% nudge off in Claude Code; next is merging keel-board into keel
---

# Handoff: keel 2.53.3; next is the merge of keel-board into keel

> See docs/backlog.md for what is open, plugins/keel/RELEASES.md for what shipped, docs/keel-plugins.md for the plugin contract, and CLAUDE.md for dev guidance.

## What Happened

Releases since the last handoff (`619fee4`), all on `main`; RELEASES.md has each one:

- keel 2.49.0 to 2.50.0: Codex's network proxy is out of Keel; a session starts without a window when the screen is locked; cloud sessions in Codex.
- keel 2.51.0 to 2.53.2, keel-board 0.52.0 to 0.53.1: the Plugins table (Settings, every Mac and app), plugins that aren't Keel's, Plannotator's set-up with its Inbox under one yes per Mac, daily updates, `keel setup external` always says how it ended, keel-board's own version under Codex.
- keel 2.53.3 (this commit): the 50% context nudge is switched off in Claude Code. The code stays; `KEEL_CLAUDE_NUDGE=1` brings it back. Codex keeps the nudge, and a master still restarts itself at 70% in both apps.

## Key Decisions Made

- **Merge keel-board into keel** (user): the daemon and the board come with Keel, not as a separate thing. This is the next work.
- **No separate background job for updates** (user). I proposed a launchd job of Keel's own beside the daemon; turned down as more than is needed. Once the daemon is Keel's, it is Keel that updates, which settles the backlog's "Updating belongs to keel, not keel-board".
- **What is left of external plugins stays in the backlog** (user): the "recommended" level, plugins whose files are in another repository, Codex's hook approval after a release, master-only plugins in Codex.
- **Disable, don't delete** (user, on the nudge): the first attempt removed the code and was undone.

## Deviations from Plan

None.

## Uncommitted Changes

None in this repository. In `~/git/ks`, mine and held on purpose: `plugins/ks-master/skills/pr-review/SKILL.md`, `plugins/ks-master/README.md`, `docs/claude-code-vs-codex.md` (the PR review from a Codex master). Push them only after a real Codex PR review has worked. `docs/neon-mcp-tools.*` and `plugins/ks-flow/` there are untracked and not mine.

## Known Issues

- **Codex cloud and PR review** wait for an admin to approve GitHub access. Then the user runs `~/git/keel/plugins/keel/scripts/codex-test/cloud-check.sh ~/karmasuite/karmasuite`.
- **On the other Mac** the user may still have to run `keel setup external install plannotator`; not confirmed.
- Not tried for real: Plannotator's installer on a Mac without it; Add and Remove of an external plugin on the live board.
- Fable reviewed the external plugins twice, but not the fixes of its second review, nor the Inbox part.
- `claude plugin test plugins/keel` shows one "fail": `scripts/codex-test/codex-only.test.ts` can't be loaded by that tester. Not a regression.
- In a hooks module `$.env.get` takes only a literal name; a constant stops the whole module from loading. `claude plugin validate plugins/keel` says so.
- Each push to `main` prints "Bypassed rule violations … Changes must be made through a pull request". The user was told and hasn't asked for PRs.

## Resume Point

1. Read the backlog entry "Merge the keel-board plugin into keel" (`docs/backlog.md`), then **discuss the design with the user before building**.
2. Points to settle first:
   - **What the merge covers.** One plugin folder and one version, or only one plugin to install, with the board's code kept in its own folder inside keel. keel-board is 439 tracked files with two npm projects (`src`, `web`), its own `bin`, hooks, launchd job and `pocketbase`.
   - **A Mac or project without a board.** Whether the daemon runs everywhere Keel is, what it does without a store, and whether a project can still leave the board out (today: `keel-board@keel` in its shared list).
   - **The way over, without leaving a Mac with no updater.** Today keel-board's daemon runs the check and `keel-board update`. An installed Mac must get the merged keel through that old daemon, start the new one, and stop the old one, with the other Mac possibly still on the old version and sharing the store.
   - **What keeps its name:** the `keel-board` command, `com.keel.board` (the launchd job), `~/.keel/plugins/keel-board/` (config, data, code), `keel root keel-board`, `KEEL_ROOT_KEEL_BOARD`.
   - **The version in the store.** `meta/settings.version` and `releases`, and each device's `daemonVersion`, hold keel-board's own version; older devices compare against it, and versions only go up (keel-board 0.53.1, keel 2.53.3). Store changes must be additive.
   - **Who depends on it:** `keel-master` and `keel-messaging` name `keel-board` in `dependencies`; a listed plugin that no longer exists must not stop `keel setup sync` or `create-worktree`.
   - **Codex:** keel-board has no Codex plugin form; Keel's hooks run its part (`scripts/keel-hook`). Its Claude Code hooks (PreToolUse, PermissionRequest, Elicitation, SessionStart, Stop, SessionEnd) would join keel's. Don't change an entry of `codex/hooks.json` without need: every user would have to approve it again.
3. Places to start reading:
   - Updating: `plugins/keel-board/src/daemon.ts` (`versionTick`, `releaseTick`, `launchUpdate`, `maybeAnnounceRelease`), `src/update.ts`, `src/lib/update.ts`, `src/lib/versioning.ts`; `update_cmd` in `plugins/keel/scripts/keel-setup`.
   - Installing: `plugins/keel-board/scripts/bootstrap.sh` (build, launchd), `plugins/keel/scripts/keel-copies.mjs`, `plugin-sync.ts`, `lib/plugin-status.ts` (`VIA_KEEL` goes away with the merge).
   - `docs/app-neutral-setup-plan.md` and `docs/keel-home-plan.md`, for how earlier moves were made safe.
4. Release only when the user says "push".
