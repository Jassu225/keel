# Keel in each app: every feature, and how each app does it

As of 2027-01-01: keel 2.59.1, Claude Code 2.1.358, Codex 0.179.0. Read from Keel's code, not from a fresh run
of both apps.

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

| Gap | Claude Code | Codex |
|---|---|---|
| Follow a session from the phone | Works | Remote control is off in our ChatGPT workspace, and Keel starts Codex without the shared server it needs |
| Memory shared between Macs | Works | Codex keeps its own; nothing of Claude Code's reaches it |
| Plan mode switched on by the agent | Works | The person types `/plan` |
| Nothing is changed before the plan is approved | Plan mode blocks it; in auto-mode only the text says so | In plan mode, yes; in auto-mode, or without plan mode, only the text says so |
| Research subagents can't edit files | Blocked | Only their text says so |
| Restart a ticket's session from outside it | Works | Works |
| A project's own hooks after an update | Run at once | The person approves them again in `/hooks`, unless the plugin uses one fixed entry in `~/.codex/hooks.json` |
| Notice when an MCP server asks for input | Works | No such event |
| A master's own project plugins | Whole plugin | Skills only |

## 2. Start, name and end a session

| Feature | Claude Code | Codex |
|---|---|---|
| Is the app on this Mac | **Keel** `scripts/lib/apps.mjs`, `apps.sh`: the `claude` command on PATH or in its usual folders, or Keel is running inside it | **Keel** The same, for the `codex` command |
| Which app a ticket gets | **Keel** `scripts/lib/agents.mjs`: `--app`, the ticket's `app`, this Mac's choice, the project's default, else the one app present (Claude Code when both are) | **Keel** The same |
| A ticket stays in its app | **Keel** `app:` in `state.yaml`; another `--app` is refused (`lockNote`) | **Keel** The same |
| Launcher | **Keel** `scripts/keel-claude` runs `claude` | **Keel** `scripts/keel-codex` runs `codex --no-daemon`, so closing the window ends the session |
| Check before the start | **Not needed** A plugin that is switched on loads | **Keel** `codex-setup.mjs ready` asks Codex what it would load and refuses the start when Keel is not in it: Codex leaves it out without a word |
| First message | **App** Argument of `claude`; a skill is `/keel:name` | **App** Argument of `codex`; the launcher turns `/keel:name` into `$keel:name` |
| Session in a new window | **Keel** `scripts/lib/terminal.sh`: Ghostty, else Terminal.app, else no window (macOS `screen`) | **Keel** The same |
| Session's name | **App** `claude --name`, and `sessionTitle` from the SessionStart hook | **Keel** No flag for it: at the first prompt the hook names the thread (`codex-setup.mjs name`) |
| Session's id, for scripts | **App** `$CLAUDE_CODE_SESSION_ID`; `keel session id` prints it | **App** `$CODEX_THREAD_ID`; `keel session id` prints it |
| Keel's tokens kept out | **Keel** `scripts/lib/session-env.sh`, in the window and in the launcher | **Keel** The same |
| Restart from inside | **Keel** `keel session restart`: a new window opens, then ends the old process, found through `$CLAUDE_PID` | **Keel** The same command; the process is the `codex --no-daemon` above it. Where the sandbox hides it, the board's daemon does it from Keel's live record |
| Restart from outside | **Keel** The board knows the process (`keel board session`) | **Keel** The same command; the session is found through Keel's live record |
| Servers and watchers left running | **Keel** `scripts/session-procs.mjs` lists them for the handoff, and stops them | **Partly** Stopped with the session, without the list |
| Session in the cloud | **App** `claude --cloud`; prints the link | **App** `codex exec --cloud`; prints an id, takes no name, needs a GitHub origin |
| Follow it from the phone | **App** Remote Control (`--rc`) | **Missing** See section 1 |

## 3. Texts a session gets

| Feature | Claude Code | Codex |
|---|---|---|
| Keel's rules (`rules/keel-rules.md`, and `keel-rules-ticket.md` except in a master) | **App** `--append-system-prompt-file` from the launcher; a plain `claude` gets them from the SessionStart hook | **App** SessionStart hook's `additionalContext` |
| Room for a hook's text | **App** 10,000 characters | **App** About 2,500 tokens, raised by `additionalContextLimit` in `codex/hooks.json` |
| What is different in this app | **Not needed** The shared texts name no app | **Keel** `rules/codex.md`, first in the SessionStart text |
| Auto-mode page, while auto is on | **App** In the system prompt | **App** SessionStart hook |
| Project's own rules, from its profile | **Keel** SessionStart hook (`scripts/ensure-setup.sh`) | **Keel** The same script, called by `scripts/keel-hook` |
| Messaging rule | **App** keel-messaging's own SessionStart hook | **Keel** `keel-hook` adds the same file where the plugin is on; else `rules/codex-queue.md` |
| Extra text for the plan phase | **Not needed** | **Keel** `rules/codex-plan.md`, added when the plan skill is opened |
| Project's `CLAUDE.md` | **App** Read by itself | **App** Read where there is no `AGENTS.md`: Keel sets `project_doc_fallback_filenames` in each worktree |
| `CLAUDE.local.md` | **App** Read by itself | **Partly** `rules/codex.md` tells the agent to read it |
| The app's own memory | **App** Loaded by itself | **App** Its own, apart from Claude Code's |
| Memory shared between Macs | **Keel** `autoMemoryDirectory` points to a git clone (`keel setup memory`) | **Missing** |
| Texts after a compaction | **App** The system prompt stays; the hook runs again | **App** SessionStart runs again with `source: compact`; the phase notes are given again too |

## 4. Skills

| Feature | Claude Code | Codex |
|---|---|---|
| Skill files | **App** `skills/<name>/SKILL.md` | **App** The same files |
| How a person names one | **App** `/keel:create_plan` | **App** `$keel:create_plan` |
| **Seeing that a skill is opened by the agent** | **App** The module gets `tool.call` for the `Skill` tool | **Keel** No such event. `keel-hook` reads each Bash command at `PreToolUse` and looks for one that opens `create_plan/SKILL.md` or `implement-plan/SKILL.md` |
| Seeing that the person typed a skill | **App** The module's `prompt.submit`, with the command's name | **Keel** `UserPromptSubmit`: the hook looks for `$keel:create_plan` in the prompt's text |
| Refusing a skill | **App** `{ deny }`, or `{ drop }` for a typed one | **App** `permissionDecision: deny`, or `decision: block` for a typed one |
| Long skills | **App** Arrive whole | **Partly** Cut at 8,000 bytes, without a mark. The phase skills are kept shorter (`scripts/lib/shared-texts.spec.ts`); for others `rules/codex.md` says to read the whole file |
| Tools a skill may use (`allowed-tools`) | **App** Followed | **Missing** Ignored |
| Built-in code review | **App** `/code-review` | **Keel** A rule: start a reviewing subagent |

## 5. Subagents

| Feature | Claude Code | Codex |
|---|---|---|
| Locator, analyzer, pattern finder, web researcher, simplifier, recording watcher | **Keel** Skills that a plain subagent is told to use | **Keel** The same skills |
| Clean context for a subagent | **App** Starts fresh | **App** Only with `fork_turns: "none"`: `rules/codex.md` says so |
| Research ones change no file | **App** `disallowed-tools` in the skill | **Partly** Only their text: Codex ignores that line, and a subagent has the session's permissions |
| A question to a running one | **App** `SendMessage` | **App** A message to the subagent |

## 6. Hooks, event by event

Claude Code runs a shell hook per job (`hooks/hooks.json`, through `hooks/run.sh`) and a module inside the app
(`hooks/register.tsx`). Codex runs one command for every event, `keel hook event` (`scripts/keel-hook`), from
`~/.codex/hooks.json`, so the person approves Keel's hooks once.

| Event | Claude Code | Codex |
|---|---|---|
| Session starts | **App** `SessionStart`: setup check and rules, name, time log, the board's start and version line. Module: `session.start` | **App** `SessionStart`: the same except the name, plus the live record and the nested repository check |
| Prompt sent | **App** `UserPromptSubmit`: time log. Module `prompt.submit`: separate-session rule | **App** `UserPromptSubmit`: time log, separate-session rule, live record (busy), session's name |
| Before a tool runs | **App** `PreToolUse` on `AskUserQuestion` and `ExitPlanMode`: board's notice. Module `tool.call` on `Skill`: separate-session rule | **App** `PreToolUse`: board's notice for `request_user_input`, separate-session rule |
| After a tool ran | **App** `PostToolUse`: time log | **App** `PostToolUse`: time log, 50% nudge, nested repository check |
| Permission asked | **App** `PermissionRequest`: board's notice. `Notification`: time log | **App** `PermissionRequest`: both, and what the session waits for. `keel-hook` rewrites it as Claude Code's `Notification` for the time log |
| Subagent starts, stops | **App** `SubagentStart`, `SubagentStop`: time log | **App** The same events: time log |
| Turn ends | **App** `Stop`: time log, stop reminders. Module `turn.complete`: looks at the checkout again | **App** `Stop`: time log, stop reminders, plan to review, nudges, nested repository check, live record (idle) |
| Turn interrupted | **Not needed** Claude Code's own session file has the state | **App** `Interrupt`: time log (as a stop), live record (idle) |
| Session ends | **App** `SessionEnd`: time log, board | **App** `SessionEnd`: time log, board, live record removed |
| MCP server asks for input | **App** `Elicitation`: board's notice | **Missing** No such event |
| App makes a worktree | **App** `WorktreeCreate` runs Keel's `create-worktree` | **Not needed** `keel start` makes the worktree |
| Idle | **App** Module `session.state` | **Missing** No event; the live record says idle, and the board's daemon reads it |
| Code inside the app | **App** Modules (keel, keel-master, keel-messaging) | **Missing** The hook and the board's daemon do those jobs |
| Approval of Keel's hooks | **Not needed** | **Partly** Once, in `/hooks`; again when an entry of `codex/hooks.json` changes, so new work goes into `keel-hook` |

## 7. A ticket's phases

| Feature | Claude Code | Codex |
|---|---|---|
| Worktree, `state.yaml`, handoffs, PR | **Keel** `keel start`, the phase skills | **Keel** The same |
| Plan and implementation each in their own session | **Keel** The module asks `hooks/auto/session-rule.ts` | **Keel** `keel-hook` asks the same rule through `scripts/phase-guard.ts` |
| Plan mode on | **App** The agent switches it on | **Partly** The person types `/plan`; the hook tells the agent to ask for it |
| Is plan mode on | **App** The agent knows | **Keel** Read from Codex's session log (`collaboration_mode_kind`): the hook's input doesn't say |
| Plan approved | **App** `ExitPlanMode`, or Plannotator | **Partly** The person approves, switches plan mode off, then it goes on |
| Question to the person | **App** `AskUserQuestion` | **App** `request_user_input`; outside plan mode through `features.default_mode_request_user_input`, which the launcher sets and OpenAI calls unfinished |
| Task list | **App** Its own, one per worktree (`CLAUDE_CODE_TASK_LIST_ID`), switched on by `CLAUDE_CODE_ENABLE_TODO_TOOLS=1` | **Keel** keel-tasks' MCP server, with the same four tools; files in the ticket's `tasks/`. Codex's `update_plan` is switched off |
| `state.yaml` broken: agent is told | **Keel** `time-log.sh` after a tool call (`lib/state-check.sh`) | **Keel** `keel-hook`, the same check |
| Time per phase | **Keel** `scripts/time-log.sh` and `keel time` | **Keel** The same script, called by `keel-hook` with `KEEL_APP=codex` |
| Test video | **Keel** keel-browser's MCP server and `test-video` | **Keel** The same |

## 8. Auto-mode

| Feature | Claude Code | Codex |
|---|---|---|
| Switch | **Keel** `/keel:auto`, the board's AUTO switch, `keel start --auto` | **Keel** The same; refused while the session can't reach the master (`scripts/lib/auto-ready.mjs`) |
| Ask the master | **App** Remote Control; keel-messaging when the master runs in Codex | **Keel** `keel-messaging send master --wait-reply 20m` |
| No answer in 20 minutes | **App** A timer in the session | **Keel** keel-messaging's job in the board's daemon |
| How full the context is | **App** The module's `$.session.usage()` | **Keel** The last `token_count` line of Codex's session log |
| Hand off at 50% | **Keel** In the module, switched off (`KEEL_CLAUDE_NUDGE=1` brings it back) | **Keel** `keel-hook`: a note on a tool result, or it holds the end of the turn |
| What would stop an unattended run | **App** The person's permission settings | **Keel** `codex-setup.mjs autostops` and the doctor list it |

## 9. Master

| Feature | Claude Code | Codex |
|---|---|---|
| keel-master for one session only | **App** `--plugin-dir` and `--settings` | **App** `-c 'plugins={…}'`: installed, but off for the user |
| Its instructions | **App** System prompt | **Keel** SessionStart hook (`scripts/codex-master.mjs context`) |
| Which process is the master | **Keel** The module writes the process into `session.json` | **Keel** The hook claims it by a launch id (`codex-master.mjs claim`) |
| Alive, busy | **Keel** The module's heartbeat every 30 s (`lib/master-live.mjs`) | **Keel** The live record, checked against the session's log (same file) |
| Briefing and other requests | **Keel** The module submits the request as a turn when idle | **Keel** The board's daemon runs `codex queue` when idle (`board/src/lib/master-codex.ts`) |
| Restart or stop itself | **Keel** At once | **Keel** Leaves `.ask.json` in its handoffs folder; the daemon does it |
| Hand off at 70% | **Keel** Module | **Keel** `keel-hook`, at the end of a turn |
| Where it may write | **App** As the sandbox allows | **App** Its checkout, and its handoffs folder (`--add-dir`) |
| A project's master plugins | **App** Whole plugin | **Partly** Their skills only |

## 10. Messages between sessions

| Feature | Claude Code | Codex |
|---|---|---|
| To a session of the same app, same Mac | **App** `SendMessage` | **App** `codex queue` |
| Same app, another Mac | **App** Remote Control, within one Claude account; else keel-messaging | **Keel** keel-messaging |
| To the other app | **Keel** keel-messaging | **Keel** keel-messaging |
| Receiving one from keel-messaging | **Keel** A file in the session's inbox; the module submits it when idle | **Keel** The daemon's job runs `codex queue` |
| List of sessions on every Mac | **Keel** `keel board peers` | **Keel** The same, without an account or a Remote Control address |
| Plannotator Inbox | **App** Its plugin's tool | **App** Its MCP server, added by `keel setup codex --inbox` |

## 11. Board

| Feature | Claude Code | Codex |
|---|---|---|
| Running sessions | **App** `~/.claude/sessions/<pid>.json`, by folder (`board/src/lib/claude-sessions.ts`) | **Keel** `<session id>.live.json`, written by `keel-hook` (`board/src/lib/codex-sessions.ts`) |
| Busy or idle | **App** In the same file | **Keel** In the live record: a prompt makes it busy, a stop idle |
| Waits on you | **Keel** A question still open in the session's transcript, and the events its hooks leave for the board (`board/src/lib/derive.ts`) | **Partly** `<session id>.wait.json`. A long command you allowed keeps "waiting" until it ends; a subagent's question doesn't show |
| Earlier sessions | **App** `~/.claude/projects/**/*.jsonl` | **App** First line of `~/.codex/sessions/**/rollout-*.jsonl`; OpenAI calls the format unstable |
| Backup of sessions | **Keel** To `transcript/` in the bucket | **Keel** To `codex/<day>/`, whole files |
| Restore, then go on | **App** `claude --resume <id>` | **App** `codex resume <id>` |
| Task list on the card | **Keel** Reads `~/.claude/tasks/<list>/` (`board/src/lib/tasks.ts`) | **Keel** Reads the ticket's `tasks/` |
| macOS notices | **Keel** `board/scripts/notify-*.sh`, from its hooks | **Keel** The same scripts, called by `keel-hook` |
| Start a ticket on another Mac | **Keel** `keel board device-run <device> start-ticket` | **Keel** The same, with `--app codex` |
| Ticket, phase, PRs, Linear, AUTO, Desk, Activity Log | **Keel** From `state.yaml` and the store: no app involved | **Keel** The same |

## 12. What you see in the session

| Feature | Claude Code | Codex |
|---|---|---|
| Name, context, branch | **App** `statusLine` command (`scripts/statusline`) | **Keel** A small MCP server (`scripts/codex-statusline.ts`), which the launcher sets as `tui.status_line_provider` |
| Ticket, phase, AUTO | **Keel** The module draws pills under the prompt | **Keel** Second line of the same status line |
| Usage limits | **Keel** The module | **Keel** The same status line |
| Project pane (`/keel-project`) | **Keel** The module draws it | **Missing** No panes. The card's details on the board show the same, without Vercel previews (decided) |
| Status line in a session Keel didn't start | **Partly** First line only | **Missing** |

## 13. Permissions and sandbox

| Feature | Claude Code | Codex |
|---|---|---|
| Keel's commands outside the sandbox | **App** `sandbox.excludedCommands`, by `keel setup claude-settings` | **App** `allow` rules in `~/.codex/rules/keel.rules`, by `keel setup codex` |
| What that does to the question | **App** You are still asked as your settings say | **App** An `allow` rule skips the question too, so Keel allows only what reads, plus a few of its own |
| Same name, another program | **Not needed** Only leaves the sandbox | **Keel** `host_executable` pins each name to `~/.local/bin`: Codex matches a name at any path |
| Profile with `deny` entries | **Not needed** | **Keel** Nothing leaves the sandbox then, so setup adds the folders Keel needs to your profile |
| `git add`, `git commit` in a worktree | **App** Works | **Keel** The worktree's git folder in its `.codex/config.toml`, the main checkout's in your profile |
| `git push`, `gh` | **App** As your settings say | **App** As your rules say; asked each time under a `deny` profile |
| `gcloud`, `vercel` ask first | **App** `ask` rules | **App** `prompt` rules |
| Agent may not read the Keychain | **App** `deny` rule for `security` | **Missing** No rule from Keel |
| Where `linear`, `slack`, `grain` may write a file | **Keel** In the commands (`scripts/lib/write-guard.ts`): checkout, `$TMPDIR`, scratch folder, Downloads, Grain's folder | **Keel** In the same place: checkout and `$TMPDIR` |
| A nested git repository that was staged | **Keel** Unstaged by the launcher and when the worktree is removed (`scripts/lib/gitlink-guard.sh`) | **Keel** Also after each tool call, prompt and turn |
| Trust | **App** Asked once per folder | **App** The main checkout must be trusted, or Codex ignores the worktree's settings |

## 14. Plugins, install and update

| Feature | Claude Code | Codex |
|---|---|---|
| Plugin's manifest | **App** `.claude-plugin/plugin.json` | **App** `plugin.json` at the plugin's root |
| List of plugins | **App** `.claude-plugin/marketplace.json` | **App** `.agents/plugins/marketplace.json` |
| What it reads of Keel's files for other apps | **Not needed** Nothing found: it ignores a plugin's root `plugin.json` | **Keel** Without a valid manifest and marketplace file of its own it reads Claude Code's, whose hooks file it then rejects whole; so each plugin has a root `plugin.json` with its `$schema` line |
| Setup on a Mac | **Keel** `keel setup apply`, `keel setup claude-settings` | **Keel** `keel setup codex` (`scripts/codex-setup.mjs`), then `/hooks` by the person |
| Project's shared plugin list applied | **Keel** `keel setup sync` through `scripts/lib/apps/claude.ts` | **Keel** The same through `scripts/lib/apps/codex.ts` |
| On in one project only | **App** The checkout's `.claude/settings.local.json`; its worktrees read it too | **Keel** Installed but off for the user; each worktree's `.codex/config.toml` switches it on, written at every start |
| Plugins' MCP servers | **App** `.mcp.json` | **Keel** Written into each worktree's config, so they run in that worktree with its `KEEL_*` variables |
| A project's own plugin | **App** Loaded whole | **Partly** Loaded whole with a `.codex-plugin/plugin.json`; its hooks need approval again at each release, unless it names one fixed entry in `~/.codex/hooks.json` (`userHooks`), which Keel checks |
| Finding a plugin's files | **Keel** `keel root <plugin>` | **Keel** The same |
| Update | **Keel** `keel update` | **Keel** `keel update`, which also brings Codex's copies level |
| Open sessions after an update | **Keel** The module runs `/reload-plugins` when idle | **App** Hooks run the new version at once, skills come at the next message; the status line after a restart |
| Keel's rules after an update | **Partly** After a restart | **Partly** After a restart |
| Doctor | **Keel** `keel doctor` | **Keel** `keel doctor`, its `codex:*` lines |
| Tests without an account | **App** `claude plugin validate`, `claude plugin test` | **Keel** `npm run test:codex`: the real Codex with a fake model (`scripts/codex-test/`) |
