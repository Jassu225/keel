---
date: 2026-12-14T22:23:32+05:30
git_commit: 87b389f
branch: main
task: Build auto-update of Keel-dependent plugins (`autoUpdate` + `requires` in keel-plugin.json)
---

# Handoff: auto-update of Keel-dependent plugins

> See CLAUDE.md for dev guidance; `docs/keel-plugins.md` (plugin author guide), `docs/project-layers.md` and `docs/project-layers-contract.md` §5 (`keel-plugin.json`) for the pluggable system this extends.

## What Happened

- **6793963:** the pluggable system shipped. It includes:
  - project profiles in `projects.json`, synced across Macs through the store;
  - `keel-plugin.json` with `events`, `commands`, `masterPlugins` and `jobs`;
  - the plugin job runner;
  - `docs/keel-plugins.md`.
  - Versions: keel 2.12.0, keel-board 0.24.0, keel-master 0.5.6.
- **87b389f:** keel-board's built-in memory sync was removed. Memory now syncs through ks-karmasuite's `memory-push` and `memory-pull` jobs. Versions: keel-board 0.25.0, keel 2.12.1.
- **ks repo:**
  - `fbce532`: ks-karmasuite 0.11.0;
  - `b1dfb9c`: ks-karmasuite 0.11.1, with both memory jobs set to `enabled: true`.
  - Both are pushed to both remotes by the `~/git/ks` session, named "Pending changes commit".
- **Mac A:**
  - KarmaSuite's profile was imported and pushed to the store.
  - `settings.plugins["ks-karmasuite"].memory.dir = "~/git/claude-memory"` was set by hand and pushed to the store ("project settings applied").
- **The gap that led to this task:** `keel-setup update` and the daemon's hourly release check cover only keel-marketplace plugins. On a Mac where keel-board 0.25.0 has updated itself but ks-karmasuite has not, memory stops syncing without any warning.

## Key Decisions Made

The user agreed to all of the following.

- **Opt-in is the author's call.** A plugin is auto-updated only when both hold:
  - it is switched on in a listed project: `enabledPlugins` in the project's `.claude/settings.local.json` or `settings.json`, or `~/.claude/settings.json`; the same "switched on" test as `pluginsOn` / `ksp_plugins_on`;
  - its `keel-plugin.json` has `"autoUpdate": true`.
- **Opting out:** a missing flag or `false`. There is no per-Mac switch, and no `KEEL_UPDATE_DEPENDENTS` env var. A per-Mac override may come later, if ever needed.
- **Discovery:** read Claude Code's `installed_plugins.json`. There is no hand-kept list, and no `"dependencies": ["keel"]` check.
- **`"requires": { "<keel plugin>": ">=x.y.z" }`** in `keel-plugin.json`:
  - `keel-setup update` installs Keel plugins first, then dependents;
  - it holds back a dependent whose `requires` isn't met, with a line saying why;
  - the daemon skips that plugin's jobs while unmet and puts the reason on the Errors page.
- **The daemon's hourly check** (`keel-setup update --check`, `versioning.ts` release check) also looks at these plugins' marketplaces, and runs `keel-setup update` when one is newer.
- **`meta/settings.releases`** (the cross-Mac announce) stays limited to Keel plugins.

## Deviations from Plan

None. This is new work.

## Uncommitted Changes

None, in either repo. In the ks repo, `docs/` and `plugins/ks-flow/` are still untracked; leave them.

## Known Issues

- **Rollout not yet confirmed on Mac A.** The user was asked to run:
  - `keel-setup update` (for keel-board 0.25.0 and keel 2.12.1);
  - `claude plugin marketplace update karmasuite`;
  - `cd ~/karmasuite/karmasuite && claude plugin update ks-karmasuite@karmasuite` (0.11.1).

  Then check:
  - the daemon log has no "memory: sharing" line;
  - "jobs: 2 plugin job(s)" is logged;
  - the Processes page shows `ks-karmasuite/memory-push` and `ks-karmasuite/memory-pull` with a first run.
- **Mac B** needs the same three commands.
- **8 `keel-setup.spec.ts` failures** (`keel-board:device`/`version`/`release`/`schema`) happen only when the tests run inside the repo. A copy of the tree in `$TMPDIR` passes. Root cause not found.
- **The sandbox can't write to `~/.config/keel`.** Hand edits there must be done by the user in their own terminal.
- **Bash writes under `plugins/keel` are denied.** Use Edit/Write there.
- **Leftovers:**
  - a scratch dev server on port 3917; the user runs `kill $(lsof -ti:3917)`;
  - `/tmp/claude-501` scratch folders: `webcopy`, `kcfg`, `keelhead*`, `keelwt`, `webbuild`.

## Resume Point

1. Ask the user whether Mac A's three update commands ran. If they did, verify the memory jobs as listed under Known Issues.
2. Read these first:
   - in `plugins/keel/scripts/keel-setup`, the update section, from about line 1174 (`update_lock`, `update_marketplace`, and the per-entry `claude plugin update` loop near line 1294, including the worktree-entry levelling);
   - `plugins/keel/scripts/lib/plugin-refs.ts` (`pluginsOn`, `readPluginManifest`);
   - `plugins/keel/scripts/lib/project.sh` (`ksp_plugins_on`);
   - `plugins/keel-board/src/lib/versioning.ts` (release check, about line 270);
   - `plugins/keel-board/src/lib/plugin-jobs.ts` (manifest parse, to add the `requires` gate).
3. Build:
   - a. `keel-setup update`/`--check`:
     - gather the counted dependents across listed projects;
     - refresh each one's marketplace;
     - update each install entry after the Keel plugins;
     - apply the `requires` hold-back;
     - include them in the `--check` / `--json` output.
   - b. The daemon: make the release check report dependent updates as "available", so the self-update runs.
   - c. `plugin-jobs.ts`: skip jobs whose `requires` isn't met, as a problem on the Errors page.
   - d. Tests: keel spec plus keel-board tests.
   - e. Docs:
     - `docs/keel-plugins.md` (`autoUpdate`, `requires`);
     - the contract (§5);
     - CLAUDE.md "Updating" sentence.
   - f. Bump versions: keel minor (2.13.0) and keel-board minor (0.26.0), in `plugin.json` and `marketplace.json`.
4. Message the `~/git/ks` session ("Pending changes commit"; check the name with ListAgents) to add `"autoUpdate": true` and `"requires": { "keel-board": ">=0.25.0" }` to ks-karmasuite's `keel-plugin.json` and bump it to 0.11.2. Ship it only after the keel side is released, since old keel ignores unknown keys anyway.
5. Implementation subagents run Sonnet at high effort. Do one review round. Commit and push only when the user asks.
