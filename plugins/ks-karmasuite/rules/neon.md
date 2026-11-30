# Neon: which connection to use

Rules for KarmaSuite's Neon database. The ks-karmasuite plugin adds them to
every session it is switched on in (its own SessionStart hook), together with
the two connections and the guard they describe.

Two Neon connections come with this plugin. The production branch is `br-round-breeze-217777`, in project `shiny-king-488253`. Pick the connection by what you are doing:

| What you are doing | Connection | Its tools are named |
|---|---|---|
| Reading or writing a dev branch | `neon` | `mcp__plugin_ks-karmasuite_neon__…` |
| Reading production | `neon-ro` | `mcp__plugin_ks-karmasuite_neon-ro__…` |
| Comparing a dev branch with production (`compare_database_schema`) | `neon-ro` | the same |
| Making a new dev branch from production (`create_branch`, with production as `parent_id` or no parent named) | `neon` | `mcp__plugin_ks-karmasuite_neon__…` |
| Changing production | none: tell the user what should change | |

- **`neon` can write, and is refused for the production branch, reads too.** Do not try production on it. The one thing it may do with production is copy it into a new branch (`create_branch`).
- **`neon-ro` is read-only on Neon's side and may read any branch.** Use it only when the task needs production's data or schema; for everything else work on a dev branch through `neon`.
- **On `neon-ro`, send only reads:** `SELECT`, and `EXPLAIN` of a `SELECT`. Never `EXPLAIN ANALYZE` of a statement that creates or changes something (`CREATE TABLE … AS`, a materialized view): Neon's read-only mode lets that one through, and it leaves a permanent object on production.
- **Always name the branch:** pass `branch_id` (for `restore_snapshot`: `target_branch_id`), on both connections. A call that names no branch is refused, because Neon would pick the default branch itself.
- **A refused call says why.** Do not look for another way around it (another tool, `call_api`, another connection): tell the user.
