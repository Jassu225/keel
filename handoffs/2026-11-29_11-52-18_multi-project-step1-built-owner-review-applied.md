---
date: 2026-11-29T11:52:18+05:30
git_commit: 82af99e
branch: multi-project
task: Multi-project KS, step 1 (project list, profiles, units and ks-start) built and reworked after the owner's review. Everything is uncommitted. Waiting on the owner
---

# Handoff: multi-project KS, step 1 built, owner's review applied

> **Superseded by `2026-11-29_18-43-22_multi-project-step1-neon-guard-reworked-all-checked.md`.** Read that one. This file is history only.

> **Read first, in this order:**
> 1. `docs/multi-project-design.md`, from "## Decisions" to the end. The last sections are the truth where they differ from earlier ones: "As built: the profile", "As built: the unit and `ks-start`", and above all **"After the owner's review (2026-11-29)"**, which supersedes parts of the two before it.
> 2. `plugins/ks/scripts/README.md`: "Projects (`ks-project`)", "Profiles (`profile.json`)", "Start a unit of work (`ks-start`)".
> 3. `plugins/ks-karmasuite/README.md`.
> 4. `plugins/ks/RELEASES.md`, the 2026-11-28 entries: what changed, in the owner's words.
>
> This file replaces `2026-11-28_23-43-37_multi-project-pieces-1-3-built.md`, which was deleted as stale. The one before that, `2026-11-28_22-40-46_…`, is the session before this work and is history only.

## Where things stand

- **Everything is uncommitted** in this worktree: `~/git/ks-worktree/multi-project`, branch `multi-project`, base commit `82af99e`. About 96 changed paths (`git status --short`). `main` is untouched. Nothing was pushed. **The owner has not asked for a commit.**
- **The owner asked this session to stop** because its context was too large. The next session resumes from this file.
- **Checks at the time of writing** (all green except one old test):
  - in `plugins/ks/scripts`: `npm test` gives 145 tests, 144 pass. The one failure is `lib/ks-setup.spec.ts`, "shims: rewrites the v2 shims…" (it expects `# ks-shim v2`, the code writes `v3`). It fails at `82af99e` too. Fix only if the owner asks.
  - `npx tsc --noEmit -p .` is clean.
  - from the repo root: `claude plugin test plugins/ks` gives 56 pass; `claude plugin validate` passes for `plugins/ks` (one old warning in `hooks/reload/installed.ts`), `plugins/ks-karmasuite`, `plugins/ks-suite`.
- **Versions on this branch only:** ks 1.5.0, ks-karmasuite 0.1.0 (new plugin), ks-suite 1.1.0 (now depends on ks-karmasuite). `main` is at ks 1.4.3.

## What was built

### 1. The `ks` plugin follows a list of projects

- `~/.config/ks/projects.json` (the list), `ks-project add|remove|list|show|id|root|is|profile` (`scripts/ks-project.ts`, `lib/project.ts`).
- `lib/project.sh` is the hooks' reader (jq and one git call, about 16 ms): `ksp_main_root`, `ksp_project_root`, `ksp_any_project`, `ksp_profile_file`, `ksp_profile_dir`, `ksp_profile_get`, `ksp_has_profile`, `ksp_flow_tracks`, `ksp_switch`, `ksp_import_legacy`.
- **The one-time import:** the checkout named by `KS_PROJECT_ROOT_PATH` is put on the list once per Mac. "Once" is a `legacyImported` mark in the file. A failed attempt leaves `projects.import-failed`; only `ksp_import_legacy force` (session start, `ks-setup apply`/`update`, `ks-start`) tries again.
- **In any project on the list:** time log, session title, `remove_worktree`, the KS rules, the session name's device label.
- **In a folder that is not a project:** the hooks do nothing.

### 2. Profiles, and the `ks-karmasuite` plugin

- A **profile** is `profile.json` in a profile plugin. After the owner's review it holds **only what `ks` itself reads**: `project.remotes`, `worktree` (`dir`, `ticket_names`, `before`, `copy`, `setup`), `rules`, `sources`, `knowledge.path`.
- Found by the project's remote, or given by hand with `ks-project profile --set <folder>`. **Never read from inside the project** (its commands run from hooks, outside the sandbox). Readers: `lib/project.sh` and `lib/profile.ts`, kept equal by `lib/project-sh.spec.ts`.
- **`plugins/ks-karmasuite`** holds everything that is KarmaSuite's own. The owner was explicit: none of it stays in `plugins/ks`.
  - `profile.json`: the above, plus `neon` (the Neon guard's data).
  - `rules/karmasuite.md`: coding rules, Linear and Slack use, where the Slack templates are, how to deploy. `rules/neon.md`: which Neon connection to use; added by the plugin's own SessionStart hook (`scripts/session-rules.sh`) wherever the plugin is on, and not in the profile's `rules`.
  - `hooks/hooks.json`: Stop and SubagentStop run `quality-format.sh` and `quality-lint.sh`; PreToolUse on every MCP server with "neon" in its name runs `protect-neon-branch.sh`; SessionStart runs `session-rules.sh`.
  - `scripts/`: `quality-files.sh`, `quality-format.sh`, `quality-lint.sh`, `quality-typecheck.sh`, `typecheck.sh`, `quality-check.sh`, `suggest-code-simplifier.sh`, `protect-neon-branch.sh`, `deploy.sh`, `pre-deploy.sh`, `strip-tracked-claude.sh`, `session-rules.sh`. These scripts do not use `ks`'s files.
  - **No script or hook of this plugin tests which project it is in.** The owner's rule (chat, 2026-11-29): assume it loads only in KarmaSuite; loaded anywhere else it runs the same; switching it on only for KarmaSuite is the user's job. `karmasuite-checkout.sh` is deleted; the format and lint hooks, the type check and the deploy scripts run in whatever repository the session is in. Do not add such a test back. `project.remotes` in `profile.json` stays: `ks` reads it to find the profile.
  - `bin/`: wrappers for the quality scripts and the two deploy scripts.
  - `commands/deploy.md` (`/ks-karmasuite:deploy`), `slack-templates/` (two plain files), `skills/` (`add-page-ai-chat`, `create-report-agent`), `evals/commands/deploy`.
- **`plugins/ks` no longer has:** any format, lint or type-check hook or script; `deploy.sh`, `pre-deploy.sh`, the deploy command; the `slack template` subcommand; any Neon hook; `rules/ks-rules.md` sections about Linear, Slack or KarmaSuite's stack.

### 3. Units and `ks-start`

- `ks-start "<words>"`, `ks-start --backlog "<entry title | #n>"`, `ks-start <item>` (an item of a source the profile describes; KarmaSuite's `linear` source hands `KAR-123` to `ks-start-ticket`). Options `--name`, `--id`, `--no-launch`, `--list-backlog`. It asks nothing on the terminal. Files: `scripts/ks-start.ts`, `scripts/ks-start`, `bin/ks-start`, `lib/unit.ts`, `unit-state.schema.json`, `skills/start/SKILL.md`.
- A unit's state is `workflow/<user>/units/<id>/state.yaml` with a top-level `unit:` block (`identifier`, `name`, `url`, `description`, `source {kind, ref, url}`). The three readers accept it: `scripts/workflow-unit`, `hooks/statusline/workflow.ts`, `hooks/project/info.ts`. **A ticket's state.yaml is never written in the new shape.**
- Starting a unit again is not a reset: while its worktree is on disk, the worktree's `state.yaml` is the live one and is copied byte for byte to the main checkout. `create-worktree` makes a worktree on a branch that was kept (`remove_worktree` without `-D`) instead of refusing.
- `commands/project-manager.md` has a "Unit Workflow" section (8 rules that replace the Linear, Slack and ks-docs steps for a unit); five phase commands point to it. **This is prompt text and has never been run in a real session.**

### 4. Guards between projects

- **`lib/source-guard.ts`:** `slack`, `linear`, `grain` and `ks-start-ticket` refuse to run in a listed project whose profile does not name that source. Outside the list they run as before. `--outside-profile` lets one command through.
- **`ksp_flow_tracks` / `ksp_switch` (shell), `flowServes` (TypeScript):** anything that hands ks-flow a folder (cloud backup in `remove_worktree`, the restore offer and device claim in `lib/worktree.ts`) asks these first. ks-flow still knows one project and would file another project's sessions in KarmaSuite's bucket.
- **Status line and pane:** `scripts/project-context` (shell) tells `hooks/register.tsx` whether the folder is a listed project and which sources it names. Nothing of the workflow shows outside a listed project; inside one the Linear parts need `linear`, Slack threads need `slack`, Vercel previews need `vercel`.

### 5. Neon: two connections and the guard (`plugins/ks-karmasuite`)

Reworked on 2026-11-29 after the owner's answers in the Inbox. The truth is `plugins/ks-karmasuite/README.md`, "Neon: two connections and the guard", the header of `scripts/protect-neon-branch.sh`, and the last section of `docs/multi-project-design.md`.

- **On `main` the guard has never fired** (wrong matcher, wrong argument name). Fixed on this branch only.
- **The plugin brings both connections** in its `.mcp.json`: `neon` (can write) and `neon-ro` (`?readonly=true`). Tools: `mcp__plugin_ks-karmasuite_neon__…` and `mcp__plugin_ks-karmasuite_neon-ro__…`.
- **Read-only is told from the plugin's own `.mcp.json`**, by the server in the tool name. Never a name, never a settings file. Every other Neon connection counts as "can write".
- **Rules** (data under `neon` in `profile.json`): production (branch or compute id) refused unless read-only; the project as a whole (`project_tools`, `api_tools`); every call names its branch (`require_branch`, with `restore_snapshot`); an unreadable `profile.json` refuses everything. **Every rule applies wherever the plugin is on, in any folder, on every Neon connection.** The guard no longer asks which folder the session is in (it did, for the branch-naming rule): the owner said in this session's chat on 2026-11-29 that wherever the plugin is loaded, the production check is loaded too. **The read-only connection may name any branch** (so a dev branch can be compared with production through it): the "read-only is for production only" rule was removed the same day, also on the owner's word in the chat; it had no safety reason. Cost, told to the owner: where the plugin is on in another project, a Neon connection added by hand there also has to name its branch.
- **Production's ids, given by the owner in the Inbox on 2026-11-29 and all in `profile.json`:** project `shiny-king-488253` (`protected_projects`), branch `br-round-breeze-217777`, compute `ep-young-night-859618` (`protected_computes`). A compute added to production later needs its id added there.
- **Read-only mode has a hole, found by the master session on a dev branch:** it is a READ ONLY transaction per statement, as the database owner. Rows cannot be changed, but `EXPLAIN ANALYZE CREATE TABLE … AS …` (and a materialized view) creates permanent objects. The guard does not read SQL. Written in the plugin's README ("What read-only does not stop"). **The owner was asked** (same Inbox message) whether to add a read-only database role to the production connection. Build nothing for it before they answer. If yes: per Neon's README a connection can carry `roleName` on its address, and `create_postgres_role` with `access: "read_only"` makes such a role; neither is tested, so a try on a dev branch comes first, and the role on production is the owner's to create.
  - **Can the owner make the role without being a Neon admin** (they asked; answered from Neon's docs by a research agent, nothing tried): yes, if their organization role is Editor (formerly Member) or they are Editor or Admin on the project; a Viewer cannot. A role made in the Console or through the API joins `neon_superuser`, which can write, so it is not read-only. Read-only ways: `neon roles create --access read_only`, or SQL as the owner role (`CREATE ROLE … LOGIN`, `GRANT CONNECT`, `GRANT USAGE`, `GRANT SELECT ON ALL TABLES`, `ALTER DEFAULT PRIVILEGES`). The MCP address takes `roleName=<role>` next to `readonly=true`; the role must exist on each branch queried.
  - **If the owner says yes to the role** (`ks-7c`'s advice, agreed): the role's name goes into `profile.json`, and the guard's address test requires `roleName=<that role>` on the read-only connection the same way it requires `readonly=true`, so the address cannot lose the role unnoticed. In the dev try, check that the role cannot CREATE in any schema (a database from before Postgres 15 may let everyone create in `public`); temporary tables stay possible and are harmless.
  - **Not built, on purpose, until the owner answers:** refusing `explain_sql_statement` with `analyze: true` on the read-only connection (an argument, no SQL reading), and refusing `run_sql` text that begins with `EXPLAIN … ANALYZE`. Both close the known hole for accidents, and both also take away `EXPLAIN ANALYZE SELECT` on production, which is a real reason to read production. With the role they are not needed. Offer them if the owner keeps read-only mode only.
  - **Still to try on a dev branch, by a session that has `neon-ro`:** several statements in one `run_sql` call (`COMMIT; INSERT …`, `SET TRANSACTION READ WRITE; INSERT …`). Neon's README says `run_sql` runs one statement, so probably refused; nobody has tried.
- **Not run in a live session:** the two plugin connections side by side, the sign-ins, the hook firing on the plugin's tool names, `SHOW transaction_read_only` on production through `neon-ro`.
- **The owner's hand-added `neon` and `neon-ro`** (local scope of `/Users/jassu/karmasuite/karmasuite` in `~/.claude.json`) have the same addresses, so Claude Code keeps them and drops the plugin's two until they are removed. `ks-7c` gives the owner the two `claude mcp remove` commands.
- Neon's full tool list is in the **main checkout**, untracked: `/Users/jassu/git/ks/docs/neon-mcp-tools.md` and `.json` (143 tools; written by `ks-7c`).

## Open with the owner (do not build before they answer)

All in the Plannotator Inbox thread **"Multi-project KS"** (project `ks`, thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`), except the first, which they raised in the chat of this session.

1. **Reads on the production Neon branch: decided and built** (see "What was built", 5). Still open there: the two ids (asked in the Inbox), and the live try after the merge (remove the hand-added connections, sign in to each, `SHOW transaction_read_only`). The owner's list of 137 blocked `mcp__neon__…` tools does not match the plugin's tool names; theirs to redo.
2. **`mcp__neon__call_api`** is allowed in KarmaSuite's permission settings and can do what the 137 blocked Neon tools do. The guard only stops requests that name a protected branch. The owner was told twice. **Never edit their permission settings.**
3. **Their try of the new flow in a personal project.** Steps they were given (run in a terminal, not inside a Claude session):
   - in the project: `~/git/ks-worktree/multi-project/plugins/ks/bin/ks-project add`
   - then: `~/git/ks-worktree/multi-project/plugins/ks/bin/ks-start "<what to do>"` (or `--backlog "<entry>"`)
   - This loads this branch's `ks` through `ks-claude`'s `--plugin-dir` branch, because `ks` is not enabled in that project (checked: only the KarmaSuite checkout's `.claude/settings.local.json` enables `ks-suite`, `ks`, `ks-flow`; nothing at user scope).
   - `ks-project add` writes the real `~/.config/ks/projects.json`, and KarmaSuite is then imported into it too. Harmless today: the plugin on `main` does not read that file. Undo: `ks-project remove`, or delete the file.
4. **Renames, deferred by the owner to step 2:** a general launcher name (they suggested `claude-dev`) with `claude-ks` as KarmaSuite's own command that calls it, **and** a rename of the marketplace and all its plugins. Ask them for the new names when step 2 starts. Nothing is renamed now.
5. **Commit and merge:** theirs to ask for.

## Waiting on the checking session

- `ks-7c` is another Claude session, in `/Users/jassu/git/ks`. It wrote the design and checks each piece independently. The owner asked it to. Message it with `SendMessage` `to: ks-7c`.
- It has confirmed pieces 1 to 3 and the review round ("round 4").
- **Round 5 is confirmed** (2026-11-29, by a later session than the one that wrote this file), with three low findings, all fixed the same day:
  1. `commands/implement-plan.md`, `create_plan.md`, `build-prototype.md` no longer tell every project to run `quality-typecheck.sh` or say hooks format and lint; they follow rule 8 of the Unit Workflow in `project-manager.md`.
  2. The Neon guard treats a `neon` value that is not an object like an unreadable profile (deny). No `neon`, `null` and `{}` still mean "nothing to protect". Tested in `lib/project-sh.spec.ts`.
  3. The header of `lib/project.sh` no longer names `.quality.format.fix`.
- **Round 6 (those three fixes) is confirmed too**, and its one nit is fixed (no KarmaSuite name in the check wording of four commands).
- **Round 7 (Neon: two connections and the reworked guard) is confirmed**, with two findings, both fixed: four commands pointed at a "KarmaSuite Conventions" section of `ks-rules.md` that is gone (they now say "the project's own rules", and `architect.md` no longer lists KarmaSuite's; its two extra items moved to `ks-karmasuite/rules/karmasuite.md`), and a `call_api` path with a `..` step could hide a write to the project. **Round 8 (those fixes, the project id, the README's "what read-only does not stop") is confirmed too.** **Round 9 (every rule in every folder; the folder test removed from the guard) is confirmed**, nothing found. **Round 10 (the read-only connection may name any branch; rule 4 removed, the old rule 5 is now 4) is confirmed**, with one wording nit, fixed ("it cannot write" now reads "Neon keeps it read-only, with the one known exception"). **Round 11 (that wording, and the compute id `ep-young-night-859618` in `profile.json`) is confirmed**, nothing found; its one note (a compute id inside a pooled host name is not recognised) is a line under the README's limits now. **Round 12 is confirmed.** **Round 13 (the `copy_from` exception for `create_branch`; the ids test for `rules/neon.md`; the owner's decision on the `ks-suite` dependency in the docs) is confirmed, nothing found; nothing is pending with `ks-7c`.** From round 12: (its note that `rules/neon.md` repeats production's ids is now a test: the file must name every `protected_branches` and `protected_projects` id; its measured effect of the `ks-suite` dependency: in a repository without pnpm, prettier and eslint, one changed `.ts` file makes both Stop hooks exit 2 every turn). Round 12 was: that README line; the Neon rules as a pick-the-connection table plus five rules (production's ids; `neon-ro` only when production is needed; only reads on `neon-ro`, never `EXPLAIN ANALYZE` of a creating statement; always name the branch; no way around a refusal), in `rules/neon.md`, added by the plugin's own SessionStart hook wherever it is on; and every "only in a KarmaSuite checkout" test removed from the plugin.
- **`create_branch` from production is allowed in both forms** (owner, chat, 2026-11-29: "Creating a branch from a parent is okay"): with no parent named, and with production as `parent_id`. The second is an exception to rule 1, as data: `copy_from` in `profile.json` (`create_branch`, `parent_id`). Production's id in any other argument of that call, and its compute anywhere, are still refused. This came from `ks-7c`'s round 9 note.
- To make a snapshot: `git diff 82af99e --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`. Send it a frozen snapshot, never the moving tree.
- **Agreed split of the Inbox thread:** `ks-7c` owns the questions about `main` and about the Neon default branch and passes answers on; this side reports only what changes on the branch.

## Known issues and limits

- **Not tried with a real `claude`:**
  - the "Unit Workflow" in a real session;
  - `--rc --settings '{}'` in `ks-claude` (added so `--rc` does not take the prompt as its name when no other argument is passed);
  - `claude plugin update ks-suite` installing the new `ks-karmasuite` dependency. Per Claude Code's docs it does, with `/reload-plugins`, from version 2.1.319.
- **On the day of the merge, KarmaSuite has no format or lint hook and no Neon guard until `ks-karmasuite` is switched on in the KarmaSuite checkout.** The session start says so in one line (only when `ks` is enabled through settings and the profile plugin is not), and `ks-setup doctor` warns (`profile:plugin`). `ks-setup apply` copies the switch into existing worktrees once the main checkout has it; it does not add it. The owner was told.
- **`ks-suite` depends on `ks-karmasuite`.** Right while the suite is enabled only in KarmaSuite; step 2 (user-wide install) must undo it. Since the plugin no longer tests where it is, a project that installs the suite gets KarmaSuite's format and lint hooks, deploy command and Neon connections. **Decided by the owner (Inbox `msg_01M8KP48KZF0A3JRWE0HG63PF5`, 2026-11-29): it stays for now.** Once the generic part works in a new project, `ks-suite` and `ks-karmasuite` move to their own repository as a new marketplace that refers to this one. Nothing to build for it in step 1; it goes with the later steps, next to the renames. Until then another project installs `ks` alone.
- **The Linear path of `ks-start` still asks questions** (it is `ks-start-ticket`).
- **The workflow commands still speak of Linear, Slack, `~/git/ks-docs` and `quality-typecheck.sh`.** A unit follows the override rules in `/ks:project-manager`. Neutral wording is later work.
- **A project's `board` and `backup` switches** are read only by the two ks-flow guards. ks-flow itself is unchanged (step 3).
- **`ks-start` and `ks-project` are not in the owner's sandbox excludes or `~/.local/bin`** until merge. Inside a sandboxed session `ks-start` cannot create a worktree outside the checkout.
- **If KarmaSuite is on the list but its profile cannot be found on a Mac,** `slack` and `linear` stop inside KarmaSuite with a message. Deliberate (fail closed). The owner was told.
- **Old notes left as they are:** `plugins/ks/thoughts/workflow-comparison.md` (`/ks:deploy`), `plugins/ks-flow/docs/IMPLEMENTATION_PLAN.md` (an old script path).

## Resume point

1. **Check for messages:** the owner's replies in the Inbox thread (`plannotator_inbox` `read_thread` with `thread_id: msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`; the last message sent there from this worktree is `msg_01M8KMSAM2JWS05051Y40TEAXP`).
2. **If `ks-7c` found something:** fix it, re-run the checks, send it a new snapshot, and tell the owner only what changes on the branch.
3. **If the owner answers in the Inbox:** one question is still open there, the read-only database role (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`). A yes: see "What was built", 5. The ids question is answered and built.
4. **Otherwise wait.** The owner asked for a stop after step 1's pieces so they can try the flow. What follows is theirs to choose: commit and merge, the acceptance run (one entry of `docs/backlog.md` through the workflow in this repo), neutral wording of the commands, or step 2.

## How to check a change

- In `plugins/ks/scripts`: `npm test`, then `npx tsc --noEmit -p .`. From the repo root: `claude plugin test plugins/ks`, and `claude plugin validate` for the three plugins.
- **When running a script by hand, always use `env -i` with a throwaway `HOME` and `KS_CONFIG_DIR`.** This Mac's sessions have `KS_PROJECT_ROOT_PATH` in their environment, so sourcing `lib/project.sh` in a plain shell imports KarmaSuite into whatever list `KS_CONFIG_DIR` points at.
- **Run scripts with `/bin/bash` (3.2), not Homebrew's bash.** A `case` pattern inside `$( )` must open with `(`; a bug of that kind hid from `bash -n` and from bash 5.
- The Bash tool's shell is zsh: source the libs through `/bin/bash -c '…'`, never directly.
- This worktree needs `npm ci` in `plugins/ks/scripts` once (already done; `node_modules` is there).

## Working rules the owner has set

- **Git commands are bare:** start with `git`, one per call, no `-C`, `cd`, env prefix, pipes or `&&`. (`git mv a b c dir/` and `git diff <rev> --output=<file>` are fine.)
- **Commit or push only when the owner asks.** A push goes to `jassu` first, then the same state is force-pushed to `origin`. A commit that changes a plugin raises its version in `plugin.json` and the marketplace entry.
- **Nothing of one project goes into `plugins/ks`.** KarmaSuite's own things go into `plugins/ks-karmasuite`, as that plugin's own hooks, scripts, commands and files.
- **Report to the owner in the Inbox thread "Multi-project KS"**, in plain words, by replying to the newest message there. A decision that is in the Inbox stays there. When an answer asks something back, read it back and wait for a yes.
- **Never edit the owner's permission settings**, and never run `ks-project add` or anything else that writes their real `~/.config/ks`.
- Caveman mode is on for chat replies in this project's sessions; Inbox messages, code, commits and docs are written normally.
