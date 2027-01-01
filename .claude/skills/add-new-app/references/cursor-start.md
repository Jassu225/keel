# Starting point for Cursor

What was known on **2027-01-01**. **Nothing here was tried on the real app.** Most of it comes from one short look at documentation pages that day, made for another question (whether Cursor has a task list). Treat every line as a lead for stage 1, and replace this file's content with a pointer to `docs/cursor-support.md` once the research exists.

The backlog entry "Make Keel work in Cursor and Gemini CLI too" in `docs/backlog.md` is the user's note on this work.

## First thing to settle: what "Cursor" is now

- On 2027-01-01 the documentation pages under Cursor's own site answered with redirects to Grok Build's documentation, and Cursor's changelog page said that Cursor is now Grok Build. The original Cursor pages were not read.
- **Unknown:** whether the app the user means is the editor, its terminal agent, or Grok Build's terminal agent; which of them the user has and is signed in to; what the product is called in their account.
- **Do:** find the current official docs by searching, read the changelog back to the change of name, and then **ask the user which app and which surface they want Keel in** before researching further. This is a real question for them, and the first one.

## Two surfaces

Read in the docs, not tried:

- **An editor window with agents.** It reads MCP servers from `.cursor/mcp.json` in the project and in the home folder.
- **A terminal agent**, command `grok`. Its config is a `config.toml` with `[mcp_servers]` tables and a `grok mcp add` command; it also reads `.cursor/mcp.json`. It has a headless mode, a protocol for driving it from outside (ACP), and `grok --resume <id>`.
- **An older terminal agent**, `cursor-agent`, is called "legacy" there; its docs were not read. On 2027-01-01 this Mac had the editor (`/Applications/Cursor.app`, `cursor` on PATH) and `cursor-agent` in `~/.local/bin`, and no `grok`; whether `cursor-agent` still works, or is the one to use, is unknown.

Keel starts sessions from a launcher in a terminal window, so the terminal agent is the likely target. Note for the registry: **the app's id, its product name and its command may all differ** (`cursor` on PATH opens the editor). `lib/apps.sh` assumes the command is named like the id (`registry.md`).

## What the docs said, by part of Keel

| Part | Read in the docs (2027-01-01) | Not known |
|---|---|---|
| Plugins | Two formats. "Agent Plugins": a root `plugin.json` with the schema line `https://agent-plugins.org/schemas/1.0.0/plugin.schema.json`, carrying skills and an `mcp.json` only. A fuller format: `.cursor-plugin/plugin.json`, adding rules, commands, hooks and agents. Local plugins for testing go under `~/.cursor/plugins/local`; a symlink that points outside it is skipped. The plugin-root variable is `${CURSOR_PLUGIN_ROOT}` | Whether there is a marketplace from git; whether a plugin can be on for one project only; how a version change is noticed |
| The same schema as Codex | Keel's root `plugin.json` files (written for Codex) already carry that schema line | **An inference, untested:** the skills might load as they are. The MCP servers probably would not (Keel's `.mcp.json` files use `${CLAUDE_PLUGIN_ROOT}`). Whether a root manifest and a `.cursor-plugin/` one can sit side by side, and which wins, is open; in Codex the root one won and cost a plugin its MCP servers. Measure this first: it decides how much is free |
| Hooks | A docs page exists | Everything: the events, their input, what a hook may answer, approval |
| Rules, project instructions | Pages for rules and for `AGENTS.md` exist | Sizes, order, whether `CLAUDE.md` is read |
| Plan mode | Blocks the edit tools, except for Markdown files, until the plan is approved, in subagents too; shell and MCP calls follow the permission mode | Who can switch it; whether a hook sees it. Keel's plan is a Markdown file in the unit's folder, so this may fit well |
| Task list | The terminal agent has a to-do list: pending, in progress, completed, cancelled; kept per session and restored when the session is resumed. No dependencies or descriptions were mentioned, and no way to switch it off. The editor's list was not described | Whether it survives a new session (Keel's phases each start one). If not: keel-tasks, which needs the app added to its `"apps"` and a real per-app filter (`registry.md`) |
| MCP | Stdio servers are supported; tools ask for approval by default | How to pre-approve Keel's own; where a plugin's server starts and with which environment |
| Sandbox, permissions | A docs page exists | Everything |
| Subagents | Exist (plan mode applies in them) | Clean context, limits, events |
| Sessions | Resume by id | Where session files are; names; a way to wake an idle session (ACP may be it) |
| A model that isn't the maker's | A separate web search on 2027-01-01 (one pass; only a search summary of the maker's forum thread "Cursor CLI - Custom endpoint and api key support" was seen, not the thread) found no setting for a custom model endpoint in the terminal agent, only an open request on the maker's forum and a third-party relay | Confirm. If true, there is no fake-model rung: `testing.md`, "If the app can't take another model" |
| Reading other apps' files | A search summary of its changelog (2027-01-01, not read) speaks of compatibility with Claude Code's hooks | What it loads from a checkout set up for Claude Code and Codex: likely the first surprise. `inventory-system.md`, "Beside the other apps' files" |
| Skills in a shared folder | Plannotator installs one set of skills into `~/.agents/skills`, which (per its source, read 2026-12-17) Codex, Gemini CLI, Cursor and others read | Whether that is still so, and whether Keel wants it: Keel's skills must load only where Keel is switched on |

## What Plannotator does there

Not looked at. Plannotator was the worked example for Codex (a core, a folder per app, one manifest per app), and it is required by Keel (the plan review and the Inbox). Read first whether it supports this app: its plan review hook, its Inbox connection, its installer. On 2026-12-24 Keel's Plannotator setup connected the Inbox to Claude Code and Codex only (`plugins/keel/scripts/external/plannotator.sh`).

## Gemini CLI

Nothing was researched. The only facts: the user named it with Cursor as a target on 2026-12-17; Plannotator's source had a folder for it; another multi-app skill set (Superpowers 7.0.2, seen 2026-12-23) had a page of tool names for it.

## What the user has said about this work

- The agent leads: it does the research and the building from how Keel works, and asks only real doubts.
- For the task list: use the app's own if it is good enough, else keel-tasks.
- Keel's shape should be checked against Cursor and Gemini CLI before it is fixed: a core that knows no app, an adapter per app.
- Keep the system simple.
