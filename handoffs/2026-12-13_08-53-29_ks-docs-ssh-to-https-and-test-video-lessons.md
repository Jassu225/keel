---
date: 2026-12-13T08:53:29+05:30
git_commit: cc766da
branch: main
task: Ticket sessions couldn't pull/push ks-docs (SSH hidden by the sandbox); test-video lessons from KAR-13674
---

# Handoff: ks-docs over HTTPS, test-video lessons

> See docs/product-overview.md for product context, docs/tech-stack.md for dependencies, and CLAUDE.md for dev guidance.

## What Happened

Two reports from B:KAR-13674 (Mac B).

- **ks-docs git from ticket sessions:** `git -C ~/git/ks-docs fetch|pull|push` failed with "Permission denied (publickey)". Cause: the Claude Code sandbox (2.1.345) hides `~/.ssh` and the ssh-agent. On Mac A it hides them even from the sandbox-excluded bare `git`. On Mac B bare `git` in the session's own repo still reaches SSH, but `git -C <other repo>` doesn't match the exclusion and stays sandboxed. The user suspected keel 2.11.1 (worktrees no longer copy the checkout's `settings.local.json`); ruled out by tests: this keel session (not a worktree) failed too, and ks-docs writes worked on B.
- **Fix: HTTPS remotes** (git signs in through `gh auth git-credential`, set globally on both Macs). Tested from sandboxed sessions: fetch and dry-run push work.
  - Mac A: ks-docs, keel, karmasuite now HTTPS.
  - Mac B: ks-docs HTTPS (its master did it, after the user's yes there); keel and karmasuite still SSH.
- **keel-browser 0.6.2:** test-video got the two lessons not already in it: reset `.ag-center-cols-viewport` `scrollLeft` to 0 after `show()` before a whole-row note; tooltip wait 1.5–2 s.
- **keel 2.11.2 → 2.11.3:** added an SSH-failure note to the Phase 1 / Phase 10 ks-docs pull steps, then removed it at the user's request (remotes are fixed; extra context unwanted). Net: those files are unchanged.

## Key Decisions Made

- HTTPS remotes, not `sandbox.credentials.preset: "none"` or `allowRead ~/.ssh` (those let every command read private keys).
- No SSH guidance in the command docs: fixing the remotes is enough.

## Deviations from Plan

None.

## Uncommitted Changes

None (this handoff stays uncommitted until the next commit).

## Known Issues

- Mac B's keel and karmasuite remotes are still SSH. They work there today; if Mac B's sessions start hiding SSH from bare `git` too, the user runs `! git -C <repo> remote set-url origin https://github.com/<owner>/<repo>.git`.
- The sandbox keeps `.git/config` read-only: an agent can't run `git remote set-url`; `git push <https URL> main` works without it.
- Why Mac A and Mac B differ (same version) is unknown.
- From the earlier handoff, still open: the worktree settings cleanup, the test-video address-bar look, Mac B's missing tracked `.claude/` files in KarmaSuite, whether a daemon-run `start-ticket` offers the cloud restore.

## Resume Point

Nothing in progress. The Inbox thread "ks-docs git from ticket sessions" can be archived. Pick from Known Issues if the user asks.
