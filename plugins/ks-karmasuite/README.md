# ks-karmasuite

KarmaSuite's **project profile** for the `keel` workflow: everything that is
KarmaSuite's own, kept out of the generic plugin.

**Switch it on in KarmaSuite only.** Nothing in this plugin checks which
project it is in: its hooks, its deploy scripts, its Neon connections and their
guard run the same wherever it is switched on. Keeping it to KarmaSuite is done
by where it is switched on, not by a test inside it.

| Part | What it holds |
|---|---|
| `profile.json` | What the `keel` plugin reads: the project it is for (its remote), its worktree folder, copies and setup, its rules files, its sources (Linear, Slack, Grain, Vercel) and its knowledge base. Also the Neon guard's data (`neon`) |
| `rules/karmasuite.md` | KarmaSuite's rules: coding conventions, Linear and Slack use, where the Slack templates are, how to deploy. Named in `profile.json` (`rules`), so the `keel` plugin adds them to a session's context in the KarmaSuite checkout and its worktrees |
| `rules/neon.md`, `scripts/session-rules.sh` | Which Neon connection to use, and how. The plugin's own SessionStart hook adds it to every session the plugin is switched on in, with the connections and the guard it describes |
| `.mcp.json` | The two Neon connections: `neon` (can write) and `neon-ro` (`?readonly=true`: Neon removes every write tool and runs SQL read-only) |
| `hooks/hooks.json`, `scripts/protect-neon-branch.sh` | The Neon guard: before a Neon MCP tool call, denies one that touches the protected (production) branch, unless it comes through the plugin's read-only connection; see "Neon: two connections and the guard" |
| `commands/deploy.md`, `scripts/pre-deploy.sh`, `scripts/deploy.sh` | `/ks-karmasuite:deploy`: list the commits in `main` not yet in `live`, post them, pull `main` into `live` and push. The scripts act on the main checkout of the repository the session is in |
| `slack-templates/` | The PR review request and the release announcement, with KarmaSuite's channels: plain files the rules point at |
| `hooks/hooks.json`, `scripts/quality-*.sh`, `scripts/typecheck.sh` | Format (Prettier) and lint (ESLint) the changed TypeScript files at the end of every turn; `quality-typecheck.sh` type-checks them on request |
| `scripts/strip-tracked-claude.sh` | Removes the repository's tracked `.claude` files before and after a worktree is made |
| `skills/` | `add-page-ai-chat`, `create-report-agent` |

## How it is used

- **The profile** is read by the `keel` plugin's scripts, for a project on this
  Mac's list (`keel-project add`) whose remote it names. That needs no install:
  `keel` finds this folder beside itself, or in any known marketplace's copy of
  its repo (this one's: karmasuite).
- **Everything else** (format and lint, the Neon guard, the deploy command, the
  skills) is this
  plugin's own and is loaded by Claude, so the plugin must be switched on in
  the KarmaSuite checkout. `ks-suite` depends on it, so
  `claude plugin update ks-suite@karmasuite` and `/reload-plugins` bring it in.
  When it is not switched on, a session in KarmaSuite says so in its first
  lines and `keel-setup doctor` warns (`profile:plugin`): until then neither the
  Neon guard nor the format and lint hooks are running.

## Format, lint and type check

- `quality-format.sh` and `quality-lint.sh` are this plugin's Stop and SubagentStop hooks. Each fixes what it can, then checks; a failed check exits 2, so Claude goes back and fixes it.
- `quality-typecheck.sh` is not a hook (too heavy for every turn): it is on PATH in a session, and agents run it once per phase.
- All three look only at the changed `.ts`/`.tsx` files (staged, unstaged, untracked, and everything on the branch against `main`), in the repository the session is in.

**`.quality-ignore`** — optional file in the target repo root that excludes paths from that set. One pattern per line, matched as a fixed substring against the repo-relative path; `#` comments and blank lines ignored:

```
# broken on main since KAR-9999, tracked separately
apps/www/src/legacy/report-builder.tsx
```

Use it only for files that are *already* failing on the main branch — otherwise a one-line comment edit pulls them into the changed set and fails the hook for whoever touched them. It suppresses real errors rather than fixing them, so keep the list short and justify every entry.

## Neon: two connections and the guard

**The connections.** Switching the plugin on brings both (`.mcp.json`); nothing
is added by hand.

| Connection | Tools are named | Production branch | Other branches |
|---|---|---|---|
| `neon` (can write) | `mcp__plugin_ks-karmasuite_neon__…` | refused by the guard, reads too | allowed |
| `neon-ro` (`?readonly=true`) | `mcp__plugin_ks-karmasuite_neon-ro__…` | allowed; Neon keeps it read-only (one known exception below) | allowed, the same way |

- **Sign in once per connection:** `/mcp`, pick `plugin:ks-karmasuite:neon`,
  then `plugin:ks-karmasuite:neon-ro`. Claude Code keeps a sign-in per address,
  and the two addresses differ.
- **Prove the read-only one, once, after signing in:** through `neon-ro`, on
  the production branch, `SHOW transaction_read_only` must answer `on`. The
  guard reads the connection's address; that Neon honours it is Neon's part
  (with OAuth the mode is fixed at sign-in).
- **Remove a Neon connection added by hand** (`claude mcp remove neon`,
  `claude mcp remove neon-ro`, in the checkout it was added in). Claude Code
  treats a plugin's connection with the same address as a hand-added one as a
  duplicate and keeps the hand-added one, under its old tool names. The guard
  counts every connection that is not the plugin's own as one that can write,
  so production stays refused there, reads included.
- **Permission rules name tools:** rules written for `mcp__neon__…` do not
  match the plugin's tool names and have to be written again for them.

**The guard** (`scripts/protect-neon-branch.sh`, a PreToolUse hook) runs for
every MCP server with "neon" in its name. What it protects is data under `neon`
in `profile.json`. It denies a call when:

1. **It touches production on a connection that can write.** An id of
   `protected_branches` or `protected_computes` stands anywhere in the
   arguments (under any name, in a list, inside `call_api`'s path), and the
   connection is not the plugin's read-only one. Read-only means: the tool is
   this plugin's, and that server's address in this plugin's `.mcp.json` is
   `https://mcp.neon.tech/…` with `readonly=true` exactly once. Not its name,
   and not a settings file.
2. **It changes the production project as a whole.** One of `project_tools`
   that names a project of `protected_projects`; or one of `api_tools`
   (`call_api`) with a method other than GET or HEAD whose path is that project
   and does not go on to one of its branches or computes, or has a `..` step.
3. **It names no branch.** One of `require_branch` without its branch argument:
   Neon then picks the branch itself (the default branch; for a snapshot, its
   source branch), and that may be production. Likewise one of `project_tools`
   without `project_id`.
4. **`profile.json` cannot be read** (missing, not valid JSON, or a `neon` that
   is not an object): every Neon call is refused and the file is named, so a
   bad edit does not switch the guard off silently.

Every rule applies wherever the plugin is switched on, in any folder, to every
Neon connection: the connections come with the plugin, and the whole guard
comes with them. So where the plugin is on in another project, a Neon
connection added by hand there also has to name its branch.

**Allowed on purpose: a new branch made from production** (`create_branch`).
It copies production into a new branch and does not change production. Both
forms pass: with no parent named (Neon then takes the default branch), and
with production named as `parent_id`. That second form is the one exception to
rule 1, written as data: `copy_from` in `profile.json` names the tool and the
argument in which a protected branch may stand. Production's id anywhere else
in that call is still refused. The new branch holds a full copy of
production's data, which `neon` can then read and change.

**The read-only connection may name any branch.** Neon keeps it read-only
(with the one known exception under "What 'read-only' does not stop"), so the
guard does not keep it from any branch; only the connections that can write
are kept off production. Comparing a dev branch with production
(`compare_database_schema`) therefore goes through `neon-ro`: on `neon` the
call names production and is refused.

**Production's ids** (`profile.json`, given by the owner on 2026-11-29): the
branch `br-round-breeze-217777`, its compute `ep-young-night-859618`, the
project `shiny-king-488253`. A compute added to production later (a read
replica, say) has its own `ep-…` id and must be added to
`protected_computes`: until then it can be restarted or deleted by that id
without the guard seeing it.

**What "read-only" does not stop** (tried on a dev branch through `neon-ro`,
2026-11-29, Postgres 15):

- Neon's read-only mode is a READ ONLY transaction around each statement. The
  role it logs in as is the database owner, and the compute is the normal
  read-write one. Nothing in the database itself refuses a write.
- Changing or deleting existing rows is refused (INSERT, UPDATE, DELETE, MERGE,
  a writing CTE, `SELECT … FOR UPDATE`, `nextval`), also under
  `EXPLAIN ANALYZE`.
- **New objects can be created:** `EXPLAIN ANALYZE CREATE TABLE … AS SELECT …`
  and `EXPLAIN ANALYZE CREATE MATERIALIZED VIEW … AS …` succeed and leave a
  permanent table or view, which the read-only connection cannot drop again.
  That can copy rows into a new table and use disk.
- `ANALYZE <table>` runs: it rewrites planner statistics, not rows.
- Not tried: several statements in one call (`COMMIT; …`,
  `SET TRANSACTION READ WRITE; …`), `COPY`, functions with side effects.

The guard does not read SQL, so it stops none of these. What would is a
read-only database role on that connection: then the database refuses, not the
transaction.

**Limits.** It guards against accidents, not against someone hiding an id.

- A Neon server whose name has no "neon" in it is not guarded.
- `call_api` can send any request to Neon's API: only requests that name
  something protected are stopped.
- An id written with percent-escapes is not recognised.
- A compute id inside a pooled host name (`ep-…-pooler.…`) is not recognised:
  `-` counts as part of an id. No Neon tool takes a host name or a connection
  string as an argument today.

See `plugins/keel/scripts/README.md`, "Profiles", for every field of
`profile.json` and how to write one for another project.
