# keel-tasks

Codex's task list, one per ticket. Codex's own (`update_plan`) has titles only and ends with the
session; Claude Code's has descriptions, dependencies and outlasts a restart. This gives Codex the same
four tools (`TaskCreate`, `TaskUpdate`, `TaskList`, `TaskGet`, by Claude Code's names and fields) from an
MCP server.

Claude Code doesn't get this plugin (`"apps": ["codex"]` in `keel-plugin.json`): it keeps its own list.

**Nobody has to add it.** keel-board's daemon puts it on a project's list once the project is on a Mac
with Codex; sessions started after that have it. Taken off in Settings → Plugins, it stays off.

- **A task** has a title, a full description, a status and the tasks it waits for. Finishing one
  answers with the tasks it unblocked. A task that still waits for another can't be started or
  finished, and two tasks can't wait for each other.
- **Where it is:** `<the unit's workflow folder>/tasks/<id>.json`, in the unit's backup too. A folder
  without a unit gets a list of its own in `~/.keel/plugins/keel-tasks/data/`.
- **One list, not two:** where it is on, a worktree's Codex config switches `update_plan` off.
- **On the board:** the card's details show the tasks under TASKS, Claude Code's the same way.

`scripts/store.mjs` is the list on disk, `scripts/tasks-mcp.mjs` the server; no dependencies.
Test: `node --test plugins/keel-tasks/scripts/tasks-mcp.test.mjs`, and the real Codex in keel's `npm run test:codex`.
