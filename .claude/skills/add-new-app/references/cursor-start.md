# Starting point for Cursor, now Grok Build

What was known on **2027-01-01**. **Nothing here was tried on the real app.** Most of it comes from one short look at documentation pages that day, made for another question (whether Cursor has a task list). Treat every line as a lead for stage 1, and replace this file's content with a pointer to `docs/grok-support.md` once the research exists.

The backlog entry "Make Keel work in Cursor and Gemini CLI too" in `docs/backlog.md` is the user's note on this work.

## Settled: the app is the Grok Build CLI, command `grok`

**The user's decision (2027-01-01): "by Cursor CLI, I mean Grok Build CLI, the latest one".** Don't ask which app again. Cursor is now Grok Build: Cursor's CLI docs redirect to Grok Build's. Not the targets: the editor and its agents window, and the legacy `cursor-agent`.

**It is on Mac A** (seen 2027-01-01, late evening): `~/.local/bin/grok`, a link to `~/.grok/bin/grok`, which leads to `~/.grok/downloads/agent-host-2.0.31-macos-aarch64`; `agent`, `agent-host` and `gork` are the same program. `~/.grok/auth.json` is there, so the user seems signed in; not started or measured yet. Mac B wasn't looked at. Updating the desktop app (`/Applications/Cursor.app`) doesn't bring the CLI, and that app's own `grok-build` command opens the editor.

**Read its guide on disk first:** `~/.grok/docs/user-guide/*.md`, 29 pages that came with the install, so they should match the installed version: hooks (10), plugins (09), skills (08), project rules (12), sandbox (18), permissions (22), plan mode (19), sessions (17), headless (14), status line (25), config (05, 26). Pages 05, 08, 09, 10, 12, 14, 17, 18, 22 and 26 mention `.claude/`: read there what it loads of another app's files. Never read `auth.json`.

Read in the docs on 2027-01-01, not tried:

- **Install:** `curl -fsSL https://x.ai/cli/unified/install.sh | bash`. It "adds `grok` to your `PATH`"; where the program lands isn't said (`keel setup` and the daemon need to know: their PATH is bare).
- **Or move the legacy CLI over:** `cursor-agent update --channel grok` (changelog, 2.0.5). Since 2.0.9 the installer makes a `cursor-agent` command when that name is free, so **that name may be either program**: tell them apart by version, never by name.
- **Sign in:** `grok` opens the browser at its first start. **Update:** `grok update`. **Version:** `grok about` (changelog, 2.0.9). Newest seen: 2.0.31 of 2026-12-29; 2.0.5 was of 2026-11-30, so nearly a release a day: write the version beside every measurement.
- **Other traits:** a `config.toml` with `[mcp_servers]` tables, `grok mcp add`, it also reads `.cursor/mcp.json`; a headless mode; `grok acp`, a protocol for driving it from outside; `grok --resume <id>`.

For the registry: **the app's id, its product name and its command may all differ** (`cursor` opens the editor). `lib/apps.sh` assumes the command is named like the id (`registry.md`). My pick, to confirm with the user among the stage 3 questions: id and command `grok`, name "Grok Build".

### The docs pages

The addresses were seen as links on the overview page; only the overview pages and the first part of the changelog were opened. Base: `https://docs.grok.com/build/`.

| Topic | Page |
|---|---|
| Overview, install | `overview` |
| Hooks | `features/hooks` |
| Plugins, skills, marketplaces | `features/skills-plugins-marketplaces` |
| Rules, `AGENTS.md` | `features/project-rules` |
| MCP | `features/mcp-servers` |
| Permissions; sandbox | `features/permissions`; `features/sandbox` |
| Plan mode; subagents; sessions | `features/plan-mode`; `features/subagents`; `features/sessions` |
| Headless | `cli/headless-scripting` |
| Every setting, custom models | `settings/reference`, and `#modelid` there |
| What 2.0 changed | `whats-new`; the changelog is `https://grok.com/product/build/changelog` |

The table below was filled partly from pages about the editor and partly from the terminal agent's. Check which one a line is about before you use it.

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
| A model that isn't the maker's | **Yes, says its guide** (`11-custom-models.md`, 2.0.31, skimmed, not tried): `[model.<name>]` with `base_url` in `~/.grok/config.toml`, with sections for OpenAI's Chat Completions and Responses, Anthropic, and a local OpenAI-compatible server. So the fake-model rung looks possible | Try it first, in a throwaway `GROK_HOME`: it decides how everything else is tested. Whether it starts without a sign-in then |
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
