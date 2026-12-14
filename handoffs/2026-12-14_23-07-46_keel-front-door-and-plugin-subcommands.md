---
date: 2026-12-14T23:07:46+05:30
git_commit: a4ef640
branch: main
task: Discuss a unified `keel <subcommand>` front door, and whether other plugins can add their own `keel` subcommands
---

# Handoff: `keel` front door + plugin-provided subcommands (discussion)

> See CLAUDE.md for dev guidance; `docs/keel-plugins.md` (plugin author guide: `events`, `commands`, `masterPlugins`, `jobs`, and now `autoUpdate`/`requires`) and `docs/project-layers-contract.md` §5 for the `keel-plugin.json` shape any extension would join.

## What Happened

- **a4ef640, pushed:** plugins that build on Keel now update along with it, which ends the 2026-12-14_22-23-32 handoff. Versions: keel 2.13.0, keel-board 0.26.0.
  - The update covers any plugin with `"autoUpdate": true` in its `keel-plugin.json`. A `"requires"` entry holds a release back until the plugin it names is new enough.
  - The daemon finds these updates in its hourly check, and holds back the jobs of a plugin whose `requires` is not met.
  - `keel-board update` skips the rebuild and restart when only such a plugin changed.
  - In the ks repo, `b5dc046` made ks-karmasuite 0.11.2 opt in. It is installed and running on this Mac; the memory jobs are OK. The user marked the per-Mac install done.
- **Not committed:** `keel-start-project` is deprecated. It now prints a notice on stderr and still runs. The docs are marked, and keel is bumped to 2.13.1.
- **Discussed, not built:** a single `keel <subcommand>` entry point. My recommendation, which the user did not decide on:
  - one thin dispatcher, `bin/keel`, that only forwards to the existing scripts (`keel-root <plugin>` for keel-board's);
  - the old names (`keel-setup`, `keel-board`, `keel-start`, `keel-start-ticket`, `claude-keel*` …) kept as permanent aliases;
  - nothing renamed;
  - one sandbox exclusion (`keel`) for all of it; nothing is lost, since every command is excluded today.

  Suggested grouping: `keel setup | config | project | start "<words>" | ticket KAR-123 | board … | claude [restart|master|start] | time | help`.

## Key Decisions Made

- Deprecate `keel-start-project` rather than remove it. An existing `project:` state.yaml still runs all 10 phases in `/keel:project-manager`.

## Deviations from Plan

None.

## Uncommitted Changes

These six files make up the `keel-start-project` deprecation:
- `.claude-plugin/marketplace.json`: keel 2.13.1
- `CLAUDE.md`: two mentions marked deprecated
- `plugins/keel/.claude-plugin/plugin.json`: 2.13.1
- `plugins/keel/WORKFLOW.md`: deprecation note
- `plugins/keel/scripts/README.md`: section marked deprecated
- `plugins/keel/scripts/keel-start-project`: stderr notice plus header comment

The user has not yet said whether to commit and push them.

## Known Issues

- **Mac B:** not confirmed separately. The user marked "install once on each Mac" done; check Mac B's daemon log if it matters.
- **Clone mode:** no test covers dependent plugins in clone-mode `keel-setup update`. Both Macs are marketplace installs, so only development setups are affected.
- **8 `keel-setup.spec.ts` failures:** they happen only when the tests run inside the repo (keel-board:device, version, release, schema). Known and unchanged.
- **Bash writes under `plugins/keel` are denied:** use Edit/Write there.

## Resume Point

1. Ask the user whether to commit and push the uncommitted `keel-start-project` deprecation (keel 2.13.1).
2. Discuss the open question: **should other plugins be able to add their own `keel <sub>` subcommands?** Points to bring:
   - **Reuse what exists.** `keel-plugin.json` already has `commands` (`<plugin>:<name>`, used by a profile's `sources[].start`, resolved by `commandRefResult` in `plugins/keel/scripts/lib/plugin-refs.ts`). A new key (for example `cli: { "<sub>": "scripts/x" }`) or a flag on `commands` could put an entry under `keel <sub>`. Only plugins switched on in the cwd's project would count, the same as `pluginsOn` / `ksp_plugins_on`.
   - **Security.** Anything under `keel` runs outside the sandbox, because the exclusion matches the first word. A plugin subcommand would therefore get unsandboxed execution only because the plugin is switched on. That is the same trust as its hooks, but wider than today. Consider a namespace (`keel <plugin> <sub>`) or an allowlist.
   - **Collisions:** what happens when a plugin claims a name Keel uses (`setup`, `board` …), or two plugins claim the same one. The jobs rules may help: first in key order wins, the rest are refused with a reason.
   - **Speed:** a dispatcher that must read `keel-plugin.json` files on every call costs time. Built-ins first, then a lookup only for unknown subcommands.
   - **Help:** `keel help` lists built-ins plus the subcommands of the plugins switched on in this project.
3. If the user agrees to build, start with the dispatcher (built-ins plus aliases) and add plugin subcommands as a second step. Files:
   - new `plugins/keel/bin/keel` and `scripts/keel`;
   - `SHIMS` in `plugins/keel/scripts/keel-setup` (about line 100);
   - `keel-setup claude-settings` (sandbox excludes);
   - `docs/keel-plugins.md` and the contract §5;
   - the CLAUDE.md command list;
   - bump keel minor.
