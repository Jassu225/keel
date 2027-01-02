# Keel in the Grok Build CLI: research

**Status** (2027-01-01): stage 1 of 8, research; first full pass done, reviewed once by an independent agent that ran the trials again, and corrected.
App: Grok Build, command `grok`, version 2.0.31, the `[unified]` build (measured on Mac A).
Done: turns with a stand-in model; hooks, rules, skills, subagents, an MCP server, worktrees, permission rules, the full-screen app in a pseudo-terminal; the column in `apps-compared.md`.
Next: the `?` cells and "Not known yet" below; then the fit decision (stage 2).
Waiting on the user: nothing.
External marketplaces: asked 2027-01-01, not now.
Not releasable yet: nothing of Keel is built for it.

## How it was checked

Every run had a throwaway `HOME` and `GROK_HOME` and a scratch git repository. Of the person's `~/.grok` only the guide (`docs/user-guide`) and the program were used. **No real Grok model and no account was used:** Grok's own setting for a custom model (`[model.<name>]`, `base_url`, guide page 11) pointed at a small local script that gives fixed answers and records what it was sent. So what Grok sends, runs and refuses is measured; how its real model behaves is not. The kit is `plugins/keel/scripts/grok-test/` (`run.sh`, `tui.py`, `shape.sh`, the logging plugin `trial/`). It doesn't run inside Claude Code's sandbox, which refuses the local socket of Grok's background service.

Two limits hold for every result here. The guide describes two routes, a daemon route and a shell route, which differ in many places; only the daemon route (this build's) was run. Versions that start with `2.` are the new, unified CLI; an older line still exists (docs). And the guide says the tools and prompt can depend on how the model is served, so Grok's own model may be offered others than the stand-in was. One early sandbox trial also left the throwaway folders: it tried to write one probe file in the person's real `~/git`, and the run without a sandbox created and deleted it.

## What shapes the work

1. **Grok is close to Claude Code, with exceptions that fail quietly.** Plugins, `hooks.json`, `SKILL.md`, `.mcp.json`, `CLAUDE.md` and `${CLAUDE_PLUGIN_ROOT}` are read as they are, and a hook's input has Claude Code's field names beside Grok's (measured). Not as they are: `SessionStart` matchers (Grok's sources are `new` and `load`, so Keel's `startup|resume|clear|compact` never match), the events `PermissionRequest`, `Elicitation` and `WorktreeCreate` (each a load error, the rest loads), and the tool names in hook input (measured).
2. **A start hook can't give the model text.** What `SessionStart` and `UserPromptSubmit` hooks add never arrived, in six output forms, from four places, headless and full-screen (measured). `--rules` does it: 30,000 characters arrived whole in the system prompt and stayed there after `/compact`. Its limits (measured): a subagent doesn't get it, and a resumed session keeps the text it started with, even when `--rules` is given again. New rules need a new session.
3. **"On in one project only" needs no copy and no install.** `[plugins] paths` in a worktree's `.grok/config.toml` can name a plugin folder, `~/…` and a `current` link included; it loads there and not in the main checkout (measured, skill and hooks; MCP server too in the review). So it can point at Keel's own copy. Conditions: the folder is under the home folder, not in `~/.grok/plugins/`, and the project is trusted. `[plugins] enabled` is the other way, and works only for a plugin inside the repository's `.grok/plugins/` or `.claude/plugins/`.
4. **It loads Claude Code's plugins that are on for the whole user**, with their hooks (measured in a session with a stand-in plugin). One that is off for the user and on in a project, or installed for a project, is not loaded, so Keel's normal setups are left alone. Turning off Grok's Claude Code switches doesn't stop it; `[plugins] disabled` does. Such a copy wins over a plugin of the same name from `paths`. Any other plugin a person has on for the user in Claude Code runs its hooks in Grok too. Keel's real hooks were not run in Grok: a throwaway home doesn't keep them from the real board's launchd job.
5. **An idle session can be woken.** A background command that ends starts a new turn (measured, full-screen). That could carry messages and the master's requests without a daemon watcher. Such a turn has no `UserPromptSubmit`.
6. **Subagents need care.** `explore` was offered Write, StrReplace and Delete, and they worked (measured), though the guide and the web docs say it cannot edit (the web page: no shell either). In a subagent `GROK_SESSION_ID` is the subagent's own id, and `UserPromptSubmit` and `SessionEnd` fire for it. Anything of Keel keyed on the session id, or that takes `SessionEnd` for the end of the ticket's session, must look at `agent_type`.
7. **Nothing warns when a guard is missing.** In an untrusted folder no plugin loads, with exit code 0 and no message; a hook whose program is missing is skipped. `"failClosed": true` on a hook makes the call refused instead (measured). A changed hook runs without a new approval: no Codex-like trap, and no protection either.

## Details worth keeping

| Fact | How known |
|---|---|
| `SessionStart`, `UserPromptSubmit`, `PreToolUse`, `PostToolUse`, `SubagentStart`, `SubagentStop`, `Stop`, `SessionEnd`, `Notification` (`task_complete`) ran | measured |
| `PreToolUse` can deny, with the reason shown to the model; `PostToolUse` can add a note; `Stop` can hold the turn's end | measured |
| `PermissionRequest` is unknown: that entry is skipped with an error, the rest of the file loads | measured |
| A hook or MCP server whose program isn't found fails silently in a headless run, unless the hook has `failClosed` | measured |
| `Stop` also runs at the session's end, with `reason: shutdown` and `stop_hook_active: false`, before or after `SessionEnd`; a script must not take it for a turn's end | measured |
| Tool names in hooks differ from the model's: `run_terminal_command` for `Shell`, `spawn_subagent` for `Task`, `probe__ping` for an MCP tool. Matchers accept Claude Code's names (`Bash`, `Read`, `AskUserQuestion`) | measured |
| `UserPromptSubmit` also runs for a subagent's prompt, with its own session id and an `agent_type` | measured |
| A skill typed with hyphens (`/trial:long-one`) is put whole into the prompt, `$ARGUMENTS` filled in, cut near 100 KB. With `_` it is not recognised and stays plain text. A skill the model chooses itself it opens with Read | measured; the last: its instructions, session |
| An MCP server starts in the worktree, with `HOME`, `PATH` and little else | measured |
| Commands get `GROK_SESSION_ID`, `GROK_AGENT=1`, `CURSOR_AGENT=1`, and both `NO_COLOR` and `FORCE_COLOR`, pagers set to `cat`: to strip before another session starts from there | measured |
| `active_sessions.json` has each open session's id, pid, process start and folder; the entry goes when the window closes | measured |
| `grok -r <id>` goes on with the whole conversation, also after `agent-host/sessions/<id>` was moved away and back; without that folder the id is not found | measured |
| `--allow "Bash(keel *)"` lets through `keel x`, with a heredoc, `2>&1` or `< file`, `keel x && keel y`, and `env`, `command`, `nice` or `time` before it. Not: bare `keel`, `./keel`, a full path, `cd . && keel`, `X=1 keel`, `keel … \| cat`, a redirect to a file, `$(…)`, `bash -c` | measured |
| The rule runs whichever `keel` is first on `PATH`. A command that changes `PATH` asks, also with an allow rule for `export`; once let through, the change holds for later commands | measured |
| A `deny` rule held against a full path, `env`, `bash -c`, `X=1` and a chain, under `--always-approve` too; not for the command with no argument | measured |
| A headless run stops at the first command that would ask, with exit code 0 | measured |
| The sandbox is off by default. In the `workspace` profile `ps` is refused, and so was a write outside the project and the temp folders | docs (18); measured |
| Trust given in the main checkout held in its linked worktree | measured |

## Settings and plugin files

Everything Keel would put in place. Nothing of it is built; the use of each is a proposal.

**Plugin files.** Grok needs no file of its own.

| File | Claude Code | Codex | Grok |
|---|---|---|---|
| Manifest | `.claude-plugin/plugin.json` | root `plugin.json` | Root `plugin.json`, optional. All 8 Keel plugins pass `grok plugin validate` unchanged (measured) |
| Marketplace list | `.claude-plugin/marketplace.json` | `.agents/plugins/marketplace.json` | `.grok-plugin/marketplace.json` or Claude Code's (docs). A copy of the repository was added unchanged, 8 plugins listed (measured). Not needed with `[plugins] paths` |
| Hooks | `hooks/hooks.json` | `codex/hooks.json`, in `~/.codex` | `hooks/hooks.json`, the same file as Claude Code: its matchers and unknown events must be settled first (finding 1), and each hook must learn which app it runs in |
| Skills | `skills/` | `skills/` | `skills/` (measured) |
| MCP servers | `.mcp.json` | a table per worktree | `.mcp.json` (measured with the trial plugin). `keel-tasks` is for Codex only today: whether Grok gets it is open |
| Rules | `rules/`, by the launcher | `rules/`, by a hook | `rules/`, by the launcher's `--rules`; a page `rules/grok.md` |

**Settings.** In a file called "project" below, `.grok/config.toml` of the worktree.

| Need | Key | Where | How known |
|---|---|---|---|
| A plugin on in one project only | `[plugins] paths` | project, trusted | measured |
| Keep out a copy that is on in Claude Code | `[plugins] disabled` | project or user | measured by name; together with `paths` for the same name: not tried |
| Let `keel`, `linear`, `slack`, `grain` run | `[permission] allow`, or `--allow` | project or user; flag | the flag measured; the key docs |
| Never run `security` | `[permission] deny`, or `--deny`; `security` with and without an argument | project or user; flag | the flag measured; the key docs |
| Ask before `gcloud`, `vercel` | `[permission] ask` | project or user | docs |
| Sandbox | none needed while it is off. For a person who turns it on: a profile in `sandbox.toml` with `read_write` for the folders Keel writes. One command can't be let out, so Keel's commands must work inside it | user; a project's `.grok/sandbox.toml` can only add names | docs |
| Keep tokens from commands | Keel's own cleaning of the environment; `[shell_environment_policy]` could add to it, but hooks, MCP servers and the status line get Grok's whole environment either way | user | docs |
| Status line | `[ui.status_line]` `type = "command"`, `command` | user only: a project's file gives only `[mcp_servers]`, `[plugins]` and `[permission]` | docs (web) |
| Folder trust | once per repository, holds in its worktrees; or `--trust` | the person; flag | measured |
| Keel's rules | no setting: `--rules` | launcher | measured |
| Updates | nothing for plugins used through `paths`; `cli.auto_update` is the person's | user | proposed |

Permission rules are read once, when a session starts (docs).

## Not known yet

Can be tried with the kit:
- `[plugins] paths` beside a user-wide copy of the same name that is `disabled`.
- `git commit` in a worktree under the `workspace` profile, with the repository outside `/tmp`.
- The `[permission]` keys in a project's file (the docs allow them).
- An MCP server asking for input. (Docs: todos come back with a resumed session; `allowed-tools` grants and restricts nothing.)
- How an update reaches an open session; what is left running after one ends.
- How a session is named from outside (`/rename` typed in it works); how keel-master loads for one session (`--plugin-dir` gives only its hooks; a folder of its own with `paths` may do it).
- How a changed `PATH` can be kept from Keel's allow rule.

Need a real model or the person: how well the real model follows the skills; whether `explore` is offered the edit tools there too; plan mode's review, the question dialog and the status line on the screen; Remote Control; cloud sessions.

Need reading: Plannotator's own support (its program lists Grok as an Inbox host; its guide names Cursor); what the existing code would harm in Grok (the greps of the skill's `registry.md`).

## From the web docs (read 2027-01-01, not tried)

- **Remote Control is for a phone or tablet**, paired by a code, with a sign-in; one computer can't control another, and no flag turns it on at the start. So it is no route between sessions: auto-mode's questions to the master need keel-messaging, as in Codex.
- **Agents message each other only inside one session.** There is no app route to another session.
- **Grok's own worktrees** (`-w`) are removed after seven days when they hold no uncommitted or unpushed work. Never use `-w` for a ticket.
- `--output-format json` gives a script the session's id.

## Sources

- The guide that came with 2.0.31: `~/.grok/docs/user-guide/`, pages 05, 07 to 12, 15 to 19, 22, 25 and 26, in part.
- The terminal CLI's docs, in part: https://docs.grok.com/build/overview and its pages (the page at `/build/` is the desktop app's).
- Changelog per version: `https://x.ai/cli/changelogs/<version>.external.md`; 2.0.25, 2.0.30 and 2.0.31 opened.
- The source is public: https://github.com/xai-org/grok-build. Only its README was read; the place to settle what neither the guide nor a trial does.
