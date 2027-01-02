# Keel in each app: every feature, and how each app does it

As of 2027-01-01: keel 2.59.1, Claude Code 2.1.358, Codex 0.179.0. Read from Keel's code, not from a fresh run
of both apps. Grok Build 2.0.31: **built up to the start of a session, on branch `grok-v1`, not released** (`docs/grok-v1-plan.md`, "As built"); each cell ends with how it is known:
(measured), (docs) = read in its guide, (proposed) = an idea (`docs/grok-support.md`).

Each row is something Keel does. Each app has a column that says **how** it is done there: which event, setting,
flag, file or script. Paths are in `plugins/keel/` unless they start with another plugin's name.

**How each cell starts**

| Mark | Meaning |
|---|---|
| **App** | The app has it; Keel only uses or sets it |
| **Keel** | The app has no such thing, or not enough; Keel wrote its own way |
| **Partly** | Works, with something missing. The cell says what |
| **Missing** | Not there |
| **Not needed** | The app makes it unnecessary |

**Adding an app** (the skill `add-new-app` has the whole procedure)

1. Add its column to **every** table, and its version to the line at the top.
2. Fill every cell. Write `?` where nobody has looked yet, never an empty cell. No `?` may be left when the app ships.
3. Name the mechanism, not only "works".
4. A need the new app brings that no row has is a new row, filled in for all apps.

**Keeping it true:** a change to how Keel works in one app changes its row in the same commit.

What a project's own plugin brings is compared in that plugin's repository (KarmaSuite's:
`docs/claude-code-vs-codex.md` in the KS repository).

## 1. What is still missing

| Gap | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Follow a session from the phone | Works | Remote control is off in our ChatGPT workspace, and Keel starts Codex without the shared server it needs | `/remote`, from a phone or tablet only (docs); Keel side not looked at |
| Memory shared between Macs | Works | Codex keeps its own; nothing of Claude Code's reaches it | Grok keeps its own (docs); nothing of Claude Code's reaches it |
| Plan mode switched on by the agent | Works | The person types `/plan` | Not used for the plan: reviewed in Plannotator instead (`keel plan-review`) |
| Nothing is changed before the plan is approved | Plan mode blocks it; in auto-mode only the text says so | In plan mode, yes; in auto-mode, or without plan mode, only the text says so | Keel's hook refuses file edits outside the ticket's folder in the session that makes the plan; not the shell |
| Research subagents can't edit files | Blocked | Only their text says so | Not blocked: the real model has no read-only type (measured), and the type can't tell who should write. The page of differences says so, as for Codex (proposed) |
| Restart a ticket's session from outside it | Works | Works | **Keel** Works, for a session Keel started (built, on the branch) |
| A project's own hooks after an update | Run at once | The person approves them again in `/hooks`, unless the plugin uses one fixed entry in `~/.codex/hooks.json` | Run at once, without a new approval (measured) |
| Notice when an MCP server asks for input | Works | No such event | `Notification`, `elicitation_dialog`, came for a question to the person (measured); for an MCP server: ? |
| A master's own project plugins | Whole plugin | Skills only | A hidden `--plugin-dir` loads only their hooks (measured) |

## 2. Start, name and end a session

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Is the app on this Mac | **Keel** `scripts/lib/apps.mjs`, `apps.sh`: the `claude` command on PATH or in its usual folders, or Keel is running inside it | **Keel** The same, for the `codex` command | **Keel** The same, for the `grok` command; its installer links it in `~/.local/bin` (measured) |
| Which app a ticket gets | **Keel** `scripts/lib/agents.mjs`: `--app`, the ticket's `app`, this Mac's choice, the project's default, else the one app present (Claude Code when both are) | **Keel** The same | **Keel** The same (proposed) |
| A ticket stays in its app | **Keel** `app:` in `state.yaml`; another `--app` is refused (`lockNote`) | **Keel** The same | **Keel** The same (proposed) |
| Launcher | **Keel** `scripts/keel-claude` runs `claude` | **Keel** `scripts/keel-codex` runs `codex --no-daemon`, so closing the window ends the session | **Keel** `scripts/keel-grok` runs `grok` (measured) |
| Check before the start | **Not needed** A plugin that is switched on loads | **Keel** `codex-setup.mjs ready` asks Codex what it would load and refuses the start when Keel is not in it: Codex leaves it out without a word | **Keel** `grok-files.mjs ready` asks `grok inspect --json` and refuses the start when a skill, hook, rule or server of Keel's is missing, or the project isn't trusted (measured) |
| First message | **App** Argument of `claude`; a skill is `/keel:name` | **App** Argument of `codex`; the launcher turns `/keel:name` into `$keel:name` | **App** Argument of `grok`; a skill typed with hyphens, `/keel:create-plan`, is expanded (measured) |
| Session in a new window | **Keel** `scripts/lib/terminal.sh`: Ghostty, else Terminal.app, else no window (macOS `screen`) | **Keel** The same | **Keel** The same (proposed); the full-screen app runs in a plain terminal (measured) |
| Session's name | **App** `claude --name`, and `sessionTitle` from the SessionStart hook | **Keel** No flag for it: at the first prompt the hook names the thread (`codex-setup.mjs name`) | **Partly** Grok takes none from outside: the name is in Keel's own record (`keel-hook`), for the window, peers and the board. `/rename` typed in the session sets Grok's own (measured) |
| Session's id, for scripts | **App** `$CLAUDE_CODE_SESSION_ID`; `keel session id` prints it | **App** `$CODEX_THREAD_ID`; `keel session id` prints it | **App** `$GROK_SESSION_ID` in commands and hooks, but inside a subagent it is the subagent's; `-s <uuid>` sets it (measured) |
| Keel's tokens kept out | **Keel** `scripts/lib/session-env.sh`, in the window and in the launcher | **Keel** The same | **Keel** The same (proposed) |
| Restart from inside | **Keel** `keel session restart`: a new window opens, then ends the old process, found through `$CLAUDE_PID` | **Keel** The same command; the process is the `codex --no-daemon` above it. Where the sandbox hides it, the board's daemon does it from Keel's live record | **Keel** The same command; the process is the `grok --rules` above it, which must match Keel's live record. Ending it closes Grok cleanly (measured). The `workspace` sandbox blocks `ps` (measured): then it changes nothing and prints the line to type |
| Restart from outside | **Keel** The board knows the process (`keel board session`) | **Keel** The same command; the session is found through Keel's live record | **Keel** The same command; the session is found through Keel's live record |
| Servers and watchers left running | **Keel** `scripts/session-procs.mjs` lists them for the handoff, and stops them | **Partly** Stopped with the session, without the list | **Partly** Stopped with the session, without the list: Grok stops its own background commands; one detached with `nohup … &` is found by the session id in its environment |
| Session in the cloud | **App** `claude --cloud`; prints the link | **App** `codex exec --cloud`; prints an id, takes no name, needs a GitHub origin | **App** `grok cloud send` sends a prompt or a session (`--help`); needs an account, not tried. Not for the first version (proposed) |
| Follow it from the phone | **App** Remote Control (`--rc`) | **Missing** See section 1 | **App** `/remote`, turned on in the session, with a sign-in; no start flag (docs) |

## 3. Texts a session gets

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Keel's rules (`rules/keel-rules.md`, and `keel-rules-ticket.md` except in a master) | **App** `--append-system-prompt-file` from the launcher; a plain `claude` gets them from the SessionStart hook | **App** SessionStart hook's `additionalContext` | **App** `--rules "<text>"`: 30,000 characters arrived whole in the system prompt; a subagent doesn't get it (measured) |
| Room for a hook's text | **App** 10,000 characters | **App** About 2,500 tokens, raised by `additionalContextLimit` in `codex/hooks.json` | **Missing** A `SessionStart` or `UserPromptSubmit` hook's text never reaches the model (measured). Use `--rules` |
| What is different in this app | **Not needed** The shared texts name no app | **Keel** `rules/codex.md`, first in the SessionStart text | **Keel** `rules/grok.md`, in the `--rules` text (measured) |
| Auto-mode page, while auto is on | **App** In the system prompt | **App** SessionStart hook | **App** With `--rules` (proposed) |
| Project's own rules, from its profile | **Keel** SessionStart hook (`scripts/ensure-setup.sh`) | **Keel** The same script, called by `scripts/keel-hook` | **Keel** With `--rules`, not a hook (proposed) |
| Messaging rule | **App** keel-messaging's own SessionStart hook | **Keel** `keel-hook` adds the same file where the plugin is on; else `rules/codex-queue.md` | **Keel** With `--rules` (proposed) |
| Extra text for the plan phase | **Not needed** | **Keel** `rules/codex-plan.md`, added when the plan skill is opened | **Keel** One line on `rules/grok.md`; the loop's next step is in the output of `keel plan-review` |
| Project's `CLAUDE.md` | **App** Read by itself | **App** Read where there is no `AGENTS.md`: Keel sets `project_doc_fallback_filenames` in each worktree | **App** Read by itself, and `AGENTS.md` beside it (measured); only in a trusted folder |
| `CLAUDE.local.md` | **App** Read by itself | **Partly** `rules/codex.md` tells the agent to read it | **App** Read by itself (`grok inspect`) (measured) |
| The app's own memory | **App** Loaded by itself | **App** Its own, apart from Claude Code's | **App** (docs) |
| Memory shared between Macs | **Keel** `autoMemoryDirectory` points to a git clone (`keel setup memory`) | **Missing** | **Missing** Grok keeps notes of its own per repository (docs); nothing of Claude Code's reaches it |
| Texts after a compaction | **App** The system prompt stays; the hook runs again | **App** SessionStart runs again with `source: compact`; the phase notes are given again too | **App** `--rules` stays in the system prompt; `PreCompact` and `PostCompact` fire, no `SessionStart` (measured) |

## 4. Skills

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Skill files | **App** `skills/<name>/SKILL.md` | **App** The same files | **App** The same texts, copied into `.grok/skills/` with the name changed (measured) |
| How a person names one | **App** `/keel:create_plan` | **App** `$keel:create_plan` | **App** `/keel-project-manager`: a name takes no `:` or `_` (measured) |
| **Seeing that a skill is opened by the agent** | **App** The module gets `tool.call` for the `Skill` tool | **Keel** No such event. `keel-hook` reads each Bash command at `PreToolUse` and looks for one that opens `create_plan/SKILL.md` or `implement-plan/SKILL.md` | **Keel** No such event. The model is given the path of `SKILL.md`; a Read of it is seen by `PreToolUse` (measured) |
| Seeing that the person typed a skill | **App** The module's `prompt.submit`, with the command's name | **Keel** `UserPromptSubmit`: the hook looks for `$keel:create_plan` in the prompt's text | **Keel** `UserPromptSubmit` has the line as typed; Grok then puts the skill in the prompt, so no Read follows (measured) |
| Refusing a skill | **App** `{ deny }`, or `{ drop }` for a typed one | **App** `permissionDecision: deny`, or `decision: block` for a typed one | **App** `permissionDecision: deny` on the Read; `decision: block` for a typed one (measured) |
| Long skills | **App** Arrive whole | **Partly** Cut at 8,000 bytes, without a mark. The phase skills are kept shorter (`scripts/lib/shared-texts.spec.ts`); for others `rules/codex.md` says to read the whole file | **App** A typed one is put in whole, with `$ARGUMENTS` filled in: 30 KB measured; cut near 100 KB (measured) |
| Tools a skill may use (`allowed-tools`) | **App** Followed | **Missing** Ignored | **Missing** `allowed-tools` grants and restricts nothing (docs) |
| Built-in code review | **App** `/code-review` | **Keel** A rule: start a reviewing subagent | **Keel** The same rule as Codex: start a reviewing subagent (proposed). The guide names no review command |

## 5. Subagents

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Locator, analyzer, pattern finder, web researcher, simplifier, recording watcher | **Keel** Skills that a plain subagent is told to use | **Keel** The same skills | **Keel** The same skills (proposed) |
| Clean context for a subagent | **App** Starts fresh | **App** Only with `fork_turns: "none"`: `rules/codex.md` says so | **App** Starts fresh (measured) |
| Research ones change no file | **App** `disallowed-tools` in the skill | **Partly** Only their text: Codex ignores that line, and a subagent has the session's permissions | **Keel** No read-only type with the real model (measured, one turn). A `generalPurpose` subagent, told on `rules/grok.md` that it only reads (the page is built, whether it is followed is not measured) |
| A question to a running one | **App** `SendMessage` | **App** A message to the subagent | **App** `resume` with its id (the tool's own text, session) |

## 6. Hooks, event by event

Claude Code runs a shell hook per job (`hooks/hooks.json`, through `hooks/run.sh`) and a module inside the app
(`hooks/register.tsx`). Codex runs one command for every event, `keel hook event` (`scripts/keel-hook`), from
`~/.codex/hooks.json`, so the person approves Keel's hooks once.

| Event | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Session starts | **App** `SessionStart`: setup check and rules, name, time log, the board's start and version line. Module: `session.start` | **App** `SessionStart`: the same except the name, plus the live record and the nested repository check | **App** `SessionStart`, source `new` or `load`: matchers such as `startup` never match (measured); adds no text |
| Prompt sent | **App** `UserPromptSubmit`: time log. Module `prompt.submit`: separate-session rule | **App** `UserPromptSubmit`: time log, separate-session rule, live record (busy), session's name | **App** `UserPromptSubmit`, for a subagent too; not for a turn a background command started (measured) |
| Before a tool runs | **App** `PreToolUse` on `AskUserQuestion` and `ExitPlanMode`: board's notice. Module `tool.call` on `Skill`: separate-session rule | **App** `PreToolUse`: board's notice for `request_user_input`, separate-session rule | **App** `PreToolUse`; can deny (measured) |
| After a tool ran | **App** `PostToolUse`: time log | **App** `PostToolUse`: time log, 50% nudge, nested repository check | **App** `PostToolUse`; its added text reaches the model (measured) |
| Permission asked | **App** `PermissionRequest`: board's notice. `Notification`: time log | **App** `PermissionRequest`: both, and what the session waits for. `keel-hook` rewrites it as Claude Code's `Notification` for the time log | **App** `Notification`, `permission_prompt` (measured). There is no `PermissionRequest`: that one entry is skipped with an error (measured) |
| Subagent starts, stops | **App** `SubagentStart`, `SubagentStop`: time log | **App** The same events: time log | **App** `SubagentStart`, `SubagentStop` (measured) |
| Turn ends | **App** `Stop`: time log, stop reminders. Module `turn.complete`: looks at the checkout again | **App** `Stop`: time log, stop reminders, plan to review, nudges, nested repository check, live record (idle) | **App** `Stop`; can hold the turn's end. Also fires at the session's end, with `reason: shutdown`, before or after `SessionEnd` (measured) |
| Turn interrupted | **Not needed** Claude Code's own session file has the state | **App** `Interrupt`: time log (as a stop), live record (idle) | **App** `StopCancelled` (measured); `StopFailure` after an error (docs) |
| Session ends | **App** `SessionEnd`: time log, board | **App** `SessionEnd`: time log, board, live record removed | **App** `SessionEnd`, on a closed window too; also when a subagent ends, with `agent_type` (measured) |
| MCP server asks for input | **App** `Elicitation`: board's notice | **Missing** No such event | **Partly** The app shows the request, but no hook or notification fires, so the board can't tell (measured). Its own question to the person does give `elicitation_dialog` (measured) |
| App makes a worktree | **App** `WorktreeCreate` runs Keel's `create-worktree` | **Not needed** `keel start` makes the worktree | **Not needed** `keel start` makes the worktree |
| Idle | **App** Module `session.state` | **Missing** No event; the live record says idle, and the board's daemon reads it | **App** `Notification`, `idle_prompt`, 60 seconds after (measured) |
| Code inside the app | **App** Modules (keel, keel-master, keel-messaging) | **Missing** The hook and the board's daemon do those jobs | **Missing** None seen in the guide |
| Approval of Keel's hooks | **Not needed** | **Partly** Once, in `/hooks`; again when an entry of `codex/hooks.json` changes, so new work goes into `keel-hook` | **Partly** Folder trust, once. A changed or added hook ran at the next session without a question (measured, headless) |

## 7. A ticket's phases

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Worktree, `state.yaml`, handoffs, PR | **Keel** `keel start`, the phase skills | **Keel** The same | **Keel** The same (proposed); a session, its plugin and its hooks work in a linked worktree (measured) |
| Plan and implementation each in their own session | **Keel** The module asks `hooks/auto/session-rule.ts` | **Keel** `keel-hook` asks the same rule through `scripts/phase-guard.ts` | **Keel** The same rule, from `PreToolUse` and `UserPromptSubmit` (proposed) |
| Plan mode on | **App** The agent switches it on | **Partly** The person types `/plan`; the hook tells the agent to ask for it | **Not needed** Keel doesn't use it for the plan: `rules/grok.md` says so and the hook refuses the switch in the session that makes the plan (measured). Only on a Mac without Plannotator does the agent switch it on |
| Is plan mode on | **App** The agent knows | **Keel** Read from Codex's session log (`collaboration_mode_kind`): the hook's input doesn't say | **App** `permissionMode: plan` in every hook's input except `SessionStart`'s (measured) |
| Plan approved | **App** `ExitPlanMode`, or Plannotator | **Partly** The person approves, switches plan mode off, then it goes on | **Keel** `keel plan-review` opens the ticket's plan in Plannotator and prints the decision; Grok wakes the session when it ends (measured with a stand-in Plannotator). Grok's own review can't be replaced from a hook (measured) |
| Question to the person | **App** `AskUserQuestion` | **App** `request_user_input`; outside plan mode through `features.default_mode_request_user_input`, which the launcher sets and OpenAI calls unfinished | **App** `AskQuestion`, also outside plan mode (measured, with the real model too) |
| Task list | **App** Its own, one per worktree (`CLAUDE_CODE_TASK_LIST_ID`), switched on by `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` | **Keel** keel-tasks' MCP server, with the same four tools; files in the ticket's `tasks/`. Codex's `update_plan` is switched off | **App** `TodoWrite` (measured); comes back with a resumed session, not in a new one (docs) |
| `state.yaml` broken: agent is told | **Keel** `time-log.sh` after a tool call (`lib/state-check.sh`) | **Keel** `keel-hook`, the same check | **Keel** The same check, from `PostToolUse` (proposed) |
| Time per phase | **Keel** `scripts/time-log.sh` and `keel time` | **Keel** The same script, called by `keel-hook` with `KEEL_APP=codex` | **Keel** The same script (proposed) |
| Test video | **Keel** keel-browser's MCP server and `test-video` | **Keel** The same | **Keel** The same (proposed); a plugin's MCP server starts in the worktree (measured), keel-browser's own used in the real try |
| Tests signed in with a test profile (`keel project browser`) | **Keel** keel-browser's launcher, in any Chromium browser | **Keel** The same | **Keel** The same |

## 8. Auto-mode

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Switch | **Keel** `/keel:auto`, the board's AUTO switch, `keel start --auto` | **Keel** The same; refused while the session can't reach the master (`scripts/lib/auto-ready.mjs`) | **Keel** The same (proposed) |
| Ask the master | **App** Remote Control; keel-messaging when the master runs in Codex | **Keel** `keel-messaging send master --wait-reply 20m` | **Keel** keel-messaging (proposed) |
| No answer in 20 minutes | **App** A timer in the session | **Keel** keel-messaging's job in the board's daemon | **App** A background command that ends starts a turn in an idle session (measured) |
| How full the context is | **App** The module's `$.session.usage()` | **Keel** The last `token_count` line of Codex's session log | **App** The status line's input has `context_window.used_percentage` (docs); no hook input seen has it (measured) |
| Hand off at 50% | **Keel** In the module, switched off (`KEEL_CLAUDE_NUDGE=1` brings it back) | **Keel** `keel-hook`: a note on a tool result, or it holds the end of the turn | **Keel** A note on a tool result (proposed) |
| What would stop an unattended run | **App** The person's permission settings | **Keel** `codex-setup.mjs autostops` and the doctor list it | **Keel** A list as for Codex, from the project's `[permission]` and the person's (proposed) |

## 9. Master

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| keel-master for one session only | **App** `--plugin-dir` and `--settings` | **App** `-c 'plugins={…}'`: installed, but off for the user | **Keel** The master starts in a folder of its own, with the checkout as `--add-dir` (measured with a plugin); keel-master's skills and hooks in that folder's `.grok/` (proposed). `--plugin-dir` loads only hooks, `--agent` is refused, `GROK_CONFIG` ignores plugins (measured) |
| Its instructions | **App** System prompt | **Keel** SessionStart hook (`scripts/codex-master.mjs context`) | **App** `--rules` (proposed) |
| Which process is the master | **Keel** The module writes the process into `session.json` | **Keel** The hook claims it by a launch id (`codex-master.mjs claim`) | **App** `active_sessions.json`: session id, process, folder (measured) |
| Alive, busy | **Keel** The module's heartbeat every 30 s (`lib/master-live.mjs`) | **Keel** The live record, checked against the session's log (same file) | **Keel** Alive from `active_sessions.json`; busy from hooks (proposed) |
| Briefing and other requests | **Keel** The module submits the request as a turn when idle | **Keel** The board's daemon runs `codex queue` when idle (`board/src/lib/master-codex.ts`) | **Keel** A background command that waits for a request wakes the session (proposed) |
| Restart or stop itself | **Keel** At once | **Keel** Leaves `.ask.json` in its handoffs folder; the daemon does it | **Keel** At once, as in Claude Code, while the sandbox is off (proposed); where `ps` is blocked, the daemon as for Codex |
| Hand off at 70% | **Keel** Module | **Keel** `keel-hook`, at the end of a turn | **Keel** The `Stop` hook, as the 50% nudge (proposed) |
| Where it may write | **App** As the sandbox allows | **App** Its checkout, and its handoffs folder (`--add-dir`) | **App** Anywhere, as the sandbox is off by default; else its folder and `--add-dir` (docs) |
| A project's master plugins | **App** Whole plugin | **Partly** Their skills only | **Keel** Written into the master's own folder, as keel-master (proposed) |

## 10. Messages between sessions

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| To a session of the same app, same Mac | **App** `SendMessage` | **App** `codex queue` | **Keel** keel-messaging (proposed); the app's own messages stay inside one session (docs) |
| Same app, another Mac | **App** Remote Control, within one Claude account; else keel-messaging | **Keel** keel-messaging | **Keel** keel-messaging (proposed) |
| To the other app | **Keel** keel-messaging | **Keel** keel-messaging | **Keel** keel-messaging (proposed) |
| Receiving one from keel-messaging | **Keel** A file in the session's inbox; the module submits it when idle | **Keel** The daemon's job runs `codex queue` | **Keel** A waiting background command, whose end starts a turn (the waking measured; the use proposed) |
| List of sessions on every Mac | **Keel** `keel board peers` | **Keel** The same, without an account or a Remote Control address | **Keel** The same, with no route: no messages to Grok in the first version. Published apart (`devices/<id>.agentSessions`), since an older Keel would take it for Claude Code |
| Plannotator Inbox | **App** Its plugin's tool | **App** Its MCP server, added by `keel setup codex --inbox` | **App** Its MCP server, in `[mcp_servers]` (proposed). Plannotator connects no Grok by itself, and its guide sends such apps to that server; an answer may then not wake the session (read in its guide) |

## 11. Board

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Running sessions | **App** `~/.claude/sessions/<pid>.json`, by folder (`board/src/lib/claude-sessions.ts`) | **Keel** `<session id>.live.json`, written by `keel-hook` (`board/src/lib/codex-sessions.ts`) | **Keel** The same kind of record, in `grok-sessions/`, read by the same code; on the card in a field of its own, `agentSessions` |
| Busy or idle | **App** In the same file | **Keel** In the live record: a prompt makes it busy, a stop idle | **Keel** From `UserPromptSubmit`, `Notification` `task_complete` (a turn that started by itself), `Stop`, `StopFailure` and `StopCancelled`, leaving out events with `agent_type` (measured) |
| Waits on you | **Keel** A question still open in the session's transcript, and the events its hooks leave for the board (`board/src/lib/derive.ts`) | **Partly** `<session id>.wait.json`. A long command you allowed keeps "waiting" until it ends; a subagent's question doesn't show | **App** `Notification`: `permission_prompt`, and `elicitation_dialog` for a question (measured) |
| Earlier sessions | **App** `~/.claude/projects/**/*.jsonl` | **App** First line of `~/.codex/sessions/**/rollout-*.jsonl`; OpenAI calls the format unstable | **App** `~/.grok/agent-host/sessions/<id>/meta.json` (title, folder, dates; measured), read by `board/src/lib/grok-sessions.ts`; xAI documents no such file |
| Backup of sessions | **Keel** To `transcript/` in the bucket | **Keel** To `codex/<day>/`, whole files | **Keel** Both folders, `agent-host/sessions/<id>` and the transcript: the transcript alone can't be resumed (measured) |
| Restore, then go on | **App** `claude --resume <id>` | **App** `codex resume <id>` | **App** `grok -r <id>` goes on, also after `agent-host/sessions/<id>` was moved away and back; without that folder it is not found (measured) |
| Task list on the card | **Keel** Reads `~/.claude/tasks/<list>/` (`board/src/lib/tasks.ts`) | **Keel** Reads the ticket's `tasks/` | **Keel** The board reads the session's `plan.json` (docs; proposed) |
| macOS notices | **Keel** `board/scripts/notify-*.sh`, from its hooks | **Keel** The same scripts, called by `keel-hook` | **Keel** The same scripts, saying "Grok Build" |
| Start a ticket on another Mac | **Keel** `keel board device-run <device> start-ticket` | **Keel** The same, with `--app codex` | **Keel** The same, with `--app grok` (not tried) |
| Ticket, phase, PRs, Linear, AUTO, Desk, Activity Log | **Keel** From `state.yaml` and the store: no app involved | **Keel** The same | **Keel** The same; AUTO is refused with the reason |

## 12. What you see in the session

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Name, context, branch | **App** `statusLine` command (`scripts/statusline`) | **Keel** A small MCP server (`scripts/codex-statusline.ts`), which the launcher sets as `tui.status_line_provider` | **Keel** `scripts/grok-statusline`, set by `keel setup grok` as `[ui.status_line]` `command` in `~/.grok/config.toml`. Grok takes one only for the user, never for a project or one session (measured), so it prints nothing outside Keel's projects |
| Ticket, phase, AUTO | **Keel** The module draws pills under the prompt | **Keel** Second line of the same status line | **Keel** Second line of the same status line |
| Usage limits | **Keel** The module | **Keel** The same status line | **Keel** `grok usage --json` prints the plan's limit (`--help`; not tried, needs an account); it is not in the status line's input (docs) |
| Project pane (`/keel-project`) | **Keel** The module draws it | **Missing** No panes. The card's details on the board show the same, without Vercel previews (decided) | **Missing** The board's card details show the same |
| Status line in a session Keel didn't start | **Partly** First line only | **Missing** | **App** Set in the user's config, so every session has it; a project can't set it (docs) |

## 13. Permissions and sandbox

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Keel's commands outside the sandbox | **App** `sandbox.excludedCommands`, by `keel setup claude-settings` | **App** `allow` rules in `~/.codex/rules/keel.rules`, by `keel setup codex` | **Not needed** Grok's sandbox is off by default (docs). With it on: no way found to let one command out, only folders in a profile (docs) |
| What that does to the question | **App** You are still asked as your settings say | **App** An `allow` rule skips the question too, so Keel allows only what reads, plus a few of its own | **App** An `allow` rule skips the question (measured) |
| Same name, another program | **Not needed** Only leaves the sandbox | **Keel** `host_executable` pins each name to `~/.local/bin`: Codex matches a name at any path | **Partly** `./keel` and a full path are not let through, but the rule runs whichever `keel` is first on `PATH`. A command that changes `PATH` asks, even with an allow rule; once let through, the change holds (measured). So the gap is only where the person let it through, or runs with `--always-approve`, which asks about nothing anyway |
| Profile with `deny` entries | **Not needed** | **Keel** Nothing leaves the sandbox then, so setup adds the folders Keel needs to your profile | **Keel** With the sandbox on, no command can leave it (docs): setup would name the folders Keel needs, in the person's `sandbox.toml` (proposed). Git in a linked worktree works under `workspace` (docs) |
| `git add`, `git commit` in a worktree | **App** Works | **Keel** The worktree's git folder in its `.codex/config.toml`, the main checkout's in your profile | **App** Work, in the `workspace` sandbox too (scratch repository under `/private/tmp`, which that sandbox always lets it write: to be tried elsewhere) |
| `git push`, `gh` | **App** As your settings say | **App** As your rules say; asked each time under a `deny` profile | **App** As your settings say; Keel writes no rule for them. Grok takes over Claude Code's mode, and `bypassPermissions` runs them unasked (measured) |
| `gcloud`, `vercel` ask first | **App** `ask` rules | **App** `prompt` rules | **App** `ask` rules, which win over `allow` (docs) |
| Agent may not read the Keychain | **App** `deny` rule for `security` | **Missing** No rule from Keel | **App** A `deny` rule; it held against a full path, `env`, `bash -c` and a chain, not for the command with no argument (measured) |
| Where `linear`, `slack`, `grain` may write a file | **Keel** In the commands (`scripts/lib/write-guard.ts`): checkout, `$TMPDIR`, scratch folder, Downloads, Grain's folder | **Keel** In the same place: checkout and `$TMPDIR` | **Keel** The same guard, once it knows `GROK_SESSION_ID` (proposed) |
| A nested git repository that was staged | **Keel** Unstaged by the launcher and when the worktree is removed (`scripts/lib/gitlink-guard.sh`) | **Keel** Also after each tool call, prompt and turn | **Keel** The same (proposed) |
| Trust | **App** Asked once per folder | **App** The main checkout must be trusted, or Codex ignores the worktree's settings | **App** Once per folder; `--trust` at the start (measured) |

## 14. Plugins, install and update

| Feature | Claude Code | Codex | Grok Build |
|---|---|---|---|
| Plugin's manifest | **App** `.claude-plugin/plugin.json` | **App** `plugin.json` at the plugin's root | **Not needed** Keel is no plugin in Grok (proposed) |
| List of plugins | **App** `.claude-plugin/marketplace.json` | **App** `.agents/plugins/marketplace.json` | **App** `.grok-plugin/marketplace.json`; also takes `.claude-plugin/` (docs). A copy of the repository was added as it is, all 8 listed (measured) |
| What it reads of Keel's files for other apps | **Not needed** Nothing found: it ignores a plugin's root `plugin.json` | **Keel** Without a valid manifest and marketplace file of its own it reads Claude Code's, whose hooks file it then rejects whole; so each plugin has a root `plugin.json` with its `$schema` line | **Partly** Claude Code's plugins that are on for the whole user, with their hooks, and `CLAUDE.md`; not one that is on only in a project; none of Codex's files. `[plugins] disabled` stops one (measured) |
| Setup on a Mac | **Keel** `keel setup apply`, `keel setup claude-settings` | **Keel** `keel setup codex` (`scripts/codex-setup.mjs`), then `/hooks` by the person | **Keel** `keel setup grok` (`scripts/grok-setup.mjs`); trusting a project is the person's, once, in Grok |
| Project's shared plugin list applied | **Keel** `keel setup sync` through `scripts/lib/apps/claude.ts` | **Keel** The same through `scripts/lib/apps/codex.ts` | **Not needed** Nothing is installed in Grok; the launcher writes the files of the plugins on the list |
| On in one project only | **App** The checkout's `.claude/settings.local.json`; its worktrees read it too | **Keel** Installed but off for the user; each worktree's `.codex/config.toml` switches it on, written at every start | **Keel** Skills and hooks written into the worktree's `.grok/`, at every start; the folder must be trusted (measured). Not as a plugin: a `false` in Claude Code's settings stops it (measured) |
| Plugins' MCP servers | **App** `.mcp.json` | **Keel** Written into each worktree's config, so they run in that worktree with its `KEEL_*` variables | **App** `[mcp_servers]` in the worktree's `.grok/config.toml` (rule and table built; a test server measured) |
| A project's own plugin | **App** Loaded whole | **Partly** Loaded whole with a `.codex-plugin/plugin.json`; its hooks need approval again at each release, unless it names one fixed entry in `~/.codex/hooks.json` (`userHooks`), which Keel checks | **Keel** Its skills and hooks written into the worktree, once it says it is ready for Grok (proposed) |
| Finding a plugin's files | **Keel** `keel root <plugin>` | **Keel** The same | **Keel** The same (proposed) |
| Update | **Keel** `keel update` | **Keel** `keel update`, which also brings Codex's copies level | **Keel** `keel update` moves Keel's own copy; the worktree's files are written again at the next start (proposed) |
| Open sessions after an update | **Keel** The module runs `/reload-plugins` when idle | **App** Hooks run the new version at once, skills come at the next message; the status line after a restart | **Partly** Hooks run the new version at once; skills and rules with the next session (proposed) |
| Keel's rules after an update | **Partly** After a restart | **Partly** After a restart | **Partly** Only in a new session: a resumed one keeps the old `--rules` (measured) |
| Doctor | **Keel** `keel doctor` | **Keel** `keel doctor`, its `codex:*` lines | **Keel** `keel doctor`, its `grok:*` lines |
| Tests without an account | **App** `claude plugin validate`, `claude plugin test` | **Keel** `npm run test:codex`: the real Codex with a fake model (`scripts/codex-test/`) | **Keel** The real Grok with a fake model, no sign-in (measured) (`scripts/grok-test/`) |
