---
date: 2026-12-21T19:21:13+05:30
git_commit: c9b9684
branch: main
task: App-neutral setup (Keel on Codex alone, Claude Code alone, or both): plan approved, step 1 (shared plugin list + readers) released; next, the daemon enforces the list in every project and worktree
---

# Handoff: app-neutral setup, step 1 done; next the daemon enforces the shared plugin list

> The plan is `docs/app-neutral-setup-plan.md` (read it first: Design, "Decided", Steps). CLAUDE.md has the new "The shared plugin list" bullet; `docs/project-layers-contract.md` section 1/3 the fields.

## What Happened
- Mapped every Claude-Code-only dependency (setup/update/resolver/"plugin on"/keel-board bootstrap/master), wrote the plan, Fable reviewed it against the code (3 blockers fixed in the plan), the user decided everything in the Inbox thread "App-neutral setup".
- Released keel-messaging 0.2.0 / keel 2.26.0 (`64901bf`): `ask-master` removed (master messaged like any session, memory `feedback-master-messaging-like-any-session`); `send … --wait-reply <time>` (lib/waits.mjs, deliver keeps the clock, converts old auto-asks); `keel-plugin.json` `sandbox.write` (codex-setup offers plugin folders to a Codex profile; keel-messaging declares `data/waits`). karmasuite-master relayed the change to KAR-13747 (Codex auto, Mac B; queued on the board until its next session).
- Released keel 2.27.0 / keel-board 0.38.0 (`c9b9684`), plan step 1: `settings.keelPlugins` (+ `settings.keelMarketplaces`) in projects.json, synced by the existing settings sync; `keel project plugins list|add|remove|seed` (lib/plugin-list-edit.ts); every "plugin on" reader (`ksp_plugin_on/ksp_plugins_on`, `pluginsOn`, new `lib/plugin-list.mjs` used by codex-setup and auto-ready, keel-board `enabledPluginKeys` daemon+web) follows **`keelPluginsApplied`** (the entry's own, never synced) and falls back to Claude Code's switches while it's absent. Nothing writes `keelPluginsApplied` yet, so behaviour is unchanged everywhere. keel-board `claudePluginKeys` = what a Claude session loads (session-plugins.ts).
- Backlog: state.yaml phase-append bug (from karmasuite-master), outside plugins a project needs/wants (two layers, board UI).

## Key Decisions Made (user, 2026-12-21)
- Install like Plannotator: Keel's core once per Mac in `~/.keel` outside any app; each app installs Keel's plugins **user-wide, switched off**, on only in registered projects (Claude: `claude plugin enable --scope local` per project beats user `false`, verified in Claude Code docs).
- One shared list per project, everybody (every Mac, every app) follows it; no per-Mac off. Scope: Keel-marketplace plugins + other-marketplace plugins depending on keel; marketplaces added automatically; everything else stays per Mac.
- **The daemon must ensure the list is honoured in every project and every worktree where Keel is enabled**: at daemon start, on list change, on a timer, before a session starts.
- Keel follows the list on a Mac only as applied there (`keelPluginsApplied`) — the user found "list on before apps match" undesired.
- First install by terminal (`git clone … ~/.keel/marketplaces/keel` + `init`); `/keel:setup` goes to the stash.
- Master's app is a per-project choice (Settings → Master, Claude Code/Codex), stage 2.
- `ks-suite` retire-or-keep: ask in stage 2.

## Deviations from Plan
- Step 1 stored the list in `settings` (not a new `projects/<id>.plugins` field); per-Mac off dropped; enforcement moved up to step 2 (plan doc updated).

## Uncommitted Changes
This handoff only (rides the next commit, memory `feedback-handoff-only-no-commit`).

## Known Issues
- Real-Codex suite: 4 sandbox experiments fail inside this session's own sandbox (`sandbox_apply: Operation not permitted`, git hooks template copy); environmental, not verified outside it.
- keel-board `loginExec (real)` timing test flaked once (passes alone).
- Mac B: run `keel setup codex` and accept the sandbox question to get the waits folder writable.

## Resume Point
Step 2 of the plan: `keel setup sync` (one idempotent function under `update.lock`).
1. Read `docs/app-neutral-setup-plan.md` steps 1–2 and Design §1–2; `plugins/keel/scripts/lib/plugin-list-edit.ts`, `keel-project.ts` (`plugins` command), `codex-setup.mjs` (`wanted`, `staleInCodex`, `worktree()`, `updatePlugin`, `switchOff`), `keel-setup` (`update`, `ensure` paths), keel-board `src/lib/profile-sync.ts` (settings listener) and `daemon.ts` (where to trigger).
2. Design the sync: for each listed project (and each worktree: Codex `.codex/config.toml`; Claude reads the checkout's `.claude/settings.local.json`), for each app present: add missing marketplaces (`settings.keelMarketplaces`), install user-wide switched off, switch on/off per project, write `keelPluginsApplied` only after everything succeeded. Migration from today's local-scope Claude installs needs the user's yes (plan §1). Watch: Claude's `ks-suite` bundle re-enables its dependencies; Codex's "updated plugin is on everywhere" window.
3. Triggers: keel-board daemon (start, settings change, timer), `keel start`/`keel session start`/restart launchers, SessionStart hook check (fast: compare stamp).
4. Big change: a short design note in the plan, Fable review (memory `feedback-reviewer-model`), then build; tests with a fake HOME (no ~/.claude and no codex variants).
