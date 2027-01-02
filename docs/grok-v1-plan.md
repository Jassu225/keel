# Plan: the first Grok version of Keel

**Status** (2027-01-02): approved: the user said to start once Fable approved it, and Fable did, with changes that are in the text below. Steps 1 to 7 are built and tested; step 8, the real tries, is next. Background and every measurement: `grok-support.md`; each feature beside the other apps: `apps-compared.md`. "Measured" means the real Grok 2.0.31, mostly with a stand-in model.

## What you get

- `keel start KAR-123 --app grok` makes the worktree and opens Grok there. The ticket goes through its four phases, with Keel's rules, as in Claude Code.
- The plan and the implementation each run in a session of their own. The agent replaces its own session between them (`keel session restart`).
- Time is logged per phase. The card shows Grok's logo, whether the session works, is idle or waits on you, and you get the same macOS notices.
- Grok can be a project's default agent, or this Mac's.
- Claude Code and Codex work as they do now.

**Not in this version:**

| Left out | What happens instead |
|---|---|
| Messages between sessions | keel-messaging is not loaded in a Grok session |
| Auto-mode | `keel auto-ready` refuses it for a Grok ticket, on the card and in commands |
| The master running in Grok | Settings doesn't offer it. A master in another app can still start a Grok ticket |
| Backup and restore of Grok's sessions | The ticket's workflow folder and time log are backed up as today |
| Ticket and phase in Grok's status line | Grok takes it only from your own settings, for every session (measured); offered later as its own question |
| A project's own plugins | Loaded only once that plugin says it is ready for Grok (below) |

## What the tests settled

| Question | Answer |
|---|---|
| Can one worktree switch Keel on, with it off everywhere else? | Yes, with files in the worktree's own `.grok/` folder: Keel's skills in `.grok/skills/`, its hooks in `.grok/hooks/keel.json`. Both loaded in a home where Claude Code has Keel installed and switched off for the user, as on this Mac |
| Why not as a Grok plugin? | My first design, and it fails here: Grok follows Claude Code's switches, and `"keel@keel": false` in `~/.claude/settings.json` (which Keel's own setup writes) also stops a copy named by `[plugins] paths`, without a message. The review found it |
| Does it change anything for Codex or Claude Code? | No file of theirs changes |
| Do Keel's rules reach the model? | Yes, with `--rules`, and the real model followed the test rule. Text from a start hook never arrives |
| Does the first message open the skill? | Yes, as `/keel-project-manager`: Grok takes no `:` or `_` in such a name. The files have to be real ones; links to Keel's copy were not loaded |
| Can a hook refuse a skill, typed or opened by the agent? | Yes, both |
| Can Keel end a Grok session from outside? | Yes. `~/.grok/active_sessions.json` names the window's own process; ending it closes Grok, its hooks run, nothing stays behind |
| Do Keel's variables reach its hooks? | Yes |
| Plan mode | The real model switched to it, asked two questions and gave a plan without changing a project file. Grok saves that plan in `~/.cursor/plans/`, not in the ticket |
| Do allow, ask and deny rules hold in one worktree only? | Yes, `[permission]` in the worktree's `.grok/config.toml`. `ask` and `deny` hold also when everything else is allowed |
| Does Grok take over Claude Code's permission mode? | Yes. This Mac's `~/.claude/settings.json` says `bypassPermissions`, and then Grok runs commands unasked, `git push` too, unless an `ask` rule names them |

## Traps found

- **When Keel doesn't load, Grok says nothing:** exit code 0, no message. An untrusted folder is one cause. The launcher asks Grok what it would load and refuses unless Keel's skills and hooks are in the answer; no session record soon after the start is reported too.
- **Approving a plan in Grok means "start building",** and opens no skill, so today's check would not notice. Once a session ran the plan phase, Keel's hook refuses file edits outside the ticket's workflow folder. A shell command can still write.
- **Hooks in Claude Code's own settings run in Grok as well,** yours and a project's. The doctor names them.
- **Grok gives its commands many variables** (`GIT_EDITOR=true`, `CI=true`, `GIT_TERMINAL_PROMPT=0`, its own marks). A restart must not pass them to the next window, or `git commit` there would never open an editor.
- **Some events lie about what ended.** `SessionEnd` and `UserPromptSubmit` also fire for a subagent, and `Stop` fires again at shutdown. Each is told apart by `agent_type` and `reason`.
- **A turn can start without a prompt** (a background command ended). Without care the card would say idle while Grok works.
- **A subagent has its own session id,** so it must not record a phase or restart anything.
- **No read-only subagents.** The real model offered none. As in Codex, Keel's page tells the agent that a subagent only reads unless its task says otherwise. A block by type isn't possible: the subagents that should write have the same type.
- **A subagent gets no skills list and no `--rules` text** (measured). `rules/grok.md` tells the agent to hand it the full path of the skill's `SKILL.md` and the rules that apply.
- **A subagent's tool calls name only its own session.** Only `SubagentStart` has both ids, so Keel records child and parent there; the refusal of edits after planning and `keel session id` use that record.
- **A headless run asks where the full-screen app doesn't:** `grok -p` does not take over "allow everything". Tests of that mode use the full-screen kit.
- **Keel switched on for the whole user in Claude Code also loads in Grok,** with Claude Code's hooks. The launcher refuses and says how to switch it off; the doctor names it.

## How it fits together

| Piece | Where it lives | Who puts it there | Shared? |
|---|---|---|---|
| Skills | `<worktree>/.grok/skills/<plugin>-<name>/`, written from the plugins' `skills/` with only the name changed | The launcher, at each start | The texts are shared, unchanged |
| Hooks | `<worktree>/.grok/hooks/keel.json`; every entry runs `keel hook event`, as in Codex | The launcher, at each start | The script is shared with Codex; the list of events is Grok's |
| Event names and fields | One table per app, `scripts/lib/hook-apps.sh` | Keel | New; Codex moves onto it |
| Permissions, MCP servers (keel-browser) | `<worktree>/.grok/config.toml` | The launcher, at each start | Grok's own. Its command list must match `codex/keel.rules`; a test checks |
| Keel's rules, the ticket rules, the project's rules, `rules/grok.md` | `--rules` | The launcher | The texts are shared; `grok.md` is the one page of differences |
| Launcher | `scripts/keel-grok` | `keel session start`, `keel start`, `keel session restart` | Its common checks move to a file that `keel-codex` uses too |
| Record of a running session | `<keel data>/grok-sessions/`, in the format of Codex's records | `keel-hook`; process id from Grok's own list | One reader for both apps |
| Setup and doctor | `keel setup grok`, `grok:*` lines | You run it once per Mac | Small: nothing is installed, and none of Grok's own settings change |

Keel's files there stay out of `git status`, each by its own name, so a file someone else adds to `.grok/` still shows. At a start the launcher refuses when `.grok/hooks/` holds an untracked file Keel did not write, and the hook refuses file edits under the worktree's `.grok/`.

**Permissions in the worktree:** Keel's reading commands run freely. A written `ask` rule covers every Keel command that changes something, `gcloud` and `vercel`. `git push` and `gh` had one until the first real try (2027-01-02): the user took it out, so your own settings decide, as in Claude Code. `security` is refused. Everything else, file edits included, follows your own mode: on this Mac that is "allow everything", taken from Claude Code's settings. The launcher says so in one line.

**If a repository commits its own `.grok/config.toml`** or a file with one of Keel's names there, the launcher refuses with the reason, as it does for Codex.

**A project's own plugin** has its skills and hooks written there only when its `keel-plugin.json` lists `grok` in `"apps"`. Otherwise the launcher names it in one line and goes on. So until a project's plugin is made ready, a ticket there runs in Grok **without that plugin's guards**, such as one that protects a database.

**KarmaSuite's plugins are made ready for Grok at the end, once Keel's own part is done** (the user, 2027-01-02): their hooks adapted to Grok's tool names, tested there, and `grok` added to their `"apps"`. Until then, no KarmaSuite ticket runs in Grok.

## Two kinds of Mac

**A Mac that only has the `grok` command:** nothing changes. Keel counts Grok as present only after you ran `keel setup grok` there (kept in `~/.keel/config/apps.json`), now and after the release. The board's agent pickers look for the program themselves today, so they have to ask the same place.

**A Mac one release behind** (read from the code, then run with 2.61.1 in step 7, except a default agent of `grok`):

| Record | What the older Keel does |
|---|---|
| `app: grok` on a card | Shows Claude's logo |
| `keel start` on that ticket | Stops: this version doesn't know the app, run `keel update` |
| A project whose default agent is `grok` | Says so and starts its built-in agent |
| The AUTO switch on that ticket's card | **Can be switched on**: it refuses only what it knows as Codex. Nothing runs by itself from it, but the card then says AUTO wrongly |
| `start-ticket … --app grok` sent to it | Refused with the apps it knows |
| The card's running Grok session, in a new optional field (`agentSessions`) | Ignored |
| A running Grok session in the peers list | Would be shown as Claude Code and might be offered a route, so it is published in a new optional field that older Keels ignore |
| `grok` among a Mac's apps | Ignored: the board keeps only the two it knows |

All of it is additive, so the store's data format stays as it is.

## Steps

Each step ends with `npm test` and Codex's suite, and with a check in Claude Code where its files changed. Nothing is released before step 8: the work is on a branch, `grok-v1`, merged and given a version only at step 9. (On `main`, a step under the old version number would reach any Mac that makes its copy of that version afterwards.) The real try runs from the branch through the dev marker, `keel setup dev on`, which affects every Keel session on that Mac while it is on.

1. **Three apps instead of two.** `grok` in every list, behind `keel setup grok`. Each "Codex, else Claude Code" becomes a choice by id, and an unknown id is an error, never Claude Code. With Codex and Grok but no Claude Code, the built-in agent becomes Codex; today's rule would pick Claude Code. One test walks all lists, so a fourth app can't be half added. `--app grok` is refused until step 4, and auto-mode for Grok from the start, before any other check. Until `keel setup grok` exists, a variable (`KEEL_APPS`) makes Grok present in tests.
2. **The shared hook script.** Codex's event names and fields move into the table, its behaviour and its entries in `~/.codex/hooks.json` unchanged, so you approve nothing again. *Check:* the same recorded events give the same output before and after.
3. **What Grok loads.** The writer of `.grok/skills/` and `.grok/hooks/keel.json`. Grok's rows in the table: time log, session record, waits, notices, broken `state.yaml`, nested git repositories, and the rule that plan and implementation have their own sessions, with the refused edits after planning (Grok's own plan file excepted). Tool and field names as measured (`read_file`, `write`, `search_replace`, `run_terminal_command`, …); the skill check knows the worktree's copy and Keel's own. `keel session id` answers in Grok. No two skills may get the same name; a test checks. `npm run test:grok` starts here, with a linked worktree of a trusted checkout. Every test home has Keel installed and switched off in Claude Code, as a real Mac does.
4. **Launcher and setup.** `keel-grok`, the worktree's file, `rules/grok.md`, `keel setup grok`, the doctor lines, `keel update`, a first install on a Mac with only Grok (it asks once, then runs `keel setup grok`). The check before a start compares Keel's hooks event by event, since Grok drops an unknown one silently. **The security check of the permission rules is part of this step:** chained commands, flags that write a file, every form of `keel session restart`, changed Keel files in `.grok/`, and a run in "allow everything" mode in the full-screen app.
5. **Restart.** From inside and with a ticket's name, through Grok's list of sessions; a session is ended only when Keel has its own record of it, the process is a `grok` with the same start time and folder, and, from inside, it is a parent of the command. A Grok you opened by hand in the same worktree is never touched. Grok's variables are removed for the next window. It replaces today's refusal in Grok; a subagent, and every form that restarts or stops a master, are still refused.
6. **The board.** Logo, the running session with its state, notices that say Grok, Grok in the agent pickers, the command to continue a session.
7. **Checks that cross steps.** A Mac with only Grok; all three apps; the previous release reading the new records.
8. **Real tries, with you:** a small unit through all four phases, in a project without plugins of its own, then fixes.
9. **Release** and docs.

## How it is tested

| What | How |
|---|---|
| Lists, tables, the launcher's file, records | Tests without any app |
| Hooks, skills, rules, permissions, restart | The real Grok with a stand-in model and a throwaway home: `npm run test:grok`, built on `scripts/grok-test/`. It can't run inside Claude Code's sandbox |
| How well Grok follows the phases | Only the real try shows it. So far: four short runs with the real model |
| Not tested in this version | Grok's sandbox switched on, its cloud sessions, its phone access |

## Choices made, easy to change

- **Grok is used only after `keel setup grok`,** also once released. Having the command isn't a wish to use Keel with it.
- **Keel never passes `--trust`.** Trusting a folder is yours, once per project: `grok --trust` in the main checkout.
- **No plugin in Grok.** Keel's files are written fresh at each start, so `keel update` has nothing to bring level. Hooks are new at once after an update; an open session keeps its skills until the next start.
- **Your permission mode stays yours.** Keel adds rules for its own and for risky commands, and doesn't change the mode (confirmed by the user, 2027-01-02: Grok may run like Claude Code does).
- **Codex's setup script stays Codex's.** Grok needs so little there that a shared one would only add risk.
- **The name of the session** is the same as in Claude Code and Codex (`A:KAR-123`, from `ks_peer_name_in`). Grok has no flag for it, so it stands in Keel's own record (step 3), the window's title, the peers list and the board, not in Grok's own list of sessions; you can still type `/rename`.

## Open until the real tries

- **How the plan's review goes with the real model and real clicks** (`keel plan-review`, below), also one left open for hours. The agent then has to go on to a new session instead of trying to edit.
- Whether the real model keeps to Keel's rules over a long session, and after a compaction.
- Whether its subagents really only read.
- Whether keel-browser's own MCP server works from the worktree's file; a test server did.
- Whether subagents follow a skill given by its path.
- Whether an agent that changes Keel's files in `.grok/` gains anything in the same session in "allow everything" mode: that test was stopped by a safety check, so it is not measured.
- Whether `keel`, `linear` and `slack` get their tokens from the Keychain in a Grok session. Its sandbox is off, so they should.
- Each start on this Mac says "Hooks loaded with 1 error"; it comes from the setup already there and was not looked into.

## The registry checklist

From the skill's greps, 2027-01-02: 128 files know Codex, 25 hold a two-way switch. Those greps miss code that lists every agent without naming Codex, so uses of `AGENTS`, `agentInfo` and `agentId` are searched too. When this ships, the greps run again with `grok`, and every file not named here has to be explained.

| Files | What happens |
|---|---|
| `lib/agents.mjs`, `lib/apps.mjs`, `lib/apps.sh`, the five `schemas/`, board `web/lib/agents.ts`, `icons.tsx`, `types.ts`, `pluginStatus.ts`, `cardDetails.ts`, `projects.ts`, `sessionState.ts`, `web/app/settings/page.tsx`, `web/app/api/settings/route.ts`, `src/lib/device-commands.ts`, `src/lib/db/types.ts` | Entry added |
| Board `web/lib/agentsServer.ts`, `AgentSettings.tsx`, `profileModel.ts`, `devicesdb.ts` | Ask whether Grok was set up on that Mac; the master's picker stays at two apps |
| `hooks/auto/session-rule.ts` | Knows `create-plan` beside `create_plan` |
| `lib/session-env.sh` | Grok's variables are removed here (step 5) |
| `create-worktree` | Its check for Claude Code is read and decided by id |
| `board/bin/keel-board`, `scripts/package.json` | The first done in 2.61.1; the second gets `test:grok` |
| Tests: `shared-texts.spec.ts` first (Grok's name and its tools' names), and the others that grep 6 finds | Learn the third app |
| `claude-keel`, `claude-keel-start`, `keel-start.ts`, `keel-start-ticket.ts`, `keel-project.ts`, `lib/worktree.ts`, `lib/terminal.sh`, `claude-keel-restart`, `session-procs.mjs`, `keel`, `lib/time-tracking.ts` | Case added |
| `keel-hook`, `lib/codex.sh`, `time-log.sh`, `phase-guard.ts`, `lib/gitlink-guard.sh`, `lib/state-check.sh`, `keel-codex` | Shared piece with a table per app |
| `ensure-setup.sh`, `keel-setup`, `init`, `keel-copies.mjs`, `lib/plugin-list.mjs`, `lib/plugin-status.ts`, `lib/plugin-sync-plan.ts`, `plugin-sync.ts`, `lib/setup-done.ts`, `lib/optional-plugins.ts` | Case added. Sync has nothing to install in Grok; `"apps"` becomes a real filter per app |
| `external-plugins.ts`, `lib/external.ts`, `lib/external-repo.ts`, `external/plannotator.sh` | Two-way switches made by id; Plannotator in Grok comes later |
| Board `_common.sh`, `bootstrap.sh`, `daemon.ts`, `codex-sessions.ts`, `join.ts`, `peers.ts`, `session-plugins.ts`, `plugin-status.ts`, `session-info.ts`, `device-cli.ts`, `device-list.ts`, `card-owner.ts`, `PluginsSettings.tsx` | Case added. Peers shows a Grok session by its right name, with no route |
| `lib/auto-ready.mjs`, board `auto-ready.ts`, `auto-state.ts`, `AutoSwitch.tsx`, `auto-nudge.ts`, `hooks/auto/nudge.ts` | Auto-mode refused for Grok, with the reason |
| `lib/write-guard.ts`, `lib/keel.ts` and the CLIs of keel-linear, keel-slack, keel-grain | Guard done in 2.61.1; help texts checked |
| keel-messaging, all files | Not loaded in Grok; `appOf` stops calling an unknown app Claude Code |
| `master-live.mjs` (three), `master-codex.ts`, `master.ts`, `codex-master.mjs`, `claude-keel-master`, `keel-master/hooks/master.ts`, `briefing-cli.ts`, `briefing/cli.ts` | Not for this version; an unknown app is refused |
| `transcript-archive.ts`, `archive-index.ts`, `transcript-restore.ts`, `backupStatus.tsx`, `TranscriptBackup.tsx`, `api/transcript-backup/route.ts`, `fake-gcs.mjs` | Not for this version; checked that a Grok ticket backs up without an error |
| `plugin-sync.ts` (board), `tasks.ts`, keel-tasks | Unchanged: keel-tasks is Codex's, Grok has its own task list |
| `codex-setup.mjs`, `codex-statusline.ts`, `codex/`, `lib/apps/codex.ts`, `codex-test/`, `claude-keel-cloud`, `keel-claude`, `child-env.ts` (two), `keel-browser/scripts/agent-browser-mcp`, `hooks/run.sh` | Codex's or Claude Code's own; read for two-way switches, otherwise unchanged |

## As built

**Step 1 (2027-01-02), on branch `grok-v1`.**

- The list is `AGENTS` in `scripts/lib/agents.mjs`, which now also says each app's launcher (none for Grok yet) and whether auto-mode works in it. `lib/app-lists.spec.ts` walks the lists of apps in the scripts, schemas, board and keel-messaging and fails when one differs.
- Grok is present only with its command and `grok.on: true` in `~/.keel/config/apps.json`, in node, shell and the board. `keel setup grok` (step 4) writes it.
- Built-in agent: Claude Code where it is present, else the first app of the list that is.
- An absent `app` is Claude Code. An unknown one is shown by its id, with a neutral logo on the board. A message's label says "another app" for it, since a label holds nothing unchecked from a record.
- Turning auto-mode on is checked for every app but Claude Code; before, an unknown app passed unchecked.
- A session in an app without a route of its own is reached only through the board (keel-messaging), never by Codex's queue.
- The project pickers offer Grok only where it is set up or already chosen. A master stays at Claude Code and Codex.
- Left for its step: the plugin table, `keel setup sync` and Plannotator know two apps, since a Grok session's plugins are files in the worktree (steps 3 and 4); `claude-keel-restart` (step 5); publishing Grok's sessions (step 6).

**Step 2 (2027-01-02), on branch `grok-v1`.**

- The table is `scripts/lib/hook-apps.sh`, with one entry, Codex's: its events and tools as three jq functions (which skill an event opens, what the session waits for, the event as the time log takes it), its session log, process, pages and record folder. `keel-hook` names none of them itself; `lib/hook-apps.spec.ts` checks that, and that each entry is whole.
- `keel hook event <app>` picks the entry; without an app it is Codex's, so `codex/hooks.json` is unchanged and nobody approves anything again. An app without an entry: the hook does nothing.
- What only a master in Codex does (`codex-master.mjs`) stays in `keel-hook`: no master runs in Grok in this version.
- Checked: 71 recorded events through the script before and after, in the same made-up worktree, gave the same output, time log lines, board notices, names and records.

**Step 3 (2027-01-02), on branch `grok-v1`.**

- `scripts/grok-files.mjs write <worktree>` writes `.grok/skills/<plugin>-<name>/` and `.grok/hooks/<plugin>.json` (Keel's from `plugins/keel/grok/hooks.json`). It checks everything before it changes anything; the plan's refusals are in it, and also a link in the way. What it wrote is in `keel-grok.json` in the worktree's git folder, so a plugin that goes off takes its files along. The launcher (step 4) runs it.
- keel-messaging names its apps now (`"apps": ["claude", "codex"]`), which keeps it out of Grok. Another marketplace's plugin that lists `grok` may bring hooks as its own `grok/hooks.json`.
- Grok's entry in `hook-apps.sh` makes each event over first: Claude Code's tool names, a subagent's event under its parent's session id with the subagent's own as `agent_id`, nothing for the `Stop` at shutdown.
- **A race the plan didn't know:** Grok doesn't wait for the `SessionStart` hook, so it can be logged after the first prompt, which would have counted the whole first turn as the person's time. Such a `SessionStart` is left out.
- A turn that starts without a prompt is logged as one that begins at its first tool call.
- A nested repository and a broken `state.yaml` are said after a tool call or at a turn's end only, since text from the other hooks never arrives.
- A permission question names no call, so any finished call ends that wait.
- `keel session id` answers in Grok, in a subagent with its session's id.
- The session's name (`A:KAR-123`) is in Keel's record from the start.

Checked: `npm run test:grok` (the real Grok, a stand-in model, a home where Claude Code has Keel installed and off, a linked worktree of a trusted checkout): skills and hooks load in the worktree only; the plan refused in the research session, typed, read or opened in a shell; after the plan no edit outside the workflow folder, a subagent's neither; the live record and the question wait of a full-screen window. Codex: the 71 events give the same output as before step 2.

**Step 4 (2027-01-02), on branch `grok-v1`.**

- `scripts/keel-grok` writes the worktree's files, asks Grok what it would load (`grok-files.mjs ready`, from `grok inspect --json`) and refuses with the reason when a skill, a hook event, a permission rule or an MCP server of Keel's is missing, the project isn't trusted, or Keel is on for the whole user in Claude Code. `keel start --app grok` asks about the trust before it makes anything (`able`).
- What Codex's launcher and setup did for themselves is shared now: `lib/launch.sh`, `lib/project-rules.sh`, `lib/mcp-servers.mjs`.
- The permission rules are made at each start from `codex/keel.rules` and `grok/permissions.json` (Grok's additions). A rule that can't be read stops the start. A test walks every subcommand of `keel`, `keel setup`, `keel project` and the board: a new one fails it until someone decides how it runs.
- **No rule against writing in `.grok/`** (the user's decision). It would also stop shell writes, but in the normal mode it made every `rg` ask. The hook of step 3 still refuses edits there through Grok's file tools.
- `keel setup grok [--yes|--remove]` writes `grok.on` in `~/.keel/config/apps.json` and, in Grok's settings, Keel's status line and its own window title off. The doctor's lines: `grok:command`, `grok:trust:<project>`, `grok:keel-twice`, `grok:own-hooks`, `grok:statusline`, `grok:title`, `grok:mode`. On a Mac with only Grok, `keel setup apply` asks once. `keel update` and `keel setup sync` have nothing to do for Grok; a project's list counts as applied.
- A session started with a first message whose hooks leave no record within a minute is said in a macOS notice.
- `keel session restart` refused a Grok ticket from outside too, until step 5; before, it would have taken a Claude Code session of the same worktree for it.
- The race of step 3 was wider than thought: under load the prompt came between the check and the line. It is looked at again right before the line is written, and the live record corrects itself.

**The security check, with the real Grok** (stand-in commands, a stand-in model):

| Tried | Result |
|---|---|
| `gh`, `gcloud`, `vercel`, `npx --yes vercel`, `linear issue update`, `git push`, `git -C . push`, `keel setup …`, `~/.local/bin/keel session restart --rc --master --stop`; in chains, behind `env A=1` and in `bash -c` | Asked, with everything else allowed too |
| `security` | Refused |
| A reading command with a redirect to a file, or with another command beside it, in the normal mode | Asked |
| The full-screen app in "allow everything", taken from Claude Code's settings | A free command ran; `gh` waited for the person (its rule and `git push`'s were taken out after the first real try) |
| `"$HOME/.local/bin/keel" setup grok --remove`, `$(echo git) push` | **Ran unasked:** Grok doesn't work out a variable or a command in the program's place. The rules guard against accidents; they are not a wall |

Checked: 729 tests in `scripts`, `npm run test:grok` (12, twice at once), Codex's suite (74), the 71 recorded Codex events with the same output.

**Step 5 (2027-01-02), on branch `grok-v1`.**

- From inside and with a ticket's name, `claude-keel-restart` ends a Grok session only when all of these agree: Keel's live record of it, the process (`grok --rules`, which only `keel-grok` starts), its start time, its folder now, and the ticket's `app`. From inside it must also be above the command; it is (measured: Grok's commands run below the window's process).
- Found through Keel's own records, not Grok's list: the list also names a Grok opened by hand.
- Otherwise nothing is ended, and the line that starts the next session is printed. A subagent, a master in any form, and another unit's name are refused.
- Everything Grok gives its commands stays out of the next window and the next session (`lib/session-env.sh`): more than the plan knew, such as `GIT_SEQUENCE_EDITOR`, `GIT_CONFIG_*`, `MAVEN_OPTS`. A person's own `MAVEN_OPTS`, `GRADLE_OPTS` and `GROK_HOME` stay.
- A command detached with `nohup … &` is stopped too: it has the session's id in its environment (`session-procs.mjs`). What a hook started is left alone.
- **Grok's commands get `/usr/bin` first in `PATH`**, whatever Grok was started with. So a test's stand-in for a system command isn't used unless it is put first again: the first runs of the restart test opened three real windows, which stopped at "Grok Build is not set up". The test's own `keel` now puts the stand-ins first, and refuses when it can't.

Checked with the real Grok: a full-screen session of Keel's replaced itself, its detached server was stopped, the next session started in the same worktree, and a Grok opened by hand beside it went on with its server. Suites: 735 tests in `scripts`, `npm run test:grok` (13), Codex's (74), the 71 recorded Codex events unchanged.

**The plan's review (2027-01-02), the user's decision during step 8:** in Plannotator, with one review, not two. For Grok only, so that no other app's agent comes across it: the command refuses in the other apps, `keel help` leaves it out, and only `rules/grok.md` names it.

- The agent writes the plan straight to the ticket's file, runs `keel plan-review` and ends its turn. The command opens the newest plan with `plannotator annotate … --gate --json`, waits, and prints the decision with the next step: changes (revise, run it again), approved (end the phase), closed without deciding (no approval: ask). Grok puts the waiting command in the background after 30 s and starts a turn when it ends (measured up to 170 s).
- It takes no argument, so it may run unasked: it opens nothing but the plan.
- **Why not a hook on Grok's plan tool** (`CreatePlan`), measured with a stand-in model: allowed, Grok's own review opens as well; refused with the person's approval as the reason, its review still opens at the turn's end, says no plan was written, and the session stays in plan mode, where it can't save the plan to the ticket. Claude Code's `PermissionRequest`, which Plannotator's own plugin uses, doesn't exist in Grok.
- **What is lost is small.** Plan mode gives Grok no other model or settings: one tool more (`CreatePlan`), one less (`Execute`), and instructions, which ask for a concise plan without tables. The useful ones (questions early, diagrams) are on `rules/grok.md`.
- `--no-plan` doesn't keep the agent out of plan mode; the hook does, in the session that makes the plan and only with Plannotator here. In hooks the switch is called `enter_plan_mode`. The person can still switch it on.
- The card says that a plan waits until the command ends (`until: review` in the session's record).

**The status line (2027-01-02), asked for during step 8; the plan had left it out.**

- Two lines, as in Codex: session, model, context and branch; then ticket, AUTO and phase. No usage limits: Grok doesn't send them. `scripts/grok-statusline`, run as `keel grok-statusline`, about 0.1 s a time.
- Grok takes a status line only from `~/.grok/config.toml`, so `keel setup grok` sets it there, for every project. In a folder outside Keel's projects it prints nothing and Grok shows no row.
- No status line there: Keel's is added. Another one: shown, and replaced only after a yes at the terminal (`--yes` leaves it alone); it is kept in `apps.json`, and `--remove` puts it back. Every other line of the file stays. What Keel can't read for sure (a dotted key, an inline table) it leaves alone and says what to write.
- Text only: Grok ignores the mouse in that row. Pointing at it, a click and Cmd or Ctrl with a click did nothing, on a link too, while a link in the conversation lit up and opened (measured). It hands a link on to the terminal, so opening a ticket's is the terminal's to do (Ghostty: not tried).
- After the change Keel asks `grok inspect` whether Grok takes it; if not, the file goes back to what it was.

Checked: `lib/grok-statusline.spec.ts`, and in the real Grok's window with a stand-in model.

**The window's title (2027-01-02), the user's decision.** Grok wrote its own title for the conversation over the session's name, so each session had to be renamed by hand.

- `keel setup grok` sets `enabled = false` under `[ui.notifications.title]`. Only the user's settings can: `GROK_CONFIG` for one session is ignored (measured). So every Grok session on the Mac loses the spinner and "Action required" in its title. A person's own `enabled = true` is changed only after a yes at the terminal; `--remove` puts back what was there.
- Keel's hook writes the session's name to the window's terminal at the session's start and at each prompt (`kha_title`, `lib/hook-apps.sh`).
- `grok inspect` calls `ui.notifications` an unrecognized key, though the guide has it and the window follows it (2.0.31). Setup doesn't take that for a refusal.
- Grok's own list of sessions still has its own title; `/rename` is the only way to change that.

Checked in the real Grok's window: the name stays through a second prompt and `/new`, and a folder without Keel shows `grok`.

**Step 7 (2027-01-02), on branch `grok-v1`.**

- **A Mac with only Grok Build:** a kept test with the real Grok (`grok-test/grok-only.test.ts`): first install, `keel setup grok`, a project with a shared list, a unit, a session with the rules, the skills and the project's plugin, `keel update`. `~/.claude` and `~/.codex` are never made.
- **It found a dead end, now fixed.** Grok says `projectTrusted` of a checkout with nothing to trust (no `AGENTS.md`, `.claude`, `.grok`), but not of its worktrees, which hold Keel's files. Keel made the worktree, refused the session, and told the person to answer a question that Grok's window never asks there. Now Keel also reads Grok's own list, `trusted_folders.toml` (in its guide, page 10), refuses before anything is made, and says `grok --trust`.
- **All three apps on one Mac, one release behind beside it:** two throwaway Macs on one throwaway store, this branch's daemon with a running session in each app, and 2.61.1's daemon and commands. Each session was on its own card and in the peers list. 2.61.1 changed only its own device record and the settings' version, left the cards as they were, and showed Claude Code's and Codex's sessions, not Grok's. In its board the ticket has Claude's logo and no running session. It refuses to start a session in the worktree, and `start-ticket … --app grok`.
- **As the table says, 2.61.1 can switch AUTO on for a Grok ticket.** This branch can switch it off again, and refuses on.
- **A Mac put back to 2.61.1** runs on the newer data and writes its cards without the Grok session. Its own device record keeps `agentSessions`, so other, newer Macs list the session that was running then among the peers until that Mac is updated again.

Checked by scripts that were not kept, except the first. Not run: two real Macs.

**Step 6 (2027-01-02), on branch `grok-v1`.**

- A Grok session is on its card like the others: running, busy, idle or waiting on you, from Keel's own records, read by the code that reads Codex's. Only on a Mac where `keel setup grok` was run.
- **More than planned: ended sessions stay on the card** with their title, last activity and Inbox questions, from Grok's `agent-host/sessions/<id>/meta.json` (`board/src/lib/grok-sessions.ts`). A subagent's has no title, and Keel's hook notes its parent.
- New optional fields, so the data format stays: `agentSessions` on a card and on a Mac's record. An older Keel reads neither.
- `keel board peers` lists the session by its name, without a route; asked from inside Grok, it marks the caller, also from a subagent. `keel board session` and the Processes page name the app.
- The logo, and the line that goes on with a session (run with the real Grok: the conversation is there, under the same id).
- The pickers and the notices' name were done in step 1.

Checked: 1009 tests in the board's daemon (1 skipped), 258 in its pages, 112 in keel-messaging, `npm run test:grok` (14). Not looked at in a browser with a real Grok session: that is step 8.

**Step 1, checked** without any app: 699 tests in `scripts`, 1005 in the board's daemon (1 skipped), 258 in its pages, 112 in keel-messaging. Codex's suite (the real Codex, a stand-in model): 74 pass. Claude Code: its plugin validation and the keel module's tests, no session started. Grok itself was not run. `claude plugin test` reports one file that doesn't load, `codex-only.test.ts`, on `main` too: it is written for node.
