---
date: 2026-11-29T18:43:22+05:30
git_commit: 82af99e
branch: multi-project
task: Multi-project KS, step 1 (project list, profiles and the ks-karmasuite plugin, units and ks-start, Neon connections and guard). Built, reworked on the owner's decisions of 2026-11-29, checked 13 rounds by the checking session. Everything is uncommitted. The owner will choose what comes next
---

# Handoff: multi-project KS step 1, Neon guard reworked, everything checked, nothing committed

> **Read first, in this order:**
> 1. This file.
> 2. `docs/multi-project-design.md`, from "## Decisions" to the end. Later sections win over earlier ones. The last three matter most: "After the owner's review (2026-11-29)", "Neon: two connections, and production read-only (2026-11-29)", "No project test inside `ks-karmasuite` (2026-11-29)".
> 3. `plugins/ks-karmasuite/README.md` (the whole file; "Neon: two connections and the guard" is the reference for the guard).
> 4. `plugins/ks/scripts/README.md`: "Projects (`ks-project`)", "Profiles (`profile.json`)", "Start a unit of work (`ks-start`)".
> 5. `plugins/ks/RELEASES.md`, the 2026-11-29 and 2026-11-28 entries: what changed, in the owner's words.
>
> This file replaces `2026-11-29_11-52-18_multi-project-step1-built-owner-review-applied.md` (kept, marked superseded at its top). `CLAUDE.md` is the dev guidance.

## Where things stand

- **Everything is uncommitted** in this worktree: `~/git/ks-worktree/multi-project`, branch `multi-project`, base commit `82af99e`. About 100 changed paths (`git status --short`). `main` is untouched. Nothing was pushed. **The owner has not asked for a commit.**
- **The owner said the next session will do other things.** Do not assume what. Read the Inbox thread first (see "Resume point"), then wait for their word.
- **Checks at the time of writing:**
  - in `plugins/ks/scripts`: `npm test` gives 146 tests, 145 pass. The one failure is `lib/ks-setup.spec.ts`, "shims: rewrites the v2 shims…" (it expects `# ks-shim v2`, the code writes `v3`). It fails at `82af99e` too. Fix only if the owner asks.
  - `npx tsc --noEmit -p .` is clean.
  - from the repo root: `claude plugin test plugins/ks` gives 56 pass; `claude plugin validate` passes for `plugins/ks` (one old warning in `hooks/reload/installed.ts`), `plugins/ks-karmasuite`, `plugins/ks-suite`.
- **Versions on this branch only:** ks 1.5.0, ks-karmasuite 0.1.0 (new plugin), ks-suite 1.1.0 (depends on ks-karmasuite). `main` is at ks 1.4.3.
- **Nothing of this has run in a live Claude session.** See "Known issues", "Not tried live".

## What happened in this session (2026-11-29, afternoon)

The session resumed from the older handoff. Step 1's first four pieces were already built. This session did the following, each on the owner's word and each checked by `ks-7c`:

1. **Fixed the checking session's findings from rounds 5 to 8** (wording in generic commands, a `neon` value that is not an object, a stale header, dangling "KarmaSuite Conventions" pointers, a `call_api` path with a `..` step).
2. **Neon: the plugin brings two connections**, and production can be read through the read-only one. Built twice: first by looking the connection up in settings files, then, after the owner asked for it to "go with the setup", by the plugin's own `.mcp.json`.
3. **The guard applies in every folder.** The "only in a KarmaSuite checkout" test was removed from the guard.
4. **The read-only connection may name any branch.** The "read-only is for production only" rule was removed.
5. **Production's ids** (project, branch, compute) are in `profile.json`, given by the owner.
6. **The Neon rule for sessions** ("which connection to use") is its own file, added by the plugin's own SessionStart hook wherever the plugin is on.
7. **No project test anywhere inside `ks-karmasuite`.** `karmasuite-checkout.sh` is deleted.
8. **`create_branch` from production is allowed**, by a data-driven exception (`copy_from`).

## What is built (the whole of step 1)

### 1. The `ks` plugin follows a list of projects

- `~/.config/ks/projects.json` (the list), `ks-project add|remove|list|show|id|root|is|profile` (`scripts/ks-project.ts`, `lib/project.ts`).
- `lib/project.sh` is the hooks' reader (jq and one git call, about 16 ms): `ksp_main_root`, `ksp_project_root`, `ksp_any_project`, `ksp_profile_file`, `ksp_profile_dir`, `ksp_profile_get`, `ksp_has_profile`, `ksp_flow_tracks`, `ksp_switch`, `ksp_import_legacy`.
- **The one-time import:** the checkout named by `KS_PROJECT_ROOT_PATH` is put on the list once per Mac. "Once" is a `legacyImported` mark in the file. A failed attempt leaves `projects.import-failed`; only `ksp_import_legacy force` (session start, `ks-setup apply`/`update`, `ks-start`) tries again.
- **In any project on the list:** time log, session title, `remove_worktree`, the KS rules, the session name's device label.
- **In a folder that is not a project:** the hooks do nothing.

### 2. Profiles, and the `ks-karmasuite` plugin

- A **profile** is `profile.json` in a profile plugin. It holds only what `ks` itself reads: `project.remotes`, `worktree` (`dir`, `ticket_names`, `before`, `copy`, `setup`), `rules`, `sources`, `knowledge.path`.
- Found by the project's remote, or given by hand with `ks-project profile --set <folder>`. **Never read from inside the project** (its commands run from hooks, outside the sandbox). Readers: `lib/project.sh` and `lib/profile.ts`, kept equal by `lib/project-sh.spec.ts`.
- **`plugins/ks-karmasuite`** holds everything that is KarmaSuite's own. None of it stays in `plugins/ks`.
  - `profile.json`: the above, plus `neon` (the Neon guard's data).
  - `rules/karmasuite.md`: coding rules, Linear and Slack use, where the Slack templates are, how to deploy. Named in the profile's `rules`, so the `ks` SessionStart hook adds it in a KarmaSuite checkout.
  - `rules/neon.md`: which Neon connection to use. Added by the plugin's own SessionStart hook (`scripts/session-rules.sh`) wherever the plugin is on. **Not** in the profile's `rules` (it would be added twice in KarmaSuite).
  - `.mcp.json`: the two Neon connections.
  - `hooks/hooks.json`: SessionStart runs `session-rules.sh`; PreToolUse on `^mcp__.*[Nn][Ee][Oo][Nn].*__` runs `protect-neon-branch.sh`; Stop and SubagentStop run `quality-format.sh` and `quality-lint.sh`.
  - `scripts/`: `quality-files.sh`, `quality-format.sh`, `quality-lint.sh`, `quality-typecheck.sh`, `typecheck.sh`, `quality-check.sh`, `suggest-code-simplifier.sh`, `protect-neon-branch.sh`, `session-rules.sh`, `deploy.sh`, `pre-deploy.sh`, `strip-tracked-claude.sh`. They do not use `ks`'s files.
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

### 5. Neon: two connections, the guard, the rule (`plugins/ks-karmasuite`)

The truth is the plugin's README ("Neon: two connections and the guard"), the header of `scripts/protect-neon-branch.sh`, and the design doc's last sections. In short:

- **On `main` the guard has never fired** (wrong matcher, wrong argument name). Fixed on this branch only.
- **The plugin brings both connections** (`.mcp.json`): `neon` (`https://mcp.neon.tech/mcp`, can write) and `neon-ro` (`https://mcp.neon.tech/mcp?readonly=true`). Claude Code names a plugin's tools `mcp__plugin_<plugin>_<server>__<tool>`: `mcp__plugin_ks-karmasuite_neon__…` and `mcp__plugin_ks-karmasuite_neon-ro__…`.
- **What "the read-only connection" means to the guard:** the tool is this plugin's, and that server's address in the plugin's own `.mcp.json` is `https://mcp.neon.tech/…` with `readonly=true` exactly once. Never a name, never a settings file. Every other Neon connection (added by hand under any name, the plugin's `neon`, files that cannot be read) counts as one that can write.
- **The guard's rules** (data under `neon` in `profile.json`). A call is denied when:
  1. a protected branch or compute id stands anywhere in its arguments and the connection is not the read-only one. One exception, `copy_from`: `create_branch` may carry a protected branch in `parent_id` (it copies production, it does not change it);
  2. it changes a protected project as a whole (`project_tools`; or `api_tools` with a method other than GET or HEAD whose path is the project itself, or has a `..` step);
  3. it is one of `require_branch` and names no branch (Neon would pick the default branch), or one of `project_tools` and names no project;
  4. `profile.json` cannot be read (missing, not JSON, `neon` not an object): everything is refused, the file is named.
- **What each connection may do:**

  | Connection | Production branch | Other branches | No branch named |
  |---|---|---|---|
  | `neon` (plugin, can write) | refused, reads too; only `create_branch` from it passes | allowed | refused |
  | `neon-ro` (plugin, read-only) | allowed | allowed | refused |
  | a Neon connection added by hand | as `neon` | allowed | refused |

- **`profile.json` → `neon` holds:** `protected_branches` `["br-round-breeze-217777"]`, `protected_computes` `["ep-young-night-859618"]`, `protected_projects` `["shiny-king-488253"]`, `project_tools` (`update_project`, `delete_project`, `set_default_branch`), `copy_from` (`[{tool: create_branch, argument: parent_id}]`), `api_tools` (`call_api`), `require_branch` (ten default-branch tools and `{tool: restore_snapshot, argument: target_branch_id}`). The three ids were given by the owner in the Inbox (`msg_01M8KMNS31NYT9XK0T1YGK2XBJ`). A compute added to production later needs its id added.
- **The rule for sessions** is `rules/neon.md`: a pick-the-connection table (dev branch → `neon`; reading production, comparing with production → `neon-ro`; new dev branch from production → `neon` `create_branch`; changing production → not through Claude) and five rules (use `neon-ro` only when production is needed; only reads on `neon-ro`, never `EXPLAIN ANALYZE` of a creating statement; always name the branch; a refused call is not worked around). A test requires the file to name every `protected_branches` and `protected_projects` id.
- **Limits, all written in the README:** a Neon server whose name has no "neon" in it is not guarded; `call_api` can send any request (only ones that name something protected are stopped); an id with percent-escapes, or a compute id inside a pooled host name (`ep-…-pooler.…`), is not recognised; that Neon honours `readonly=true` is Neon's part.
- **Neon's full tool list** is in the main checkout, untracked: `/Users/jassu/git/ks/docs/neon-mcp-tools.md` and `.json` (143 tools; written by `ks-7c`). `create_branch` is the only tool with a `parent_id` argument.

## Key decisions the owner made on 2026-11-29

Where each was given is in brackets. "Chat" is this session's chat; "Inbox" is the thread "Multi-project KS".

- **Two Neon connections, read-only mode only, no database role "for now"** [Inbox]. Their conditions: a request to production that does not go through `readonly=true` is blocked; every call names its branch.
- **The plugin brings the connections** ("I want this to go with the setup") [Inbox].
- **Wherever the plugin is loaded, the production check is loaded too.** No folder condition in the guard [chat].
- **`neon-ro` may read any branch.** Only the writable connections are kept off production [chat].
- **Production's ids** [Inbox]: project `shiny-king-488253`, branch `br-round-breeze-217777`, compute `ep-young-night-859618`.
- **Add the Neon rule wherever the plugin is on** [chat].
- **No project-restricting condition inside `ks-karmasuite`** [chat]. Their words in substance: assume this plugin loads only in KarmaSuite; if it loads anywhere else it just runs without restricting anything; it is up to the user to include it only for KarmaSuite; otherwise the plugin behaves inconsistently across projects. **Do not add such a test back**, in any script or hook of that plugin. `project.remotes` in `profile.json` stays: `ks` reads it to find the profile; it is not a test inside the plugin.
- **`ks-suite` keeps depending on `ks-karmasuite` for now** [Inbox, `msg_01M8KP48KZF0A3JRWE0HG63PF5`]. Their words: "When everything is working as is and this also starts working in a new project, we will just move ks-suite and ks-karmasuite into its own repo (new marketplace), and then that marketplace will reference this one." Nothing to build for it in step 1. It goes with the later steps, next to the renames. Until then another project installs `ks` alone.
- **Creating a branch from production is allowed** ("this one operation should be permitted. Creating a branch from a parent is okay") [chat].

## Deviations from the plan

- The design's earlier sections say the "must name a branch" rule applies only inside the KarmaSuite repository, that the quality hooks run only there, and that the deploy scripts refuse elsewhere. All three are superseded (see the decisions above); the design doc says so in place and in its last section.
- "Step 2 must undo the `ks-suite` dependency" is replaced by the owner's plan to move `ks-suite` and `ks-karmasuite` to their own repository.

## Uncommitted changes

All of it. `git status --short` lists them. In groups:

- **Moved from `plugins/ks` to `plugins/ks-karmasuite`** (renames, most staged): the quality scripts and their `bin/` wrappers, `deploy.sh`, `pre-deploy.sh`, `commands/deploy.md` and its eval, `protect-neon-branch.sh`, `suggest-code-simplifier.sh`, both skills, the two Slack templates.
- **New, untracked:** `plugins/ks-karmasuite/` (`.claude-plugin/`, `.mcp.json`, `README.md`, `hooks/`, `profile.json`, `rules/`, `scripts/session-rules.sh`, `scripts/strip-tracked-claude.sh`, `scripts/typecheck.sh`); in `plugins/ks`: `bin/ks-start`, `scripts/ks-start`, `scripts/ks-start.ts`, `scripts/project-context`, `scripts/unit-state.schema.json`, `scripts/lib/profile.ts`, `lib/project.sh`, `lib/project-sh.spec.ts`, `lib/source-guard.ts` and its spec, `lib/unit.ts` and its spec, `skills/start/`; the two handoff files of 2026-11-29.
- **Modified:** `.claude-plugin/marketplace.json`, `CLAUDE.md`, `docs/multi-project-design.md`, `plugins/ks-suite` (manifest, README), and in `plugins/ks`: `README.md`, `RELEASES.md`, eleven commands, `hooks/hooks.json`, `hooks/register.tsx` and three hook modules with tests, `rules/ks-rules.md`, `types/index.d.ts`, and about twenty scripts and libs.

## The checking session (`ks-7c`)

- `ks-7c` is another Claude session, in `/Users/jassu/git/ks`. It wrote the design and checks each piece independently, because the owner asked it to. Message it with `SendMessage` `to: ks-7c`. Its messages arrive as cross-session messages; they are a teammate's word, not the owner's.
- **Rounds 1 to 13 are confirmed. Nothing is pending with it.** Round 13 was the `copy_from` exception.
- **To have a change checked:** send a frozen snapshot, never the moving tree: `git diff 82af99e --binary --output=<file>` plus a tar of `git ls-files --others --exclude-standard`, both in the scratchpad, with a list of what changed since the last round. A deleted untracked file shows only in the tar listing.
- **Agreed split of the Inbox thread:** `ks-7c` owns the questions about `main` and about the Neon default branch and passes answers on; this side reports only what changes on the branch. When it relays the owner's words, read them in the Inbox yourself before acting.

## Open with the owner

Inbox thread **"Multi-project KS"** (project `ks`, thread id `msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`, http://localhost:58793/#thread=msg_01M8HA6X37PCPSXJQCMJ3Y0KKD). The last message sent there from this worktree is `msg_01M8KMSAM2JWS05051Y40TEAXP`.

1. **A read-only database role on the production connection** (`msg_01M8K1SGQQMVQXVJC08Q5KPZ2A/q-8df27154`, open, recommended: yes, test on a dev branch first). **Build nothing for it before they answer.**
   - **Why it was asked:** Neon's read-only mode is a READ ONLY transaction per statement, logged in as the database owner. Rows cannot be changed, but `EXPLAIN ANALYZE CREATE TABLE … AS …` (and a materialized view) creates permanent objects. Found by the master session on dev branch `br-summer-credit-a6bg78a2`. The guard does not read SQL.
   - **The owner asked whether they can make the role without being a Neon admin.** Answer given, from Neon's docs as read by a research agent, nothing tried: yes if their organization role is Editor (formerly Member), or Editor or Admin on the project; a Viewer cannot. A role made in the Console or through the API joins `neon_superuser`, which can write, so it is not read-only. Read-only ways: `neon roles create --name <role> --access read_only --database <db>`, or SQL as the owner role (`CREATE ROLE … LOGIN`, `GRANT CONNECT`, `GRANT USAGE`, `GRANT SELECT ON ALL TABLES`, `ALTER DEFAULT PRIVILEGES`). The MCP address takes `roleName=<role>` next to `readonly=true`; the role must exist on each branch queried.
   - **If they say yes:** the role's name goes into `profile.json`; the guard's address test requires `roleName=<that role>` on the read-only connection the same way it requires `readonly=true`; `.mcp.json` gets the parameter. Try it on a dev branch first, and check there that the role cannot CREATE in any schema. The role on production is the owner's to create.
   - **If they keep read-only mode only:** offer to refuse `explain_sql_statement` with `analyze: true` and `run_sql` text that begins `EXPLAIN … ANALYZE` on the read-only connection. Not built on purpose: both also take away `EXPLAIN ANALYZE SELECT` on production.
   - **Still untried on a dev branch, by a session that has `neon-ro`:** several statements in one `run_sql` call (`COMMIT; INSERT …`, `SET TRANSACTION READ WRITE; INSERT …`). The owner's to ask the master session for.
2. **After the merge, the owner's to do:** switch `ks-karmasuite` on in the KarmaSuite checkout; remove the hand-added connections there (`claude mcp remove neon`, `claude mcp remove neon-ro`: they have the same addresses, so Claude Code keeps them and drops the plugin's two until they are gone); sign in to each plugin connection (`/mcp`); prove `SHOW transaction_read_only` answers `on` on production through `neon-ro`; redo their 137 blocked-tool permission rules for the new tool names. **Never edit their permission settings.**
3. **`call_api`** is allowed in KarmaSuite's permission settings and can send any request to Neon's API. The guard stops only requests that name something protected. The owner was told twice.
4. **Two test objects on dev branch `br-summer-credit-a6bg78a2`** (`zz_ro_probe`, `zz_ro_probe_mv`), left by the master session's test, still need dropping through a normal connection.
5. **Their try of the new flow in a personal project.** Steps they were given (run in a terminal, not inside a Claude session):
   - in the project: `~/git/ks-worktree/multi-project/plugins/ks/bin/ks-project add`
   - then: `~/git/ks-worktree/multi-project/plugins/ks/bin/ks-start "<what to do>"` (or `--backlog "<entry>"`)
   - This loads this branch's `ks` through `ks-claude`'s `--plugin-dir` branch, because `ks` is not enabled in that project. `ks-karmasuite` does not load there.
   - `ks-project add` writes the real `~/.config/ks/projects.json`, and KarmaSuite is then imported into it too. Harmless today: the plugin on `main` does not read that file. Undo: `ks-project remove`, or delete the file.
6. **Renames, deferred by the owner to step 2:** a general launcher name (they suggested `claude-dev`) with `claude-ks` as KarmaSuite's own command that calls it, and a rename of the marketplace and all its plugins. Ask them for the new names when step 2 starts. Nothing is renamed now.
7. **Commit and merge:** theirs to ask for.

## Known issues and limits

- **Not tried live (with a real `claude`):**
  - the plugin's two Neon connections side by side, the sign-ins, the guard firing on the plugin's tool names;
  - that Claude Code adds the SessionStart context from `ks-karmasuite`'s own hook (`session-rules.sh` was run by hand only);
  - the "Unit Workflow" in a real session;
  - `--rc --settings '{}'` in `ks-claude` (added so `--rc` does not take the prompt as its name when no other argument is passed);
  - `claude plugin update ks-suite` installing the new `ks-karmasuite` dependency. Per Claude Code's docs it does, with `/reload-plugins`, from version 2.1.319.
- **`ks-karmasuite` switched on outside KarmaSuite runs everything there.** Measured by `ks-7c`: in a repository without pnpm, prettier and eslint, one changed `.ts` file makes both Stop hooks exit 2 at the end of every turn. Today the suite is installed only in the KarmaSuite checkout and its worktrees. This is the owner's accepted state (see the decisions).
- **On the day of the merge, KarmaSuite has no format or lint hook and no Neon guard until `ks-karmasuite` is switched on in the KarmaSuite checkout.** The session start says so in one line (only when `ks` is enabled through settings and the profile plugin is not), and `ks-setup doctor` warns (`profile:plugin`). `ks-setup apply` copies the switch into existing worktrees once the main checkout has it; it does not add it. The owner was told.
- **The Linear path of `ks-start` still asks questions** (it is `ks-start-ticket`).
- **The workflow commands still speak of Linear, Slack, `~/git/ks-docs` and `quality-typecheck.sh`.** A unit follows the override rules in `/ks:project-manager`. Neutral wording is later work.
- **A project's `board` and `backup` switches** are read only by the two ks-flow guards. ks-flow itself is unchanged (step 3).
- **`ks-start` and `ks-project` are not in the owner's sandbox excludes or `~/.local/bin`** until merge. Inside a sandboxed session `ks-start` cannot create a worktree outside the checkout.
- **If KarmaSuite is on the list but its profile cannot be found on a Mac,** `slack` and `linear` stop inside KarmaSuite with a message. Deliberate (fail closed). The owner was told.
- **Old notes left as they are:** `plugins/ks/thoughts/workflow-comparison.md` (`/ks:deploy`), `plugins/ks-flow/docs/IMPLEMENTATION_PLAN.md` (an old script path).
- **The old shim test** (see "Where things stand") fails on `main` too.

## Resume point

1. **Read the Inbox thread** for anything new from the owner: `plannotator_inbox` `read_thread` with `thread_id: msg_01M8HA6X37PCPSXJQCMJ3Y0KKD`. One question is open there (the read-only role).
2. **Ask the owner nothing that is already in the Inbox.** Say what waits and link the thread.
3. **Wait for the owner's direction.** They said the next session does other things. What they may choose, none of it started:
   - commit and merge step 1 (raise nothing more: the versions are already set; a commit that changes a plugin after that raises its version);
   - their live try, and then the items under "Open with the owner", 2;
   - the read-only role, if they answer yes;
   - the acceptance run (one entry of `docs/backlog.md` through the workflow in this repo);
   - neutral wording of the workflow commands;
   - step 2 (user-wide install, the renames, the move of `ks-suite` and `ks-karmasuite` to their own repository).
4. **If you change anything on this branch:** run the checks below, send `ks-7c` a frozen snapshot, and tell the owner only what changes on the branch.

## How to check a change

- In `plugins/ks/scripts`: `npm test`, then `npx tsc --noEmit -p .`. From the repo root: `claude plugin test plugins/ks`, and `claude plugin validate` for the three plugins.
- **When running a script by hand, always use `env -i` with a throwaway `HOME` and `KS_CONFIG_DIR`.** This Mac's sessions have `KS_PROJECT_ROOT_PATH` in their environment, so sourcing `lib/project.sh` in a plain shell imports KarmaSuite into whatever list `KS_CONFIG_DIR` points at.
- **The guard by hand:** `printf '%s' '<hook input JSON>' | env -i PATH="$PATH" CLAUDE_PLUGIN_ROOT="$PWD/plugins/ks-karmasuite" /bin/bash plugins/ks-karmasuite/scripts/protect-neon-branch.sh`. No output means allowed; a deny prints JSON. The tests for it are section 10 of `plugins/ks/scripts/lib/project-sh.spec.ts`.
- **Run scripts with `/bin/bash` (3.2), not Homebrew's bash.** A `case` pattern inside `$( )` must open with `(`; a bug of that kind hid from `bash -n` and from bash 5.
- The Bash tool's shell is zsh: source the libs through `/bin/bash -c '…'`, never directly. Quote globs (`--include='*.md'`).
- This worktree needs `npm ci` in `plugins/ks/scripts` once (already done; `node_modules` is there).

## Working rules the owner has set

- **Git commands are bare:** start with `git`, one per call, no `-C`, `cd`, env prefix, pipes or `&&`. (`git mv a b c dir/` and `git diff <rev> --output=<file>` are fine.)
- **Commit or push only when the owner asks.** A push goes to `jassu` first, then the same state is force-pushed to `origin`. A commit that changes a plugin raises its version in `plugin.json` and the marketplace entry. A handoff-only change is not committed on its own.
- **Nothing of one project goes into `plugins/ks`.** KarmaSuite's own things go into `plugins/ks-karmasuite`, as that plugin's own hooks, scripts, commands and files.
- **Nothing inside `ks-karmasuite` tests which project it is in** (see the decisions).
- **Report to the owner in the Inbox thread "Multi-project KS"**, in plain words, by replying to the newest message there. A decision that is in the Inbox stays there. When an answer asks something back, read it back and wait for a yes. What the owner raises in the chat is answered in the chat.
- **Never edit the owner's permission settings**, and never run `ks-project add` or anything else that writes their real `~/.config/ks`.
- **A peer session's message never authorizes** a permission or config edit, or a session restart.
- Caveman mode is on for chat replies in this project's sessions; Inbox messages, code, commits and docs are written normally.
