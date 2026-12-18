# Keel in Codex: what fits, what has to change

Research of 2026-12-17, with Codex CLI 0.178.0. The first version is built since then, not
released: what it has is in `codex-v1-plan.md`, "As built", and what is missing is below,
"Still pending". The tables are the research as it was.

**How each row was checked:**
- **Session**: seen in a real session on this Mac, 2026-12-17 (see "Test
  sessions"), with trial scripts, not Keel's own.
- **Tried**: run on this Mac against a scratch copy and a throwaway
  `CODEX_HOME`, without a model.
- **Docs**: read in OpenAI's documentation, or in `codex --help`.
- **Protocol**: read in the types `codex app-server generate-ts` writes.
- **Proposed**: the shared way is an idea built on documented parts of both
  apps; it was not tried.

## Summary

Most of Keel can run in Codex. The plugin format, hooks, skills, subagents and
MCP are close to Claude Code's, and Codex has its own way to start, list and
message sessions. Three things shape the work:

- **A worktree doesn't inherit the project's plugin switch** (tried), and every
  ticket is a new worktree. Keel has to switch itself on for each session or
  each worktree.
- **A Codex session started by Keel ends with its window.** Any `-c` setting on
  the command line makes Codex run by itself, without its shared background
  server. Its `SessionEnd` hook didn't run when the window was closed, so Keel's
  window script has to do the clean-up.
- **The mods' rules can become hooks that both apps run** (nudge, separate
  sessions, restart). What is drawn stays per app: Claude Code keeps its mod for
  the pills and the pane; Codex gets its own status line and uses the board.

## Compatibility table

The aim is as few differences as possible. "Same way for both?" says whether one
mechanism can serve both apps:
- **Yes**: the same files or scripts.
- **Mostly**: the same script or text, with a small part per app.
- **No**: each app needs its own.

### Install and load

| Part of Keel | Claude Code today | Codex | Same way for both? | Checked |
|---|---|---|---|---|
| Marketplace file | `.claude-plugin/marketplace.json` | Its own is `.agents/plugins/marketplace.json`. Without it, Codex reads Claude's; when both exist it uses **only its own** | **Either**: one shared file works. A Codex file lets us offer only the plugins that are ready for Codex, at the price of a second list to keep in step | Tried |
| Plugin manifest | `.claude-plugin/plugin.json` | `plugin.json` at the plugin's root (the open Agent Plugins format), with Codex's part under `extensions["com.openai"]`. `.codex-plugin/plugin.json` is the older form; Claude's is accepted too | **Mostly**: a second manifest in the same folder, so each version is raised in both. Claude Code ignores the root file | Tried |
| On/off per project | `.claude/settings.local.json`, read by every worktree too | `codex plugin add` switches a plugin on for the whole user. A trusted project's `.codex/config.toml` can override that, but a worktree doesn't get it from the main checkout | **Mostly**: a `.codex/config.toml` written into each worktree works, with only the main checkout trusted. Switching on with `-c` works too, but turns the shared server off | Tried |
| Load a plugin for one session (keel-master) | `--plugin-dir` | `-c 'plugins={"keel@keel"={enabled=true}}'` for an installed plugin; the dotted-key form did nothing | **No**: one launcher, a different flag each | Session |
| Finding a plugin's files (`keel root`) | `installed_plugins.json` | `~/.codex/plugins/cache/<marketplace>/<plugin>/<version>/` | **Mostly**: one resolver that looks in two places | Tried |
| Settings and tokens | `~/.keel/config`, a plugin's own in `~/.keel/plugins/<plugin>/config`, and the Keychain | Same | **Yes** (`keel-home-plan.md`) | Not tried from Codex |
| Keel's data: time logs, keel-board's folder | `~/.keel/time` and `~/.keel/plugins/<plugin>/data`, out of Claude's folder since 2026-12-17 | Same folders | **Yes** (`keel-home-plan.md`) | Not tried from Codex |
| Setup and doctor | `keel setup` | The same command can write Codex's files | **Mostly** | Proposed |
| Commands outside the sandbox | `excludedCommands` | `prefix_rule(pattern=["keel"], decision="allow")` in a `.rules` file (marked experimental) | **No**: `keel setup` writes each app's own | Docs |
| Update while a session is open (mod: auto reload) | Runs `/reload-plugins` when idle | No such command found. Plannotator doesn't reload Codex either: its hook and MCP server are fixed commands | **Mostly**: hooks call a fixed `keel` command, so the newest scripts always run in both. Claude Code can keep its reload for skill texts; in Codex they may stay as they were until the next session | Proposed |

### Texts the agent reads

| Part of Keel | Claude Code today | Codex | Same way for both? | Checked |
|---|---|---|---|---|
| Slash commands (12) | `commands/*.md`, `/keel:create_plan` | Not loaded; skills only, `$keel:create_plan` | **Yes**: make them skills in both; Claude Code still calls them `/keel:…`. The texts need editing where they name `$ARGUMENTS`, `AskUserQuestion`, `ExitPlanMode`, `SendMessage`, the task tools or `/code-review` | Tried in Codex (loading of keel's 10) |
| Agents (6) | `agents/*.md` | TOML files outside the plugin; no way to ship them in one found | **Yes**: each becomes a skill that says it must run in a subagent (see "Agents as skills") | Codex: session (a subagent used a plugin's skill) |
| Skills | `skills/` | Loaded as they are. Since 0.176 the model sees only names, not descriptions | **Yes**: names that say what the skill does | Tried, docs |
| Keel rules | Launcher flag, or a SessionStart hook cut at 10,000 characters | `developer_instructions` from the launcher, or a SessionStart hook cut at about 2,500 tokens unless a setting raises it | **Yes, once the rules are under 10,000 characters** (now 15,509): one SessionStart hook for both. The backlog's rules review decides that | Session, both apps |
| Project instructions | `CLAUDE.md`, or `AGENTS.md` when there is no `CLAUDE.md` or `CLAUDE.local.md` in the folder or above it (2.1.277+) | `AGENTS.md`, up to 32 KiB unless raised. `@file` imports are not expanded | **Yes**: the text in `AGENTS.md`, and a `CLAUDE.md` holding only `@AGENTS.md`, which keeps working beside a `CLAUDE.local.md` | Codex tried; Claude Code docs |
| Personal instructions, not committed | `CLAUDE.local.md`, added to the shared file | None that is added. `AGENTS.local.md` is ignored; `AGENTS.override.md` **replaces** `AGENTS.md` in that folder. `developer_instructions` in a trusted project's `.codex/config.toml` is added, but a launcher's own value would win over it | **Yes, with Keel's help**: keep `CLAUDE.local.md`; Keel's SessionStart hook adds it in Codex sessions | Codex files tried; the hook proposed |
| Plan mode and plan review | `ExitPlanMode`; Plannotator hooks it | `/plan`; no `ExitPlanMode`. Plannotator reads the plan from the transcript in a `Stop` hook | **Mostly**: the skill writes the plan file in both; only the approval step differs | Docs, Plannotator's source |
| Task list | `TaskCreate`, `TaskUpdate`, `TaskList`: one list per worktree (`CLAUDE_CODE_TASK_LIST_ID`), so a new session still has it. A task has a description and can wait for others | `update_plan`: a flat list of steps, each pending, in progress (one at a time) or completed. No description, no "waits for", and nothing found that carries it into a new session. Off by default in 0.178; `[tools.update_plan] enabled = true` in the worktree's config switches it on (Keel writes it) | **Mostly**: the skills say what to do with the list, `rules/codex.md` names the tool. The plan file's checkboxes are what lasts in both | Session (AGW-5), Codex's source |
| Memory | `autoMemoryDirectory` | Own local store | **No**: separate at first | Docs |

### Hooks, and what the mods do today

Codex rejects keel's and keel-master's whole `hooks.json` because of the
`modules` key (tried), so each mod that becomes a hook also removes a difference.

| Job | Claude Code today | Codex | Same way for both? | Checked |
|---|---|---|---|---|
| Hook format | `hooks/hooks.json` | Same JSON and mostly the same events. No `Notification`, `WorktreeCreate` or `Elicitation`; `SessionEnd` gets 3 s at most | **Mostly**: one `keel` hook command, registered per app | Tried (loading), docs |
| Hook approval | None | Plugin hooks need approval again after an update that changes a script. A fixed command in `~/.codex/hooks.json` stayed approved, and is listed in every worktree | **No**, but approved once: `keel setup` adds the fixed command, as Plannotator does | Tried (status only), docs |
| Time log (`time-log.sh`) | Shell hook | Same events, minus `Notification` | **Yes** | Docs |
| Context nudge at 50% (mod) | Hidden note on a tool result, or a turn after 30 s idle | Hooks can do both parts | **Yes, as hooks**: `PostToolUse` adds the note; a `Stop` hook gives it if the turn ends first, with no 30 s wait. In both apps the status line is what receives the exact percentage, so it writes it to a file the hook reads | Session, both apps (the idle part proposed) |
| Plan and implementation in their own sessions (mod) | Refuses the command or the Skill call | No skill event. A typed prompt reaches `UserPromptSubmit`, which can refuse it. A skill the model picks shows as a shell command reading `…/skills/<name>/SKILL.md`, before it runs | **Yes, as a hook**: when the plan skill loads, the hook records the session id; when the implementation skill loads, it compares and refuses. Only how a skill load is recognised differs (Claude Code: typed prompt, or the `Skill` tool). In Codex this relies on how it reads the file, so a later version could change it | Session: whole in Claude Code; in Codex, refusing a prompt and seeing the read |
| Which phases ran in this session, and the "phase completed" notice (mod) | Watches `state.yaml` | Hooks run after each tool call and turn | **Yes, as a hook**: the session ids above replace the watching; the notice goes out as the hook's message | Proposed |
| Master wake-ups: Briefing, Brief me, Stop (master mod) | Submits a request file as a turn when idle | `codex queue` starts a turn when idle, and waits when busy | **Mostly**: the same request files. Codex: keel-board's daemon runs `codex queue`. Claude Code: keep today's mod. A background hook (`asyncRewake`) also works: it woke an idle session within a second and held a second request until the turn ended. But the text arrives labelled as a hook error, waits of hours are untested, and Codex needs `codex queue` either way | Session, both apps |
| Master restart at 70% context (master mod) | Runs `/keel-master:restart` when idle | As the nudge | **Yes, as a hook**: the nudge's script with another limit and text | Proposed |
| Master heartbeat and process id (master mod) | Written every 30 s | As "Live sessions" | **Mostly**: drop the heartbeat; keel-board reads each app's session record, which it already does for Claude Code | Proposed |
| Master instructions (master mod) | Hidden text on the first prompt and each wake-up | Same event | **Yes, as a hook** (`UserPromptSubmit`) or through the launcher | Proposed |

### What is drawn on the screen

| Part of Keel | Claude Code today | Codex | Same way for both? | Checked |
|---|---|---|---|---|
| Status line, first line: session name, context, branch (script) | `statusLine` command (`scripts/statusline`) | A **status line provider**: a small local MCP server that returns rows of text, colours, badges and links, refreshed about every second. On by default in 0.178; described in Codex's built-in `create-statusline` skill, not found in the online docs | **Mostly**: the same figures, a small drawing part per app. Claude Code keeps its script | Session |
| Status line, second line: ticket, phase, AUTO pills (mod) | Mod, in the prompt's hint line | A second row of the same provider, with links and coloured badges | **No need**: Claude Code keeps its mod; Codex draws the same pills | Session |
| Status line, usage limits (mod) | Mod, at the right | The provider is given the limits, the context percentage, the session id and the folder | As above | Built-in skill's reference |
| `/keel-project` pane (mod) | Mod pane | Not available in the terminal | **No need** (decided): Claude Code keeps its pane, Codex uses the board's card details | Docs |

### Sessions, messages and the board

| Part of Keel | Claude Code today | Codex | Same way for both? | Checked |
|---|---|---|---|---|
| Start a session | `claude "<prompt>"` in a window | `codex -C <dir> "<prompt>"`; no name flag, so it is named after start | **Mostly**: one `keel session start`, a small part per app | Docs |
| Close and restart | Closing the window ends the session; `SessionEnd` runs | By itself (`-c` or `--no-daemon`): closing the window stopped the session's background loop, but `SessionEnd` didn't run; `/quit` ran it. With the shared server: `SessionEnd` ran and the loop stopped, at most 80 s after the last answer | **Mostly**: Keel starts Codex by itself, and `keel-window` does the clean-up after the window closes | Session |
| Message a session, same Mac | Peer messages | `codex queue --thread <id or name> --message …`; it worked with and without the shared server | **No**: one `keel` command over two ways. How a Codex session reaches a Claude one is open | Session |
| Message a session on another Mac | Remote Control | Its Remote Control is for a phone or the desktop app; nothing found for a session or script to send through it. `codex queue --remote wss://…` reaches another Mac's server | **No**: the same `keel` command, over the Tailscale network the Inbox uses | Docs, protocol; not tried |
| Live sessions | `~/.claude/sessions/<pid>.json` | The shared server lists its own sessions and their state. Sessions Keel starts run without it | **No**: for Codex, Keel's hooks record start, turns and end; keel-board reads that | Protocol; change proposed |
| Transcripts and backup | `~/.claude/projects/**/*.jsonl` | `rollout-*.jsonl` files plus SQLite; the format is declared unstable | **No**: a reader per app | Docs |
| Plannotator Inbox | Mod tool | MCP server; replies arrive through `codex queue` | **Yes** for Keel | Plannotator's help and source |
| Browser testing (keel-browser) | `.mcp.json` | Found in the plugin, but its command is listed with `${CLAUDE_PLUGIN_ROOT}` unexpanded | Probably; check that it starts | Tried (listing) |
| CLIs, workflow files, profiles, board, store | Not tied to an app | Not tied to an app | **Yes** | Not tried |

### What would still differ

One way for both is a goal, not a rule (user): where each app already has a good
way, each keeps its own. Claude Code keeps a mod for the pills, the pane, the
reload and perhaps the wake-ups. Per app there is also the launcher, how hooks
and sandbox rules are registered, how a skill load is recognised, how a session
is woken or messaged, and the session and transcript readers.

## One plugin folder can serve both

Tried on scratch copies: with a manifest of its own, Codex used only the hooks
that file names and reported no errors, while Claude's files stayed as they were
and passed `claude plugin validate`.

```
.agents/plugins/marketplace.json     # Codex's list (optional)
.claude-plugin/marketplace.json      # Claude Code's list, unchanged
plugins/keel/
├── .claude-plugin/plugin.json       # Claude Code, unchanged
├── plugin.json                      # Codex: "extensions": {"com.openai": {"hooks": "./codex/hooks.json"}}
├── skills/                          # both apps
├── hooks/                           # Claude Code
├── codex/                           # what only Codex loads
└── scripts/                         # both apps
```

From OpenAI's plugin pages:
- ChatGPT and Codex share one plugin format and directory. Keel would not be in
  the public directory (plugins with hooks aren't accepted); it installs from
  our own marketplace, as today.
- Plugins work in the Codex CLI and the ChatGPT desktop app, not in the IDE
  extension.
- A new session is needed before a newly installed plugin's skills are there.
- A workspace admin can import a GitHub marketplace for the whole team.

## Test sessions

Three Codex sessions and two Claude Code ones (Haiku) in scratch folders, each in
its own window except the first Codex one.

| What | Codex by itself | Codex with the shared server | Claude Code |
|---|---|---|---|
| Launcher's instructions reach the agent | Yes | Yes (from the config file) | Not tested |
| Long text from the SessionStart hook arrives whole | Yes (14,500 characters) | Yes | Yes (9,300 characters; the limit is 10,000) |
| Note added by a hook after a command | Yes | Yes | Yes, with the context percentage the status line had written to a file |
| A subagent uses a plugin's skill | Yes | Yes | Not tested |
| A hook refuses a typed prompt | Yes | Not tested | Yes; the command goes back into the input box instead of the chat, and Claude Code records a warning row with the reason |
| A hook sees the agent open a skill | Yes, as a file read | Yes, as a file read | Yes, as the `Skill` tool |
| Session check: the plan skill's session is recorded, the implementation skill refused there | Not tested | Not tested | Yes, opened by the agent and typed |
| A message from outside starts a turn when idle | Yes (`codex queue`) | Yes | Yes (background hook) |
| Two-line status line with pills | Yes | Not looked at | Has its own |
| Closing the window stops a loop it left running | Yes | Yes | The waiting hook was stopped |
| `SessionEnd` runs when the window closes | **No** | Yes | Yes |

`CODEX_THREAD_ID` in Codex's shell is the same id the hooks get as `session_id`.

## Plannotator, which already supports both

From its source (github.com/backnotprop/plannotator, 4f87a9e):
- **One shared core, a folder per app** (`apps/codex`, `apps/gemini`,
  `apps/qwen-code`, `apps/pi-extension`, …), one `plannotator` command that all
  of them call.
- **Skills mostly shared:** one set goes to `~/.agents/skills`, which Codex,
  Gemini CLI, Cursor and others read. Claude Code doesn't read that folder and
  gets its own copies of four, which run the command as the skill loads.
- **Hooks:** the installer merges one `Stop` hook into `~/.codex/hooks.json`.
  It has nothing to get around Codex's approval; a fixed command is what keeps
  it approved.
- **Plan review:** Codex has no plan event, so the `Stop` hook reads the plan
  from the session's transcript. A refusal goes back as "continue, with this
  feedback".
- **Messages:** `codex queue`, on the same Mac.

## Agents as skills

Better than two sets of agent files, with one condition: the skill runs in a
**subagent**, not in the main conversation. The research agents exist to keep
dozens of file reads out of the main context and to run side by side; a plain
skill would lose both. So each agent's text becomes a skill, and the commands
say "start a subagent and have it use `keel:codebase-locator`". **Each such
skill says so itself, at its top**: it runs in a subagent; if it was loaded in
the main conversation, start a subagent for it.

What Claude Code loses: the tool list that makes three of the agents read-only,
and the model set in the file (the command can still name one). Codex couldn't
enforce the first anyway.

## Goal: follow and approve Codex sessions from the phone

Wanted by the user as a goal, not a rule: a Codex session that restarts itself
should be on the phone again without any step, as with Claude Code.

- **Blocked for now (2026-12-17):** remote control is turned off in our ChatGPT
  workspace. The user has asked for access.
- **It needs the shared server.** The phone pairs with a Mac's server, not with
  one session (protocol), so a restarted session should appear without pairing
  again. Not tested.
- **What it means for the first version:** start Codex without the server, but
  keep that a single switch. Keel's settings go in config files (a
  `.codex/config.toml` per worktree), not in `-c` flags, because any `-c` flag
  turns the server off. Then `--no-daemon` alone decides.
- **The test, once there is access:** start the server with
  `codex remote-control start`, pair with `codex remote-control pair`, then:
  see a session on the phone; approve a command there; have the session open its
  successor in a new window and archive itself; check that the successor shows
  up and answers from the phone; close its window and see what the phone still
  shows. That last point decides how this fits "closing the window ends it".

## Proposed shape

1. **Shared:** scripts, workflow files, profiles, store and board.
2. **Per app:** a folder with what that app loads (hooks, and any skill that
   must differ), and one adapter with the same few verbs for each: start, restart, stop, name,
   message, list sessions, install. This is the `scripts/lib/hosts/<app>` idea
   from the 2026-12-17 handoff; Codex fits it.
3. **Prompts:** commands and agents become one set of skills that both apps
   load. A skill gets a second version only where the apps really differ, as in
   Plannotator.

Gemini CLI and Cursor are not researched; the shape should be checked against
them before the adapter's verbs are fixed.

## Proposed order

0. **Keel's own home:** `~/.keel` (`keel-home-plan.md`). Done: keel 2.20, keel-board 0.33, both Macs.
1. **A ticket through its phases** (plan: `codex-v1-plan.md`)**:** the Codex folder for `keel` and
   `keel-linear`, the rules, commands as skills, agents, sandbox rules. Started
   with one `codex` command, no restart yet.
2. **Launcher:** start, restart and name behind the adapter. Switching Keel on
   in each worktree needs a first, small version of it in step 1.
3. **keel-board:** Codex sessions on the cards, then backup.
4. **Auto-mode and the master** over `codex queue`.

## Still pending

As of 2026-12-17, after two tries in agent-works. What is built is in `codex-v1-plan.md`,
"As built". Remove a line when it ships.

**Before the release**

- Finish the second try (AGW-5, phase 4).
- One small ticket in Claude Code: the shortened skills have not run there yet.
- A KarmaSuite ticket in Codex, one that doesn't touch the database (its Neon guard
  doesn't run in Codex). Then the release, and Mac B.

**After it, in this order**

1. **Permissions.** Done by hand on Mac A (2026-12-18), in `~/.codex/config.toml`: a
   permission profile (`default_permissions`, `[permissions.<name>]`: sandbox, writable
   folders, `.env` denied, a network allowlist) with `approval_policy = "on-request"`, and
   the project's commands in `~/.codex/rules/default.rules`. User config, so a restart keeps
   it. Left: Mac B gets nothing of it (`keel setup` could write it from the profile), and
   an `allow` rule there also skips the question, unlike Claude Code's `excludedCommands`.
2. **Messages between agents of both apps,** Claude Code to Codex and back: one `keel`
   command for both. Codex to Codex on one Mac works (`codex queue`). Other Macs after that.
3. **keel-board:** live Codex sessions on the cards, in `keel-board peers` and for
   `keel session restart <ticket>` from outside; backup and restore of Codex sessions.

**Also open**

- **Reload after an update.** Claude Code runs `/reload-plugins` by itself when a newer
  Keel is installed. No such command was found in Codex. Hooks run the newest scripts
  anyway, but an open session may keep the old skills, rules and status line until it is
  restarted. To find out: what an open session really keeps. Then either reload it, or say
  on the status line that a newer Keel is there and offer a restart.
- **Plannotator Inbox:** connected on Mac A by hand. `keel setup` and the doctor suggest it for Codex
  (`codex mcp add plannotator-inbox -- ~/.local/bin/plannotator inbox mcp`).
- **Other plugins:** KarmaSuite's hooks (format, lint, Neon guard), rules and skills;
  `/keel:architect`, `/keel:demo-video`. keel-slack, keel-grain and keel-browser (`test-video`, its
  server in the worktree's config) are in Codex as the plugins of Claude Code's installs
  (`codex-plugins-plan.md`); Grain's watcher agent is Claude Code's only.
- **Skills still cut off at 8,000 bytes:** any long skill (Codex puts only the first 8,000 bytes
  of a named skill in the context, with no mark). `rules/codex.md` tells the agent to read the
  whole `SKILL.md` before following one; it names no skill.
- **Phase 3:** Codex stopped once without a question or a reason. Refuse changes outside
  the unit's folder until the plan is approved, if its hooks can do that reliably.
- **Task list.** In Phase 4 of AGW-5 Codex put the 14 tasks of the analysis into
  `update_plan` before the code, and also into the plan file, as boxes under "### Tasks" in
  each phase. It wrote the order into the names ("… after cleanup helpers"). What is left,
  against Claude Code's list (see the table):
  - the boxes in the plan file are the copy a new session, in either app, can go on from;
    `rules/codex.md` now asks for them always (before, only luck: `implement-plan` asks for them
    where there is no task tool)
  - a task's details (files, changes, conventions) are only in the conversation: lost at a
    compaction, and at a restart in the middle of Phase 4
  - subagents that work side by side can't all show as in progress.
- **`CLAUDE.local.md` and Claude Code's memory:** the rules ask Codex to read the first;
  a hook should add it. The memory doesn't reach Codex at all.
- **`state.yaml`:** which app ran each phase. `app` is one value for the whole ticket.
- **Phone:** waits for remote control in the ChatGPT workspace (asked Jon). The status
  line's two `-c` then have to move into the user's config.

## Details worth keeping from the tests

- **Status line:** register the provider as an MCP server, then in
  `config.toml`: `[tui]`, `status_line_provider = { server = "<server>", tool = "<tool>" }`.
  The tool advertises `_meta["openai/ui"].entrypoints: [{type: "statusline", resourceUri}]`;
  Codex reads that resource with the session's state in
  `_meta["com.openai/codex-statusline-state"]` (session id, name, folder, context
  percentage, limits). An edited script needs its process restarted.
- **Seeing what Codex loads, without a model or sign-in:** `codex app-server --stdio`
  answers `skills/list`, `hooks/list` (with each hook's approval) and
  `plugin/read`; `codex debug prompt-input "<text>"` prints what the model would be
  sent. A `CODEX_HOME` of its own keeps the user's setup out of it.
- **Hook data:** subagent hooks carry the parent's `session_id` plus `agent_id`.
  Starting a subagent shows as the tool `collaborationspawn_agent`.
- **Hook approval is stored** in `config.toml` as `[hooks.state."<key>"]`,
  `trusted_hash`. Keel must not write it for the user: approving is theirs.
- **What turns the shared server off:** any `-c`, `--enable` or `--disable`, and
  (from the program's own text, not tried) `--strict-config` and
  `--dangerously-bypass-hook-trust`.

## Settled later on 2026-12-17

Real Codex 0.178.0, throwaway home, a fake local model (details in
`codex-v1-plan.md`):
- Keel's own scripts run unchanged as Codex hooks, when started by a fixed `keel`
  command; run from Codex's plugin cache, `ensure-setup.sh` would install there
  and record that folder as a clone.
- A fixed command in `~/.codex/hooks.json` stayed approved **and ran** after its
  script changed and after the command file itself was rewritten. Approval is
  stored by the hook's position in the file: one added before Keel's took its
  approval away, one added after didn't.
- An `allow` rule for `keel` runs it outside the sandbox, only when it stands alone.
- The root `plugin.json` counts only with
  `"$schema": "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json"`;
  without it Codex uses Claude's manifest. `"hooks": {}` there means no hooks.
- A worktree's `.codex/config.toml` can also set `project_doc_fallback_filenames`
  (Codex then reads `CLAUDE.md`, only where there is no `AGENTS.md`) and the sandbox's `writable_roots`.

- `codex plugin add` on a plugin that is off switches it on for the whole user, also
  when it only updates it.
- Changing a hook's `timeout`, `statusMessage` or `additionalContextLimit` ends its
  approval. A `UserPromptSubmit` hook that exits 2 blocks the prompt; `|| true` on the
  hook line prevents that.
- Without `trust_level` on the main checkout, a worktree's `.codex/config.toml` is
  ignored without a message.

## Not known yet

- Whether that warning row is clear enough on screen when Claude Code refuses a
  typed command. Today's mod is the fallback.
- Whether a skill the model opens is always seen by the hook (seen in all three
  sessions, always in a subagent).
- Whether keel-browser's MCP server starts in Codex.
- How a Codex session sends a message to a Claude Code one.
- Whether one ticket may move between Claude Code and Codex from phase to phase.

## Sources

- https://developers.openai.com/codex/llms-full.txt (hooks, skills, subagents,
  rules, configuration, CLI options, app server)
- https://developers.openai.com/plugins/build/plugins, and "Plugins" in the docs
  file above
- https://developers.openai.com/plugins/build/extensions
- https://github.com/backnotprop/plannotator
- https://code.claude.com/docs/en/hooks, /statusline, /skills and /memory
- Codex 0.178.0's built-in `create-statusline` skill (`~/.codex/skills/.system`)
