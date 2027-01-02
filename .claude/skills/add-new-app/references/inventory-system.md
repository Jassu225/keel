# Inventory, part 2: master, messages, board, permissions, plugins

The second half of the inventory, in the order of `docs/apps-compared.md` (its sections 9 to 14). How to use it is at the top of `inventory-session.md`. Paths are in `plugins/keel/` unless they start with another plugin's name. `<app>` is the new app's id.

## Master (table section 9)

A project's master is one long-running session that answers auto-mode sessions, runs the Briefing and starts other sessions when the user asks. Its app is a setting per project (`meta/settings.masters[<id>].app`, Settings → Master).

### The master plugin for one session only [keel-master for one session only; Its instructions; A project's master plugins]
- **Where:** `scripts/claude-keel-master`, `plugins/keel-master/instructions.md`, `plugins/keel-master/hooks/register.ts` (Claude Code), `scripts/codex-master.mjs` (Codex).
- **Ask:** can a plugin be loaded for one session only, without an install (a flag, a config override on the command line)? Can its instructions go into the system prompt, or only through a start hook? Can a second plugin folder be loaded the same way (a project's master-only plugins)?
- **Check:** start a session with the plugin given on the command line; list its skills; confirm a normal session in the same folder does not have them.
- **Lesson:** keel-master is never installed anywhere, in any app. In Codex it is switched on with a `-c plugins=…` override for that session, and a project's own master plugins reach it only as a list of skills the start hook names.

### Which process is the master, and whether it is busy [Which process is the master; Alive, busy]
- **Where:** `scripts/lib/master-live.mjs` and its two copies (`board/src/lib/master-live.mjs`, `board/web/lib/master-live.mjs`), which must stay the same (`scripts/lib/master-live.spec.ts`); `session.json` in the master's folder with its `app`.
- **Ask:** how can code outside the session tell that this exact session is alive, and whether it is in a turn? A pid file, a live record Keel's own hooks write, the app's server?
- **Check:** start, ask, end the session, ask again; start a second session in the same folder and confirm it is not taken for the master.
- **Lesson:** never test for an app's name in a process's command yourself. One function answers, for every app. Where a shared helper is needed first, release it on every Mac before the feature that uses it.

### Requests, restart, where it may write [Briefing and other requests; Restart or stop itself; Hand off at 70%; Where it may write]
- **Where:** `plugins/keel-master/hooks/register.ts` (submits request files as turns when idle), `board/src/lib/master-codex.ts` (queues them from the daemon; `.ask.json` for a restart the master asks for), `board/src/lib/master.ts`, `scripts/claude-keel-restart --master`.
- **Ask:** how does a turn get into an idle session from outside, with nobody typing? Can the session ask for its own restart in a way that proves the ask came from it? Which folder outside the checkout must it write (its handoffs), and how is one extra folder made writable for one session?
- **Check:** the fake-model master suite (`scripts/codex-test/codex-master.test.mjs` is the model): start, a request arrives as a turn, restart, stop.
- **Lesson:** never add an allow rule for the master's restart or stop. That the command ran inside the sandbox is what proves the master asked. Test the whole loop, not its parts: start, a request as a turn, restart, stop, and also Briefing, a ticket start and a message, which were not tried for Codex before release. A master's skills must fit what the app gives of a named skill: they run unattended.

## Messages between sessions (table section 10)

### Routes [To a session of the same app, same Mac; Same app, another Mac; To the other app; Receiving one from keel-messaging]
- **Where:** `plugins/keel-messaging/scripts/lib/routes.mjs` (`routesTo`), `plugins/keel-messaging/scripts/keel-messaging.mjs` (`send`), `plugins/keel-messaging/scripts/deliver.mjs` (the daemon job), `plugins/keel-messaging/hooks/register.ts` (Claude Code's receiving side), `plugins/keel-messaging/rules/messaging.md`, `plugins/keel-messaging/codex/keel-messaging.rules`.
- **Ask:** does the app have its own way to message another session of the same app on the same Mac? Between Macs? Most important: **what wakes an idle session with a new turn from outside** (a queue command, a server call, a file the app watches, a hook that can inject a prompt)? Does a message that arrives mid-turn wait or interrupt? Is there a size limit?
- **Check:** two sessions with a fake model; send from outside while one is idle and while it is busy; see when the turn starts and what the model received.
- **Lesson:** in Codex a finished background command does not wake a session; `codex queue` does. That one fact decided the design. Every message starts with a label saying who sent it and how to answer, because the receiving app may have no idea what a "peer" is. Only what the apps can't do themselves is built (between apps, between accounts); a general message bus with limits was proposed and turned down. The script works out the routes and recommends one; the model doesn't. **Prove each route by its own receipt, in both directions** (`traps.md`, section 2).

### The list of sessions [List of sessions on every Mac]
- **Where:** `board/src/lib/peers.ts`, `devices/<id>.sessions` published by `board/src/daemon.ts`, `keel board peers`, `keel-messaging peers`.
- **Ask:** what identifies a running session of this app to the daemon: its pid, id, name, folder, whether it is busy?
- **Check:** `keel board peers --md` shows the session with its app.

### Plannotator Inbox [Plannotator Inbox]
- **Where:** `scripts/external/plannotator.sh`, `scripts/lib/external.ts`, `scripts/external-plugins.ts`, `board/src/lib/inbox.ts`.
- **Ask:** does Plannotator support the app (its installer, its plan review hook, its Inbox as an MCP server)? If not, can its Inbox MCP server be added by hand?
- **Check:** Plannotator's own docs and release notes first; then `keel setup external install plannotator` in a throwaway home.
- **Lesson:** the Inbox is how an agent reports and asks without blocking: auto-mode's fallback, the master's reports and the board's "needs you" sash all need it. Setup connects it in the new app. An app without it loses those; decide that with the user.

## Board (table section 11)

### Running sessions and waits [Running sessions; Busy or idle; Waits on you; macOS notices]
- **Where:** Claude Code: `board/src/lib/claude-sessions.ts` (the app's own `~/.claude/sessions/<pid>.json`). Codex: `board/src/lib/codex-sessions.ts` (Keel's own live and wait records, written by `scripts/keel-hook`). Notices: `board/scripts/notify-*.sh`, `board/scripts/_common.sh` (`KEEL_APP` gives the app's name in the notice). `board/web/lib/sessionState.ts`, `board/web/components/icons.tsx` (`AGENT_LOGOS`).
- **Ask:** does the app keep a file per running session that says its pid, id, folder and state? If not, which hook events let Keel keep one (start, each turn's start and end, permission asked, question asked, end)? Which event means "waiting on the person"?
- **Check:** a session that asks a question, asks a permission, ends a turn, is closed: the card shows each, and a notice comes.
- **Lesson:** Codex's sessions never go into `liveSessions` (an older board's restart kills the pid it finds there as a Claude Code process) but into their own field, `codexSessions`. For a third app, aim for one record format keyed by app rather than a third field and a third reader (`registry.md`, "One core, an adapter per app"), as long as older boards keep working on the same records. Look at the board during the first real try.

### Earlier sessions, backup and restore [Earlier sessions; Backup of sessions; Restore, then go on]
- **Where:** `board/src/lib/transcript-archive.ts`, `board/src/lib/archive-index.ts`, `board/src/lib/codex-sessions.ts` (`CodexHistory`, `parseRolloutHead`), `board/src/transcript-backup.ts`, `board/src/transcript-restore.ts`; resume arguments per app in `board/web/lib/cardDetails.ts` (`RESUME_ARGS`).
- **Ask:** where are session files kept, in which layout, named how? Which line or field ties a file to a folder (so to a ticket)? Does the app delete old ones, after how long? Are subagents' files separate? **Can a session be continued by id after its file was only put back in place?** What is the command to continue one?
- **Check:** `scripts/codex-test/codex-backup.test.mjs` is the model: a real session, backed up, deleted, restored, continued by the real app.
- **Lesson:** an older board restores everything under `transcript/` into Claude Code's folder, so another app's files go under their own prefix in the bucket and in the index. Restore from the real bucket and the continue button on a card were not tried for real with Codex; say so for the new app or try them.

### The card [Task list on the card; Start a ticket on another Mac; Ticket, phase, PRs, …]
- **Where:** `board/src/lib/tasks.ts`, `board/src/lib/device-commands.ts` (`APPS`, `start-ticket … --app`), `board/web/lib/agents.ts`, `board/web/lib/cardDetails.ts`, `board/src/lib/session-plugins.ts` (which plugins a session of the app has on).
- **Ask:** nothing new of the app; add it to the lists (`registry.md`).
- **Check:** the board's tests; a card of a ticket in the app shows its logo, sessions, tasks.

## What you see in the session (table section 12)

### Status line [Name, context, branch; Ticket, phase, AUTO; Usage limits; Status line in a session Keel didn't start]
- **Where:** Claude Code: `hooks/register.tsx`, `hooks/statusline/`, `scripts/statusline`. Codex: `scripts/codex-statusline.ts`, passed by `scripts/keel-codex`. Grok Build: `scripts/grok-statusline`, set for the user by `keel setup grok` (`lib/grok-config.mjs`), so it prints nothing outside a listed project.
- **Ask:** can the app show a custom status line? From a command, an MCP server, a config of built-in items? With colours and links? How often is it refreshed? What data does it get (context fill, model, usage)? Does a project's config choose it, or only the user's, or a flag?
- **Check:** in a real window, by the user. A picture helps: ask for one.
- **Lesson:** the first answer for Codex was "built-in items only". It was wrong: a provider can draw the same two lines. Look for a second mechanism before writing "can't".

### The project pane [Project pane (`/keel-project`)]
- **Where:** `hooks/project/`, `hooks/register.tsx`; the same data in the card's details (`board/web/components/CardDetails.tsx`).
- **Ask:** can a plugin draw a panel in the app? Usually not.
- **Lesson:** decided: not rebuilt elsewhere. The board's card details are the pane for every other app.

## Permissions and sandbox (table section 13)

This was the longest part of the Codex work and the one with the most false beliefs. Measure everything here on the real app; believe nothing.

### Keel's commands outside the sandbox [Keel's commands outside the sandbox; What that does to the question; Same name, another program]
- **Where:** Claude Code: `keel setup claude-settings` in `scripts/keel-setup` (`sandbox.excludedCommands`). Codex: `codex/keel.rules`, `renderRules` and `allowedPrograms` in `scripts/codex-setup.mjs`, `plugins/keel-messaging/codex/keel-messaging.rules`.
- **Ask:** does the app sandbox commands? How is one command let out: by its first word, a prefix rule, a path? Does letting it out also skip the question to the person, or are those two settings? Does the rule match the program by name at any path? Which command shapes does a rule still match? Where do a plugin's rules go, and does the app merge them with the person's own? When two rules match, which wins?
- **Check:** a fake `keel` script in a scratch folder that writes a proof file outside the sandbox's folders. Run it as `./keel`, by full path, through a pipe, after `cd x &&`, with a leading `VAR=x`, inside `$(…)`. The proof file says which ran outside. Use the app's own rule checker if it has one, with paths resolved.
- **Lesson:** pin every rule to the program's full path, let no allowed command write a file through a flag, and never have a hook approve a permission request for a command. The guard on where the CLIs may write (`scripts/lib/write-guard.ts`) is keyed on the app's session marker: **add the new app's**. What happened, and when it was found: `traps.md`, section 1. Do this check before the first release.

### A strict profile [Profile with `deny` entries; `git add`, `git commit` in a worktree; `git push`, `gh`]
- **Where:** `planSandbox`, `profileDenies`, `mainGitFolders`, `worktreeConfig` in `scripts/codex-setup.mjs`; `scripts/lib/codex-sandbox.spec.ts`; doctor `codex:sandbox`; `docs/codex-sandbox-fixes-plan.md`, `docs/codex-worktree-git-plan.md`.
- **Ask:** can the person's own settings keep every command in the sandbox whatever Keel's rules say? Then: do Keel's commands work inside it (a local socket, `ps`, the Keychain, the network, writes to `~/.keel`)? Does the app protect `.git` in a writable folder, and a linked worktree's git dir outside it? What must be writable for `git add` and `git commit` in a worktree? Where does the GitHub sign-in live, and can a sandboxed `git push` or `gh` read it?
- **Check:** each of Keel's commands, and the git commands of a phase, run by the real app under (a) no sandbox settings, (b) the app's default, (c) **a copy of the person's own settings**, (d) the strictest profile the app allows. A table of command by setting, with "ran", "asked" or the exact error. Use a stand-in command that prints whether it can see its parent process, open a local socket and reach the network, and a control with no rule that must fail first. Log the tool call the real model makes: it may not be the one your stand-in model uses.
- **Lesson:** Keel's commands must work inside the sandbox, because a person's settings can keep every command in it whatever Keel's rules say (`traps.md`, section 1, has the day that cost). For Codex that meant: launchers that open no local socket, a restart through the daemon, and the folders a ticket writes added to the person's profile, narrowly, after a yes. Making the whole `.git` writable was a hole (one worktree could redirect another's git config); the narrow set was measured folder by folder, and a glob was refused by the app. Also look at a Mac with **no** such settings: for weeks setup added folders only to a profile the person had made by hand, and said nothing without one. Since keel 2.60.0 it offers to make one (`withProfile`). Measure what a default of your making changes elsewhere before you offer it: in Codex it let sessions write in untrusted folders, which had been read-only, and the question has to say so.

### What the agent must ask first, and what it may never read [`gcloud`, `vercel` ask first; Agent may not read the Keychain; Where `linear`, `slack`, `grain` may write a file; A nested git repository that was staged; Trust]
- **Where:** `keel setup claude-settings`; `prompt` rules in `codex/keel.rules`; `scripts/lib/write-guard.ts`; `scripts/lib/gitlink-guard.sh`; folder trust read in `scripts/codex-setup.mjs`.
- **Ask:** can a rule make the app ask before a command, and does it win over the person's own allow? Can a command be forbidden? Can a hook deny a tool call, and can it make the app ask? How is a folder trusted, and what is not loaded from an untrusted one?
- **Check:** each rule with the app's checker, then for real.
- **Lesson:** a sandbox hides files, not the environment. List the variable names of a session started each way (by the launcher, by the daemon, by a restart) and see that no token is among them. Which hosts a sandboxed command may reach is the person's setting, not Keel's.
- **Lesson (Grok Build), `git push` and `gh`:** Keel writes no rule that asks before them; the person's own settings decide. Keel's first Grok rules asked every time, and a finish has many pushes (the PR, each fix, the docs), so the user took them out. Two questions to keep apart for each app: does the command **ask** (a permission rule), and can it **work** (the sandbox: network, the GitHub sign-in)? Claude Code's `excludedCommands` answers only the second. Where the app's sandbox is off by default, as in Grok, nothing needs to be let out; with it on, try both commands before you say they work. In a test, never let the model run `gh` unheld: the app's shell may put the real one before your stand-in.

## Plugins, install and update (table section 14)

### What the app loads [Plugin's manifest; List of plugins]
- **Where:** Claude Code: each plugin's `.claude-plugin/plugin.json`, `.claude-plugin/marketplace.json` at the repo's root. Codex: each plugin's root `plugin.json`, `.agents/plugins/marketplace.json`. `scripts/lib/plugin-files.spec.ts` keeps versions level.
- **Ask:** what is the app's plugin or extension format: manifest name, place, required keys? Can it sit beside the other apps' manifests in one folder? What does the app load from a plugin (skills, hooks, MCP servers, rules, commands, agents) and what does it ignore? Is there a marketplace form, and can it point at a git repository and at a local folder (for development)? How does it tell a new version?
- **Check:** install the trial plugin from a local folder and from git; list what loaded.
- **Lesson:** Codex skipped the manifest without its `$schema` line, with no error, and then read the other app's hooks file, where a key it didn't know made it reject the whole file. A required key is found by trying, and is written into the spec. For a plugin that is not Keel's, a manifest at the root cost it its MCP servers; only the app's own manifest folder worked. Try both places.

### Every setting in one place
- **Where:** what Keel sets today: `keel setup claude-settings` and `statusline` in `scripts/keel-setup`; `scripts/codex-setup.mjs`, `codex/` and each worktree's `.codex/config.toml`; the switches `scripts/plugin-sync.ts` writes.
- **Ask:** for each of those, what is the app's own key, in which file, and who may set it? Is it needed at all, given the app's defaults?
- **Check:** read the app's whole config reference once, not only the pages of the parts you are on. Fill the map of `research.md`, section 3.
- **Lesson:** for Grok Build the findings were spread over fourteen tables, and the user had to ask for the list. Making it turned up a project key for plugin folders that the trials had missed, after "needs a real copy in each worktree" was already written down as the only way.

### Beside the other apps' files [What it reads of Keel's files for other apps]
- **Where:** what Keel writes per app in one checkout and one home: `.claude/settings.local.json`, `.claude-plugin/`, `hooks/hooks.json`, `.mcp.json`; `.codex/config.toml`, root `plugin.json`, `.agents/plugins/marketplace.json`, `plugins/keel/codex/`; `CLAUDE.md`.
- **Ask:** which of these does the new app read by itself, as "compatibility" with another app or through a shared format or folder? Would a hook of another app then run inside the new app (and log its time as that app: `time-log.sh` takes a missing `KEEL_APP` as Claude Code), or a skill or MCP server load twice? Would what Keel writes for the new app (an `AGENTS.md`, a shared skills folder, a manifest at the plugin's root) be read by Claude Code or Codex?
- **Check:** the trial of `research.md` section 2, step 2, in a clean home and again beside the other apps' setup; compare what the app says it loaded.
- **Lesson:** Codex read Claude Code's hooks file when its own manifest was skipped, and rejected the file whole. Each app must load exactly one set of Keel's hooks, and each hook must know which app it runs in from its own entry, not from a default.

### On in one project only [Project's shared plugin list applied; On in one project only; Setup on a Mac]
- **Where:** `scripts/plugin-sync.ts`, `scripts/lib/plugin-sync-plan.ts`, `scripts/lib/apps/` (`types.ts` `AppAdapter`, `claude.ts`, `codex.ts`: `present`, `loaded`, `install`, `switch`), `scripts/lib/plugin-status.ts`, `scripts/codex-setup.mjs` (`setup`, `worktree`, `sync-add`, `sync-switch`), `scripts/keel-setup` (`apply`, and the `codex` subcommand as the model).
- **Ask:** can a plugin be installed for one project? If only for the user: can it be installed switched off and switched on per folder? In which file, and is that file read in a worktree? Does installing switch it on for the user by itself each time?
- **Check:** install, switch off for the user, switch on in one worktree; start a session there and in another folder; see where it loaded.
- **Lesson:** Keel works only where it was switched on. An app that can only load a plugin everywhere is a question for the user, not a default. Installing switches a plugin on for the user at every call, in both apps (Claude Code also switches its dependencies on); setup switches off again only what its own install switched on, never what the person had on. A newly listed plugin was "not found" until the marketplace was refreshed. "On the shared list" and "loaded by this app in this session" are two questions with two readers. Each app must follow the list as applied on this Mac, not another app's install records.

### MCP servers [Plugins' MCP servers]
- **Where:** each plugin's `.mcp.json`; `mcpTables` in `scripts/codex-setup.mjs`; `plugins/keel-browser/`, `plugins/keel-tasks/`.
- **Ask:** does the app start a plugin's MCP servers? From which file, with which required keys? In which folder, with which environment? Is `${CLAUDE_PLUGIN_ROOT}` or an equal replaced, in hook commands and in the MCP file alike? Do tools need approval each call? What is the start timeout, and what happens to a slow server? How are tools named (a prefix, characters replaced, two servers with the same name)? Is a plugin's `bin/` folder put on the PATH of the agent's commands?
- **Check:** an MCP server that writes its `cwd` and environment to a file at start.
- **Lesson:** Codex starts a plugin's server in the plugin cache with almost none of the session's environment. Keel writes a plain server table per worktree instead, resolved through `keel root <plugin>` at each start; a daemon that rewrites that table must not record its own environment in it. A slow first start loses the tools for the whole session: time it. Codex puts no plugin `bin/` on the PATH (the launcher adds it), and Claude Code keeps an old version's `bin/` in front after a reload: Keel's commands are shims in `~/.local/bin` for that reason.

### A project's own plugin [A project's own plugin; A project's own hooks after an update]
- **Where:** `docs/keel-plugins.md` ("In Codex too"), `keel-plugin.json` of each plugin, `codex-setup.mjs ready`, doctor `codex:plugin-hooks`.
- **Ask:** what must a plugin that is not Keel's carry to load in this app? Who approves its hooks, and when is the approval lost?
- **Lesson:** Keel runs none of another plugin's hooks and writes none of its connections (the plugin carries its guard and its connections together, and the app installs it whole). A project's production guard that is a hook is off, silently, until approved again after each release of that plugin: Keel refuses the session instead, which also stops an unattended restart there. What such a plugin needs to work in Codex is in `docs/keel-plugins.md`; tell the project's maintainers, and don't run a ticket that touches production in the app before its guard was seen refusing a command there. A wrapper inside the plugin doesn't keep the approval, since any change of the plugin drops it; one fixed entry in the person's own hooks file does (a project's plugin took this way on 2027-01-01, reported by its maintainers, 0.179.0). Keel's check of the plugin's own hooks then no longer sees that guard, so the plugin names the entry in `keel-plugin.json` (`userHooks`, a list per app; keel 2.61.0) and Keel refuses a session where it is missing, not approved or switched off. Add the new app's list there if its hooks need approval.

### Finding files, updating, checking [Finding a plugin's files; Update; Open sessions after an update; Keel's rules after an update; Doctor]
- **Where:** `scripts/keel-root`, `scripts/lib/keel-root.sh`, `scripts/keel-copies.mjs` (Keel's own copy, which every app runs from), `hooks/run.sh`; `keel update` and `keel doctor` in `scripts/keel-setup` (`update_codex`, `codex_check` as the models); `hooks/reload/` for Claude Code.
- **Ask:** where does the app keep an installed plugin, and does that path change per version? (Never store it.) How is a plugin updated from the command line? Does an open session get new skills and hooks, and when? Does listing plugins reach the network?
- **Check:** install version 1, open a session, update to version 2: which skills and which hook script does the open session use at its next message?
- **Lesson:** `codex plugin list` without naming the marketplace reached a remote catalog and hung `keel update` under the daemon. Every call to the app's CLI from setup gets a timeout, and is tried with the network off. Codex deletes the old version's folder on an update and replaces it on a re-add, so a session that is open keeps pointing at nothing: the update waits while one is open. After an update, what is running is restarted, or a fix looks broken. Upgrades and rollbacks are tested with the real older release on the other side.

### Tests without an account [Tests without an account]
- **Where:** `scripts/codex-test/`. See `testing.md`.

## Parts that are not a row of the table

- **Every place that lists the apps:** `registry.md`.
- **Texts:** `CLAUDE.md`, `README.md`, `plugins/keel/README.md`, `plugins/keel/scripts/README.md`, each plugin's README, `docs/keel-plugins.md` for plugin authors.
- **External marketplaces this system depends on:** the user names them, every time (`flow.md`, stage 1). Never fill them in yourself.
- **Other plugins that depend on Keel:** each must say whether it works in the app (`"apps"` in `keel-plugin.json` limits where `keel setup sync` installs one). A project's own plugins are that project's work; tell its maintainers what they need, don't do it in Keel.
