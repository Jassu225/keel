---
date: 2026-12-21T21:19:20+05:30
git_commit: 9571a46
branch: main
task: App-neutral setup: step 2 (keel setup sync) released and seeded on both projects; next, step 3 (Keel's own copy outside the apps)
---

# Handoff: app-neutral setup, step 2 released; next Keel's own copy (step 3)

> The plan is `docs/app-neutral-setup-plan.md` (Design §1, Steps, and the "Step 2: `keel setup sync`" section,
> which records what was built and both reviews). CLAUDE.md's "The shared plugin list" bullet describes sync.

## What Happened
- Step 2 designed (note in the plan), reviewed by Fable against the code (13 findings, all folded in), built,
  reviewed by Opus (10 findings, all fixed), released as keel 2.28.0 / keel-board 0.39.0 (`bfadf86`):
  - `keel setup sync` = `plugins/keel/scripts/plugin-sync.ts` (runner) + `lib/plugin-sync-plan.ts` (pure planner),
    `keel-setup` `sync_cmd`/`sync_differs`/`update_sync`/`plugins_applied_check`; phase 0 marketplaces, phase 1
    installs (Claude Code `--scope local`, Codex `codex-setup.mjs sync-add`), phase 2 switches
    (settings.local.json merge-write, Codex `sync-switch` patches `[plugins]` tables), then `keelPluginsApplied`.
    Failure: no switches, puts back what `claude plugin install` switched itself, applied list kept, backoff
    (`~/.keel/plugins/keel/data/plugin-sync.json`). `--dry-run`. Lock: update.lock or `KEEL_UPDATE_LOCK_PID`.
  - keel-board daemon job `pluginSync` (`src/lib/plugin-sync.ts`, daemon.ts `pluginSyncTick`): due list on any
    tick, full pass 15 min, own process group killed at 5 min, Errors key `plugin-sync:<id>`,
    `daemon-status.json` `pluginSync: true`.
  - Launchers `keel-claude`/`keel-codex` `ks_sync_list` (`--if-changed`), `ensure-setup.sh` SessionStart line.
  - `keel project plugins add/seed` add tracked dependencies (`withDependencies`); `remove` refuses a needed one.
  - codex-setup `wanted()`/`staleInCodex()` follow `keelPluginsApplied` (`listedForCodex`).
- User chose (Inbox "App-neutral setup") to seed both: KarmaSuite list = keel-board, keel-browser, keel-grain,
  keel-linear, keel-messaging, keel-slack, ks-karmasuite, ks-suite; agent-works = keel-board, keel-messaging.
- Mac B (checked through karmasuite-master): daemon self-updated at 14:55Z, KarmaSuite list applied 14:56Z,
  dry run "nothing to change". The "update failing" the user saw = two hand runs with a dead proxy
  (127.0.0.1:50885). Fixed messaging in keel 2.28.1 (`9571a46`): `u_net_hint` names a dead proxy port;
  `update_cmd` fails at once when `~/.keel/config` is not writable (sandboxed shell) instead of "stale/busy".

## Key Decisions Made
- Step 2 keeps Claude Code's local-scope installs; user-wide installs + removing old records = step 3's
  migration, with the person's yes (told to the user).
- The daemon never seeds; a person runs `keel project plugins seed` (done for both projects).
- Sync never uninstalls anywhere; Codex removal stays `keel setup codex`/`update` and follows the applied list.

## Deviations from Plan
- No `keel project applied-write`: plugin-sync.ts is TypeScript and writes through `updateProject`.

## Uncommitted Changes
This handoff only (rides the next commit, memory `feedback-handoff-only-no-commit`).

## Known Issues
- Mac A: still on keel 2.27.0 / keel-board 0.38.0 (cache) at handoff time; its daemon self-updates within the
  hour, then applies both lists (dry run showed: agent-works Codex worktrees `~/git/agent-works` and
  `agw-4` get keel-messaging on). This session's sandbox can't run `keel setup update`.
- agent-works is not on Mac B's project list (fine unless the user wants it there).
- Mac B: keel-messaging/deliver failed once (exit 1) right after the 14:56Z restart; likely a blip, master watches.
- Mac B log: two check-only update runs in the same second interleave lines in update.log (cosmetic).
- Real-Codex suite: 3 sandbox experiments fail inside a sandboxed session (environmental, known).

## Resume Point
Step 3 of `docs/app-neutral-setup-plan.md` (Design §1 "Install like Plannotator"; Steps, stage 1, item 3):
Keel's own copy — `~/.keel/marketplaces/<mk>` clones, `~/.keel/plugins/<plugin>/code/<version>/` copies with a
`current` pointer, deps once per lock hash, 14-day cleanup; the dev marker (`init-dev`, `keel-board-dev`) and
the `plugins.json` migration; `keel root` + shims + the five twins (keel-root.sh, keel-board `ksroot.ts` ×2,
`plugin-jobs.ts findPluginFolder`, `web/lib/pluginFolders.ts`, `scripts/plugin-pages.mjs`) with the Claude Code
fallback, one shared fixture test; keel-board's third build mode (`build-info.ts`, `update.ts`) in the same
release. Also step 3 owns the Claude Code user-wide install migration (needs the user's yes via Inbox).
1. Read the plan, then `lib/keel-root.sh`, `lib/keel-home.*`, keel-board `src/lib/ksroot.ts`, `build-info.ts`,
   `update.ts`, `keel-setup` `shims_refresh`/`write_shims`/`update_cmd`, `ensure-setup.sh` (registry writes).
2. Write a short step-3 design note in the plan; Fable review (memory `feedback-reviewer-model`); one round.
3. Build with tests in a fake HOME; keel minor + keel-board minor; Inbox thread "App-neutral setup" steps.
