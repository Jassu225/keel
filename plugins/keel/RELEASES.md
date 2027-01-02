# Releases

The entries below 2026-12-01 are kept as they were written, under the old names (`ks`, `ks-flow`, `ks-master`, `ks-browser`, marketplace `karmasuite`).

## 2027-01-02

- **An agent in Grok Build can't end your other sessions (keel 2.61.1):** Keel doesn't run in Grok Build yet, but an agent there could type `keel session restart` or `keel master stop` and was taken for you, so it could have ended a ticket's Claude Code session or a project's master. Those commands now refuse there. `slack`, `linear` and `grain` also save files only inside the checkout or the temp folder there, and no agent in any app may use them to write into a `.grok` folder.

## 2027-01-01

- **A project's plugin can keep its Codex hook approval through releases (keel 2.61.0):** it uses one fixed entry in your own `~/.codex/hooks.json`, approved once, and names it in its `keel-plugin.json`. Keel then starts no Codex session where that entry is missing, not approved or switched off, and says what to do; `keel doctor` and Settings → Plugins show it too.
- **A Codex ticket can be restarted from outside (keel 2.60.0):** `keel session restart <ticket>`, typed in another terminal or sent by the master, now replaces the ticket's Codex session as it does a Claude Code one. Before, it only printed the line to type. If a Claude Code session is open in the same worktree, it is left alone.
- **Setup can make Codex's permission profile (keel 2.60.0):** on a Mac without one, `keel setup codex` offers to create it with the folders Keel needs, so a ticket's commits don't stop and ask. It shows what changes first and never touches a sandbox set-up of your own.
- **Moving a one-Mac board online brings everything along (keel 2.59.1):** `keel board store-switch` now also copies what plugins saved on the board, such as messages between sessions, and keeps the Desk and unit numbering going, so no number is given twice. If another Mac's card already has the same Desk number, yours gets a new one and the command says which.
- **A board on one Mac works like a shared one (keel 2.59.0):** a board now keeps its data in Firenook, a local look-alike of Firestore, instead of PocketBase. That is the default on every Mac, and Firestore online stays a choice, suggested only when you add a second Mac (setup asks; Settings → Devices has the steps). The board updates live there too, and the Commands page, Desk references and everything else that needed Firestore work. Nothing to set up: it comes with the board and starts with it. Macs on the shared Firestore see no change.
- **PocketBase is gone (keel 2.59.0):** if your board was on it, it starts fresh. Cards and sessions are read again from disk; reminders, Desk items and the backup index are not carried over. The old data stays in `~/.keel/plugins/keel/data/board/pocketbase`. `keel setup store local` is the new name of `keel setup store pocketbase` (the old word still works).

- **A ticket stays in the app it was started in (keel 2.58.0):** `--app` chooses the app for new work only; on a ticket already started, the other app is refused with the reason. Tickets started before this stay in the app they are in now.
- **Codex has a real task list (new plugin keel-tasks 0.1.0, keel 2.58.0):** each task has its full description and what it waits for, kept in the ticket's workflow folder, so it lasts through a restart. Codex's own had titles only and was gone with the session. It is added by itself to every project on a Mac with Codex; Claude Code keeps its own list and doesn't get the plugin.
- **A plugin can say which apps it is for (keel 2.58.0):** `"apps": ["codex"]` in its `keel-plugin.json`. Settings → Plugins then shows "not needed" under Claude Code.
- **A card's details show its tasks (keel 2.58.0):** a TASKS part with how many are done, each task's state and what it waits for, for Claude Code and Codex.
- **The implementation starts a task as soon as it can (keel 2.58.0):** when one finishes, what it unblocked starts at once, at most 4 side by side. Before, a whole group had to finish first.
- **Claude Code has its task list again (keel 2.58.0):** its newer models leave it out unless a setting is on. Keel now switches it on in the sessions it starts.

## 2026-12-31

- **Knowledge base changes are checked against its own rules (keel 2.57.5):** after the writer is done, the session reads the knowledge base's `CLAUDE.md` itself and goes through every change before you see it, sources and times in particular. Before, only the writer read the rules, and what it got wrong could reach you.
- **New tickets start from the latest `main` (keel 2.57.4):** a new worktree started from whatever the main checkout was on, which could be weeks old. `keel start` now fetches `main` from origin first and starts there, also when the checkout is on another branch; the checkout itself isn't changed. A ticket whose branch exists still continues on it. Without a connection it starts from the last copy and says how old that is.
- **The master reads the latest code (keel-master 0.12.2):** before it, or a subagent of it, looks anything up in the codebase, it fetches and reads `origin/main` instead of the checkout's files. It takes effect at the master's next restart.
- **Browser tests get everything they need before recording starts (keel 2.57.3, keel-browser 0.9.2, keel-master 0.12.1):** each must-pass test in a plan now has a **Needs** line (data, settings, who is signed in, tools) in place of **Data**, and what only you can give is asked for once, while planning. `test-video` lists what every check needs, creates what is missing and reads it back before the first recording. A check is NOT RUN only with what was tried and why it failed, and doesn't hold up the others. The master sends a plan back when a test's needs are missing. Plans already written keep working.
- **A download can't overwrite your files in Claude Code either (keel 2.57.2):** `slack`, `linear` and `grain` run outside the sandbox, so a wrong `--out` could replace `~/.local/bin/keel` or `~/.zshrc`. In a Claude Code session they now save only inside the checkout, the temp and scratch folders, Grain's storage folder and `~/Downloads`; Codex sessions had this already. In both, never into a `.git`, `.claude` or `.codex` folder. Your own terminal isn't limited; a command typed with `!` in a session is.
- **The board reads less from Firestore (keel 2.57.1):** all open board tabs share one set of listeners, kept 5 minutes after the last tab closes. A second tab or a reload no longer reads every card, session and Desk item again, and a change is read once, however many tabs are open.
- **Two items added to one Desk card at the same moment get different references (keel 2.57.1):** before, both could become `KS-D7.3`.
- **Two Macs with different plugins no longer overwrite each other's list of a project's sources (keel 2.57.1):** the project's master device decides. This takes effect once both Macs have this version.

## 2026-12-30

- **Keel's skills know no project any more (keel 2.57.0, keel-master 0.12.0, keel-browser 0.9.1, keel-linear 0.2.6, keel-grain 0.3.1):** KarmaSuite's folder tree, tech stack, code examples and plan page are out of them. They take a project's layout, commands and conventions from its own instructions and rules.
  - **The knowledge base** is the one in the project's profile (`knowledge.path`), for tickets as for units. Without one, those steps are skipped, and a ticket's Phase 4 no longer waits for a release. The step is now called "Update the knowledge base".
  - **`/keel-master:docs-review` works for any project with a knowledge base.** That base's own `CLAUDE.md` is the standard, and its `review-examples.md`, if there, adds the project's own examples.
  - **`/keel:create_pr` uses the repository's own PR template,** and asks for a ticket only where the project's rules want one.
  - **Sign in once more per checkout** in keel-browser, on apps that aren't local: the sign-in is saved under a neutral name now.

- **What Keel kept for its older versions is gone (keel 2.56.0, keel-messaging 0.3.1):** nothing changes in how you use it.
  - **`keel-board <sub>` no longer works;** the command is `keel board <sub>`. Keel removes the old one from `~/.local/bin`.
  - **Keel looks for its files only in `~/.keel`.** A Mac still older than 2.54 needs its board folders moved by hand before it updates (README, "Where Keel keeps its files").
  - **`keel board inbox-check` is gone:** since Plannotator 0.29.3 the Inbox takes its own Tailscale mappings back after a reboot.
  - **Going back** with `keel setup copies use keel <version>` works down to 2.54.0.
  - Old links and folders on each Mac stay where they are until you remove them (done on both Macs, 2026-12-30).

## 2026-12-26

- **The board is part of Keel (keel 2.54.0, keel-master 0.11.0, keel-messaging 0.3.0):** keel-board is no longer a plugin of its own. One plugin, one version: a Keel release is a board release. The page and your data are the same.
  - **The command is `keel board`** (`keel board open`, `keel board status`, `keel board device-run …`). `keel-board` still works for now. In Claude Code, run `keel setup claude-settings --yes` once per Mac, so that `keel board` runs outside the sandbox.
  - **Every listed project has the board,** unless its switch is off on that Mac (`keel project add --no-board`). `keel-board@keel` on a project's plugin list no longer counts, and Keel switches the old install off in Claude Code once that has this release. `claude plugin uninstall keel-board@keel` removes it.
  - **`keel update` does the whole update,** the board included; `keel board update` is another name for it. A release that changes nothing in the board doesn't restart it. When a new version doesn't build, the one before keeps running and the next update tries again.
  - **The board's files are in Keel's folder:** `~/.keel/plugins/keel/data/board` and `~/.keel/plugins/keel/config/board`, with links at the old places. They move once, while the daemon and the board are stopped (`keel board restart`), or when the daemon starts after a reboot. If both places hold real files, nothing is moved and `keel doctor` says what to do.
  - **While one Mac is still on an older release,** add no project and change no plugin list: that Mac would show no board for it.
  - **Going back:** `keel setup copies use keel <version>` takes the board back too, while its old copy is here (14 days).

## 2026-12-24

- **The 50% context nudge is switched off in Claude Code (keel 2.53.3):** an auto-mode session there is no longer told to hand off and restart when its context is half full. It still restarts between phases. Codex keeps the nudge.
- **keel-board shows its version under Codex in the Plugins table (keel 2.53.2),** not "Claude Code only": it works there through Keel's own hooks.
- **`keel setup external` says how it ended (keel 2.53.2):** also when there was nothing to change; before, `keel setup external install plannotator` could end without a word. The same goes for `keel setup external update`.
- **Plugins and programs that aren't Keel's are updated once a day (keel 2.53.1),** not every 6 hours. `keel setup external update` updates them all now, on this Mac; the ones with updates off stay as they are.
- **The Plugins table's last row stays visible (keel-board 0.53.1):** there is room below it for the scrollbar.
- **Plannotator's Inbox is part of its set-up, and one yes covers it all (keel 2.53.0):** `keel setup external install plannotator` also turns the Inbox on (a browser window opens once) and connects it to Codex. Before, a new Mac had Plannotator with its Inbox off.
  - **One yes per Mac** covers the installer, the Inbox and the updates. A Mac where you installed Plannotator yourself is asked too: until then the Plugins table says "needs your yes" and Keel doesn't update it. `keel setup external updates plannotator off` answers no to updates.
  - The table says what is missing: "its Inbox is off", "its Inbox is not connected". Codex still asks before each Inbox call until `keel setup codex --inbox`.
  - A yes given while another sync runs is kept. An install that keeps failing is tried again once a day instead of never, and no longer stops Plannotator from being switched on in a new project.
  - **Plugins from GitHub:** a project with two checkouts handles each by itself, so one that failed no longer leaves the plugin on in the other after you remove it. Codex gets updates of a plugin whose Codex files are in a folder of their own. One that builds on Keel is refused before anything is installed.
- **Plugins that aren't Keel's, in every app and on every Mac (keel 2.52.0, keel-board 0.53.0):** Settings → your project → **Plugins** has a second part, "Not Keel's".
  - **Plannotator is required.** Where it is missing, `keel setup external install plannotator` runs its own installer after your yes, once per Mac. Keel then keeps it on in Claude Code and Codex, in every Keel project, and looks for a new version every 6 hours. Where it is installed already, that starts by itself; setting it up in an app that lacks it waits for the same yes. `keel setup external updates plannotator off` stops the updates on that Mac.
  - **Add a plugin from GitHub** there, or with `keel project plugins add <owner/repo>`. Each Mac of the project installs it in Claude Code, and in Codex when it has a Codex form, switches it on in that project and updates it. **updates** and **Remove** are beside it; removing switches it off and uninstalls nothing.
  - One that fails never holds up Keel's own plugins or a session: the table says why, and Keel tries again. In Codex a plugin's hooks still need your approval (`/hooks`); the table says so.
  - The shared list takes no scripts. A program with its own installer is declared by a plugin that builds on Keel (`docs/keel-plugins.md`, "Programs with their own installer").
- **Settings shows every Mac's plugins in one table (keel-board 0.52.0, keel 2.51.0):** Settings → your project → **Plugins** has a row per plugin of the project's shared list and a column per Mac and app (Claude Code, Codex), the same on every Mac.
  - Each cell is the version, or what is wrong: not installed, install failed, switched off, hooks to approve in Codex. Click it for the reason and the command that puts it right. A version behind is shown as `2.50.0 → 2.51.0`; Macs update by themselves, so it doesn't count as something to fix.
  - Above the table, each Mac says how many things there are to fix and when it was last seen. **Try again** asks that Mac, another one too, to install the list now (also `keel-board device-run <device> sync-plugins`).
  - A Mac shows up once it runs these versions. `keel setup sync --status` prints the same for one Mac.
- **Cloud sessions in Codex too (keel 2.50.0):** `keel session start --cloud "<task>" --app codex [--dir <checkout>] [--env <id>]` starts a Codex cloud session (Codex 0.175 or newer, signed in with ChatGPT), and prints its id and the command that opens it.
  - It works from the folder's GitHub repository, so work that isn't pushed isn't there; Codex cloud needs access to that repository. Codex takes no name for it.
  - "Started" is said only once the cloud has the task. A refusal is shown, with what "code 7" (permission denied) means.
  - Without `--app`, the agent is the one any session in that folder gets: in a Codex ticket's folder that is now Codex; `--app claude` keeps Claude Code.
  - Not tried on a repository yet: waiting for Codex cloud's access to GitHub.
- **A session starts while the Mac is locked, and "started" is true (keel 2.49.1, keel-master 0.10.1):** Ghostty opens no window behind a locked screen, and Keel said "started" all the same. Now it says so only once the session's command runs. This holds for a new session, a restart, a master and what the board or another Mac starts.
  - **Window first:** Ghostty, or Terminal.app while the screen is locked. When none opens within 20 seconds, the session starts without one, with Remote Control on in Claude Code; the line printed says how to see it on that Mac (`screen -r <name>`, macOS's own tool). Such a session ends without leaving a shell.
  - **An app that refuses to start without a window** (Codex in a folder it doesn't trust yet) is reported as a failure, with what its screen showed. How each of these sessions ended is in `~/Library/Logs/keel-no-window.log`.
  - A window that opens after Keel gave up on it closes by itself: it starts no second session and ends no running one.
- **How to add an existing project on another Mac** is in the README, under Setup.
- **Codex's network proxy is out of Keel (keel 2.49.0, keel-board 0.51.1, keel-messaging 0.2.7, keel-linear 0.2.5, keel-slack 0.2.5):** `keel setup codex` and `keel doctor` no longer ask for hosts in your Codex permission profile, only for the folders Keel's commands write. Which hosts a sandboxed Codex command reaches is your own setting: with `enabled = true` under `[permissions.<name>.network]` and no proxy, it reaches every host. If you keep Codex's proxy on (`network_proxy = true`), its host list is yours to fill. A plugin that still declares `sandbox.hosts` is ignored.
- **Go on with a ticket's latest session from its card (keel-board 0.51.0):** in a card's details, the latest session has a **⧉ resume** button. It copies the command that reopens that session in its worktree and its app, Claude Code or Codex, with Keel's plugins on; paste it in a terminal. On another Mac's card it names the Mac to run it on. There is no button while a session is running, once the worktree is gone, or when the session's app wasn't recorded (before keel 2.46.0).
- **Every phase's command records its own start and end (keel 2.48.2):** the context, research and plan commands now do it too when you run one by itself: which session runs the phase, when it started, and, once you say so, that it is completed, with its handoff. Run on a phase that is already completed, context and research follow the steps of a revisit (they ask why, and mark what was built on it for a second look), and the plan starts a new iteration. Through `/keel:project-manager` nothing changes.
- **The implementation records its own start and end (keel 2.48.1):** `/keel:implement-plan` (`$keel:implement-plan` in Codex) run by itself now writes when Phase 4 started and which session runs it, and marks it completed once the release and the ks-docs step are done. Before, only `/keel:project-manager` did, so the phase and its times could stay wrong. Run on a ticket that waits for its release, it goes on from there instead of starting over; with a newer plan it starts a new iteration. After the code review's fixes, a failed P0 or a late change, the checks run again before the commit.
- **Sessions start with less than half the Keel text (keel 2.48.0, keel-board 0.50.0, keel-master 0.10.0, keel-messaging 0.2.6):** an ordinary ticket goes from about 18,000 characters to 6,500 in Claude Code and from 22,500 to 7,900 in Codex; a master from 28,000 to 8,500 in Claude Code. The rules are shorter, a master no longer gets the ticket rules, and what is needed at one moment comes at that moment: the restart's steps from its dry run, the route to the master from `keel-board master-address`, Codex's plan steps when a plan starts. A ticket in auto-mode has the auto-mode page from its start, and that page ends with the switch. A master in Claude Code gets its instructions once, not again with every wake-up.
- **A session moved to the background can be reached again (keel-board 0.49.1):** the list of sessions showed the terminal it came from, with no Remote Control address and an old "busy", so messages to it were refused. It now shows the background session itself.
- **Plans keep a changed view consistent (keel 2.47.1, keel-master 0.9.2):** when a plan changes how a view is filtered, scoped or sorted, its downloads, links, totals and bulk actions follow. The plan template says so, and the master's plan check refuses a plan that leaves one out.
- **A card's details show each phase's sessions (keel-board 0.49.0):** under each phase, every session that worked on it, with the logo of the app it ran in, when it started and ended there, and its id to copy. One still at work says "running". Sessions from before keel 2.46.0 show without a logo, since their app wasn't recorded.

## 2026-12-23

- **The skills are written for both apps (keel 2.47.0, keel-master 0.9.1, keel-messaging 0.2.5, keel-linear 0.2.4, keel-slack 0.2.4):** they say what to do ("ask the user", "start a subagent", "put it on your task list") instead of naming Claude Code's tools, so Codex has nothing to translate. The steps themselves are the same.
  - New: `keel session id` prints the session's id, in Claude Code and in Codex.
- **Each phase records its sessions (keel 2.46.0):** `state.yaml` now lists, under each phase, every session that worked on it: its id, whether it ran in Claude Code or Codex, and when it started and ended there. Keel writes it at the end of a turn, from the time log, so nothing depends on the agent. Sessions from before the update are listed too, without the app.
- **A new phase no longer breaks `state.yaml` (keel 2.46.0, keel-board 0.48.1):** Keel wrote `time_spent:` (and the board `auto:`) at the end of the file, so a phase added there landed inside it. `phases:` is now always last; existing files are put right at the end of the next turn. If a file does become unreadable, the agent is told at once.
- **No format or lint in the phases (keel 2.46.0):** agents run the type check and the tests once per phase, and format or lint only where the project's rules, the plan or you ask for it. Codex is no longer told to run them before each commit.
- **Test videos have a REPRODUCED banner (keel-browser 0.9.0):** a case that reproduces the bug on a branch without the fix now ends with a blue REPRODUCED ("Before the fix: …") instead of FAIL, which looked like a failed test. The transcript and the chapter title say REPRODUCED too. PASS and FAIL stay for checks of the change itself; older chapter files still work.
- **Codex follows a project's whole plugin list (keel 2.45.0):** a project's own plugin that has a Codex form (`.codex-plugin/plugin.json`) is now installed in Codex too, switched on in that project's worktrees only and kept up to date, with its own skills, hooks, connections and commands. Until now Codex got Keel's plugins only. KarmaSuite's plugin has no such form yet, so nothing changes there until its next release.
  - **You approve its hooks (`/hooks` in Codex), again after each of its releases:** Codex skips a hook that isn't approved without a word. So Keel doesn't start a Codex session while a hook of such a plugin isn't approved, and says what to type.
  - An update waits while a Codex session that uses the plugin is open: Codex deletes the old files, and that session's guards would stop working.
- **Two notices fewer in Claude Code (keel 2.44.2):** the orange "run /reload-plugins" chip in the status line and the "phase completed" notice are gone. Sessions still reload themselves after an update; when one can't, a single short notice says so.
- **Codex's sessions are backed up and restored (keel-board 0.48.0, keel 2.44.1):** the daily backup, the card's **backup**, the backup before Remove, **restore** and `keel start`'s restore question now cover a ticket's Codex sessions too, subagents included. A restored one goes on with `codex resume <id>`.
  - The first backup after the update uploads each ticket's Codex sessions so far.
  - They need no setting of their own: a project with the cloud backup on has them. Update both Macs before you restore on the other one: an older keel-board doesn't see them.
- **The board shows Codex's sessions (keel 2.44.0, keel-board 0.47.0):** a ticket's card now says whether a Codex session runs in it and is busy or idle, how many there were before and when it was last active, as for Claude Code. It also says when one waits on you (a permission, a question, a plan to review), and an Inbox question from Codex puts the NEEDS YOU sash on the card.
  - Open Codex sessions show at once, "waits on you" too: Codex runs Keel's newest hook without a restart. Nothing to approve again in `/hooks`.
- **Every Keel command works in Codex (keel 2.43.0):** `demo-video` is a skill now, `/keel:demo-video` in Claude Code and `$keel:demo-video` in Codex. Its sign-in variables are `DEMO_EMAIL` and `DEMO_PASSWORD` (were `KS_DEMO_EMAIL`, `KS_DEMO_PASSWORD`), and it reads the ticket from the checkout's `state.yaml`.
  - `/keel:architect` is gone (stashed, not loaded).
- **Keel's agents are skills only (keel 2.43.0, keel-grain 0.3.0):** the codebase locator, analyzer and pattern finder, the web researcher, the code simplifier and the Grain recording watcher are skills a plain subagent is told to use, the same way in Claude Code and Codex. Codex can now watch a Grain recording too.
  - The agent types `keel:codebase-locator`, `keel:codebase-analyzer`, `keel:codebase-pattern-finder`, `keel:web-search-researcher`, `keel:code-simplifier` and `keel-grain:grain-recording-watcher` are gone from Claude Code; the skills have the same names.
  - In Claude Code these subagents run on the session's model (they were set to Opus), and the four research skills block the file-editing tools (`disallowed-tools`) once the subagent has loaded the skill, in place of the agent's own tool list.
- **Codex tells you when it waits on you (keel 2.42.0, keel-board 0.46.0):** the macOS notices Claude Code's sessions have now come for Codex's too: a permission to give, a question, a plan to review, and, while Reminders is on for the project, the reminders after a turn ended. The card itself doesn't show a Codex session waiting yet.
  - **Codex asks with its question dialog outside plan mode too:** Keel's launcher switches on Codex's `default_mode_request_user_input`, a setting OpenAI still calls unfinished, and turns off Codex's warning about unfinished settings in those sessions. If a later Codex drops the setting, it asks in the chat again, without a notice.
  - Nothing to approve again in `/hooks`. Open Codex sessions get the dialog after a restart.
- **A Codex session starts keel-board too (keel 2.42.0, keel-board 0.46.0):** in a project with keel-board on, a Codex session's start brings keel-board up when it isn't running, and shows its line when this Mac is behind, as a Claude Code session's does. A running keel-board is left as it is.
- **keel-messaging switches itself on where it is needed (keel 2.42.0, keel-board 0.46.0, keel-messaging 0.2.4):** once a project is on a second Mac, or on a Mac that has Codex, keel-board puts it on the project's plugin list and says so in a notice; every Mac then applies it. Taken off with `keel project plugins remove keel-messaging`, it stays off until someone adds it again. A project without a plugin list is left alone.
- **Agents ask before `gcloud` and `vercel` (keel 2.41.0; keel-board 0.45.2 only corrects its README):** both can change production, so Claude Code and Codex ask first, `npx vercel` included. Codex gets it with the update, also where your own rules file allows them. For Claude Code, run `keel setup claude-settings --yes` once per Mac (the doctor's `ask:production` line says so until then). Vercel's MCP server, which tickets use to wait for a preview, isn't affected.
- **`keel doctor` and `keel update` (keel 2.40.0, keel-board 0.45.1, keel-grain 0.2.4):** they replace `keel setup doctor` and `keel setup update`, which now only name the new command. A bare `keel setup` prints its help (it ran the doctor).
  - **Once per Mac:** run `keel setup claude-settings --yes`, so Claude can run the two new names outside its sandbox (the doctor says so until then). Codex's rules are brought level by the update.
  - **The doctor prints each line as it is checked**, and in a terminal says what a slow check is at. It no longer reads the whole store to count rows an old Mac may have written after the move to several projects (up to 20 s, and when it took longer the line was left out). `keel-board migrate-projects` still reports them.

## 2026-12-22

- **Keel finds its own plugins without Claude Code (keel 2.39.0, keel-board 0.45.0, keel-messaging 0.2.3):** a `keel*` plugin is looked for in Keel's own copies only (`~/.keel/plugins/<plugin>/code/current`; a clone through the dev marker), never in Claude Code's records. A project's own plugins (`ks-karmasuite`) are still found through Claude Code where it is installed.
  - **What is on in a project is its plugin list, nothing else:** the shared list as this Mac applied it (`keel project plugins list`). A project without a list has only `keel`: run `keel project plugins seed`, then `keel setup sync`. `keel project add` now gives a new project its list, from what Claude Code has on there. While a list is there but not applied, `keel start` and a new worktree stop and say to run `keel setup sync`.
  - **Going back to an older version:** `keel setup copies use <plugin> <version>` points a plugin at a copy still here (kept 14 days), held until a release newer than the one you left. Removing `current` no longer falls back to Claude Code's install.
    - **Not for this release itself:** keel 2.38.0 and older don't know the hold, so going back to one lasts until its next update, within the hour. A problem in 2.39.0 is fixed by a 2.39.1. Between 2.39.0 and later versions the hold works.
    - **keel-board:** run `KEEL_BOARD_ALLOW_OLDER=1 keel-board restart` after it (the command says so). While held, newer copies on this Mac hand over to it, and it doesn't update itself because another Mac is ahead.
  - **A Mac that skipped releases** keeps its old commands until the first copies are made; they still find Claude Code's install. The next session, or keel-board's daemon, makes the copies by itself.
- **A cloud session without a window (keel 2.38.0):** `keel session start --cloud "<task>" [--name <name>] [--dir <checkout>]` starts a Claude Code cloud session and prints its link; nothing is left open.
- **A Codex master has the project's own master skills (keel 2.37.0, keel-board 0.44.2):** the skills of the plugins in the profile's `master.plugins` are told to it at the start (name, description, file), since Codex can't load a plugin folder for one session; their hooks and MCP servers still run in Claude Code only. On a Mac without Claude Code, Keel copies such a plugin when it depends on keel and a listed plugin declares it.
- **A Codex master's restart doesn't wait for an approval (keel 2.36.1, keel-board 0.44.1):** it asked to run `keel master restart` outside the sandbox and waited for an answer. Its instructions now say not to, and Keel's hook turns such a request down with the reason. Settings → Master names the project's own master plugins that won't load in Codex, and says nothing where there are none.
- **A project's master can run in Codex (keel 2.36.0, keel-board 0.44.0, keel-master 0.9.0):** Settings → Master has an App beside the device; a change counts from the master's next start. Claude Code stays the default wherever it is installed.
  - **What a Codex master doesn't have:** Remote Control, so you can't reach it from your phone, and other sessions reach it only where keel-messaging is on in the project (`keel auto-ready` refuses auto-mode there without it, for Claude Code tickets too). A project's own master-only plugins don't load; its master rules do.
  - **How it works:** `keel-master` is installed in Codex off for the user and switched on for that session only. keel-board's daemon gives an idle master its Briefing and other requests with `codex queue`, and runs the restart or stop the master asks for.
  - **Codex approvals:** the Briefing's own commands (`keel-board briefing context|find|add|evidence|run`) run without a question, so a scheduled one isn't left waiting; in Codex only a master's session may write with them.
  - **A restart checks first:** `keel master restart` asks whether a new master can start before it ends the running one, in both apps.
  - **Rules file:** `~/.codex/rules/keel.rules` is rewritten by the update; Keel's hooks need no new approval.
  - **Both Macs need keel 2.35.0 or later first.** An older board doesn't show the App and leaves the setting as it is.
  - **Also:** the Briefing skill is split into short files each reader opens itself, in Claude Code too.
- **One record of the master for any app (keel 2.35.0, keel-board 0.43.0, keel-master 0.8.1):** the master's `session.json` says which app it runs in (`app`), and the launcher, the restart, keel-board's daemon and the board ask one file, `lib/master-live.mjs`, whether it still runs and whether it is busy. This prepares a master in Codex; a master still starts in Claude Code only, and nothing changes in what it does. Nothing to do.
- **The master runs from Keel's own copy (keel 2.34.0):** `keel master start` loads keel-master from `~/.keel/plugins/keel-master/code/current` instead of Claude Code's copy of the marketplace, and a running master reloads itself when a new release is there. The copy is made wherever keel-board has one, at the next update; until then the master loads as before. A project's own master-only plugins still load from their marketplace. Nothing to do.
- **Claude Code can install Keel's plugins once for the whole user (keel 2.33.0, keel-messaging 0.2.2, keel-browser 0.8.2):** `keel setup claude-installs`, once per Mac and only after your yes (`keel setup apply` offers it; a Mac with no Keel install in Claude Code does it by itself). keel and every plugin a project lists is installed `--scope user` and switched off in `~/.claude/settings.json`; each project switches its own on, so a new project needs no install. It only adds: the per-project records stay, a copy of the two files changed is kept in `~/.keel/plugins/keel/data/claude-installs-backup/`, and a plugin you switched on for the user stays on. A Mac that has not moved behaves as before.
  - **Also:** `keel master start` switches a plugin on only in the project's local file; `keel-claude` reads the main checkout's switches in a worktree; try mode refuses a user install only where it isn't switched off; the doctor warns about a listed project with no plugin list and names a user install no list names.

## 2026-12-01

- **The general plugins are Keel now (keel 2.0.0, keel-board 0.12.0, keel-master 0.2.0, keel-browser 0.2.0, ks-suite 1.2.0, ks-karmasuite 0.1.2):** marketplace `keel` (repo `Jassu225/keel`). `ks` → `keel` (`/keel:project-manager`, agents `keel:…`), `ks-flow` → `keel-board`, `ks-master` → `keel-master`, `ks-browser` → `keel-browser`; the commands `keel-setup`, `keel-config`, `keel-project`, `keel-start`, `keel-start-ticket`, `keel-time`, `keel-root`, `keel-board`, `keel-board-try`, `claude-keel`, `claude-keel-restart`, `claude-keel-start`, `claude-keel-master`, `claude-keel-test`; settings `KEEL_*` / `KEEL_BOARD_*` in `~/.config/keel/` and Keychain `keel.<namespace>`; time logs in `~/.claude/keel-time/`; the board's data in `~/.claude/plugins/data/keel-board/`; launchd job `com.keel.board`.
  - **Unchanged on purpose:** the GCP project `ks-flow`, the Firestore and PocketBase data, the backup bucket and its objects, device ids, `ks-docs`, and KarmaSuite's own `ks-karmasuite` and `ks-suite` (marketplace `karmasuite`). `keel-root` and the profile lookup find a plugin in any known marketplace (`keel` first), so `ks-karmasuite` is still found.
  - **No old names are read:** both Macs move with the one-time `keel-setup migrate-from-ks` before either starts on Keel.
  - **`ks-agent-limit` is gone** (it was disabled and unmaintained).

## 2026-11-30

- **One command moves a PocketBase Mac onto the shared Firestore (ks-flow 0.10.0, ks 1.5.1):** several Macs still share one Firestore database, as before; one Mac may use PocketBase. `ks-flow store-switch --go --project <gcp id> --credentials <key.json>`, typed in a terminal on a Mac that is on PocketBase, brings that Mac onto the shared database. It replaces `ks-flow migrate-store` followed by `ks-setup store firestore …` and a restart.
  - **What it does, in order:** checks that it can (this Mac is on PocketBase and it answers, the key file reads, Firestore answers, the database's data format is not newer than this ks-flow's); counts what it would add and asks once (`y/N`; there is no `--yes`), then counts again when you answer, so what changed while the question waited is included; copies this Mac's notes, reminders, Briefing items, runs and daily logs, master events, backup index and run history, and Slack names; switches this Mac to Firestore; restarts ks-flow, which then writes this Mac's cards and sessions.
  - **It only adds.** A row the database does not have is added. A row the database already has is left as it is and is not compared, so this Mac joins the board as it is. Nothing is deleted, in either store.
  - **A new, empty database** gets its settings from this Mac, and this Mac becomes the master device. A database other Macs already use is left as it is: this Mac joins that board. A database from before devices still needs the one-time backfill first, and the command says so.
  - **If it stops half way,** the Mac is still on PocketBase as it was; run it again. It needs no undo.
  - **Going back:** `ks-setup store pocketbase`, then `ks-flow restart`. This Mac's PocketBase store is still on disk as it was at the move; what you wrote after the move stays in Firestore. There is no command that copies data from Firestore back to PocketBase.
  - **Know this:** ks-flow keeps running during the copy, so a note you change in those seconds stays in PocketBase. The command says so before it asks.
  - **`ks-setup doctor` (ks 1.5.1):** on a PocketBase Mac, `ks-flow:store` now says that a PocketBase board is this Mac only, and names the command.
  - **Fixed in ks-flow:**
    - When ks-flow failed to save this Mac's facts (its worktrees, its Inbox address), it did not try again until they changed. It now tries again.
    - A PocketBase call that never answers is given up after 30 seconds.
    - Deleting a reminder on PocketBase treated every failure as "already gone"; only "not found" counts now, and a failed delete of a pause record is logged.
    - The board and the daemon could aim at different PocketBase ports (the board read a raw `POCKETBASE_PORT` that the daemon does not read).
    - Setting up PocketBase could glue its first key onto the last line of the data folder's `.env` when that line had no line ending.
    - Problems of jobs that no longer exist are closed when ks-flow starts, so the Errors page does not keep them for ever.
    - On a new store, this Mac's own cards show as live before its device record is written.
    - `ks-flow briefing evidence` no longer writes over a change you made on the board in the same instant.
  - **Not tried on a real Mac yet:** the move command and these fixes. They are tested with throwaway stores only.
  - **Not released:** an earlier design on this branch, where Macs were linked over Tailscale and each Mac kept its own store, was dropped before release. It is kept in the branch's first commit for reference.

## 2026-11-29

- **Neon: two connections, and production can be read but not changed (ks-karmasuite 0.1.0):** switching `ks-karmasuite` on now brings both Neon connections; none is added by hand.
  - **`neon`** can write. The check always refuses the production branch on it, reads too.
  - **`neon-ro`** is read-only on Neon's side (`?readonly=true` on its address: Neon removes every write tool and runs SQL read-only). Production is read from here. It may read any other branch too, so a dev branch can be compared with production through it.
  - **How the check knows which is which:** by the connection's address in the plugin's own file, never by its name and never from a settings file. A Neon connection it does not know, such as one added by hand, counts as one that can write.
  - **Every call names its branch**, on both connections: the ten tools that would use the default branch, and restoring a snapshot.
  - **The whole check is on wherever the plugin is on**, in any folder and on every Neon connection, not only inside the KarmaSuite checkout: the connections come with the plugin, so the check does too.
  - **Production's compute and project are protected too**, by their ids in `profile.json` (`protected_computes`, `protected_projects`): the compute cannot be restarted or deleted, and the project cannot be changed or deleted as a whole.
  - **A new branch can be made from production** (`create_branch`), with production named as the parent or with none named: it copies production and does not change it. Everything else that names production stays refused on `neon`.
  - **Which connection to use is a rule the plugin brings itself:** its own session-start hook adds `rules/neon.md` to every session it is switched on in.
  - **Tool names change:** `mcp__plugin_ks-karmasuite_neon__run_sql` instead of `mcp__neon__run_sql`. Permission rules written for the old names have to be written again.
  - **By hand, once:** sign in to each connection (`/mcp`), remove the hand-added `neon` and `neon-ro` (`claude mcp remove …`), and prove the read-only one with `SHOW transaction_read_only` on production (must answer `on`).
- **`ks-karmasuite` no longer checks which project it is in (ks-karmasuite 0.1.0):** its format and lint hooks, its type check and its deploy scripts ran only inside a KarmaSuite checkout, and did nothing or refused anywhere else. That test is gone: the plugin behaves the same wherever it is switched on.
  - **Switch it on in KarmaSuite only.** That is now the only thing that keeps it to KarmaSuite.
  - **`ks-suite` still brings it along**, so install the suite only in the KarmaSuite checkout until that dependency is dropped.

## 2026-11-28

- **A list of projects (`ks-project`, ks 1.5.0):** the first piece of making KS work for any project and for several at once (`docs/multi-project-design.md`).
  - **What it is:** `ks-project add`, run in a repository, makes it a project on this Mac. `remove`, `list`, `show`, `id`, `root` and `is` read or change the list, kept in `~/.config/ks/projects.json`.
  - **Only by hand:** nothing becomes a project by itself. `add` and `remove` ask first, and refuse without `--yes` when there is no terminal to ask on.
  - **The id** is generated once (`karmasuite-k3f9x2`) and never built from a path or a remote. Remotes only recognise a project: a second clone with a shared remote joins it, and another Mac joins with `--id`.
  - **ks-flow does not follow the list yet:** the board, the backup and the master launchers still use `KS_PROJECT_ROOT_PATH`.

- **The `ks` plugin follows the project list (ks 1.5.0):** its hooks and scripts ask "is this folder in a project on the list" instead of reading the one configured project. Nothing changes in KarmaSuite.
  - **KarmaSuite comes over by itself, once per Mac:** the checkout named by `KS_PROJECT_ROOT_PATH` is put on the list at the first session start after the update (also by `ks-setup apply` and `update`, and by the first hook that runs). The list is marked, so it happens once: removing the project later is not undone, and a project you added first does not keep it out.
  - **In any project on the list:** the time log, the session title, and `remove_worktree` (run from that project's main checkout).
  - **Only where the project's profile says so** (next entry): the format and lint hooks, `quality-typecheck.sh`, the KS worktree for a ticket-like name, `deploy.sh` and `pre-deploy.sh` (they now act on the project of the current folder and refuse elsewhere), and the project's own rules.
  - **Cloud backup stays with the project ks-flow tracks:** `remove_worktree` backs a worktree up, and `ks-start-ticket` offers a restore, only for the `KS_PROJECT_ROOT_PATH` checkout with its backup switched on. Elsewhere ks-flow would have filed another project's sessions in that project's bucket.
  - **Nowhere else:** in a folder that is not a project the hooks do nothing. Before, the format and lint hooks ran in every repository when no project was configured, and the KS rules were added to every session the plugin loaded in. Sessions in this plugin repo therefore no longer get the KS rules, until it is added with `ks-project add`.
  - **`ks-setup doctor`** has a `projects` check: the configured checkout is on the list, and the list file is readable. `ks-project` gets a `~/.local/bin` shim.
  - **Fixed on the way:** the WorktreeCreate hook failed for a ticket-like name under macOS's own bash (3.2 misread a `case` inside `$( )`), so `claude -w KAR-123` never reached the ticket's worktree. A repository whose git dir is kept elsewhere (`--separate-git-dir`) is now recognised by its own folder.

- **Project profiles; KarmaSuite's content moves to `ks-karmasuite` (ks 1.5.0, ks-karmasuite 0.1.0, ks-suite 1.1.0):** what is one project's own no longer sits in the `ks` plugin. Nothing changes in KarmaSuite once `ks-karmasuite` is enabled there.
  - **A profile** is one `profile.json` in a profile plugin: the project it is for (its remote), its worktree folder, copies and setup commands, its rules files, its sources and its knowledge base. `plugins/ks/scripts/README.md`, "Profiles", lists every field.
  - **The scripts read it:** `create-worktree` and the session-start rules use what the project's profile says. A project without a profile gets a plain worktree (in `../<folder>-worktree`).
  - **Everything KarmaSuite's own is in `ks-karmasuite`, and `ks` has none of it:** the format and lint hooks and `quality-typecheck.sh` (the plugin's own hooks and scripts; `ks` has no format, lint or type-check hook any more), the deploy scripts and command (`/ks-karmasuite:deploy`), the Neon branch guard (the plugin's own hook), the Slack message templates (plain files; KarmaSuite's rules say where; the `slack template` subcommand is gone). A session says so in one line when a project's own plugin is not switched on.
  - **The status line and the project pane follow the project:** nothing of the workflow shows outside a project on the list, and inside one only the parts its sources call for: the Linear status and links with `linear`, Slack threads with `slack`, Vercel previews with `vercel`.
  - **`ks-karmasuite`** (new plugin) holds KarmaSuite's profile, its rules, the `add-page-ai-chat` and `create-report-agent` skills (now `ks-karmasuite:add-page-ai-chat` and `ks-karmasuite:create-report-agent`) and the Neon branch guard. `ks-suite` depends on it: `claude plugin update ks-suite@karmasuite`, then `/reload-plugins`. The doctor's `profile:plugin` line says when it is not enabled; only the two skills need that.
  - **The Neon guard works now; it never had:** KarmaSuite registers the server as `neon`, and the hook's matcher said `mcp__Neon__.*`, which matched nothing. The script also read only an argument called `branchId`, while Neon's tools call it `branch_id`. The matcher now accepts either spelling, and the guard denies a call when a protected branch id appears anywhere in its arguments (any argument name, a list, or inside `call_api`'s path). It also refuses the ten tools that use the project's default branch when none is named (`run_sql`, `run_sql_transaction`, `explain_sql_statement` and seven more) unless the call names a branch. Both lists are data in `ks-karmasuite/profile.json` (`neon`). It is the `ks-karmasuite` plugin's own hook, so it runs where that plugin is switched on.
  - **Rules split:** `rules/ks-rules.md` keeps how the workflow and its commands are used and goes to every project on the list. KarmaSuite's coding rules are `ks-karmasuite/rules/karmasuite.md` and go only to KarmaSuite. Lines that only said where code lives or gave general advice (the API endpoint, background job, and most of the UI, engine and GL lists) were dropped, since Claude reads those from the code.
  - **By hand:** `ks-project profile` shows a project's profile; `ks-project profile --set <folder>` gives a project one that is kept elsewhere or that has no remote.
  - **Never from the project itself:** a profile's commands are run by hooks, so a `profile.json` inside the project's own checkout is never read.

- **`ks-start`: a unit of work from plain words or a backlog entry (ks 1.5.0):** work no longer has to be a Linear ticket.
  - **The command:** `ks-start "<what to do>"`, `ks-start --backlog "<entry>"` (an entry of `docs/backlog.md`), or `ks-start KAR-123` in a project whose profile describes that source. It names the unit, writes its `state.yaml`, makes its worktree and starts the session. It asks nothing on the terminal; `--no-launch` prints `KS_WORKTREE=` and `KS_PROMPT=` instead. `/ks:start` does the same from a session.
  - **A unit's state** has a `unit:` block (`identifier`, `name`, `description`, `source`) under `workflow/<user>/units/<id>/`. The status line, the project pane, the session title, the time log and `remove_worktree` read it like a ticket's. A ticket's `state.yaml` is unchanged, and `ks-start-ticket` works as before.
  - **In the session:** `/ks:project-manager` runs phases 1, 2, 9 and 10 for a unit, with new "Unit Workflow" rules: the context comes from the request and the project's sources, there is no Linear or Slack step unless a source of the profile offers it, no "Closes" line unless a source says how a PR closes its item, and the knowledge-base steps run only when the profile names one.
  - **Sources in the profile:** KarmaSuite's profile describes Linear, Slack and Grain (`sources`: how the agent uses each, and what each offers) and its knowledge base. A project without a profile has two sources: its backlog file and what you say.
  - **The KS rules lost their Linear and Slack sections:** they moved to KarmaSuite's own rules, so a project with no tracker or chat is not told to use them. The "Linear key is missing" line at session start is now said only where Linear is a source.
  - **`slack`, `linear` and `grain` run only where the project uses them:** the tokens are per Mac, so in another project nothing but a written rule kept a session from posting to KarmaSuite's Slack or changing its Linear. Now, in a project on the list, each command (and `ks-start-ticket`) refuses unless the project's profile names it as a source, and says which sources the project has. Outside the list they work as before. `--outside-profile` lets one command through on purpose. It guards against accidents, not intent.
  - **Slack templates moved to `ks-karmasuite`:** `pr-review-request` and `release-announcement` carry KarmaSuite's channels, so they are plain files in `ks-karmasuite/slack-templates/` now. The KS rules again say, for every project: show what will be sent and where, and get a yes, before anything leaves this Mac.
  - **Coming back to a unit:** starting it again finds its worktree and carries on from the state there. When the worktree was removed and the branch kept (`remove_worktree` without `-D`), `create-worktree` now makes the worktree on that branch again, with its commits, instead of refusing because the branch exists. That holds for tickets too. It still refuses a branch another worktree has checked out.
  - **Kept out of the way:** `workflow/` and `.claude/settings.local.json` are ignored locally (`.git/info/exclude`) in a repository that does not ignore them.

## 2026-11-26

- **`grain` works again (ks 1.4.3):** every `grain` command failed with "fetch failed". Node tries each of a host's addresses for only 250 ms; IPv6 to api.grain.com is unreachable here, and its IPv4 handshake takes about 280 ms, so every attempt was cut off. The KS CLIs (`grain`, `linear`, `slack`, `ks-start-ticket`, `ks-start-project`) now wait up to 1 s per address. Found by B:karmasuite on Mac B.

## 2026-11-20

- **Shared memory syncs on any file change (ks-flow 0.9.2):** the daemon's watcher on the memory clone now reacts to every file in it, not only each project's `MEMORY.md`, so a memory edited without touching the index is pushed 2 min later instead of waiting for the next index change. git's own `.git/` and Finder's `.DS_Store` are ignored. The sync's own pull and commit start a window too, which finds a clean tree and stops at `git status`, with no network.

- **Workflow pulls ks-docs before using it (ks 1.4.2):** Phase 1 (`/ks:user-context-generator`) and Phase 10's "Update ks-docs" step now start with `git -C ~/git/ks-docs pull --ff-only origin main`, so they see concepts pushed from other Macs. If the pull fails, Phase 1 carries on with the local copy; the docs step stops and asks, so the writer never works on a stale clone. The docs step also commits and pushes its ks-docs changes itself now, with the user's go-ahead and before Phase 10 closes (only the `content/` files it wrote, by path), and records the commit as `docs.commit` in `state.yaml`.

## 2026-11-18

- **`ks-flow restart` (ks-flow 0.9.1, ks 1.4.1):** stops, then starts the daemon and the board, so they re-read their config. Use it after a `ks-config` change, such as new GCS backup settings. `ks-flow start` alone keeps a running daemon unless its plist or build changed, and the daemon reads config only when it starts. The setup and config skills and `ks-setup`'s hints now say `ks-flow restart` instead of `ks-flow stop && ks-flow start`.

- **Shared memory across Macs (ks 1.4.0, ks-flow 0.9.0; optional):**
  - **The problem:** Claude Code's auto memory is kept per Mac, and Claude Code offers no remote or synced memory. With two Macs, memories had to be copied by hand.
  - **Where it lives now:** a private GitHub repo, cloned at `~/git/claude-memory`, one folder per project. Each project points Claude at its folder with `autoMemoryDirectory` (`~/…`, so the same on every Mac whatever the user name).
  - **Setting it up:** `ks-setup memory init <repo URL>` and `ks-setup memory link [<project>…]`; `/ks:setup` suggests it once 2+ Macs share the board, and the doctor checks it. Linking moves this Mac's memories in without overwriting the repo's and merges the index. It then turns the old folder into a link to the repo's, so a session started before the switch, whose instructions still name the old path, also writes into the repo. Only `.md` files move, and the repo ignores Finder's `.DS_Store`.
  - **Sync:** ks-flow watches each project's `MEMORY.md`. Each change restarts a 2-min quiet window; then one sync (commit, pull, push) runs on the daemon's 15 s clock, and the other Macs pull when they see its new commit. There is no periodic fetch.
  - **Home paths:** written as `~/…` everywhere: when memories move in, before each commit, and by a new line in the KS rules.

- **Config paths may start with `~/`, `$HOME/` or `${HOME}/` (ks 1.4.0, ks-flow 0.9.0):** a path setting such as `KS_PROJECT_ROOT_PATH` or `KS_MEMORY_DIR`, or a path in ks-flow's data `.env` (the Firestore key), can now be stored relative to the home folder, so the same value works on every Mac whatever the user name (`ks-config set ks.KS_PROJECT_ROOT_PATH '~/karmasuite/karmasuite'`, quoted so the shell leaves it as typed).
  - **Who reads it:** every reader expands it: the shell (`ksc_get`, the plugin resolver, ks-flow's bootstrap), the CLIs, the ks mod, and ks-flow's daemon and board.
  - **Stored as typed:** values already written as absolute paths keep working. `ks-setup memory init` stores `KS_MEMORY_DIR` as `~/…`, and `ks-setup`'s path arguments accept all three forms.

- **Old tickets flooded the board (ks-flow 0.8.6, fixes 0.8.5):** 0.8.5 matched a `state.yaml` with no `worktree_dir` to the worktree that held it. But every worktree carries a copy of the whole `workflow/` folder, so each worktree claimed every old ticket without a recorded path (26 in one worktree) and they showed as live cards. Now a worktree claims a ticket only when its folder is the ticket's own (`kar-13509` or `kar-13509-…`, as `create-worktree` names it). The wrongly claimed cards drop back off the board on the next write.

- **A ticket whose worktree setup failed still gets its card (ks 1.3.11, ks-flow 0.8.5):**
  - **What happened:** on B, `ks-start-ticket` created KAR-13509's worktree, but `create-worktree` then failed at `pnpm install` (pnpm missing). It printed `WORKTREE_PATH=` only on its last line, so `ks-start-ticket` saw a failure, said "Failed to create worktree" and never recorded `worktree_dir`. With no worktree on record, ks-flow couldn't tie the card or its session to the folder, so the board hid the card. Any Mac whose dependency step fails would do the same; nothing earlier today changed this.
  - **`create-worktree`:** prints the path as soon as the worktree exists.
  - **`ks-start-ticket`:** when a later setup step fails, it still records `worktree_dir` (both copies), warns with the command to finish by hand, prints `KS_WARNING=` for `/ks:start-ticket`, and opens the session.
  - **ks-flow:** a `state.yaml` that sits inside a worktree but says `worktree_dir: null` now counts as that worktree's, so a ticket already left this way shows up with no edit.

- **`ks-flow inbox-check`: put the Plannotator Inbox right after a reboot (ks-flow 0.8.4, a stopgap):**
  - **The problem:** Tailscale keeps its `serve` mappings across a reboot, and the restarted Inbox refuses to publish over its own leftover mapping, or to reuse its link door's ("Another tailscale serve mapping already uses port …").
  - **What it checks:** Plannotator, Tailscale, the Inbox running, leftover mappings, the tailnet address and the linked Macs.
  - **What it fixes:** it removes the leftovers (only on the Inbox's or a link-door port, pointing at a loopback port nothing listens on), then starts or restarts the Inbox published, up to two rounds. `--dry-run` only reports.
  - **Until Plannotator fixes it:** remove the command once Plannotator reclaims its own mappings (in the backlog).

- **`ks-flow start` starts the board too (ks-flow 0.8.3):** it brought up only the daemon, so after `ks-flow stop && ks-flow start` the board stayed down until `ks-flow open`. `start` now also starts the board, building it first when its sources changed, without opening a browser tab. A board already running is kept. `ks-flow open` still opens it in the browser.

- **A restart no longer clears the NEEDS YOU sash (ks-flow 0.8.2):** on every daemon start (so every update), the cards were rebuilt and written before the daemon's first read of the Plannotator Inbox, which came on the first 15 s tick. Every card was written with no Inbox threads, and the sash and the Inbox wait went off on every board until the next write. The daemon now reads the Inbox once at start, before the first card write, as it already did for the last Linear status.
  - **The device chip gets its own row:** at the bottom of each card, as wide as the card, truncated only beyond that. In the footer beside the sessions it was cut off at about 10 characters.

- **The "run /reload-plugins" pill no longer sticks after the automatic reload (ks 1.3.10):** after a release, the ks module runs `/reload-plugins ks` by itself at an idle moment, then re-reads which versions are loaded. It did that re-read in its `command.run` hook, which catches a `/reload-plugins` you type. But a command a module runs itself skips that module's own hooks (`$.command.run` "runs through every hook but the calling one"). So after its own reload it still had the old versions on record, decided the reload hadn't taken, and showed "ks-flow 0.8.0 — run /reload-plugins" in every session until you typed it. It now re-reads the versions from its own run's answer too.

- **Open board tabs reload after an update (ks-flow 0.8.1):** an update rebuilds and restarts the board, but a tab left open kept the old page and showed stale information. Every tab now notices the new build (`/api/version` returns the build id; checked every 30 s and when the tab comes back into view) and reloads itself, waiting while you type in a field.

- **Another Mac's Inbox questions open on this Mac (ks-flow 0.8.0):** once the two Macs' Plannotator Inboxes are linked (Tailscale, `plannotator inbox link`, see ks 1.3.9), the NEEDS YOU sash and the Inbox rows on another Mac's card open **this** Mac's Inbox at that thread. It shows the other Mac's threads, and an answer reaches the agent there. The row reads "Inbox ↗ · B". Each daemon publishes its Inbox's id and the ids linked with it (`devices/{id}.inboxId`, `inboxLinks`, ids only from Plannotator's `machines.json`). Unlinked, the rows stay plain and say to link the Inboxes.
  - **An Inbox chip on the card:** "Inbox ↗" sits beside Slack and PR whenever the card has Inbox threads. It opens the first thread that waits on you, else the newest. "⏳ waiting: Inbox" now opens that thread too.

- **Setup suggests Plannotator (ks 1.3.9):** a new `ks-setup doctor` check, `plannotator`, looks for the `plannotator` binary and its Claude Code plugin (`plannotator@plannotator`, user scope). When either is missing, `/ks:setup` suggests it once, as an optional extra: plan and code review in the browser, and the Inbox, which ks-flow shows on the cards. The user installs it, since its installer downloads from plannotator.ai: `curl -fsSL https://plannotator.ai/install.sh | bash`, then `/plugin marketplace add backnotprop/plannotator` and `/plugin install plannotator@plannotator` in Claude, then a restart.
  - **Several Macs, one Inbox:** with 2+ Macs on the ks-flow board, three more checks guide the one-time steps that give every Mac one Inbox showing both Macs' threads (Plannotator's own linking). The user does all three.
    - `tailscale`: installed, running and logged in with one account on every Mac.
    - `plannotator:tailnet`: the Inbox is published on the tailnet at every start: the Inbox's "Over the tailnet" setting, HTTPS, only for the account that owns the Mac.
    - `plannotator:linked`: the Inboxes are linked once with a code (`plannotator inbox link --offer --tailscale`, then `plannotator inbox link <code>`). The link lasts until `plannotator inbox unlink`.

- **Ticket worktrees get KS updates too (ks 1.3.8):** a worktree's sessions were stuck on the KS version from the day the worktree was started.
  - **Why:** Claude writes its own install record for a worktree (in `installed_plugins.json`) when the first session starts there, at the version current then, without `auto`. Sessions there load that record.
  - **Nothing moved it:** Claude's auto-update skips a record without `auto`. `claude plugin update --scope local`, run in the worktree, takes the first local record, which is the main checkout's, whatever the folder.
  - **The visible symptom:** `ks-setup update` then saw "still 1.3.4 after the update" and marked every update failed, so ks-flow never rebuilt. B stayed on 0.5.2 from KAR-13509 on.
  - **The fix:** after updating the checkout's record, `ks-setup update` brings each worktree's record level with it (the same version, install folder and commit, `auto` on), and the release check counts them. Old versions stay in the plugin cache, so a running session keeps working until it reloads, which the ks mod does at an idle moment.
  - **Reported to Claude Code** as a bug.

- **The message board: commands for another Mac (ks-flow 0.7.0, ks 1.3.7, ks-master 0.1.1):** `ks-flow device-run <device> <command> [<arg>] [--from <who>] [--wait]` asks a device's ks-flow daemon to run one command on that Mac.
  - **Commands:** `start-ticket KAR-123` (worktree plus a new session in a new window), `new-session <checkout or worktree>`, `restart-session KAR-123`, `backup [unit]`, `ping`.
  - **How it runs:** each daemon follows its own commands with one listener, takes each once, runs it and writes the outcome back (ok or failed, a one-line message, the end of the output). A bad argument refuses it; one still queued after 15 min expires.
  - **The board's new Commands page** lists them live: who asked from which device, which device ran it, what, the status, the outcome and the output. `ks-flow commands` lists them in the terminal. They are kept 30 days.
  - **No free text:** commands carry none. Anyone holding the Firestore key could otherwise give a Claude session on your Macs its first message. A new session starts with the project-manager prompt or none.
  - **Who uses it:** the master's instructions and the KS rules now use it instead of asking someone's session to do errands (what happened with KAR-13509 on B).

- **A new session no longer looks like it replaced the old one (ks 1.3.6):** `claude-ks --dir` opened its tmux window in the foreground, so the terminal jumped to the new session and the one that ran it seemed to have ended (it was still running, one window over). The window now opens in the background and the command says where (`Ctrl-b <n>`). The KS rules now separate the two cases: "a new session" means one alongside this one (`claude-ks --dir`, `claude-ks-start`); `claude-ks-restart` replaces this session, only when the user asks; and a message from another session (a peer, the master) never authorizes ending your own. `ks-start-ticket` also takes a bare `KAR-123`, not only the Linear URL.

- **No timed Firestore reads, and an Errors page (ks-flow 0.6.0, ks 1.3.5):** nothing reads Firestore on a timer any more. Before, the board read and listed far more than it needed:

  | Who read it | What | How often |
  |---|---|---|
  | Each daemon | the whole `reminders` collection | every 30 s |
  | Each daemon | `meta/settings` and every device | every 60 s |
  | The master device | `masterRequests` | every 15 s |
  | Each daemon | the open Briefing items | every minute |
  | Each daemon | all `backupRuns`, until the day's sweep | every minute |
  | Every open board tab | all `backupRuns` twice, all `backupUnits` and a full bucket listing | every minute |
  | Every open board tab | `meta/settings` and the master's device | every 15 s |
  | The Activity page | all `backupRuns` | every 30 s |

  - **One listener per collection:** the daemon now follows each collection with one snapshot listener. That covers settings, devices, the cards other devices own, reminders, open items, the newest 100 runs, the backup index, and master requests on the master device. Its jobs read memory.
  - **One timer, every 15 s:** it first re-attaches any listener that stopped, then runs the due jobs.
  - **Board polls read files only:** the daemon writes `backup-status.json`, listing the bucket again only after a backup changes something, and keeps `devices.json` current on every change.
  - **Broken listeners fixed:** the card-owner listener had never run (Firestore refuses `select()` in a live query). The settings and master-requests listeners had stopped for good after network errors, and nothing restarted them.
  - **Errors page (`/errors`):** each daemon records what fails in `errors.json`: a listener that stopped (with when it tries again) or a job that keeps failing. You get a macOS notice when a problem opens and when it is fixed. A ⚠ in the board's header turns red with the count, and `ks-setup doctor` reports them (`ks-flow:errors`).

- **The ks version on the board (ks-flow 0.5.2):** the header shows `· ks <version>` beside ks-flow's, and the Processes page a "plugins on this Mac" line (ks, and ks-flow with the board's version when it differs from the daemon's). `/api/version` returns `ks`, read from the ks plugin's live folder.
- **No reload pill after a scripts-only ks release (ks 1.3.4):** the engine re-runs the ks mod only when the mod's own files change, not on a version change, so after 1.3.2 and 1.3.3 (scripts only) the mod kept its note of ks 1.3.1, and every `/reload-plugins` fell short of the target and left the pill. After a successful `/reload-plugins` the mod now re-reads every plugin's version, ks included (from its own folder), not only ks-flow and ks-master.

- **Another Mac's card with Inbox questions keeps its layout (ks-flow 0.5.1):** on a card owned by another device, each Inbox row ended with "Inbox on <the device's full name>", which never shrank, so a long name squeezed the row's text into a one-word column. The row now says "Inbox on A" (the device's label; the full name is in the tooltip), the label can shrink and truncate, and the text takes the row's width.

- **A status change keeps the ticket's place in the manual order (ks 1.3.3):** through the API, Linear moved an issue whose state changed without a `sortOrder`, while its own UI keeps the place. `linear issue update --state` now sends the issue's current `sortOrder` with the new state, unless `--position`, `--after` or `--before` asks for a new place. `linear issue batch-update --state` (one input for every issue) puts back the place of any issue the new state moved.

- **The `~/.local/bin` shims pass your input through (ks 1.3.2, shim v3):** a shim ran the command from inside its own `while read …; done < <(jq …)` loop, so the command's stdin was the shim's folder list, not your terminal or pipe. `ks-config secret` then found no terminal and read a folder path from that list as the secret (or nothing: "empty value"), and a piped value never arrived. That hit every Mac using the shims (an install); a clone with `plugins/ks/scripts` on PATH ran the scripts directly. Shims now read the list on fd 3 and close it for the command. v1 and v2 shims are rewritten at the next session start and by `ks-setup update`. `ks-config secret` with no terminal and nothing piped in now says so. **If you stored a secret through a shim before this, store it again.**

- **No stuck "run /reload-plugins" pill after a ks-flow-only release (ks 1.3.1):** on `/reload-plugins` the engine re-runs changed mods only, so when only ks-flow (or ks-master, neither of which has a mod) changed, the ks mod stayed with its old note of their versions. Its auto reload then counted the reload as "didn't take" and showed the pill, and a `/reload-plugins` typed by hand didn't clear it either. Now a `command.run` hook re-reads those plugins' versions after every successful `/reload-plugins`, typed or automatic, and the auto reload checks what's loaded before giving up. Shipping 1.3.1 also clears today's pills: ks itself changed, so every session's mod reloads fresh.

- **`ks-flow peers` (ks-flow 0.5.0, ks 1.3.0):** one table of every running Claude session on every Mac: device (`A · name`), peer name, ticket and its Linear title, state (working, idle, waiting on you, or last seen), the address to message (`bridge:session_…`, Remote Control's id), tmux pane and start time. `--md` prints it as Markdown, which agents now show as is (the KS rules' "Peers"); `--json` for scripts.
  - Each daemon publishes its sessions as `devices/{id}.sessions` within ~15 s of a change (a start or end, busy/idle, a wait). No prompt, transcript or path: the folder's name only. Cards still keep only the fixed fields, so busy/idle doesn't rewrite them.
  - **Removed:** the hand-made peers table (ListAgents matched to devices by `liveSessionNames`, then the label prefix). `liveSessionNames` is cleared from the store, and `ks-flow devices` lists devices only.
- **Fewer launchers (ks 1.3.0, ks-flow 0.5.0):** `claude-ks`, `claude-ks-start`, `claude-start`, `claude-ks-restart`, `claude-ks-master` and `claude-ks-test`, nothing else on PATH.
  - **New: `claude-ks-start [<dir>]` and `claude-start [<dir>]`** open a folder in a brand-new Ghostty window (else Terminal.app): a `claude-ks` session, or plain `claude`. With tmux, each runs in its own tmux session (closing the window detaches it; `claude-ks-restart` works there). `claude-ks-master`'s viewer uses the same opener (`lib/terminal.sh`).
  - **`claude-ks-rc` is now `claude-ks --dir <dir> [--pane <pane>]`:** starts a session in another folder (that tmux pane, else a new tmux window, else this terminal). A first message is claude's own positional prompt (no `--prompt`).
  - **`claude-ks-rc-restart` is now `claude-ks-restart`.** Remote Control follows the setting like any `claude-ks` session; `--rc` turns it on for the new session regardless (the restart used to force it). Log: `~/Library/Logs/claude-ks-restart.log`. The ks-flow daemon's hard restart of the master calls the new name, and falls back to the old one while a Mac's ks is older.
  - **Remote Control stays optional** (`ks-setup remote-control`, `ks.KS_REMOTE_CONTROL=1`); `claude-ks --rc` turns it on for one session.
  - **`ks-claude` is off PATH** (the launchers run it by path), and the retired `claude-ks-serena` is deleted. The shims of `ks-claude`, `claude-ks-rc`, `claude-ks-rc-restart` and `claude-ks-serena` are removed when the shims are next written (`ks-setup update` / `apply`).
  - **Sandbox excludes:** `claude-ks` (its `--dir` runs tmux), `claude-ks-start`, `claude-start` and `claude-ks-restart` replace `claude-ks-rc` and `claude-ks-rc-restart`; run `ks-setup claude-settings --yes` to add them (the doctor lists them as missing).

- **`claude-ks` is the command again** (no longer deprecated): it starts Claude for KarmaSuite through `scripts/ks-claude`, naming the session, turning on Remote Control when configured, and loading on-demand plugins. A plain `claude` still gets the plugins, rules and tokens, but not the following.
  - **Session names carry the device:** once 2+ Macs share the ks-flow board, sessions are named `<device label>:<unit>` (`B:KAR-123`, or `B:<folder>` with no workflow unit), so `ListAgents` shows which Mac each one runs on and `SendMessage` can address it. `ks-master` stays unprefixed. Labels (A, B, C…) live on each device's record in ks-flow (`devices/{id}.label`, ks-flow 0.4.0), are assigned by its daemon, editable in Settings → Devices, and listed by `ks-flow devices`.
  - **Remote Control by config:** `ks-setup remote-control` sets `ks.KS_REMOTE_CONTROL=1`, and `claude-ks` (every KS launcher) adds `--rc`. It replaces the `claude()` shell function, which a script can't see; `ks-setup remote-control --yes` removes the old function and `ks-setup doctor` warns while it remains (`remote-control:shell`).
  - **`ks-setup update` installs the new copy's CLI dependencies** (1.2.1): an installed ks ships without `node_modules`, and only a new session's SessionStart linked them, so after an automatic update the KS commands that need them failed (`ks-setup doctor`: "ks CLI dependencies missing") until a session started. The update now runs that step itself. 1.2.2: one command for it, `ks-setup deps`, which the update (the new copy's own), `ks-setup apply` and the doctor's fix all use; `ks-setup` is sandbox-excluded, so an agent runs it without the user (a plain `npm ci` in the plugin cache was blocked).
  - **The board's header shows the version it runs** (ks-flow 0.4.1): `ks-flow open` recorded the board's version (`.ks-flow-version`) only after a rebuild, and rebuilds only when a board file changed, so a release that didn't touch the board left the header on the old version. It now records it whenever the build matches the plugin's sources.
  - **A push reaches every Mac in a minute or two** (ks-flow 0.4.1): `meta/settings.releases` holds each KS plugin's newest pushed version, raised by the daemon running from a clone on a clean, pushed `main`; every daemon watches it live and runs its release check (then the update) as soon as it names a newer plugin. Before, only a ks-flow version bump spread at once and anything else waited for the hourly check. The check also runs at once when an installed version changed since the last one (a manual `ks-setup update`).
  - **Peers as a table:** the KS rules say how to list peers: one table grouped by device (`B · <device name>`), with the exact peer name to address. Each ks-flow daemon publishes its live session names (`devices/{id}.liveSessionNames`), so even an unprefixed session (plain `claude`, the master) is placed on its Mac; `ks-flow devices` reads a local cache (`<dataDir>/devices.json`, refreshed every minute, works offline; `--live` reads the store).

## 2026-11-15

- **One setup for a clone and for an install.** In the KarmaSuite checkout, `claude plugin install --scope local ks-suite@karmasuite` (per project: the switch is in that checkout's gitignored `.claude/settings.local.json`; `ks-setup apply` copies it into existing worktrees, `create-worktree` into new ones) + `/ks:setup`, or `plugins/ks/init-dev` (loads the clone as the `karmasuite` directory marketplace, read in place). Both end in the state `ks-setup doctor` checks. A plain `claude` — and the desktop app, IDEs — then gets the plugins, the KS rules (SessionStart context), a task list per worktree (`create-worktree` writes it into `.claude/settings.local.json`) and the tokens. `claude-ks` is deprecated (one release); the launchers run `scripts/ks-claude`.
  - **`ks-setup apply` only lists what is still missing** (the fixes of the doctor checks that fail). `ks-config` stores a secret with a read-back check, and `ks-config list` / `doctor` count an empty Keychain value as unset.
  - **Config per tool, tokens in the Keychain:** `ks-config list|get|set|secret|unset|import-legacy` (and `/ks:config`). Secrets: Keychain service `ks.<namespace>`; plain values: `~/.config/ks/<namespace>.env`. Lookup: env → store → the old `scripts/.env` / `.config`, which keep working until `ks-config import-legacy`. ks-flow reads tokens from the same store under its data `.env`, so they're set once.
  - **`ks-setup doctor|apply|claude-settings|store`** (and `/ks:setup`): tool checks, `~/.local/bin` shims with a PATH line in the right shell file, sandbox excludes, deny rules on the agent running `security` (the sandbox doesn't block the Keychain; `doctor` check `secrets:deny`), ks-flow's store. `init`, `init-dev` and ks-flow's `init` are thin wrappers.
  - **Plugins find each other by name:** `ks-root <plugin>` (`~/.config/ks/plugins.json`, recorded by each plugin's SessionStart, then `claude plugin list` `readFromFolder`). No more `../ks-flow` paths in the launchers or the daemon.
  - **Dependencies:** ks-flow → ks; ks-master → ks, ks-flow; ks-browser → ks. New `ks-suite` bundle (ks + ks-flow). ks-master and ks-browser are `defaultEnabled: false` and turned on per session by their launchers. **ks-agent-limit is disabled** (kept, not maintained).
  - **Installed copies work:** the ks SessionStart hook installs the CLI dependencies into `${CLAUDE_PLUGIN_DATA}/deps`; ks-flow's bootstrap falls back to `KS_PROJECT_ROOT_PATH`, checks `node`/`jq` and the Firestore key, never moves Claude's data dir, and copies sources without `node_modules`.
  - **`WorktreeCreate` hook:** `claude -w KAR-123` in the KarmaSuite checkout reuses the ticket's worktree or makes one with `create-worktree`; other names keep Claude's default layout. **`/ks:start-ticket`** and `ks-start-ticket --no-launch` prepare a ticket from inside a session.
  - The board's Remove defaults to `remove_worktree -D {{path}}` (no personal alias); the schema line in `state.yaml` points at the plugin's own schema.

## 2026-11-14

- **ks-flow's store moves to Firestore (GCP project `ks-flow`)**: the board, Briefing, Notes, Activity Log and backup index can now live in the `ks-flow` project's `(default)` database, the one ks-works uses for Slack tokens, instead of the local PocketBase. Its collections sit flat at the database root (`meta/project`, `workUnits`, `sessions`, `reminders`, …), with no per-project level: the GCP project holds one board.
  - **The browser never touches Firestore:** the board's own server reads it with the Admin SDK and streams it to the page (`/api/store/live`). So there is no Firebase sign-in, no browser API key and no rules deploy. Don't deploy `firestore.rules` there: it would replace ks-works' rules.
  - **Writes replace whole documents**, as PocketBase did. Notes with no due time, "clear due" and reminders with no note no longer fail, and a cleared field no longer comes back.
  - **One config file:** `$CLAUDE_PLUGIN_DATA/.env` (`DB_PROVIDER`, `FIRESTORE_MODE`, `FIREBASE_PROJECT_ID`, `FIRESTORE_CREDENTIALS`), read by the daemon, the board and `bootstrap.sh`. The private key is no longer copied into the launchd plist.
  - **`ks-flow migrate-store`** copies what the daemon can't rebuild (dry run unless `--write`): reminders and Notes, Briefing, master events, the backup index and runs, and Slack names.
  - **`ks-flow status`** shows which store is in use and whether it answers.
  - PocketBase stays available; going back is a config change.
- **ks-flow works offline**: with Firestore, a write that can't reach it (8 s, or a network error) waits in `<dataDir>/outbox/`, and the daemon syncs it once the Mac is back online. Several writes to the same document are combined into one, and a write Firestore refuses moves to `outbox/failed/`. While anything waits, new writes queue behind it, so an old write never overwrites a newer one. The board shows the last known state plus your unsynced changes, with an **offline · N changes waiting to sync** chip, and `ks-flow status` prints the count.
- **ks-flow: fewer Firestore writes and no stuck jobs.** The 3-minute Linear read no longer rewrites every live card just to stamp its time: the board's last Linear read is kept once on the project (`linearCheckedAt`), and a card is written only when its Linear values change. A restart rewrites only the cards that changed while the daemon was down. The daemon's Firestore reads give up after 15 s instead of hanging (seen at 15 min after the Mac woke). The board opens one live stream per tab, not three (a browser allows 6 connections per site, so two tabs left Notes stuck on "Loading…").
- **ks-master viewer opens alone**: `claude-ks-master` starts its Ghostty viewer with `--window-save-state=never`, so a Ghostty config that restores windows no longer opens blank windows beside it.

## 2026-11-13

- **`slack message send/reply/update --text-file <path>`** (`-` for stdin): post text with backticks. A backtick on the command line, even quoted, stops the sandbox from matching `slack` as excluded, so the call ran sandboxed and died with `listen EPERM` before posting; PR-review thread replies with inline code couldn't be sent. The text argument is now optional when `--text-file` is given. `/ks:slack` and the PR-review and release templates say to use it.
- **Quality hooks work from a subdirectory again**: `quality-files.sh` went back to the caller's directory after collecting the repo-relative file list, so a session whose cwd was a subdirectory (e.g. `apps/www`) matched no files and the format and lint hooks silently did nothing. It now stays at the repo root.

## 2026-11-04

- **Type checking is no longer a Stop hook**: `quality-typecheck.sh` ran tsc on every Stop and SubagentStop, which got too heavy. Format and lint still run as hooks. Agents now run the type check once per phase during verification (`/ks:implement-plan`, `/ks:build-prototype`), and the phase summary reports it as PASS/FAIL.
- **ks-docs is updated only after a release**: Phase 10 no longer writes to ks-docs right after the code review. Once the PR is ready, it tells you and waits (`docs: { status: "awaiting-release" }` on the iteration, Phase 10 still in progress) while you merge and deploy. When you say it's released, in that session or a later one through `/ks:project-manager`, it checks the PR is merged, then the writer works from the PR's diff (`gh pr diff`) and checks its claims against the released code on `origin/main`. Then Phase 10 is marked complete and the handoff is written. Agents never merge or deploy.

## 2026-11-02

- **ks-docs records known issues**: problems KarmaSuite has today that aren't fixed yet go in a `## Known issues` section of the concept they affect, one bullet each: what goes wrong, what a change there must not assume, and the Linear ticket. Phase 2 lists the ones in the areas it researches, Phase 9's plan says whether it works around, fixes or leaves each one, and Phase 10's writer adds problems the work found but didn't fix and removes the ones it fixed. `/ks-master:docs-review` checks each issue is current, in the right concept and linked to a ticket.
- **Every phase can look up ks-docs for business context**: the project-manager now tells every phase that KarmaSuite's product knowledge is in `~/git/ks-docs/content`, to use whenever it needs business context. Phase 1 (`/ks:user-context-generator`) looks up the features and terms you mention so it can ask sharper questions, and Phase 9 (`/ks:create_plan`) reads the concepts on the feature it plans and passes them to its research agents. Phase 2 already did. Agents read only the matching concepts, never the whole bundle.
- **`/ks-master:docs-review`: a strict check before you commit ks-docs**: ask the master session to "review the docs" and a subagent goes through every uncommitted change in `~/git/ks-docs/content`. For each file it checks:
  - **Format:** the knowledge-base format and house rules: frontmatter, sources cited, index and log lines, and no `verified` set by an agent.
  - **Scope:** whether it is product knowledge or code detail.
  - **Gotchas:** whether each one is reusable, recurring and not obvious from the code.
  - **Size:** whether it could be one line in an existing concept.

  You get a table with 1–5 scores and keep, trim or discard for each file, the trimmed text for each trim, and a recommendation. It only reports; you decide and commit. Its calibration examples start with the KAR-13414 gotcha you discarded and its one-line product version.
- **Phase 10's ks-docs writer is stricter in detail, wider in coverage**: when no concept covers the feature, page or flow a change touched, it writes that whole flow at product level, reading the untouched parts first and listing anything unconfirmed under `## Open questions`; when the flow is covered, it adds only what's new or wrong, usually nothing for a bug fix. `/ks-master:docs-review` doesn't mark a gap-filling concept down as over-scope, spot-checks its claims about the untouched parts, and scores it 5 on reusability and recurrence. It favours product knowledge (features, business rules, integrations, product decisions). It writes a gotcha only if the gotcha passes the three checks, and never writes code-level detail (function names, file paths, CSS values, commit pins). It prefers one line in an existing concept over a new file. Sources point to the ticket or PR, not to a pinned commit. The step's hand-off now suggests `/ks-master:docs-review`.

- **The workflow now reads and writes the KarmaSuite knowledge base (ks-docs)**: `~/git/ks-docs` is a shared knowledge base in the Open Knowledge Format.
  - **Phase 2 reads it:** `/ks:research_codebase` starts from the concepts that match the ticket and hands them to its research agents as leads. Every claim is still confirmed in the code, and concepts nobody has verified count as unchecked.
  - **Phase 10 writes to it:** `/ks:implement-plan` ends each iteration, after the code review, with an **Update ks-docs** step. A subagent follows ks-docs' own rules to fix concepts the change made false and to add durable knowledge (how something works, gotchas, decisions and their reasons). It writes nothing when there's nothing worth keeping, and nothing at all while ks-docs still has uncommitted changes from an earlier session: it lists them and asks you to review and commit them first. Changes are left uncommitted: you review them, mark what you checked as verified, and commit. It is a substep of Phase 10, not a new phase, so the board, the statusline and existing `state.yaml` files are unchanged.
  - **Recorded:** the outcome goes on Phase 10's iteration in `state.yaml` as `docs` (`updated`, `none-needed`, `skipped` or `unavailable`, with the files and a one-line note). The project manager runs the step before marking Phase 10 complete when a session ended without it.
- **`create-worktree` keeps `.claude/settings.local.json`**: new worktrees used to lose the main checkout's untracked `.claude` files, because the script ran `rm -rf .claude`. It now deletes only git-tracked `.claude` files (keeping `agents/test-writer.md`) and copies `settings.local.json` into the new worktree. That file grants write access to ks-docs.

## 2026-10-31

- **ks-flow Briefing: everything you owe, with a clock**: a new **Briefing** page lists the Slack messages that need you, each with a due time. The master session reads Slack at 00:00, 06:00, 12:00 and 18:00, or when you press **Brief me now**. It reads your DMs, your @mentions, your name written anywhere, and your own messages (to catch promises). Each item is an ask, a promise ("I'll do it by EOD") or FYI.
  - **Escalation:** an item goes calm, warm, hot, then overdue (full red) as its time runs out. You get one notice at hot, one at overdue, then a reminder at each scheduled run.
  - **Weekends:** something that arrives on a weekend starts its clock Monday 09:00.
  - **Your control:** you can change any due time; every change is kept, and pushing one later shows as "pushed N×". Only you archive (Done / Not mine / Won't do): replying doesn't close anything, and the master can only add "looks done" hints.
  - **One card per thread:** items from the same Slack thread share a card. Each keeps its own due time and its own Archive.
  - **Daily log:** a **Daily log** page shows what `/ks-master:log-off` recorded: what you archived, what slipped, promises due tomorrow, where each session stopped, and engaged time.
  - **Off until you turn it on:** `/settings` → **Briefing**. That section also sets the run times, the names to watch for and a half-time sender list.
- **ks-master plugin: one always-reachable master session**: `claude-ks-master` starts it in the main checkout, always in its own tmux session `ks-master` (`tmux attach -t ks-master` to watch it), with Remote Control on. It carries the skills `/ks-master:briefing`, `/ks-master:log-in`, `/ks-master:log-off` and `/ks-master:restart`, which only this session loads.
  - **Waking it:** the ks-flow daemon and the board leave request files that the master's mod submits as turns when it's idle. Nothing blocks the session.
  - **Restarting it:** `claude-ks-rc-restart --master` restarts it in place. It restarts itself, with a handoff, after log-off or past 70% context. The daemon starts it when it's down, and force-restarts it when a request goes unanswered for 15 minutes with no heartbeat.
  - **Sandbox:** in the master's project, `ks-flow`, `ks-time`, `claude-ks-rc-restart` and `claude-ks-master` must be excluded first-word commands.
- **ks-flow Activity Log replaces the Backups page**: the tab is now **Activity Log** (`/activity`; `/backups` redirects there), one history of everything ks-flow and the master session do in the background, newest first, each row with a type and filter chips to narrow it.
  - **Backup:** every transcript backup sweep, with everything the Backups page showed (trigger, status, sizes, the list of uploads, See logs for a running one).
  - **Briefing:** each pass of the master over Slack (Scheduled 06:00, Brief me, by hand): items added and updated, where Slack was read up to, the master's summary or the error.
  - **Log-in / Log-off:** the master's start- and end-of-day runs, each linking to that day's Daily log.
  - **Master:** the daemon starting or force-restarting the master (why, and whether the command succeeded), and every request sent to it (scheduled, Brief me now, Restart master), including ones dropped because one was already waiting. These are kept in a new store collection, `master_events`.
- **ks-flow: one header on every page**: tabs (Board, Briefing, Daily log, Notes, Activity Log), the Briefing bell, an **Inbox** button that opens the Plannotator Inbox with a count of what's waiting, and the master's status. Each page's own controls sit in a row under it.
- **ks-flow Settings no longer drops other settings on save**: saving the Settings page used to rewrite `board-settings.json` with only the parts that page edits, deleting the transcript-backup settings the daemon reads. Saves now keep every other part of the file.
- **ks-flow's Inbox guard is removed**: the `PreToolUse` hook (`scripts/inbox-guard.mjs`) that refused an Inbox send naming another checkout never ran for the tool sessions actually use. Plannotator's in-process `plannotator_inbox` tool is answered by its mod without passing the call on, so Claude Code never reaches the step where plugin `PreToolUse` hooks run: a log line at the top of the script never ran, even after `/reload-plugins`. The hook, the script and its tests are gone. The ks-flow README ("No guard on Inbox calls") records why, and what a working guard would need.
- **Quality hooks run only in your project**: the format, lint and typecheck Stop hooks now run only in the repo set as `KS_PROJECT_ROOT_PATH` in `plugins/ks/.config` (by `./init`) and its worktrees. Everywhere else they exit without checking. Before, they ran in every repo a `claude-ks` session worked in, and in this plugin repo they failed on every stop with `Command "eslint" not found`, since it has no JS toolchain for them. The code-simplifier suggestion follows the same gate.
- **ks-flow: Done is a board column**: finished tickets now move to a **Done** column, the last column of their lane, as ordinary cards. They used to drop into two tables below the board ("Completed worktrees · not removed" and, behind **show completed**, "Completed · worktree removed"). Those tables showed no Inbox state, so a question from a Done ticket's session reached you only in the Inbox and as a notice. Done cards now show the **NEEDS YOU** sash, thread rows, backup/restore, reminders and Remove like any other card. **show removed** (formerly **show completed**) adds Done work whose worktree is gone, dimmed and Restore-only. The daemon keeps reading Done tickets from Linear while their worktree exists, so reopening one moves its card back to its phase column. Before, a Done ticket stopped being polled.
- **ks-flow shows the Plannotator Inbox on each card**: when an agent asks in the Inbox instead of the terminal, its card now says so. Before, a session waiting there looked idle in its tmux pane and on the board, and KAR-13197's two blocking questions went unseen for hours.
  - A diagonal **NEEDS YOU** sash goes across the card's top-right corner, red when the agent stopped until you answer. Clicking it opens the thread.
  - Each card gets one row per Inbox thread (`⛔ Stopped on you · 2 open questions · holds up: …`, `Inbox ↗`). A thread with only new messages gets a quiet `✉ 1 new message` row and no sash.
  - The card shows `⏳ waiting: Inbox`, and a macOS notice goes out when a new question arrives.
  - How it works: the daemon reads the Inbox's files read-only on its 15s clock (`src/lib/inbox.ts`), following the Inbox's own rules for when a question is open or answered. It never reads the Inbox token. The daemon now has tests (`cd plugins/ks-flow/src && npm test`).
- **Inbox threads join cards by session id only, with a guard on sends**: a card shows only questions and messages its own Claude sessions wrote. A message's sent-from folder (`base_path`) is ignored, and another session replying into the card's thread doesn't add its question to the card. A new `PreToolUse` hook (`scripts/inbox-guard.mjs`) refuses an Inbox `send_message` or `submit_guide` whose `project_path` is outside the session's own git checkout. It's a guard rail, not a lock: it only runs in sessions that load ks-flow, and the Inbox's stdio server and HTTP API accept any session id.

## 2026-10-30

- **PR previews come back after a dropped connection**: the `/ks-project` pane's Vercel pills (`▲ DEPLOYING`, `▲ PREVIEW`) no longer vanish for the rest of a session after one failed Vercel call. Any error other than an auth refusal (the MCP server still connecting at startup, reconnecting after sleep) was read as "vercel plugin not installed": the pane stopped asking and dropped the pills, leaving only the GitHub link until the session restarted. Now a failed call keeps the last preview shown and asks again at the 2-minute idle interval.
- **PR previews when the project has its own Vercel server**: the karmasuite project registers Vercel's MCP server itself, as `vercel` (same URL as the vercel plugin's). The session then keeps only that one, and the pane, which asked only for `plugin:vercel:vercel`, got "no connected MCP tool" on every call and showed no previews. The pane now tries both names and keeps using the one that answers. When previews can't be fetched, the session shows one line with the reason (`ks: PR previews unavailable, retrying every 2 min: …`), once for each new reason. An unreadable answer from Vercel now counts as a failure too; before, the pane showed nothing and gave no reason.
- **`quit-chrome` and `mem-info`**: two macOS helpers in `scripts/` for things the Bash sandbox blocks. `quit-chrome` quits Chrome cleanly and checks that it exited. `mem-info [N]` shows memory pressure, a usage breakdown as Activity Monitor counts it, swap, and the top processes by memory. An agent can run them only when they're in `excludedCommands` (see `scripts/README.md`, "Machine helpers").

## 2026-10-22

- **Agents start the next session themselves**: when you ask for a new session, or a phase boundary calls for one (`/ks:project-manager` after phases 1, 2 in a ticket workflow, 8 and 9), the agent offers to switch over. It runs `claude-ks-rc-restart --dry-run`, then the restart. The fresh session opens in the same tmux pane with the project-manager prompt and Remote Control on. Before, the agent said it couldn't start a session and handed you the `claude-ks` command: the phase-boundary text told it to, and the `ks-rules.md` section only covered Remote Control requests. The manual command remains the fallback when the dry run fails.
- **Linear — cycle moves always go through `bulk-update`**: `/ks:linear` rule 6 no longer reads as permission to loop `update --cycle` when the order matters. Move the issues with one `bulk-update`, then set their order per issue (`--position first`, then each `--after` the one before). If you haven't said where they go, the agent asks. Before, a session moved 4 tickets with 4 `update --cycle next --position last` calls and put them at the bottom, where you wanted them at the top.

## 2026-10-20

- **Relaunch a session with Remote Control**: `scripts/claude-ks-rc <dir>` starts `claude-ks --remote-control` in a directory: in a given tmux pane, a new tmux window, or this terminal. `scripts/claude-ks-rc-restart [<ticket>]` lets an agent swap its session for one with Remote Control on. It gets the ticket's live session (pid, tmux pane) from ks-flow, checks the pid with `ps`, kills the session from inside the tmux server, and starts a fresh session in the same pane. Its first message is the project-manager prompt, which picks up from the latest handoff. Both need `excludedCommands` entries to run from a sandboxed agent.
- **ks-flow knows each card's live session**: the daemon matches Claude's `~/.claude/sessions/<pid>.json` to cards by cwd and stores `liveSessions` / `activeSession` (pid, session id, tmux pane) on the work unit. A pid counts only while alive with its recorded start time. `ks-flow session <unit> --json` reads it back.

## 2026-10-19

- **Slack CLI — `--no-unfurl`** on `message send` and `message reply` posts without link or media previews (`unfurl_links`/`unfurl_media: false`). Fixed at send: Slack can't turn a preview on later. Refused with `--file`, whose upload API takes no unfurl flags.
- **PR review requests post without previews**: the `pr-review-request` template now sends with `--no-unfurl` unless you ask for previews. A message with files can't skip previews, so the agent says so and sends with previews on your confirmation.
- **PR review requests post in two parts**, like release announcements: the main message (title, PR link, project thread) in #engineering, then the `Changes:` bullets as a reply in its thread. Each part is shown for confirmation before posting; `review_thread` records the main message.
- **`ks-start-ticket` restores before it writes**: with ks-flow's cloud backup on, the restore offer now runs before `state.yaml` is read or written. Restore only fills in missing files, so the fresh `state.yaml` the script wrote first used to shadow the backed-up one on a machine without the ticket's folder: its phases, PRs and `time_spent` were dropped, and the next backup uploaded the fresh file over them. One `Restore?` question still covers both; the workflow folder comes back first (new `ks-flow restore --workflow-only --workflow-dir`), the sessions and time log once the worktree exists.
- **Linear — agents reach for the bulk commands**: `/ks:linear`'s workflow rules now say to use one `issue bulk-update` call when several issues get the same `--cycle`, `--state`, `--assignee` or `--priority`: `--dry-run` first, at most 50 issues, one team for `--cycle`/`--state`. Use per-issue `update` only when the manual order has to change, since `bulk-update` sends no `sortOrder`. To read many issues, use `issue batch-get`. Before, the rules pointed only to `issue update`, so a 46-ticket cycle move ran one ticket at a time. `issue update --help` now points to `bulk-update` too.

## 2026-10-15

- **Linear CLI — `project edit --content-file` / `--description-file`** (`-` = stdin), so a project description with quotes or backticks no longer goes inline. `/ks:add-product-requirements` now publishes `prd.md` this way.
- **Relative paths resolve from your directory**: the `linear`, `slack` and `grain` wrappers `cd` into `scripts/`, so a relative `--content-file`, `-f` or `-o` used to resolve there (ENOENT, or `grain` output landing in `scripts/`). They now pass `KS_ORIGINAL_DIR` and each CLI changes back to it on startup.
- **`document update --json`** returns the updated title (and now the `url`); it used to report the document as read before the update.

## 2026-10-14

- **Session name at launch**: `claude-ks` now starts a workflow checkout's session with `--name KAR-123` (or the project's workflow folder), from `scripts/session-title.sh --print`. The `SessionStart` hook's `sessionTitle` only reached the transcript: the peer name `ListAgents` prints and `SendMessage` takes is fixed at startup, so a new session answered to its derived `<folder>-<xx>` name until resumed. Skipped when you pass `--name`, `--resume` or `--continue` (a resumed session keeps its saved name). Only the name changes; the session ID is untouched.

## 2026-10-08

- **statusline — Linear link**: in a ks workflow checkout the statusline shows the ticket id (or `project`) as a clickable link to Linear, read from the `state.yaml` whose `worktree_dir` is the checkout.
- **Session name**: a `SessionStart` hook names the session after the checkout's ticket (`KAR-123`), or the project's workflow folder, so it can be messaged by that name (`SendMessage`). The workflow lookup moved to `scripts/workflow-unit`, shared with the statusline.
- **Project pane**: `/ks-project` (or the statusline's `≡ more`) opens a pane with the checkout's whole workflow state: ticket and Linear details, phases with times, every Slack thread, PRs with their review threads, and the worktree and workflow folder.
- **Split statusline**: in `claude-ks` sessions `scripts/statusline` draws the static half (session name, context, branch) and the ks plugin draws the interactive half in the prompt's hint line (`hooks/register.tsx`): the checkout's ticket as a clickable pill, its current phase and a status pill, `≡ more`, and the rate limits. `scripts/statusline` stops after its half when `KS_MOD_STATUSLINE` is set and keeps its full output in plain `claude` sessions.

## 2026-10-01

- **Linear CLI — cycles and manual order**:
  - `issue list --cycle current|next|previous|<number>|<id>` filters by cycle.
  - `issue list --sort manual|created|updated`. `manual` is the user's drag-and-drop order (`Issue.sortOrder`).
  - `issue create|update --cycle` moves an issue into a cycle. `update` also accepts `none`.
  - `issue create|update --position first|last`, `--after <id>` and `--before <id>` set the issue's manual order.
  - `issue get` shows the issue's cycle.
- **Linear CLI — relations**:
  - `issue relate <id> <others...> --type related|blocks|blocked-by|duplicate` links issues.
  - `issue unrelate <id> <others...>` removes the links.
  - `issue create --related <ids...>` links the new issue when it is created.
  - `issue get` always lists relations.
- **Linear CLI — `--description-file <path|->`** on `issue create|update` keeps markdown with backticks off the command line. Inline backticks make the command miss the sandbox exclusion.
- **gh-cli — stacked pull requests**:
  - New `gh stack` reference covering setup, create, view, rebase/sync, restructure, merge, exit codes and CI metadata.
  - GraphQL `stackEntry` query for a PR's stack membership.
  - Warning that `gh pr merge` cannot merge stacked PRs.
  - Notes that `--base <branch>` alone is not a native stack, and how to split a PR into a code PR and a stacked tests PR.
- **create_pr — native stacks**: when the target branch has an open PR, the new PR is linked onto it with `gh stack link`. If the extension is missing, the user is asked before it is installed.
- **prd-to-linear-tickets**: creates tickets with `--description-file` and `--estimate`, and links dependent Features with `issue relate --type blocks`.

## 2026-04-01

- **Statusline script**: Custom statusline showing context window usage, git branch, and rate limit info (5h/7d windows with color-coded usage and reset countdowns). Wraps to two lines when branch name exceeds 32 characters.
- **Statusline**: Use muted red (`167`) instead of bright red (`196`) for high-usage color — easier on dark terminals
- **Hooks**: Removed code-simplifier suggestion hook from Stop and SubagentStop events (command still available manually)

## 2026-03-31 – 2026-04-01

- Neon branch protection hook
- Code-simplifier suggestion hook on Stop and SubagentStop events
- Slack CLI: shared lib, template frontmatter fields, raw template view
- Slack templates: tone field, updated LOOM_URL guidance; conditionally omit demo line when no Loom URL
- Rules: dynamic schema path, enforce template channel, DB views migration guidance
- create-worktree: preserve test-writer agent on cleanup
- Attachment CRUD and `--status` alias for Linear CLI
- Research agent model upgrade from Sonnet to Opus
- Extract shared lib modules from TS scripts
- Rename state.schema.json to project-state.schema.json

### Changes to workflow
- Linear tickets added as input to phases 9 and 10
- Feature flags mandated for project workflows (phases 3, 7, 9)
- Per-phase PRs for project workflows in Phase 10
- TAD and codebase research added as inputs to Phase 8
- user-context.md added as input to all workflow phases 3–9
- Inline phase files into project-manager.md, replace `KS_PHASE_FILES_DIR` with `KS_PLUGIN_DIR`

## 2026-03-16

### Features
- **remove_worktree** now safely preserves workflow data before removing a worktree:
  - Restores `.claude/` to clean state, then checks for uncommitted/untracked changes — aborts if dirty
  - Finds the matching `state.yaml` by `worktree_dir` and copies the workflow folder back to the main repo before removal
  - Aborts if no matching `state.yaml` is found, preventing workflow data loss
  - Must be run from `KS_PROJECT_ROOT_PATH`

### Other
- Architect command improvements (consumer impact analysis, no-duplicated-logic rules)
- `worktree_dir` field added to state schemas
- `KS_` prefix for `.config` vars with dotenv loading in all TS scripts
- Quality-files path fix

## 2026-03-13

### Features
- **Phase 9-10 iteration cycles**: Planning and implementation now support multiple iteration cycles. Each cycle produces a numbered implementation plan (`implementation-plan-01.md`, `-02.md`, etc.) tracked in `state.yaml` — enabling incremental delivery where each plan-implement cycle builds on the previous one. Added phase revisit mechanism with `REVISITING`/`INVALIDATED` states for when earlier decisions need to change.
- **Persistent task lists across sessions**: Task lists are now tied to the current git branch, so tasks persist across Claude Code sessions. Resuming work on a branch picks up where you left off.
- **Eval sets for all agents and commands**: Added `eval-set.json` files for every agent and command. These define structured test scenarios with inputs, expected behaviors, and scoring criteria — enabling automated evaluation and regression catching when updating prompts.

### Other
- Linear CLI: issue attachments command, `--full` includes attachments, fixed `--priority` type coercion
- Quality scripts: stderr output, exit code 2 for failures, typecheck filtering for changed files only
- Simplified Serena instructions across all agents; centralized KarmaSuite conventions in `ks-rules.md`
- Updated all command docs with ticket workflow support, orchestrator pattern, and stronger Phase 9 boundaries

## 2026-02-27

### Features
- **Multi-plugin monorepo restructure**: All plugin content now lives under `plugins/ks/`, enabling future plugins under `plugins/<name>/`
- **`--plugin` flag**: Enable plugins per session instead of managing them globally using `/plugin`
- **Automated Linear project updates** in phases 3, 5, 6, 7 using Linear project update CLI instead of manual prompts
- **Project manager auto-resume**: Now reads the latest handoff file automatically when resuming a project
- **Slack CLI**: Added `slack template list` and `slack template view` commands with template-first messaging workflow
- **Release announcement template** and channel IDs added to Slack templates
- **Research codebase** command now auto-reads Phase 1 user context instead of asking user to re-explain

### Improvements
- Simplified all 10 phase files — separated execution steps from post-completion steps into a consistent pattern
- Quality format/lint scripts now re-check after auto-fix to catch unfixable issues (parse errors, lint violations)
- Enforced Serena MCP as primary tool for all research agents with decision tree and NEVER rules for Grep symbol lookups
- Split README into monorepo-level and plugin-level docs

## 2026-02-18

### Initial Release
- **KS plugin for Claude Code**: Project and task management workflow orchestrator, installable as a plugin (disable anytime — except manually copied rules)
- **Scripts**: `create_worktree`, `remove_worktree`, `ks-start-ticket`, `ks-start-project`
- **Linear CLI**: Interact with Linear from the command line
- **Hooks**: Automated formatting, linting, and type checking
- **`ks-rules.md`**: Optional KarmaSuite coding conventions
- **Docs**: `README.md` (development setup), `WORKFLOW.md` (workflow understanding and usage)
