---
date: 2026-12-22T11:30:47+05:30
git_commit: 177694cb65ac98a98c4899d9b847d05f711d4ddb
branch: main
task: App-neutral setup, step 5b released; next the upgrade test (step 6)
---

# Handoff: Step 5b released, next the upgrade test

> See docs/app-neutral-setup-plan.md for the plan ("Step 5b" is the design as built) and CLAUDE.md for dev guidance.

## What Happened
- Step 5b released and pushed: keel 2.32.0, keel-board 0.42.0 (`177694c`). A Mac without Claude Code gets Keel's own copies of a project's plugins from another marketplace (`keel-copies.mjs --only others`), made by `keel setup update` and `keel setup sync`.
- One Fable review of the design, one Opus review of the code (no blocker, 5 should-fix, all fixed; the fixes were tested, not reviewed again).
- Real try: `karmasuite/ks` cloned over HTTPS into a throwaway Keel folder in 29 s, `ks-suite` copied; `ks-karmasuite` held there, rightly (no keel-board copy in that folder). No real Codex-only Mac has run it.
- Reported in the Inbox thread "App-neutral setup" (msg_01MABZRZM9H6A284PC6VDRTXT1), checklist 6 of 7.

## Key Decisions Made
- Copies from other marketplaces only where Claude Code is absent. The first design (every Mac) let a stale copy win over Claude Code's install and could loop the updater.
- One time budget per run for the network (4 min in `ensure`, 8 in `update` and `check`): the KarmaSuite repository is 63 MB even at one commit, and 60 s per try was too little.
- A list still applies when a repository can't be read (note and doctor warning); a listed plugin with no folder stops `create-worktree`.

## Deviations from Plan
None beyond the design change above, which the plan records.

## Uncommitted Changes
This handoff only (it goes with the next commit).

## Known Issues
- In `keel` mode, a Claude Code install that is behind Keel's own copy shows only under `apps.claudeCode` in the update JSON, which keel-board never reads.
- A repository that can't be read makes the whole update state `failed`, even if another plugin moved (Keel's own repairs still run).
- A plugin whose `npm ci` fails is tried again at every sync (no back-off).
- Keel's own clone (`fetchClone`) doesn't follow a changed default branch of the keel repository; the other marketplaces' clones do.
- The shim's not-found text still names `/keel:setup` (needs a shim revision raise).
- The Linear and Slack token checks assume a project; keel-board Settings' label for an unset agent; a Mac with only the desktop app sees no Claude in terminal setup.
- `loginExec (real)` in keel-board can fail when all suites run at once; it passes alone.
- KarmaSuite's Codex form (format and lint hooks, skills, Neon guard) is work for the KS repo.

## Resume Point
1. Check that this Mac's keel-board took 2.32.0 / 0.42.0 by itself: `keel setup version`.
2. Step 6 in docs/app-neutral-setup-plan.md: read which of its tests exist already (`lib/first-install.spec.ts` covers a first install, a hook, an update and 5b), then build the upgrade test from today's layout.
