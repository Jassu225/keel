# Keel in Claude Code and in Codex, side by side

As of 2026-12-23: keel 2.41.0, keel-board 0.45.2, keel-master 0.9.0, keel-messaging 0.2.3, on Claude Code
2.1.357 and Codex 0.179.0. Read from the code and its docs, not from a fresh run of both apps.

**What the last column means**

| Mark | Meaning |
|---|---|
| Same | Same files or same result |
| Other way | Same result, another mechanism |
| Partly | Works, with something missing |
| **Missing** | Not there in Codex |
| Codex only | There is nothing like it in Claude Code |

## 1. Summary

**A ticket can run from start to finish in both apps, auto-mode and master included. They are not on par
yet:** the largest gaps are what the board knows about a Codex session, and KarmaSuite's own plugin.

| Area | On par? | What Codex lacks |
|---|---|---|
| Ticket phases 1 to 4 | Yes | |
| Auto-mode | Yes | Needs keel-messaging in the project |
| Rules added to a session | Yes, for Keel's | KarmaSuite's Neon rules |
| Keel's hooks and nudges | Yes | Notices when a session waits on you |
| Skills | Nearly | `/keel:architect`, `/keel:demo-video`, KarmaSuite's own two |
| Subagents | Nearly | Read-only limits, a set model, the Grain watcher |
| Master | Nearly | Remote Control; project master plugins give skills only |
| Messages between sessions | Yes | Needs keel-messaging for anything but Codex to Codex on one Mac |
| Board | No | Live session on the card, history, backup, restore, NEEDS YOU |
| Screen | Partly | `/keel-project` pane, notices, reload after an update |
| KarmaSuite's own plugin | No | Its hooks, skills, commands and Neon connections |
| Phone | No | Remote control is off in our ChatGPT workspace (as of 2026-12-17) |

## 2. Rules added to a session

What Keel puts into the model's context by itself, and how it gets there.

| Rules | Claude Code | Codex | Status |
|---|---|---|---|
| Keel's rules (`rules/keel-rules.md`, 16,500 characters) | `keel session start`: in the system prompt. Plain `claude`: SessionStart hook | SessionStart hook | Other way |
| What differs in Codex (`rules/codex.md`) | Not needed | SessionStart hook, before all the others | Codex only |
| Project's rules named in its profile (KarmaSuite: `karmasuite.md` and one file each for Linear, Slack, Grain, Vercel, Loom) | SessionStart hook | Same hook script | Same |
| Messaging rule (`keel-messaging/rules/messaging.md`) | That plugin's own SessionStart hook | Keel's hook adds the same file, where the plugin is on | Same |
| Neon rules (`ks-karmasuite/rules/neon.md`) | That plugin's own SessionStart hook | Not added | **Missing** |
| Master's instructions (`keel-master/instructions.md`) | Hidden text on the first prompt and on each wake-up | SessionStart hook, with a short page on what differs for a master in Codex | Other way |
| Project's master-only rules (`master.rules`) | System prompt | SessionStart hook | Other way |
| Project's `CLAUDE.md` | Read by the app | Read by the app when there is no `AGENTS.md` (Keel sets this in each worktree) | Same |
| `CLAUDE.local.md` | Read by the app | A rule tells the agent to read it | Partly |
| Notes such as "a key is missing" or "the plugin list changed" | SessionStart hook | Same hook script | Same |
| Claude Code's auto memory | Loaded by the app | Not loaded | **Missing** |

**How much text fits**

| | Claude Code | Codex |
|---|---|---|
| Limit for one hook's text | 10,000 characters | About 80,000 characters, with the limit Keel sets |
| A KarmaSuite session started by Keel | About 7,300 in Keel's hook (Keel's rules are in the system prompt): fits | About 31,000: fits |
| A KarmaSuite session started with plain `claude` | About 24,000: over the limit, so the rules don't arrive whole | |

So on this point a plain `claude` is worse off than Codex. It is a known item in `backlog.md`.

## 3. Rules enforced by code

These don't rely on the model following a text.

| Rule | Claude Code | Codex | Status |
|---|---|---|---|
| Plan and implementation each get their own session | Keel's module refuses the skill | The hook refuses the prompt, or the command that opens the skill's file | Other way |
| Auto-mode: hand off and restart at 50% context | Module: a hidden note on a tool result, or a turn of its own after 30 s idle | Hook: a note on a tool result, or it holds the end of the turn | Other way |
| Master: hand off and restart at 70% context | Module | Hook, at the end of a turn | Other way |
| "Plan mode is off, ask for `/plan`" | Not needed: the agent can switch it on | Hook | Codex only |
| A nested git repository that was staged is unstaged | At session start and at worktree removal | Also after each tool call, prompt and turn | Codex only for the "during" part |
| Linear, Slack and Grain commands refuse a project that doesn't use that source | In the commands | In the commands | Same |
| Those commands write files only inside the checkout or `$TMPDIR` | No limit from Keel | In the commands | Codex only |
| Session can restart only itself | A text rule | The command refuses another unit | Partly (stricter in Codex) |
| Production Neon guard (KarmaSuite) | Hook before each Neon tool call | Doesn't run | **Missing** |

## 4. Hooks, event by event

In Claude Code each plugin has its own hooks. In Codex every event runs one command, `keel hook event`,
which does the work of all of them. That way you approve Keel's hooks once.

| Event | Claude Code | Codex | Status |
|---|---|---|---|
| Session starts | Setup check, rules, session name, time log, keel-board's start and its version line, messaging rule | Setup check, rules, time log, live record, nested repository check | Partly: no keel-board start or version line |
| Prompt sent | Time log | Time log, session name, separate-session rule, live record | Same |
| Before a tool runs | Tells the board about a question or a plan; separate-session rule (module) | Separate-session rule | Partly |
| After a tool ran | Time log; 50% nudge (module) | Time log, 50% nudge, nested repository check | Same |
| Permission asked | Time log, tells the board | Time log | Partly: the board isn't told |
| MCP server asks for input | Tells the board | No such event | **Missing** |
| Subagent starts or stops | Time log; KarmaSuite's format and lint | Time log | Partly |
| Turn ends | Time log, tells the board; KarmaSuite's format and lint | Time log, nudges, nested repository check, live record | Partly |
| You interrupt | No event used | Time log, live record | Codex only |
| Session ends | Time log, tells the board | Time log, live record removed | Same |
| App makes a worktree | Goes through Keel's `create-worktree` | No such event; `keel start` makes the worktree | Other way |

## 5. Skills

`/keel:create_plan` in Claude Code is `$keel:create_plan` in Codex. Both load the same `SKILL.md` files.

| Skill | Claude Code | Codex | Status |
|---|---|---|---|
| Phases: `project-manager`, `user-context-generator`, `research_codebase`, `create_plan`, `implement-plan` | Yes | Yes | Same |
| `create_pr`, `create_handoff`, `config`, `auto` | Yes | Yes | Same |
| `keel-linear:linear`, `keel-slack:slack` | Yes | Yes | Same |
| `keel-grain:grain-cli` | Yes | Yes, without watching a recording's screen | Partly |
| `keel-browser:test-video` | Yes | Yes | Same |
| `keel-messaging:messaging` | Yes | Yes | Same |
| `keel-master:*` (7 skills) | Yes, in a master | Yes, in a master | Same |
| `/keel:architect`, `/keel:demo-video` | Yes | No | **Missing** |
| KarmaSuite's `add-page-ai-chat`, `create-report-agent` | Yes | No | **Missing** |
| `greploop`, `check-pr` (yours, not Keel's) | Yes | Yes, installed on this Mac | Same |
| Built-in `/code-review` | Yes | A rule has the agent start a reviewing subagent instead | Other way |
| Long skill texts | Arrive whole | Codex cuts a named skill at 8,000 bytes; a rule tells the agent to read the whole file | Partly: relies on the agent |

## 6. Subagents

| | Claude Code | Codex | Status |
|---|---|---|---|
| Codebase locator, analyzer, pattern finder, web researcher, code simplifier | Agents of their own | Skills a plain subagent is told to use; same texts | Other way |
| Read-only for the research ones | By their tool list | By their text only | Partly |
| Model | Set per agent (Opus) | Not set by Keel | Partly |
| Follow-up question to a running subagent | `SendMessage` | A message to the subagent | Same |
| Grain recording watcher | Yes | No | **Missing** |

## 7. A ticket's phases

| | Claude Code | Codex | Status |
|---|---|---|---|
| Start: `keel start KAR-123` | Yes | `--app codex`, or make it the default for a project or a Mac | Same |
| Workflow files, `state.yaml`, handoffs | Yes | Yes | Same |
| Plan mode | The agent switches it on | You type `/plan`; the agent asks for it | Partly: one step by hand |
| Plan approval | In the app, or Plannotator | You approve, switch plan mode off, then it goes on | Partly: more steps |
| Asking you a question | A dialog | A question in the chat | Other way |
| Task list | One list per worktree, kept across sessions | Its own list, gone in a new session; tasks are also written into the plan file | Other way |
| Restart into a new session and window | `keel session restart` | Same command; where the sandbox hides the process, keel-board's daemon does it | Same |
| Restart a ticket's session from outside it | Yes | Prints the line to type | Partly |
| Dev servers and watchers stopped at a restart | Listed for the handoff, then stopped | Stopped when the session is replaced, without the list | Partly |
| PR, review loop, test video | Yes | Yes | Same |
| Time per phase (`keel time`) | Yes | Yes | Same |

## 8. Auto-mode

| | Claude Code | Codex | Status |
|---|---|---|---|
| Turn on or off: skill, board switch, `keel start --auto` | Yes | Yes; refused until the session has a way to reach the master | Same |
| Ask the master | Remote Control | keel-messaging | Other way |
| No answer in 20 minutes: ask in the Inbox | Timer in the session | keel-board's daemon keeps the time | Other way |
| Restarts between phases and at 50% context | Yes | Yes | Same |
| Runs without stopping for permission | Depends on your permission settings | Depends on your Codex rules and profile. `keel doctor` lists what would stop a run | Other way |

## 9. Master

| | Claude Code | Codex | Status |
|---|---|---|---|
| Choose the app: Settings → Master → App | Yes | Yes | Same |
| Own window; Start, Restart, Stop on the board | Yes | Yes | Same |
| Restart or stop asked by the master itself | Runs at once | Leaves a note; the daemon does it in about a minute | Other way |
| Briefing: schedule, Brief me, catch-up | Module gives it the request when idle | Daemon queues the request when idle | Other way |
| Is it alive, is it busy | Heartbeat file every 30 s | Keel's live record of the session | Other way |
| Start and follow sessions on any Mac (`delegate`) | Yes | Yes | Same |
| Answer auto-mode questions, approve plans | Yes | Yes, over keel-messaging | Other way |
| Review ks-docs changes (`docs-review`) | Yes | Yes | Same |
| Handoffs follow the master to another Mac | Yes | Yes | Same |
| Where it may write | As your sandbox allows | Its checkout and its handoffs folder | Partly (stricter) |
| Project's master plugins (KarmaSuite: `ks-master`) | Whole plugin | Skills only, no hooks | Partly |
| KarmaSuite's PR review from the master | Yes, in a Claude Code cloud session | Not tried; needs Claude Code on that Mac | Partly |
| Reach it from your phone | Remote Control | No | **Missing** |

## 10. Messages between sessions

| From and to | Claude Code sender | Codex sender | Status |
|---|---|---|---|
| Same app, same Mac | `SendMessage` | `codex queue` | Other way |
| Same app, other Mac | Remote Control, one Claude account | keel-messaging | Other way |
| The other app | keel-messaging | keel-messaging | Same |
| Receiving a keel-messaging message | Module submits it when idle | Daemon queues it | Other way |
| "No answer in 20 minutes" note | Yes | Yes | Same |
| List of running sessions (`keel-board peers`) | Yes | Yes, without an account or a Remote Control address | Partly |
| Plannotator Inbox | Yes | Yes, once its MCP server is added by hand | Same |

## 11. Board

| | Claude Code | Codex | Status |
|---|---|---|---|
| Card with phase, ticket, PRs, Linear ribbon | Yes | Yes | Same |
| Shows which app the ticket runs in | Yes | Yes | Same |
| AUTO switch | Yes | Yes | Same |
| Card appears after a start | Within seconds | In about 15 s | Same |
| Running session on the card, busy or idle | Yes | "Codex's sessions aren't shown here yet" | **Missing** |
| Earlier sessions and last activity | Yes | No | **Missing** |
| Card says a session waits on you | Yes | No | **Missing** |
| macOS notice for it | Yes, while Reminders is on for the project (off now in karmasuite and agent-works) | No | **Missing** |
| NEEDS YOU sash for an Inbox question | Yes | No: a card finds its Inbox threads through Claude session ids | **Missing** |
| Backup of the session's transcript | Yes | No | **Missing** |
| Restore of sessions | Yes | No | **Missing** |
| Backup and restore of workflow files and time log | Yes | Yes | Same |
| Start a ticket on another Mac | Yes | Yes (`--app codex`) | Same |
| Desk, reminders you set, Activity Log, Commands | Yes | Yes | Same |

## 12. What you see in the session

| | Claude Code | Codex | Status |
|---|---|---|---|
| Name, context, branch | Status line | Status line | Same |
| Ticket, phase, AUTO | Pills under the prompt | Badges on the second line | Same |
| 5-hour and weekly limits | Yes | Yes | Same |
| Status line in a session Keel didn't start | Name, context and branch only | None | Partly |
| `/keel-project` pane | Yes | No; use the card's details on the board | **Missing** (decided) |
| "Phase completed" notice | Yes | No | **Missing** |
| After a Keel update | Open session reloads itself when idle | Hooks run the new version at once; skills and rules stay old until a restart | Partly |
| Reach the session from your phone | Remote Control | No | **Missing** |

## 13. Permissions and sandbox

| | Claude Code | Codex | Status |
|---|---|---|---|
| Keel's commands run outside the sandbox | `excludedCommands`, written by `keel setup claude-settings` | `~/.codex/rules/keel.rules`, written by `keel setup codex` | Other way |
| What such a rule does | Leaves the sandbox; your permission rules still decide whether you are asked | Leaves the sandbox **and** skips the question | Different: Keel allows only commands that read, plus messages, a session's own restart and the Briefing's own commands |
| With `deny` entries in the Codex profile (on this Mac they are commented out) | Excluded commands still leave | Every command stays inside, so Keel adds the hosts and folders it needs | Partly |
| `git add` and `git commit` in a worktree | Works | Works, through folders Keel adds to your profile | Other way |
| `git push`, `gh` | As your settings say | On this Mac: run without a question, because your `default.rules` allows `git` and `gh`. With `deny` entries they would ask each time | Other way |
| Tokens kept out of the session | Yes | Yes | Same |
| `gcloud`, `vercel` | Ask first | Ask first | Same |
| Agent may not read the Keychain | Deny rule | No rule from Keel | Partly |
| Approve Keel's hooks | Not needed | Once, with `/hooks` | Partly |

## 14. Plugins, install and update

| | Claude Code | Codex | Status |
|---|---|---|---|
| One shared plugin list per project | Yes | Yes | Same |
| Mac with only that app | Works | Works | Same |
| On in the project only | Checkout's `settings.local.json` | Each worktree's `.codex/config.toml`, written at each start | Other way |
| keel, keel-linear, keel-slack, keel-grain, keel-browser, keel-messaging, keel-master | Yes | Yes | Same |
| keel-board | A plugin with hooks | Not a plugin there; its command, daemon and board work | Partly |
| A project's own plugin (`ks-karmasuite`) | Loaded whole | Its rules files, daemon jobs and worktree setup work; the app doesn't load the plugin | Partly |
| Plugins' MCP servers | Loaded by the app | Keel writes those of its own plugins into each worktree | Other way |
| `keel update`, `keel doctor` | Yes | Yes | Same |
| Shared memory between Macs | Yes | No: Codex has its own memory | **Missing** |
| Cloud session (`keel session start --cloud`) | Yes | No: Codex's CLI can't start one yet | **Missing** |

## 15. KarmaSuite's own plugin

`ks-karmasuite` is made for Claude Code only. This is why a KarmaSuite ticket in Codex needs more care
than one in agent-works.

| Part | Claude Code | Codex | Status |
|---|---|---|---|
| Project rules, source rules | Yes | Yes | Same |
| Format and lint after each turn | Hook | A rule tells the agent to run them before each commit | Partly |
| Type check (`quality-typecheck.sh`) | On PATH | Not on PATH; the agent has to run the project's own | Partly |
| **Guard on the production database** | Hook refuses it | Doesn't run | **Missing** |
| Guard on `psql` to a database that isn't local (0.12.0) | Hook asks first | Doesn't run | **Missing** |
| Neon and Atlassian connections | Yes | Not set up by Keel | **Missing** |
| Skills | 2 | None | **Missing** |
| Worktree setup, memory sync | Yes | Yes | Same |

**What this means for production.** The Neon guard checks Neon's tools only. For `psql`, the plugin has a
second hook since 0.12.0: local databases run freely, any other host asks first (whether the question
shows in bypass mode is not tried yet). Neither hook runs in Codex. There:

- **Neon's tools:** Keel sets up no Neon connection, so there is nothing to misuse unless you add one.
- **`gcloud` and `vercel`:** both apps ask first, from keel 2.41.0 on.
- **`psql`, `docker`, `npx`:** your `~/.codex/rules/default.rules` on this Mac allows them, which in Codex
  means outside the sandbox **and** without a question. Left so on purpose (2026-12-23): tickets use `psql`
  on local databases, and a question would stop an auto-mode run.

## 16. What I would close first

| Order | Gap | Why |
|---|---|---|
| 1 | KarmaSuite's plugin in Codex: Neon guard and rules first, then type check and its skills | Safety; until then keep database tickets in Claude Code |
| 2 | Notices and NEEDS YOU for Codex sessions | A Codex session that waits on you is silent on the board |
| 3 | Running and earlier sessions on the card | You can't see from the board whether a Codex ticket is working |
| 4 | Backup and restore of Codex transcripts | They exist on one Mac only |
| 5 | "A newer Keel is there, restart" on Codex's status line | An open session keeps old skills without saying so |
| 6 | `/keel:architect` and `/keel:demo-video` as skills | Small, and they are the only Keel commands missing |

Not worth work now: the `/keel-project` pane (decided: the board has it), the phone (waits for our ChatGPT
workspace), cloud sessions (wait for Codex's CLI).
