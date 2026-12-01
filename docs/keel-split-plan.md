# Keel: rename and split plan

The owner's decisions of 2026-12-01. The general plugins leave the KarmaSuite marketplace and become their own marketplace, **Keel**, in a new repo. The KS repo keeps only KarmaSuite's own plugin and a bundle that pulls Keel in.

**Why "Keel":** a keel is a ship's backbone: it runs the length of the hull, keeps the ship upright and on course. Keel does that for work with Claude: the phased workflow, the board over every session, the master session, on every Mac.

## Names

| Now | Keel |
|---|---|
| marketplace `karmasuite` (the general plugins) | `keel` (repo `Jassu225/keel`) |
| `ks` | `keel` (`/keel:project-manager`) |
| `ks-flow` | `keel-board` |
| `ks-master` | `keel-master` |
| `ks-browser` | `keel-browser` |
| `ks-agent-limit` | dropped |
| `ks-setup`, `ks-config`, `ks-project`, `ks-start`, `ks-time`, `ks-root`, `ks-start-ticket` | `keel-setup`, `keel-config`, `keel-project`, `keel-start`, `keel-time`, `keel-root`, `keel-start-ticket` |
| `ks-flow` (CLI) | `keel-board` |
| `claude-ks`, `claude-ks-restart`, `claude-ks-start`, `claude-ks-master`, `claude-ks-test` | `claude-keel`, `claude-keel-restart`, `claude-keel-start`, `claude-keel-master`, `claude-keel-test` |
| env `KS_*` / `KS_FLOW_*` | `KEEL_*` / `KEEL_BOARD_*` |
| `~/.config/ks/`, Keychain `ks.<ns>`, config namespace `ks` | `~/.config/keel/`, `keel.<ns>`, namespace `keel` |
| `~/.claude/ks-time/` | `~/.claude/keel-time/` |
| `~/.claude/plugins/data/ks-flow/` | `~/.claude/plugins/data/keel-board/` |
| launchd `com.ksflow.ingester` | `com.keel.board` |
| `ks-karmasuite`, `ks-suite` | unchanged, in the KS repo (marketplace `karmasuite`) |

Unchanged on purpose: the GCP project `ks-flow`, the Firestore data, the backup bucket and its objects, anything hashed into an id (device ids), and the KarmaSuite knowledge base `~/git/ks-docs`. No mixed running: both Macs are stopped for the move (owner, 2026-12-01: "handling one-time things like these will make the code complicated"), so the code never reads old names.

Versions go up, never down (the store's `meta/settings.version` only rises): `keel` 2.0.0, `keel-board` 0.12.0, `keel-master` 0.2.0, `keel-browser` 0.2.0.

KarmaSuite-only content still inside `keel` (Linear-first commands, `create_pr`'s "Closes KAR-XXX", the deploy and demo-video commands): this pass only renames it. Moving it into `ks-karmasuite` is a later step.

## What Claude Code allows (docs, 2026-12-01)

- A plugin may depend on another marketplace's plugin: `"dependencies": ["keel@keel"]`, when the root marketplace's `marketplace.json` lists `"allowCrossMarketplaceDependenciesOn": ["keel"]`.
- The other marketplace is not added by itself: `claude plugin marketplace add <keel>` comes first.
- Dependencies install at the bundle's scope (`--scope local` stays local).
- No rename path for a marketplace: remove the old installs, install the new ones.

## Steps

1. Names agreed (above).
2. Rename on the `multi-project` branch: every plugin but `ks-karmasuite` and `ks-suite`, READMEs, CLAUDE.md, tests; drop `ks-agent-limit`; add the one-time `keel-setup migrate-from-ks`. Suites green.
3. Create `Jassu225/keel` on GitHub, **public**, add it as a remote, push `main` and `multi-project` (full history). Owner's choice (2026-12-01), after being shown that the history holds KarmaSuite internals (Slack channel ids, a Neon branch id, deploy scripts, rules, design notes; no credentials: a scan of every branch found only placeholders): public so other KarmaSuite developers can install it.
4. Merge `multi-project` into `main` in the Keel repo; push. Remove `ks-karmasuite` and `ks-suite` from the Keel repo.
5. KS repo, on a branch: remove every plugin but `ks-karmasuite`; `ks-suite` depends on `keel@keel`, `keel-board@keel`, `ks-karmasuite`; add `"allowCrossMarketplaceDependenciesOn": ["keel"]`. Not pushed yet.
6. Stop both Macs: `ks-flow stop` on each, and close the Claude sessions there.
7. Push the KS split: `jassu` first, then `origin`. Safe now: both daemons are stopped, so neither updates itself into it half-way. (Anyone else already on the old `karmasuite/ks` gets the split at their next update and needs step 8 too.)
8. On each Mac, while both are stopped (**done 2026-12-01**):
   - get Keel: Mac A clones it to `~/git/keel` and adds that folder as the `keel` marketplace (dev mode; its daemon announces releases); Mac B adds the GitHub marketplace `https://github.com/Jassu225/keel` (owner: Mac B uses only remote marketplaces);
   - bring the `karmasuite` marketplace to the split and update `ks-suite@karmasuite` in the KarmaSuite checkout. Claude did not install the new dependencies on Mac B: `claude plugin install --scope local keel-board@keel` (brings `keel@keel`), then `claude plugin enable --scope local keel-board@keel` (it is `defaultEnabled: false`);
   - uninstall the old `ks@karmasuite` / `ks-flow@karmasuite` entries in the checkout and every worktree (`claude plugin uninstall … --scope local` per folder; entries of deleted worktrees: `jq 'del(.plugins["ks@karmasuite"], .plugins["ks-flow@karmasuite"])'` on `installed_plugins.json`, and remove `~/.claude/plugins/cache/karmasuite/{ks,ks-flow}`). Left behind, they make the daemon force a release check at every start (the store's release list still names `ks` / `ks-flow`);
   - `keel-setup migrate-from-ks` by full path (Mac B: `~/.claude/plugins/marketplaces/keel/plugins/keel/scripts/keel-setup`), in a real terminal (it asks): config folder and keys, Keychain items, board data folder, time logs, launchd job, shims, the master's handoffs folder, old plugin switches. It does not start the board. Then `keel-setup claude-settings --yes`. Since keel 2.0.1 it also rewrites old folder paths inside `.env` values and installs the CLI dependencies into the copy the shims run (both were by hand on Mac B: `keel-setup deps`; `keel-setup store firestore --project ks-flow --credentials '~/.config/keel/ks-flow-key.json'`);
   - a Mac whose project id differs from the store's: `keel-project reid <its id> <store id>` (Mac B: `karmasuite-t5ar5h` → `karmasuite-kvvy5y`; the daemon would do it too, D2).
9. `keel-board start` on one Mac (**done**). Order changed from the first plan: `migrate-projects` runs the new daemon's build (`<dataDir>/daemon/dist/migrate-projects.js`), which only `start` makes, and a new daemon waits with store writes off until the move is done (spec section 4). The first start renames the old per-repo data folder to `mac`.
10. The one-time project move, once, on one Mac (**done 2026-12-01 on Mac A**): backups first (Firestore export into `gs://ks-flow-archive-backup/ks-flow-backup-2026-12-01/firestore`, which needs the Firestore service agent `service-<project number>@gcp-sa-firestore.iam.gserviceaccount.com` granted `roles/storage.admin` on that bucket; the bucket's 1322 objects copied to `.../objects`), then `keel-board migrate-projects --go` in a real terminal (keel-board 0.12.1 fixed its prompt reading every answer as "no"). Moved: workUnits 221, backupUnits 130, sessions 98, reminders 10, backupRuns 149, bucket objects 1254 (serial, ~45 min). Then `keel-board start` and `keel-setup doctor` on the other Mac (**done**: both all ok).
11. Squash the KS repo's history to one commit; force-push to `jassu`, then `origin` (owner, 2026-12-01). Reset each Mac's KS clone to the new `main` (a pull can't follow a rewritten history). **Done.**
12. Memory files and the remaining docs.
13. Bring back `ks-karmasuite`'s own tests in the KS repo. Keel's suite tested its Neon guard, hooks, deploy scripts, profile and Slack templates (15 tests, removed from Keel at step 4 because the files left with the plugin; see Keel's history of `plugins/keel/scripts/lib/project-sh.spec.ts` and `source-guard.spec.ts` before the step-4 commit).

## Rename rules (step 2)

Scope: `plugins/` (all but `ks-karmasuite`'s and `ks-suite`'s own names), `.claude-plugin/marketplace.json`, `README.md`, `CLAUDE.md`, `.claude/`, `.gitignore`. Left as written (history): `docs/` older specs, `handoffs/`. `ks-karmasuite` is not renamed, but its references to the renamed plugins, commands and settings are.

Replace by exact token, never by a broad `ks-` or `ks` pattern:

| Old | New |
|---|---|
| folders `plugins/ks`, `plugins/ks-flow`, `plugins/ks-master`, `plugins/ks-browser` | `plugins/keel`, `plugins/keel-board`, `plugins/keel-master`, `plugins/keel-browser` (`git mv`) |
| `plugins/ks-agent-limit` | deleted, with every mention |
| plugin names `ks`, `ks-flow`, `ks-master`, `ks-browser`; slash and agent prefix `ks:` | `keel`, `keel-board`, `keel-master`, `keel-browser`; `keel:` |
| marketplace `karmasuite` (as a marketplace: `@karmasuite`, `cache/karmasuite/`, `KS_MARKETPLACE`, marketplace.json `name`) | `keel`. Not `ks-karmasuite@karmasuite`, `ks-suite@karmasuite` (they stay in marketplace `karmasuite` after step 5) |
| `ks-flow` (CLI, folder, text), `ks-flow-try`, `ks-flow-*` file and temp prefixes | `keel-board`, `keel-board-try`, `keel-board-*` |
| `ks-setup`, `ks-config`, `ks-config-keys`, `ks-project`, `ks-start`, `ks-start-ticket`, `ks-start-project`, `ks-time`, `ks-root`, `ks-claude`, `ks-shim`, `ks-rules`, `ks-master-view`, `ks-try` | `keel-setup`, `keel-config`, `keel-config-keys`, `keel-project`, `keel-start`, `keel-start-ticket`, `keel-start-project`, `keel-time`, `keel-root`, `keel-claude`, `keel-shim`, `keel-rules`, `keel-master-view`, `keel-try` |
| `claude-ks`, `claude-ks-restart`, `claude-ks-start`, `claude-ks-master`, `claude-ks-test`, `claude-ks-rc*` | `claude-keel`, `claude-keel-restart`, `claude-keel-start`, `claude-keel-master`, `claude-keel-test`, `claude-keel-rc*` |
| env `KS_FLOW_*`, `KS_*`, `KSFLOW_*` | `KEEL_BOARD_*`, `KEEL_*`, `KEEL_BOARD_*` |
| config namespace `ks` (`ks.env`, `ks.KS_X`), Keychain service `ks.<ns>` | `keel` (`keel.env`, `keel.KEEL_X`), `keel.<ns>` |
| `~/.config/ks/`, `~/.config/ks-try/`, `~/.claude/ks-time/`, `~/.claude/plugins/data/ks-flow/` | `~/.config/keel/`, `~/.config/keel-try/`, `~/.claude/keel-time/`, `~/.claude/plugins/data/keel-board/` |
| `com.ksflow.ingester[.try]` | `com.keel.board[.try]` |
| tmux session, peer name and master folder `ks-master` | `keel-master` |
| `.ks-test-runs` | `.keel-test-runs` |
| prose "KS", "the ks plugin", "KS plugins"; "KarmaSuite" where it names these plugins (not the product) | "Keel", "the keel plugin", "Keel plugins" |

Frozen (never renamed; data, identity, or not ours):
- `DEVICE_HMAC_KEY = 'ks-flow-device'` (device ids are hashed with it);
- the GCP project `ks-flow`, `ks-flow-emulator`, Firestore and PocketBase collection and field names, bucket object paths, `meta/settings.version` numbering;
- `ks-flow-backup-` (the move still skips such bucket folders; also skip `keel-board-backup-`);
- bootstrap's legacy data folder names `ks-flow-karmasuite`, `ks-flow-inline`;
- the Keychain item `ks-browser agent-browser sign-in key`, `AGENT_BROWSER_NAMESPACE=ks-browser`, `AGENT_BROWSER_RESTORE=karmasuite` (saved sign-ins);
- `ks-docs` (`~/git/ks-docs`), `ks-works`, `ks-karmasuite`, `ks-suite`, `ks-worktree`, session names (`ks-7c`, `ks-ad`, …), `claude-ks-serena` (a removed command, named only to say so), `~/karmasuite/karmasuite*`, `github.com/karmasuite/*`, `@karmasuite/*` npm names, `mcp__plugin_ks-karmasuite_*`, `KAR-` keys, project ids like `karmasuite-k3f9x2`;
- CSS `--ks-*` variables.

Code-only prefixes stay for now (no user sees them): shell `ksp_`, `ksc_`, `ks_*`, `ktg_`; TypeScript `ksRoot`, `ksPluginRoot`, `Ks*` types. Data a reader sees renames: the `/api/version` and `version --json` keys `ks`, `ksFlow` become `keel`, `keelBoard`; localStorage `ksflow.project` → `keel.project`.

No old-name fallbacks in the code: both Macs are stopped and moved before either starts on Keel. The only old names the code keeps are the frozen ones above (data and identity).

`keel-setup migrate-from-ks` (step 2b; one-time, per Mac, with the old board stopped; asks once; safe to run twice):
- refuses while the old board runs; unloads and removes `com.ksflow.ingester` (and `.try`);
- moves `~/.config/ks` → `~/.config/keel` (`ks.env` → `keel.env`, keys `KS_` → `KEEL_`) and `~/.config/ks-try`;
- copies each Keychain item `ks.<ns>` to `keel.<ns>` (namespace `ks` → `keel`, account `KS_X` → `KEEL_X`); deletes the old ones only after a read-back;
- moves `~/.claude/plugins/data/ks-flow` → `keel-board` and `~/.claude/ks-time` → `keel-time`;
- renames `workflow/<user>/ks-master` in each project to `keel-master`;
- removes the old `~/.local/bin` shims and rc markers, writes the new ones;
- in each listed project's checkout and worktrees `.claude/settings.local.json`: drops `ks@karmasuite`, `ks-flow@karmasuite`, `ks-master@karmasuite`, `ks-browser@karmasuite`, `ks-agent-limit@karmasuite` from `enabledPlugins` (keeps `ks-suite@karmasuite`, `ks-karmasuite@karmasuite`; the new `keel@keel`, `keel-board@keel` come from the ks-suite update and `keel-setup apply` copies them into worktrees); renames the old command names in the sandbox `excludedCommands` and deny rules;
- runs `keel-setup apply`; does not start the board; prints what it did and what is left (`claude plugin uninstall` of the old entries).
