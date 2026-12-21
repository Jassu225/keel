---
date: 2026-12-21T13:33:09+05:30
git_commit: e6a43e1
branch: main
task: Codex sandbox and session fixes shipped; next, rewrite setup so every app (Claude Code, Codex, later ones) is set up from shared Keel settings through one CLI
---

# Handoff: Codex works on a KarmaSuite ticket; next, app-neutral setup

> See CLAUDE.md (the Codex paragraph and "Setup"), docs/codex-v1-plan.md, docs/codex-sandbox-fixes-plan.md, docs/codex-worktree-git-plan.md and docs/codex-auto-mode-plan.md for the Codex design.

## What Happened
Five releases, all pushed to main (each push "bypassed" the PR rule, as the user allows):
- `a840c29` keel 2.24.0: Keel commands work inside Codex's deny sandbox (launchers run `node --import tsx`, the in-session restart goes through the keel-board daemon, `keel setup codex` offers hosts and folders for the person's permission profile).
- `b8312a0` keel 2.24.1: the daemon's restart found no `lsof` (`/usr/sbin` was missing from its PATH).
- `807fbfc` keel 2.25.0, keel-board 0.37.1: `git add` and `git commit` in a ticket worktree inside the sandbox (main checkout's objects, refs and logs in the global profile; the worktree's own git dir in its `.codex/config.toml`); a nested-repo gitlink guard (`lib/gitlink-guard.sh`); keel-board looks up keel's folder on every command (its cached copy kept running an old restart script).
- `48f2b7c` keel 2.25.1: measured with the real Codex, only `deny` and `none` entries keep an allowed command in the sandbox (`write` and `read` don't, global or project layer). `profileDenies()` fails closed; auto-mode messages and the doctor say push and gh ask only when they do. Only plain `git -C <dir> add|commit -m "…"` leaves the sandbox under a rule; a heredoc, `$(…)`, `cd … &&` or `VAR=x` prefix stays in. `rules/codex.md` now tells Codex to use the plain forms and `-F <file>` / `--body-file <file>`.
- `e6a43e1` keel 2.25.2, keel-board 0.37.2: sessions start without Keel's tokens or a dead Codex proxy. keel-board's daemon and board had loaded SLACK_TOKEN, LINEAR_API_KEY and its store keys into process.env and passed them to every child, so sessions it opened (and plugin jobs) held them; a Codex session's per-session proxy variables (HTTPS_PROXY=127.0.0.1:P …, GIT_SSH_COMMAND with `CODEX_PROXY_GIT_SSH_COMMAND=1`) passed through `keel session restart` into the new window, where that proxy is gone. Now keel-board's loaders record what they set and `childEnv()` drops it at every spawn site (the Linear ribbon's `linear` keeps LINEAR_API_KEY); `lib/session-env.sh` clears Keel's secrets and Codex's proxy (found by its marker and ports; a person's own proxy and NO_PROXY stay) at the top of `keel-claude`/`keel-codex` and in the Ghostty window.

karmasuite-master on Mac B reported on the one Codex ticket there, KAR-13747 (auto on): phases 0–3 done, phase 4 in progress, PR #7073 created, Greptile asked, CI checked. It ran on keel 2.23.2–2.25.1, so most of its asks came from problems fixed since. The user judged that Codex works to start with.

## Key Decisions Made
- The user commented out the deny entries of their Codex profile on Mac A, so `git` and `gh` (allowed in their `~/.codex/rules/default.rules`) run outside the sandbox as Claude Code's `excludedCommands` do. Accepted cost: sandboxed commands can read `.env` and `~/.ssh`. Mac B still has its deny entries (its doctor says push and gh ask).
- The Keel daemon route for push and PR (keel-board runs git/gh outside the sandbox for the session) was rejected: "putting everything behind Keel is not great".
- Keel keeps every `.git` folder entry even when git leaves the sandbox: a commit in one of the shapes that stays in still needs them.
- Reviews: Opus for these changes; Fable only for big architectural ones (memory `feedback-reviewer-model.md`).
- **Direction for next session** (memory `project-codex-independent.md`): in production, Claude Code and Codex each work on their own, and together. Only try mode (the user's alone, always both apps) may hardcode that. Setup becomes app-neutral: shared Keel settings per project, wherever Keel is installed; one CLI reads them and sets up each app (Claude Code, Codex, any later one); every app's update path goes through it.

## Deviations from Plan
None beyond the decisions above.

## Uncommitted Changes
None in the repo (this handoff is uncommitted; it rides the next commit).

## Known Issues
- keel-messaging's `ask-master` can't save its 20-minute timer inside Codex's sandbox (`EPERM mkdir ~/.keel/plugins/keel-messaging/data/auto-asks`): `keel setup codex` doesn't offer that folder. An auto run's question then never falls back to the Inbox.
- `packed-refs.lock: Operation not permitted` (×5 on Mac B): git wants the main checkout's `.git/packed-refs`, which the profile doesn't make writable. Commits still landed.
- Mac B: `firestore.googleapis.com` was refused by the Codex proxy (×7) in the old runs; declared by keel-board and keel-messaging, so probably fixed by accepting `keel setup codex`'s sandbox offer there. Not confirmed.
- KAR-13747: no session is live (the 06:10Z resume was interrupted); `main` is merged locally into its branch but not pushed (handoff `2026-12-21_11-39-49_main-sync.md` in that ticket). The user resumes it or pushes.
- KarmaSuite's own build in Codex's sandbox (not Keel's): Prisma can't read `packages/prisma/.env`, `rm ./dist` fails in db-anonymizer, PostHog codegen needs credentials, Docker ports and telemetry hosts ask. ks-karmasuite has no Codex form at all (no skills, no format/lint hooks, no Neon guard in Codex).
- Not proven: Codex's managed config layers; `git commit -F <file>` (the same plain shape as `-m`); whether the `linear` CLI reads its Keychain token inside a deny-profile Codex sandbox (the earlier check may have passed on the leaked env token). Re-run a Linear read in such a session after rolling out 2.25.2.
- On the legacy clone launch, tokens in `plugins/keel/scripts/.env` still reach the board server.
- Rollout of 2.25.2 on each Mac: `keel setup update`, then restart every session that has the tokens (`printenv SLACK_TOKEN >/dev/null && echo has-token || echo clean`), the master included.

## Resume Point
Plan the app-neutral setup (big architectural change: Fable reviews the plan). Start by mapping where Keel depends on Claude Code today, then design the shared settings and the one setup CLI:
1. Claude-only dependencies found this session: installing Keel (`claude plugin marketplace add` / `install`, `/keel:setup`, `init-dev`); `keel setup update` refuses without `claude` (`plugins/keel/scripts/keel-setup:1437`, `:1598`); `codex-setup.mjs` picks Codex's plugins from Claude Code's `installed_plugins.json` (`claudeInstalls`, `wanted`, `staleInCodex`, ~:256-296) and a worktree switches on what is on for Claude Code (`worktree()`, settings.local.json `enabledPlugins`); `keel root` resolves plugins from Claude Code's `known_marketplaces.json` / `installed_plugins.json`; keel-board bootstraps from a Claude Code SessionStart (`scripts/bootstrap.sh`); the master is Claude Code only (auto-mode needs it).
2. What already is shared: `~/.keel/config/projects.json` (`keelProfile`, per-Mac `overrides`, `settings.agent`), the keel-board store (profiles synced between Macs, `projectSettings`), `keel-plugin.json` per plugin (`sandbox.hosts`, jobs, `events.worktree-setup`), `lib/agents.mjs` (which app runs a ticket).
3. Design questions for the user: where the shared per-project settings live (projects.json / store / both), which plugins a project uses independent of any app, how each app adapter (Claude Code, Codex) installs, switches on and updates the plugins from it, how keel-board starts without a Claude session, and what try mode keeps hardcoded.
Write the plan to `docs/` (e.g. `docs/app-neutral-setup-plan.md`) before any code.
