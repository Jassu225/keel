---
date: 2026-11-28T22:40:46+05:30
git_commit: 3baac1a
branch: multi-project
task: KS for any project and several at once: design agreed, project registry built, next piece planned
---

# Handoff: multi-project KS, design agreed and first piece built

> The design, every decision and the plan for the next piece are in `docs/multi-project-design.md`. Read it in full before anything else: its "Decisions", "Progress" and "Plan for the next piece" sections at the end are the source of truth. CLAUDE.md has the repo rules. Previous handoff: 2026-11-02_12-19-24_ks-docs-phase10-substep.md (unrelated, closed).

## What Happened

- **The owner asked for three things:** the KS plugins should work for any project (not only KarmaSuite), for several projects at once with any number of Macs per project, and with less hackery in config and install. Later additions: bring in the Plannotator Inbox, split integrations into their own plugins, let each project choose its sources of work, support outside tools, and rethink the master session.
- **Three read-only surveys** (the `ks` plugin; `ks-flow`, `ks-master`, `ks-browser`; Plannotator 0.29.7) found one root cause: "the project" is a value set once per Mac (`KS_PROJECT_ROOT_PATH`, `plugins/ks/scripts/lib/ks-config.sh` `ksc_project_root`). The design replaces it with a list of projects worked out from git.
- **Eleven decisions were made by the owner** in the Plannotator Inbox thread named **"Multi-project KS"** (project `ks`). They are in the table at the end of the design doc; nothing is open.
- **First piece built and committed on this branch:** the project registry and the `ks-project` command.
  - `plugins/ks/scripts/lib/project.ts` (logic), `lib/project.spec.ts` (22 tests), `ks-project.ts` (CLI), `ks-project` and `bin/ks-project` (wrappers), a section in `plugins/ks/scripts/README.md`.
  - It only records projects in `~/.config/ks/projects.json`. **Nothing reads the list yet**, so KarmaSuite is unaffected.
  - Checked: the 22 tests, `npx tsc --noEmit -p .` in `plugins/ks/scripts`, and every command by hand against a throwaway repo with `KS_CONFIG_DIR` pointing at a throwaway folder. The real config was never touched; no project is on the list on this Mac.
- **Research on the master session:** Lydia Hallie's talk "Rethinking Claude Code Best Practices" (AI Engineer, 2026-11-12) and Anthropic's docs describe one main orchestrator session that starts a session per task and writes no code. Claude Code Projects does this but is not on the owner's Team plan. Outcome: section 6 of the design.

## Key Decisions Made

All eleven are in the design doc's table. The ones the next piece depends on:

- **A folder becomes a project only by `ks-project add`, once per Mac.** In every other folder the plugins do nothing. One agreed exception, in the next piece: the checkout named by `KS_PROJECT_ROOT_PATH` is imported once, automatically, so a Mac that updates itself keeps working.
- **Identity is not location.** A project has a generated id (`karmasuite-k3f9x2`), never derived from a path or a remote. Remotes only recognise a project. Each Mac records where its copy is.
- **Ids are local until the board's store holds the project list (step 3).** Until then nothing shared may carry a project id: no card id, no bucket folder, no time-log name.
- **Install becomes user-wide later (step 2).** The plugins must therefore be silent outside a project on the list.

## Deviations from Plan

None. The command is named `ks-project` (like `ks-config`, `ks-setup`), not `ks project`: the single `ks` entry point belongs to step 2.

## Uncommitted Changes

None on this branch. `main` is unchanged (3baac1a); nothing was pushed.

## Known Issues

- **One older test fails, unrelated:** `plugins/ks/scripts/lib/ks-root.spec.ts` expects the shim marker `# ks-shim v2`, `lib/ks-root.sh` writes `v3`. It failed before this work. Fix it only if the owner asks.
- **`ks-project add` prints two interim notes** (marked `TODO(multi-project)` in `ks-project.ts`): that this version only records the project, and the `--id` command for other Macs. The first goes away with the next piece; the second with step 3.
- **`ks` is at 1.5.0 on this branch only.** The next piece ships under the same version unless `main` has moved past it.
- **No shim and no sandbox exclusion for `ks-project` yet.** In Claude's Bash tool it is on PATH through the plugin's `bin/`. `add` and `remove` need a person's yes and write outside the sandbox's allowed folders, so the owner runs them (`! ks-project add`).

## Resume Point

The owner approved the next piece ("Yes, as planned") and asked for it to be built in this worktree by a new session, so they can try the new flow in a personal project that is not KarmaSuite.

1. Read `docs/multi-project-design.md` fully. The work to do is its last section, **"Plan for the next piece: the `ks` plugin follows the project list"**. Scope is the `ks` plugin only; ks-flow, the master launchers, the plugin finder with its shims and the machine-level parts of `ks-setup` keep reading `KS_PROJECT_ROOT_PATH`.
2. Build it in the plan's order:
   1. The one-time import of the `KS_PROJECT_ROOT_PATH` checkout when `projects.json` is missing (session start in `scripts/ensure-setup.sh`, and `ks-setup apply` / `update`).
   2. A shell check for hooks (`jq` + one git call), with a test that runs it and `resolveProject` over the same folders. Beside it, one function that answers "does this folder's project have a recipe": until the profile reader exists, true only for the `KS_PROJECT_ROOT_PATH` checkout.
   3. Switch the readers in the plan's **two** tables. The split matters: `time-log.sh`, `session-title.sh`, `remove_worktree` and `lib/peer-name.sh` follow the list. `quality-files.sh`, `worktree-create.sh`, `deploy.sh`, `pre-deploy.sh` and the rules in `ensure-setup.sh` run KarmaSuite's own commands or text (`pnpm exec prettier`, the build recipe, the stack rules), so they stay with the project that has a recipe and must never run in another project on the list.
   4. The `ks-setup doctor` check.
   5. Tests for each switched reader; `RELEASES.md`; `CLAUDE.md`.
3. Verify before reporting: `npm test` and `npx tsc --noEmit -p .` in `plugins/ks/scripts`, plus each switched hook run by hand in three folders: a project on the list, a worktree of it, and a repo that is not on the list. Use `KS_CONFIG_DIR=<throwaway folder>` so the owner's real list is not written.
4. **This piece alone does not let the owner try the new flow in another project.** After it, a non-KarmaSuite project on the list gets a time log and a session title only: starting work still needs a Linear ticket and there is no recipe. The owner's goal (try it in a personal project) is reached after piece 3 (profile, then the unit and `ks start`; see "Next in step 1" in the design doc). Whether to carry on through pieces 2 and 3 without stopping was asked in the Inbox thread: **read the thread (`read_thread`) for the owner's answer before stopping after this piece.** With no answer there, finish this piece, report, and ask.
5. When the flow can be tried, work out and verify how the owner loads this branch's plugin in their personal project. The live plugins on this Mac are read from the main checkout (`/Users/jassu/git/ks`, a directory marketplace), not from this worktree, and are enabled per project. Starting Claude there with `--plugin-dir <this worktree>/plugins/ks` is the likely way; confirm it loads this copy before telling the owner.
6. Report to the owner in the Inbox thread **"Multi-project KS"** (`plannotator_inbox` `send_message` with `thread: "Multi-project KS"`): what changed, what was checked, and the exact steps to try it in their project.

Working rules the owner has set for this repo (this worktree may not have the main checkout's memory):

- Git commands are written bare: start with `git`, one per call, no `-C`, `cd`, pipes or `&&`.
- Commit or push only when the owner asks. A push goes to `jassu` first, then the same state is force-pushed to `origin`.
- A commit that changes a plugin raises its version in `plugin.json` and the marketplace entry.
- The owner was told that a review workflow (find, then adversarially verify) is worth running before a behaviour-changing piece ships. It needs their explicit "use a workflow"; offer it when this piece is ready.
