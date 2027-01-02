# Inventory, part 1: a session and a ticket

Every part of Keel that an app touches, in the order of `docs/apps-compared.md` (its sections 2 to 8; sections 9 to 14 are in `inventory-system.md`). The table says how each app does each thing today. This file says, per part: **where** the code is, what to **ask** about the new app, how to **check** the answer, and a **lesson** from Codex where one cost time.

Paths are in `plugins/keel/` unless they start with another plugin's name. `<app>` is the new app's id.

How to use it: go through every part. Answer the question from the docs first, then by the check. Write the answer into the app's column of the table, in the rows named in brackets. A row of the table that no part here names still gets its cell: add the part here. A need of the new app that no row has becomes a new row, filled for every app.

The lessons name no numbers that the table or a test already holds (a byte limit, a character limit): look there, so the two can't drift.

## Start, name and end a session (table section 2)

### Is the app on this Mac [Is the app on this Mac]
- **Where:** `scripts/lib/apps.mjs` (`APP_BINS`, `OVERRIDE`, `extraDirs`, `appBin`, `appsPresent`), `scripts/lib/apps.sh` (the same answer for shell), `KEEL_APPS` for tests. The board's daemon publishes it per Mac as `devices/<id>.apps`.
- **Ask:** what is the command's name, and is it the same word as the id Keel will use? Where does its installer put it when it isn't on the PATH a daemon gets? Is there a desktop app or an IDE form without the CLI? (Keel starts only the CLI, but a person who has only the IDE form should be told so, not "app not found".)
- **Check:** install it the documented way on a clean user; `command -v`; look where the binary landed.
- **Lesson:** the launchd daemon's PATH is short. A binary found in a terminal can be missing there. There were once four different "is the app here" lookups; there is one now, use it. `apps.sh` assumes the command is named like the id (`registry.md`).

### Which app a ticket gets, and that it stays there [Which app a ticket gets; A ticket stays in its app]
- **Where:** `scripts/lib/agents.mjs` (`AGENTS`, `pickAgent`, `lockNote`, `absentNote`, `appOf`, `withApp`), `scripts/lib/worktree.ts` (`requireAgent`, `launchSession`), `app:` in `state.yaml` (`scripts/schemas/v1`, `v2`), `keel project agent`, the board's Settings.
- **Ask:** nothing of the app, but the code was written for two: with three apps, which is the built-in choice when several are present and none is set? (`builtinAgent` answers "the one app present, else Claude Code", which names an app that may not be there on a Mac with Codex and the new app.) Should an app count as present because its command exists, or only once the person said so?
- **Check:** `scripts/lib/agents.spec.ts` with a case for every pair and triple of apps; `keel start --app <app>` on a ticket that has another app is refused with the reason.
- **Lesson:** see `registry.md`, "Logic that counts apps".

### Launcher and the check before the start [Launcher; Check before the start; First message]
- **Where:** `scripts/keel-claude`, `scripts/keel-codex`; chosen in `scripts/claude-keel`, `scripts/claude-keel-start`, `scripts/lib/worktree.ts`.
- **Ask:** how is a session started in a folder with a first message? Can the first message name a skill, and in which form? How does Keel get its rules in: a flag for the system prompt, or only a hook? Which flags change how the session runs (a shared server, a daemon mode)? What does the window do when the session ends? **Can the app be asked what it would load for this folder**, so the launcher can refuse a start where Keel would be silently left out?
- **Check:** start it by hand with each flag; end it each way (its exit command, closing the window, a kill) and see what is left running.
- **Lesson:** Codex skips an unapproved hook and an untrusted folder's config without a word. Its launcher asks Codex's app server what it would load (`codex-setup.mjs ready`) and refuses with the reason. Build this check early; it turned silent failures into messages. Every line Keel prints for starting a session carries the app (`--app`). Check what a setting given on the command line costs, and switch the app's update question off for a start with no window.

### A session in a new window [Session in a new window]
- **Where:** `scripts/lib/terminal.sh`, `scripts/keel-window`, `scripts/claude-keel-start`.
- **Ask:** does the app run in a plain terminal window (Ghostty, else Terminal.app)? Does it need a TTY to start? Anything it does to the window title?
- **Check:** `keel session start --dir <dir> --app <app>`, run by the user (your sandbox can't open a window).
- **Lesson:** always a visible window, never tmux; the window stays at the shell when the session ends.

### The session's name and id [Session's name; Session's id, for scripts]
- **Where:** name: `scripts/lib/peer-name.sh`, `--name` in `keel-claude`, `codex-setup.mjs name`. Id: `keel session id` in `scripts/keel`, `scripts/lib/write-guard.ts`, each CLI plugin's `scripts/lib/keel.ts`.
- **The name is the same in every app:** the ticket or unit (`KAR-123`), with this Mac's label before it once two or more Macs share the board (`B:KAR-123`), and the project's name once this Mac's board follows two or more (`B:karmasuite/KAR-123`); with no unit, the folder's name; a master is `<project name>-master`, without a label. `ks_peer_name_in <dir>` makes it: call it, never build a name in the new launcher. The same name goes on the window, the app's own list of sessions, `keel board peers` and the board.
- **How each app gets it:** Claude Code by `--name` at the start; Codex by its app server, from the hook at the first prompt or the turn's end, once. An app that takes no name from outside (Grok: only `/rename`, typed by the person) keeps it in Keel's own record of the session, and the window's title, peers and the board read it there. Check what the app writes into the title after the first prompt: Grok covered the name with its own title, found in the real try; setup turns that off and the hook writes the name.
- **Ask:** can a session be named at start, or after? From outside? Is the name what other sessions address it by? Which environment variable carries the session's id inside a command the app runs, and is it also set in hooks? Is one set when another app runs inside it?
- **Check:** start, name, list sessions; restart a ticket and see that the new session has the name; rename one by hand and see that Keel leaves it; print the environment from a command and from a hook.
- **Lesson:** Codex refuses a name two sessions share, so the newest session of a ticket takes the name. Where the app holds the name, read it back from the app, not from Keel's own record (a resume or a rename changes it). Two apps nested (one started from the other's shell) both leave their variables: decide which wins (`keel session id` does). **Every guard keyed on a session marker must learn the new app's** (`scripts/lib/write-guard.ts`).

### Keel's tokens and the app's own variables kept out [Keel's tokens kept out]
- **Where:** `scripts/lib/session-env.sh`, applied in `lib/terminal.sh` and at the top of each launcher; `board/src/lib/child-env.ts`.
- **Ask:** which variables does the app set for the commands it runs (proxy, colour, its ids, a sandbox marker)? Which of them break a new session or another app when inherited?
- **Check:** `env` from a command in the app, compared with the shell before it; then start a session of each app from inside it and compare again.
- **Lesson:** strip what the app adds before anything is started from inside it, and recognise the app's own values by a marker rather than by shape (a first version would have removed a company's proxy too). The story: `traps.md`, section 2.

### Restart [Restart from inside; Restart from outside; Servers and watchers left running]
- **Where:** `scripts/claude-keel-restart`, `scripts/session-procs.mjs`, `scripts/lib/codex.sh` (`kcx_above`, `kcx_session_pid`), the board's `restart-session` device command (`board/src/lib/device-commands.ts`).
- **Ask:** can a command the agent runs find its own session's process (is `ps` of a parent allowed in the app's sandbox)? How is a session ended cleanly from outside? Does ending it run its end hook? Can a new session be given a first message? Does the app ask the person anything when the agent runs the restart command?
- **Check:** `keel session restart --dry-run` inside a real session; then the real one, run by the user.
- **Lesson:** under a strict Codex profile the process chain is hidden, so the restart goes through the board's daemon, which checks Keel's own live record of that session (pid, start time, folder) before replacing it. A ticket named from outside (another terminal, the master) uses the same record: `live_codex_session` in `claude-keel-restart` finds the session by folder, and another app's session there is left alone (keel 2.60.0). That came two weeks after the rest and was small, because the record existed: give the new app such a record from the start and share the lookup. Plan all routes, and try a restart against a real session before the first real ticket. Check that a new session can start before the old one is ended (a master's restart once ended the old one first and left none).

### Cloud and phone [Session in the cloud; Follow it from the phone]
- **Where:** `scripts/claude-keel-cloud`, `scripts/codex-test/cloud-check.sh`, `keel setup remote-control`.
- **Ask:** does the app run sessions in the cloud from the CLI? What do they get of the local setup (nothing of Keel, usually)? Can a local session be followed and answered from a phone, and what must be on for it (an account setting, a server mode, no config overrides)?
- **Check:** only the user can: it needs their account, often an admin. Ask once, early, since the answer can take days.
- **Lesson:** both were blocked for Codex by workspace settings, not by code. Find out who can switch them on before designing around them.

## Texts a session gets (table section 3)

### Keel's rules and the app's page [Keel's rules; What is different in this app; Room for a hook's text; Auto-mode page, while auto is on; Messaging rule; Extra text for the plan phase; Texts after a compaction]
- **Where:** `rules/keel-rules.md`, `rules/keel-rules-ticket.md`, `skills/project-manager/references/auto-mode.md` (only while auto is on), `rules/codex.md` (the model for `rules/<app>.md`), `rules/codex-plan.md` (given when the plan's skill is opened), `rules/codex-queue.md`, `plugins/keel-messaging/rules/messaging.md` (only where that plugin is on); sent by `keel-claude` (system prompt file) or `scripts/ensure-setup.sh` through `scripts/keel-hook`; limits in `scripts/lib/shared-texts.spec.ts`.
- **Ask:** how can text reach the model at the start: a system prompt flag, a rules file the app reads, a hook's added context? What is the size limit of each, and what happens above it (cut, dropped, moved to a file)? Is it sent again after a compaction and for a subagent? Can a hook add text later, at one moment (when a skill is opened, when auto is switched on)?
- **Check:** start a session with a text that has a marker at every 1,000 bytes; read what the fake model received.
- **Lesson:** both apps cap a hook's text, and above the cap the model gets a preview and a file path instead (the table's row "Room for a hook's text" has the figures and the setting that raises Codex's). Every character is paid in every session: keep the app's page short (its limit is in `shared-texts.spec.ts`) and give the rest at the moment it applies. The person's own global instructions for the app are in the context too, and can pull against Keel's.

### The project's own instructions and memory [Project's own rules; Project's `CLAUDE.md`; `CLAUDE.local.md`; The app's own memory; Memory shared between Macs]
- **Where:** the profile's rules through `ensure-setup.sh`; `keel setup memory`.
- **Ask:** which project instruction files does the app read by itself (`AGENTS.md`, its own)? Can it be told to read `CLAUDE.md` as well, by a setting? Does it have a memory of its own, per Mac or synced?
- **Check:** a scratch project with each file holding a marker; see which markers the fake model received.
- **Lesson:** Codex reads `CLAUDE.md` only through a setting Keel writes per worktree (`project_doc_fallback_filenames`). Reading a file named for one app is parked as a design question; don't extend it without asking.

## Skills (table section 4)

### Skill files and how they are named [Skill files; How a person names one; Long skills; Tools a skill may use]
- **Where:** `skills/<name>/SKILL.md` in each plugin; `scripts/lib/plugin-files.spec.ts`, `scripts/lib/shared-texts.spec.ts`.
- **Ask:** does the app load skills from a plugin's `skills/` folder in this format? Which frontmatter keys does it honour, which does it ignore (`allowed-tools`, `disallowed-tools`, `user-invocable`, `argument-hint`)? How does a person name one (`/`, `$`, `@`)? How much of a named skill reaches the model, and is a cut marked? Are `$ARGUMENTS` replaced? Are references read on demand?
- **Check:** a skill with a marker every 1,000 bytes, named in a message; read what the model got.
- **Lesson:** Codex cuts a named skill (the row "Long skills" has the figure) with no mark in the text; a skill the agent opens itself arrives whole. The phase skills and the master's were shortened under it, and a test keeps them there. There are no `commands/` and no `agents/` folders because Codex reads neither, silently: everything is a skill. Codex's copy of a skill that changed without a version change stayed old until setup compared contents.

### Code review [Built-in code review]
- **Where:** the phase skills say to review; `review.loop` in a project's profile.
- **Ask:** does the app have a review command of its own, local or in the cloud? Can the agent start it? If not: a reviewing subagent.
- **Lesson:** a master in one app must use that app's own review, never start another app's.

### Seeing and refusing a skill [Seeing that a skill is opened by the agent; Seeing that the person typed a skill; Refusing a skill]
- **Where:** `hooks/auto/session-rule.ts` (Claude Code's module), `scripts/phase-guard.ts` called from `scripts/keel-hook`.
- **Ask:** is there an event when a skill is opened, by the person or by the agent? What does the prompt event carry when a person names a skill? Can a hook refuse the prompt, or the tool call?
- **Check:** name a skill; have the agent open one; log every hook input.
- **Lesson:** Codex has no skill event. Keel watches the shell command that reads `…/SKILL.md`. That relies on how Codex happens to work, so a test against the real app guards it.

## Subagents (table section 5)

### Work for a subagent [Locator, analyzer, …; Clean context for a subagent; Research ones change no file; A question to a running one]
- **Where:** skills whose description starts with "Subagent only." (`skills/codebase-locator` and the others).
- **Ask:** can the agent start a subagent? With a clean context or a copy of the conversation? Can it be limited to reading? Can it be asked a follow-up? Does it get the plugin's skills, the hooks, the MCP servers? Which events fire for it?
- **Check:** a fake-model run that starts one; read what the subagent's model received and which hooks fired.
- **Lesson:** Codex's subagents copy the conversation unless told not to, and always have the session's permissions; "reads only" is a sentence, not a limit. That gap is in the table as open. A subagent's permission request gave no notice.

## Hooks, event by event (table section 6)

### The events [Session starts … Idle; Code inside the app]
- **Where:** Claude Code: `hooks/hooks.json`, `hooks/run.sh`, `hooks/register.tsx`. Codex: `codex/hooks.json`, every entry running `keel hook event` (`scripts/keel-hook`, whose header lists every job per event).
- **Ask, per event Keel uses** (session start, prompt sent, before a tool, after a tool, permission asked, subagent start and stop, turn end, interrupt, session end, an MCP server asking for input, the app making a worktree, idle): does it exist, under which name? What does its input carry (session id, folder, transcript path, tool name and input, the prompt)? What may it answer (block, deny, add context, rewrite)? Its time limit? Does it fire in headless mode, for subagents, when the window is closed? Does it run inside or outside the sandbox? With which environment and PATH?
- **Check:** the trial plugin that logs every hook's input; then run through a session that does each thing once.
- **Lesson:** map the app's event names to Claude Code's in one place (`keel-hook` does it for the time log). Codex runs no end hook when the window of a session is closed, none after a failed turn (the session then looked busy for ever), and none for a second thread until its first turn. It has no event when the person allows a command, so a card says "waiting" until the command ends. Ask what a hook's **failure** does: in Codex a failing or unapproved hook lets the call through unless the entry says to block, and an unknown value there drops the whole file. A hook there can refuse a tool call but can't make the app ask.

### Approval of hooks [Approval of Keel's hooks]
- **Where:** `codex/hooks.json` (never edited without need), `codex-setup.mjs` (`hooksDeclared`, `ready`, doctor `codex:hooks`).
- **Ask:** must a person approve or trust hooks? What is the approval tied to: the text, the position, every field, the plugin's version? What happens to an unapproved hook? Can Keel see the state?
- **Check:** approve; then change one field, the order, the script behind it, the plugin's version; see each time whether it still runs.
- **Lesson:** Codex ties approval to an entry's position and every field, and skips an unapproved one silently. So every event runs one fixed command through a shim at a path that never changes, all new work goes into the script behind it, and Keel's hooks live in the user's config, not in the plugin (a plugin's hooks lose approval at every release). Keel never approves for the person.

## A ticket's phases (table section 7)

### Worktree and state [Worktree, `state.yaml`, handoffs, PR; `state.yaml` broken: agent is told]
- **Where:** `scripts/create-worktree`, `scripts/lib/worktree.ts`, `scripts/keel-start`, `scripts/state-check.mjs`, `skills/project-manager/references/`.
- **Ask:** does the app work in a linked git worktree? Does it read its per-project config there, or only in the main checkout? Does it need the folder trusted, and is trust per folder or per repository?
- **Check:** the trial plugin switched on in a worktree's config only.
- **Lesson:** Codex reads a worktree's config only when the main checkout is trusted.

### Plan and implementation in their own sessions [Plan and implementation each in their own session]
- **Where:** `scripts/phase-guard.ts`, `hooks/auto/session-rule.ts`, `session` on each phase in `state.yaml`.
- **Ask:** covered by "Seeing and refusing a skill" and the session id.
- **Check:** in a session that did phase 1, name the plan skill: it is refused with the reason.

### Plan mode [Plan mode on; Is plan mode on; Plan approved]
- **Where:** `skills/create_plan`, `rules/codex-plan.md`, the plan-mode read in `scripts/keel-hook`.
- **Ask:** does the app have a mode in which nothing is changed? Who can switch it on and off: the agent, a flag, only the person? Can a hook or a command see whether it is on? How is a plan approved, and what does the app do right after (does it offer to implement in the same session)? Does Plannotator's plan review hook work there?
- **Check:** in a real window, by the user: switch it, ask the agent whether it is on, approve a plan.
- **Lesson:** in Codex only the person switches it, the hook's input doesn't say, and the agent's own word for it is not to be trusted. Keel reads the mode from the session's own log. After approval Codex offers to implement at once; the app's page says that approval is never a go in that session. Plannotator's review opened there only when a turn ended with a real plan in plan mode. Nothing but the text stops an agent there from changing code before the plan is approved; a guard on file edits would miss writes made through the shell.
- **Lesson (Grok Build):** compare what the app sends the model with plan mode on and off before building on it: there it was only instructions, and they asked for a concise plan. Try early whether a hook can take the place of the app's own review. It couldn't, so the plan is a plain file reviewed through `keel plan-review` (`scripts/plan-review`), a command for that app only, whose output says the next step. That needs an app that starts a turn when a background command ends.

### Asking the person [Question to the person]
- **Where:** the skills say "ask the user"; `rules/<app>.md` says how when it differs; the board's notice scripts react to the tool.
- **Ask:** does the app have a question tool with options? In every mode, or only in plan mode? Does a hook see the question being asked (for the "needs you" notice)?
- **Check:** a fake-model run that calls the tool; a real one for how it looks.
- **Lesson:** Codex's tool works outside plan mode only behind a feature switch its maker calls unfinished. The launcher sets it. Ask the user before relying on an unfinished switch. List the tools a real model is offered before saying the app has none: Codex had two, and the model picked the wrong one first.

### Task list [Task list]
- **Where:** `plugins/keel-tasks/` (MCP server, `"apps": ["codex"]` in its `keel-plugin.json`), `board/src/lib/tasks.ts`, `CLAUDE_CODE_TASK_LIST_ID` in `scripts/create-worktree`.
- **Ask:** does the app have a task list the agent keeps? Does it survive a new session? Is it kept per folder or per session? Does it have dependencies between tasks? Can a file or an event show it to the board?
- **Check:** create tasks, end the session, start another in the same folder.
- **Lesson:** a list that is weaker than the phases need (gone in a new session, no dependencies) is replaced by keel-tasks, and the app's own list is switched off where both would confuse the agent. An app whose own list is good keeps it (a shared list for all apps was withdrawn: it took Claude Code's own list off the screen). `"apps"` in `keel-plugin.json` is not yet a filter per app (`registry.md`). Check the app's list on a clean environment.

### Time and the test video [Time per phase; Test video]
- **Where:** `scripts/time-log.sh`, `scripts/keel-time`, `scripts/lib/state-time.ts`; `plugins/keel-browser/`.
- **Ask:** do the prompt, permission, turn-end and session-end events give enough to know when the person is engaged and when the agent works? Does the app load keel-browser's MCP server and can the agent read its pictures?
- **Check:** `keel time <unit>` after a trial session: both sums are sensible.

## Auto-mode (table section 8)

### The switch, the route to the master, the timer [Switch; Ask the master; No answer in 20 minutes]
- **Where:** `skills/auto`, `skills/project-manager/references/auto-mode.md`, `scripts/lib/auto-ready.mjs`, `keel board auto`, `keel board master-address`, keel-messaging's `send master --wait-reply`.
- **Ask:** how does a session of this app reach a session of another app, and get the answer back as a turn without a person? See "Messages" in `inventory-system.md`.
- **Check:** `keel auto-ready <dir> --app <app>` says yes or the reason.

### Context fill and the handoff nudge [How full the context is; Hand off at 50%]
- **Where:** `hooks/auto/nudge.ts`, `scripts/auto-nudge.ts`, the nudge in `scripts/keel-hook`.
- **Ask:** where can Keel read how full the context is: a hook's input, the session file, the status line's data? What is the window's size for the model in use? Can a hook add a note the model sees mid-turn?
- **Check:** the fake model reporting a large token count; the note arrives once.

### What would stop an unattended run [What would stop an unattended run]
- **Where:** `codex-setup.mjs autostops`, `warnAutoStops` in `scripts/lib/worktree.ts`, doctor `codex:auto`.
- **Ask:** which commands of a normal ticket make the app ask the person: git add and commit, push, the PR command, the project's CLIs, a network call, a write outside the worktree? Which of those can be allowed, and how narrowly?
- **Check:** run each command of a phase in the app under the person's likely settings; list every question.
- **Lesson:** this list decides whether auto-mode is worth switching on. Build the check that names the stops before the first auto run, not after it stalls. The first unattended ticket in Codex stopped four times on things such a check names (a folder not writable, a git lock file, the project's build in the sandbox, hooks to approve again). In auto-mode the new app does what Claude Code does (commit, push, PR, the review loop, no questions) unless the user decided otherwise.
