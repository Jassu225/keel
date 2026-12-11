---
date: 2026-12-11T15:00:08+05:30
git_commit: 2585ef4
branch: main
task: Split Linear/Slack/Grain out of keel; make updates reach every copy; skill fixes (approve-plan, delegate, test-video)
---

# Handoff: plugin split, updates that reach every copy, and skill fixes

> See docs/product-overview.md for product context, docs/tech-stack.md for dependencies, and CLAUDE.md for dev guidance.

## What Happened

All pushed to `origin/main`; both Macs updated and checked (B through its master over Remote Control).

- **keel-board 0.21.3:** the AUTO switch is a small "Auto" chip matching the other chips.
- **Stash (keel 2.7.4–2.7.5):** gh-cli, migrate-from-ks, mem-info, quit-chrome moved to `plugins/keel/stash/`.
- **Split (keel 2.8.0–2.10.1):** new plugins `keel-linear`, `keel-slack`, `keel-grain` (0.1.0), each with its CLI, loading keel's env and source guard at run time via `keel-root keel`. keel reaches them only through `scripts/lib/linear.ts` / `slack.ts`. The doctor errors when a profile names a source whose plugin is missing. KS repo (d97cb4c, pushed by the KS session): ks-suite 1.4.0 depends on them, ks-karmasuite 0.10.1.
- **keel 2.10.3:** keel-setup no longer touches a project's own plugins (ks-suite, ks-karmasuite); those are updated by hand.
- **keel 2.11.0:** `keel-setup update` removes Keel plugin records whose folder is gone (parent must exist, never `/Volumes`); auto-reload also watches keel-browser/linear/slack/grain where the session's folder or its checkout switches them on.
- **keel-board 0.21.5:** a copy older than the one that built the daemon/board hands the run to the newer copy (`scripts/newer-build.sh`); `keel-board-dev on|off` sets `KEEL_BOARD_ALLOW_OLDER=1`.
- **keel-master 0.5.4:** approve-plan step "1b. More context, when a check needs it" (knowledge base, the full ticket via the profile's tracker, linked discussions, other `context` sources).
- **keel 2.11.1:** `create-worktree` and the WorktreeCreate hook no longer copy the checkout's `.claude/settings.local.json`; a new worktree's own file holds only `env.CLAUDE_CODE_TASK_LIST_ID`. `sync_worktree_plugins` removed.
- **keel-browser 0.6.1:** test videos draw their own address bar (URL at the top while recording, follows route changes, steps aside near the top, `URL: …` transcript lines); five lessons from the KAR-13674 review added to `test-video`.
- **keel-master 0.5.5:** delegate: work that has a ticket always goes `start-ticket`, whatever its status or kind (a Done ticket's follow-up went to `keel-start` as unit KS-3).

## Key Decisions Made

- **Per-project (local) installs stay.** Tested in a throwaway config: user scope + a switch in local settings still makes Claude write a record per folder at session start, and those go stale; only a switch in the shared `.claude/settings.json` avoids it, which would switch Keel on for teammates. `defaultEnabled: false` dropped with that plan.
- **One copy on disk, one record per folder:** every record points at the same cache folder per version; `keel-setup update` keeps them all on one version.
- **Worktrees read the checkout's `settings.local.json`** (docs + tests: plugin switches and a session start), and their own file too. **`CLAUDE.local.md` is not shared** (docs), so KarmaSuite's profile copy of it stays.
- **Keel knows no KarmaSuite:** nothing for ks-suite in keel code.
- **Skill text concise:** the user trims rules to the essentials and drops "never…" guard sentences.

## Deviations from Plan

- "Sync switches into every project's worktrees" dropped: worktrees already read the checkout's switches.
- The first update into 2.11.0 needed two runs to drop dead records (the old copy had no removal step); one-time.

## Uncommitted Changes

None (this handoff stays uncommitted until the next commit).

## Known Issues

- Existing worktrees still hold full copies of the checkout's settings file (can carry stale entries). A cleanup command (cut each to its task list id) was offered, not given.
- The test-video address bar covers the top 30 px of the page; options offered: show briefly then a corner pill, or thinner.
- Mac B's KarmaSuite checkout is missing tracked `.claude/settings.json` and ~65 other tracked `.claude/` files (`git ls-files --deleted`): KarmaSuite repo, the user's to check.
- KS-3 (unit on Mac B) left untied from KAR-13265, by the user's choice.
- Not verified: whether a `start-ticket` run by the daemon offers the cloud restore.

## Resume Point

Nothing in progress. If the user picks a thread up:
- Worktree settings cleanup: give a per-worktree `jq` that keeps only `env.CLAUDE_CODE_TASK_LIST_ID` (preview first; user runs it).
- Address bar look: change `.bar` / `BAR_H` in `plugins/keel-browser/skills/test-video/scripts/title-card.js`; re-test with a small page served on localhost and the cached agent-browser CLI, run by the user outside the sandbox (agent-browser can't start inside it).
