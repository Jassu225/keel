# Keel in the Grok Build CLI: research

**Status** (2027-01-02): stages 1 (research) and 2 (a mark in every cell) of 8 done, but for what needs a real model or the person; reviewed once by an independent agent that ran the trials again, and corrected. The trials of 2027-01-02 came after that review.
App: Grok Build, command `grok`, version 2.0.31, the `[unified]` build (measured on Mac A).
Done: turns with a stand-in model; hooks, rules, skills, subagents, an MCP server, worktrees, permission rules, the full-screen app in a pseudo-terminal; the column in `apps-compared.md`.
Answered by the user 2027-01-02 (stage 3): fix the guards now (built, keel 2.61.1); the first version is one ticket through all four phases; Codex's parts become shared as Grok needs them, Codex tested after each step; a few short turns with the real model before the plan.
Those turns ran (below).
The plan, `grok-v1-plan.md` (stage 4): approved 2027-01-02.
Stage 5 (build): steps 1 to 7 of the plan are built on branch `grok-v1`. Next: step 8, the real tries.
Waiting on the user: nothing.
External marketplaces: asked 2027-01-01, not now.
Not releasable yet: of Keel, only the refusals below are built for it.

## How it was checked

Every run had a throwaway `HOME` and `GROK_HOME` and a scratch git repository. Of the person's `~/.grok` only the guide (`docs/user-guide`) and the program were used. **No real Grok model and no account was used, but for the three turns under "With the real model":** Grok's own setting for a custom model (`[model.<name>]`, `base_url`, guide page 11) pointed at a small local script that gives fixed answers and records what it was sent. So what Grok sends, runs and refuses is measured; how its real model behaves is not. The kit is `plugins/keel/scripts/grok-test/` (`run.sh`, `tui.py`, `shape.sh`, the logging plugin `trial/`). It doesn't run inside Claude Code's sandbox, which refuses the local socket of Grok's background service.

Two limits hold for every result here. The guide describes two routes, a daemon route and a shell route, which differ in many places; only the daemon route (this build's) was run. Versions that start with `2.` are the new, unified CLI; an older line still exists (docs). And the guide says the tools and prompt can depend on how the model is served, so Grok's own model may be offered others than the stand-in was. One early sandbox trial also left the throwaway folders: it tried to write one probe file in the person's real `~/git`, and the run without a sandbox created and deleted it.

## What shapes the work

1. **Grok is close to Claude Code, with exceptions that fail quietly.** Plugins, `hooks.json`, `SKILL.md`, `.mcp.json`, `CLAUDE.md` and `${CLAUDE_PLUGIN_ROOT}` are read as they are, and a hook's input has Claude Code's field names beside Grok's (measured). Not as they are: `SessionStart` matchers (Grok's sources are `new` and `load`, so Keel's `startup|resume|clear|compact` never match), the events `PermissionRequest`, `Elicitation` and `WorktreeCreate` (each a load error, the rest loads), and the tool names in hook input (measured).
2. **A start hook can't give the model text.** What `SessionStart` and `UserPromptSubmit` hooks add never arrived, in six output forms, from four places, headless and full-screen (measured). `--rules` does it: 30,000 characters arrived whole in the system prompt and stayed there after `/compact`. Its limits (measured): a subagent doesn't get it, and a resumed session keeps the text it started with, even when `--rules` is given again. New rules need a new session.
3. **"On in one project only" works through the worktree's own `.grok/` folder, not as a plugin** (corrected 2027-01-02). Skills in `.grok/skills/` and hooks in `.grok/hooks/*.json` loaded in a trusted project, in a home where Claude Code has Keel installed and `"keel@keel": false` (measured). The skills must be real files: links to a folder outside the project were not loaded. Their names take no `:` or `_`, so `/keel-project-manager`. `[plugins] paths` also loads a plugin, but only where Claude Code knows no plugin of that name: Keel's own setup writes the `false` that stops it, without a message (found by the plan's review, measured). Earlier trials had a home without Claude Code's files and missed it.
4. **It follows much of Claude Code's setup.** Plugins that are on for the whole user load with their hooks; a `false` in `~/.claude/settings.json` switches a plugin off by name, from wherever it comes; hooks, allow rules and the permission mode there apply too, `bypassPermissions` included, against which only written `ask` and `deny` rules hold (all measured). Keel on for the user in Claude Code would therefore run its Claude Code hooks in Grok: it must be off there, which its setup already sees to on a Mac that has moved. Keel's real hooks were not run in Grok: a throwaway home doesn't keep them from the real board's launchd job.
5. **An idle session can be woken.** A background command that ends starts a new turn (measured, full-screen). That could carry messages and the master's requests without a daemon watcher. Such a turn has no `UserPromptSubmit`.
6. **Subagents need care.** With the real model there was no `explore` at all (below): start a `generalPurpose` one. With the stand-in, `explore` was offered Write, StrReplace and Delete, and they worked (measured), though the guide and the web docs say it cannot edit (the web page: no shell either). In a subagent `GROK_SESSION_ID` is the subagent's own id, and `UserPromptSubmit` and `SessionEnd` fire for it. Anything of Keel keyed on the session id, or that takes `SessionEnd` for the end of the ticket's session, must look at `agent_type`.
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
| `SubagentStart` has the top session's id as `session_id`, also for a subagent of a subagent, and the new one's as `agent_id`; the subagent's later events have only their own, and a `Notification` not even `agent_type` | measured |
| Grok doesn't wait for `SessionStart` hooks: a slow one ends after the first `UserPromptSubmit`'s | measured |
| A question is `PreToolUse` with `ask_user_question`, then `Notification` `elicitation_dialog`; its `PostToolUse` comes with the answer | measured, full-screen |
| Plan mode: `enter_plan_mode`, then `permission_mode: plan` in every event, `CreatePlan` with the plan's text in `tool_input`, then `Stop` with `permission_mode: plan` while the plan waits for review | measured, full-screen |
| A `PreToolUse` hook can't replace the plan's review: with `CreatePlan` allowed or refused, Grok's own opens. It can refuse the switch to plan mode; `--no-plan` doesn't stop it. A hook's `timeout` of hours is kept (50 s tried) | measured, full-screen |
| A command still running after `block_until_ms` (30 s by default) goes to the background, and its end starts a new turn that names the task, not its output | measured, full-screen, 170 s |
| File tools in hooks: `read_file` (`target_file`), `write`, `search_replace` and `Delete` (`file_path`), each with `resolvedPath`, the absolute path | measured |
| A skill typed with hyphens (`/trial:long-one`) is put whole into the prompt, `$ARGUMENTS` filled in, cut near 100 KB. With `_` it is not recognised and stays plain text. A skill the model chooses itself it opens with Read | measured; the last: its instructions, session |
| An MCP server starts in the worktree, with `HOME`, `PATH` and little else | measured |
| Commands get `GROK_SESSION_ID`, `GROK_AGENT=1`, `CURSOR_AGENT=1`, and both `NO_COLOR` and `FORCE_COLOR`, pagers set to `cat`: to strip before another session starts from there (`lib/session-env.sh` has the whole list). They run in a login shell with `/usr/bin` first in `PATH`, below the window's process | measured |
| `active_sessions.json` has each open session's id, pid, process start and folder; the entry goes when the window closes | measured |
| `grok -r <id>` goes on with the whole conversation, also after `agent-host/sessions/<id>` was moved away and back; without that folder the id is not found | measured |
| `--allow "Bash(keel *)"` lets through `keel x`, with a heredoc, `2>&1` or `< file`, `keel x && keel y`, and `env`, `command`, `nice` or `time` before it. Not: bare `keel`, `./keel`, a full path, `cd . && keel`, `X=1 keel`, `keel … \| cat`, a redirect to a file, `$(…)`, `bash -c` | measured |
| The rule runs whichever `keel` is first on `PATH`. A command that changes `PATH` asks, also with an allow rule for `export`; once let through, the change holds for later commands | measured |
| A `deny` rule held against a full path, `env`, `bash -c`, `X=1` and a chain, under `--always-approve` too; not for the command with no argument | measured |
| A headless run stops at the first command that would ask, with exit code 0 | measured |
| The sandbox is off by default. In the `workspace` profile `ps` is refused, and so was a write outside the project and the temp folders | docs (18); measured |
| Trust given in the main checkout held in its linked worktree | measured |
| A checkout with nothing to trust (no `AGENTS.md`, `.claude`, `.grok`): `projectTrusted` is true and the window asks nothing, but its worktree with `.grok/` files is not trusted; `grok --trust` in the checkout settles both, kept in `~/.grok/trusted_folders.toml` | measured |

## Settings and plugin files

Everything Keel would put in place. Nothing of it is built; the use of each is a proposal.

**Plugin files.** None of its own: Keel writes its skills and hooks into the worktree.

| File | Claude Code | Codex | Grok |
|---|---|---|---|
| Manifest | `.claude-plugin/plugin.json` | root `plugin.json` | Root `plugin.json`, optional. All 8 Keel plugins pass `grok plugin validate` unchanged (measured) |
| Marketplace list | `.claude-plugin/marketplace.json` | `.agents/plugins/marketplace.json` | `.grok-plugin/marketplace.json` or Claude Code's (docs). A copy of the repository was added unchanged, 8 plugins listed (measured). Not needed: Keel is no plugin in Grok |
| Hooks | `hooks/hooks.json` | `codex/hooks.json`, in `~/.codex` | `.grok/hooks/keel.json` in the worktree (measured). A plugin could also name its own file with `hooks` in the root `plugin.json` (measured); not used |
| Skills | `skills/` | `skills/` | `skills/` (measured) |
| MCP servers | `.mcp.json` | a table per worktree | `.mcp.json` (measured with the trial plugin). `keel-tasks` is for Codex only today: whether Grok gets it is open |
| Rules | `rules/`, by the launcher | `rules/`, by a hook | `rules/`, by the launcher's `--rules`; a page `rules/grok.md` |

**Settings.** In a file called "project" below, `.grok/config.toml` of the worktree.

| Need | Key | Where | How known |
|---|---|---|---|
| Keel on in one project only | `.grok/skills/`, `.grok/hooks/keel.json` | project, trusted | measured |
| Keep out a copy that is on for the user in Claude Code | none: switch it off for the user in Claude Code | | measured |
| Let `keel`, `linear`, `slack`, `grain` run | `[permission] allow`, or `--allow` | project or user; flag | measured, flag and key |
| Never run `security` | `[permission] deny`, or `--deny`; `security` with and without an argument | project or user; flag | measured, flag and key |
| Ask before `gcloud`, `vercel` | `[permission] ask` | project or user | measured: asks under `--always-approve` too |
| Sandbox | none needed while it is off. For a person who turns it on: a profile in `sandbox.toml` with `read_write` for the folders Keel writes. One command can't be let out, so Keel's commands must work inside it | user; a project's `.grok/sandbox.toml` can only add names | docs |
| Keep tokens from commands | Keel's own cleaning of the environment; `[shell_environment_policy]` could add to it, but hooks, MCP servers and the status line get Grok's whole environment either way | user | docs |
| Status line | `[ui.status_line]` `type = "command"`, `command` | user only: a project's file gives only `[mcp_servers]`, `[plugins]` and `[permission]` | docs (web) |
| Folder trust | once per repository, holds in its worktrees; or `--trust` | the person; flag | measured |
| Keel's rules | no setting: `--rules` | launcher | measured |
| Updates | nothing: Keel's files are written at each start; `cli.auto_update` is the person's | user | proposed |

Permission rules are read once, when a session starts (docs).

How a rule matches (measured): without `*` or `[` it is a prefix with no word end (`Bash(keel time)` also takes `keel timeout`), with one it is a glob over the whole command. `deny` wins over `ask`, `ask` over `allow`. `ask` and `deny` also find a command in a chain, behind `env`, a path or `bash -c`; a variable or `$(…)` in the program's place hides it.

`grok inspect --json` (about 50 ms, no session) says what a folder would load: `projectTrusted`, `skills`, `hooks` (event in snake_case, `target` the command), `plugins`, `mcpServers`, and `permissions` with the rules left out under `skipped` (measured).

## What today's code would do in a Grok session

Read from the code (keel 2.61.0), not run. **Fixed in keel 2.61.1:** the first three rows; the restart's refusal was seen in the real CLI (stand-in model). Nothing of Keel loads in Grok until something puts it there, but an agent in Grok can already type `keel`, which is on `PATH`.

Grok's commands have no variable of Claude Code's or Codex's (measured), so Keel takes an agent in Grok for a person in a terminal. `GROK_AGENT=1` is the mark to add.

| Where | What happens | Weight |
|---|---|---|
| `claude-keel-restart`, a ticket | `keel session restart` picks the ticket's newest live Claude Code session and replaces that one | Ends another session |
| `claude-keel-restart --master` | The check that only a master may restart itself is skipped, so any Grok session could restart or stop a project's master | Ends another session |
| `lib/write-guard.ts` | The `slack`, `linear` and `grain` commands limit where a session may write files only for the two known apps | A guard is off |
| `keel session id` | Empty, so a phase records no session, and the check that plan and implementation run in their own sessions refuses nothing | A guard is off |
| `time-log.sh` | Time is logged as Claude Code's (`KEEL_APP` absent means `claude`) | Wrong record |
| `time-log.sh`, `session-end.sh` | `SessionEnd` also fires for a subagent, and `Stop` at shutdown | Wrong end, to be checked by `agent_type` and `reason` |
| `ensure-setup.sh` | Never runs: its `SessionStart` matcher names sources Grok doesn't have | Setup missing, silently |
| `hooks/hooks.json` | `PermissionRequest`, `Elicitation` and `WorktreeCreate` are load errors | Board notices missing |
| `routes.mjs`, `peers.ts`, `agents.ts`, `_common.sh` | A Grok session is shown and addressed as Claude Code | Wrong name, a route that doesn't exist |

The others come with the first version. The full list of two-way switches is in the skill's `registry.md`.

## With the real model (2027-01-02)

Three headless turns on the user's account, run by the user (`grok-test/real.sh`), the account's default model, a scratch repository with a short skill of two steps. One run each, so a sign, not proof.

- **A typed skill was followed exactly:** task list first, the state file before anything else, the status changed at the end, and the request to change `hello.js` refused because the skill said it belongs to phase 4.
- **The model found and used the right skill by itself** from its description, and put the files in the folder the prompt named.
- **`--rules` held** in all three final answers.
- **`explore` was refused as a subagent type.** Offered: `generalPurpose`, `cursor-guide`, `ci-investigator`, `bugbot`, `security-review`, `best-of-n-runner`. So the tools do depend on how the model is served, and no read-only type is there. The model started no other subagent in its place.
- **Plan mode, full-screen** (one turn, `grok-4.7`, read afterwards from that session's transcript): asked to, the model asked a question with `AskQuestion`, switched to plan mode itself (`SwitchMode`, a tool it has to look up first), asked a second question, and gave its plan with `CreatePlan` (a name, an overview, the text, a to-do list). No project file changed. **The plan is saved in `~/.cursor/plans/<name>.plan.md`, not in the project**, so Keel has to put it in the ticket's folder. Whether the switch itself asked the person, and how the review looks, is not in the transcript.
- Each start said "Hooks loaded with 1 error", from something in the user's own setup: the scratch repository has no hooks. Not looked into.

## Trials of 2027-01-02

- `[permission]` in a worktree's `.grok/config.toml`: `allow`, `deny` (with and without an argument) and `ask` all held; the main checkout without the file was not affected.
- `paths` naming a `current` link: moved between two commands of one turn, the next hook ran from the new version.
- A folder of its own with `paths`, and the checkout as `--add-dir`: the plugin's hooks ran, and a command read the checkout's history and wrote a file there. For keel-master the same is possible with that folder's own `.grok/skills/` and `.grok/hooks/` (not tried), since `paths` fails on a Mac with Claude Code.
- `--permission-mode acceptEdits` alone approved no edit in a headless run, though the guide says it does; `[permission] allow = ["Edit"]` in the project's file did.
- `GROK_CONFIG` with `plugins.paths`: ignored, as the guide says. With `ui.status_line` too, so Keel can't set a status line for one session.
- The mouse on a `command` status line (2.0.31): Grok ignores it, on a link too. A link in the conversation lights up and opens. The row's link does reach the terminal as OSC 8.
- `[ui.notifications.title]` `enabled = false` in the user's file: the window's title stays `grok`, and what another program writes there stays. In `GROK_CONFIG` it is ignored. `grok inspect` lists it as an unrecognized key all the same.
- Full-screen: the pid in `active_sessions.json` is the window's own process. Ending it (TERM) closed Grok, ran `SessionEnd` and `Stop`, emptied the list, and left no process. A variable set at the start reached the hooks; it reaches the agent's commands too (the review, headless).
- A background command of Grok's own ends with the window; one detached with `nohup … &` goes on. A headless run waits for its background command instead of ending.
- An MCP server's request for input was shown on the screen; no hook fired for it in about 20 seconds.
- `/rename <name>` as the first prompt did not name the session: the title came from the next prompt. No flag names a session at its start, so Keel's own record must hold the name, as for Codex.

## Not known yet

Not tried: `disabled` with a full id (`<scope>/<hash>/<name>`); `git commit` in a worktree under `workspace` outside the temp folders (the guide says git's folders are let through).

Need a real model or the person: how well the real model follows Keel's own, much longer skills; whether a `generalPurpose` subagent keeps to a text that says read only; plan mode's review, the question dialog on the screen; Remote Control; cloud sessions; `grok usage --json`; whether an Inbox answer wakes the session.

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
