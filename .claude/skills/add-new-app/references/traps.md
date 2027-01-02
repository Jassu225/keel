# Traps: what was believed and wasn't so, what failed silently, what was found late

From adding Codex to Keel, December 2026. Each line says what happened, when and on which version it was measured, what it cost where that is known, and **the early check** that would have caught it. The facts are about Codex and Claude Code; for a new app they are questions, not answers. Do the early checks; don't assume the new app behaves the same, or differently.

One home per lesson: an inventory part's **Lesson** says what to do; this file says what happened, once, and what it cost; `testing.md` holds the rules for tests; `decisions.md` holds how the work is run.

Versions: Codex CLI 0.178.0 (2026-12-17) and 0.179.0 (from 2026-12-19); Claude Code 2.1.355 to 2.1.358.

## 1. Believed, then measured otherwise

| Believed (from) | Measured | Early check |
|---|---|---|
| The status line shows only built-in items (docs) | A provider can draw Keel's two lines; the setting was found in the binary (0.178.0, 12-17) | Before writing "can't": search the binary's strings and the source for a second mechanism |
| A project's config can choose the status line (source, "this settles it") | Codex strips that key from a project's config without a word; only a command-line override works (0.178.0, 12-17) | Ask the running app what it loaded, per config layer |
| A hook's input says whether plan mode is on (the field exists) | The field reflects the approval policy and never says "plan"; the mode is only in the session's own log. The test had only run with plan mode off (0.178.0, 12-17) | Try each state of the thing, not only the default |
| A plugin declares its MCP servers in its manifest (docs) | Ignored without a message; a separate file loads, but the server starts in the plugin cache with almost no environment, so every checkout would have shared one browser (0.178.0, 12-18) | An MCP server that writes its folder and environment to a file |
| An allow rule takes a command out of the sandbox (docs) | Not when the person's permission profile has a `deny` entry: then every command stays in, allowed or approved. Intended by the app (0.178.0 and 0.179.0, 12-19). **Cost: about 7.5 hours and 11 test runs by the user**, after ruling out the version, PATH, the approval policy, the screen mode and stale rules | Run the probes under a copy of the person's real profile, not the app's default |
| Allowing a command and leaving the sandbox are the same thing as in Claude Code | In Codex an `allow` also skips the question. The person's own rules let production tools run unasked. Found while writing the comparison table (12-23) | Write down what "allowed" and "excluded" each mean in the new app |
| A rule names a program | It matched the name at any path: `./keel` in a worktree ran outside the sandbox (0.178.0). **Found by the seventh review, after release.** The app's own rule checker hid it without one flag. The fix (each rule pinned to the shim's path, written per Mac) left a second hole: an allowed "read" command with an output flag could overwrite the pinned program (the eighth review). A hook that approved a permission request was a third: it let `$(…)` through | A security pass with the real app on the day the first rules file is written. For every allowed command: does any flag write a file? |
| An open session keeps its old skills after an update (doc, and the agent) | New skills arrive at the next message, new hooks at once; only the rules stay old (0.179.0, 12-23, through the app's server). A feature was approved, then not built | Measure before designing around a problem |
| Codex has no question tool | It has one, limited to plan mode unless a feature switch is on; and a second one from the model catalog that returns at once and that the model chose first (0.179.0, 12-23) | List the tools the real model is offered, not the ones the docs name |
| No command starts a cloud session | It had moved to another flag two versions earlier; only the release notes and source said so (12-24) | Read the release notes for the last months, not only the docs pages |
| A session's app will not update mid-work | Codex updated itself during a try, and a Mac had two versions at once (12-19). A start without a window stopped at "Update available" | Pin or note the version; switch the update question off in the launcher |
| Keel's rules reach every session | In a Claude Code session not started by Keel's launcher the start hook's text was cut to a preview and a file path (a 10,000-character cap). Nobody noticed for days; found on 12-16 only while asking how another app could get the rules | Compare the app's cap on a hook's text with the rules' size; read back what the model got |
| Claude Code's task list is always there | Newer models leave the task tools off unless a variable is set. The Mac in use had it set, so nothing looked wrong (01-01) | Try on a clean environment |
| A worktree can't limit a plugin to itself (docs) | It reads its own settings and the main checkout's (Claude Code, 12-17) | The worktree case, always |

## 2. Silent failures

None of these printed an error. Each was found by asking the app what it had loaded, or by a person noticing something missing. What to do about each is in the inventory's part; here they are together, because "the app said nothing" was the most common kind of trouble.

**Not loaded, no word:** hooks that aren't approved (and approval is lost at a change of an entry's position or any field; for a plugin's own hooks, at any change of the plugin, its version included); a hooks file with one key the app doesn't know, rejected whole; a manifest without its schema line, after which the app read the other app's hooks file; `commands/` and `agents/` folders; a project's config in a worktree whose main checkout wasn't trusted; a table for a permission profile the user's config doesn't define; a setting in one of two forms on the command line; the end of a named skill past the app's limit; a subagent's "read-only" key; the tools of an MCP server that took 14 seconds to start.

**Done, no word:** installing a plugin switched it on for the user, every time, in both apps; updating one deleted the old version's folder under an open session; tool names were cleaned, and two that cleaned to the same name both got a random suffix, so a guard that matches names could judge the wrong server; a failing hook let the call through.

**Not run, no word:** the end-of-turn hook after a failed turn (the master stayed "busy" for ever); the end-of-session hook when the window is closed; any hook for a second thread before its first turn, so a queued request went to the abandoned thread, though the builder's own probe had shown the opposite.

**Looked like something else:**
- **Any config override on the launcher's command line took the session off the app's shared server**, with a one-line warning at most (0.178.0, 12-17). The phone needs that server, and a trial run "with the shared server" didn't use it; it showed only because the user read the warning aloud.
- **Listing plugins reached a remote catalog** unless the marketplace was named: under the daemon each call hung to its 120 s limit and `keel update` sat for over 20 minutes. In the agent's sandbox the call failed at once, so no test saw it.
- **The app's variables leaked into the next session**: about 35 proxy variables pointing at a dead local port, and no colours. The user first blamed their usage limit. A dead proxy reads as "GitHub is down".
- **The daemon had been giving every session it started Keel's tokens**, through its own environment. Found only because of the proxy bug (12-21).
- **Messages "worked" in one direction only.** A Codex session on the second Mac had never sent a message: every try failed on a blocked host. It looked fine because the master was reading the session's log file directly.
- **`open`, `screen` and a terminal app all exit 0 when nothing started.** "Started" is now said only after the session itself claimed its ticket.
- **A command that printed nothing when nothing changed** left the user unsure it had run.
- **"Trusted" meant "nothing here to trust"** (Grok, 2027-01-02). Asked about a main checkout without any file for an agent, the app said trusted; the worktree, with Keel's files in it, was not, and the app's window never asks in such a checkout. Every test repository had been trusted by hand first. Test the refusal too, in an empty repository, and follow your own advice text once.

## 3. Found late, should have been checked early

- **The first real ticket in the app, on the second Mac (12-19):** every command asked for approval, approved commands still ran sandboxed, three hosts were blocked, two CLIs died on a local socket, the restart found no session. The tests had used the app's sandbox setting, never a profile like the person's. **Check: run one whole phase under the person's real settings, log the exact tool call the real model makes** (it called commands through a different tool than the fake model was offered), **and run every Keel command and a restart inside it.**
- **Restart was never tried against a real session** before the first ticket.
- **"Works with only this app" came after everything else** and became a rewrite of setup. Six messages still told a person with only Codex to use `--app claude`.
- **The inventory of what an app touches was found row by row**, when the user asked: skills, subagents, memory, tool names in shared texts, the allow list. The first comparison table was written from code and docs without running both apps, and had an error about the user's own profile. **Check: one measurement per app per row.** That is what `inventory-session.md` and `inventory-system.md` are for.
- **The cost of hook approval** appeared after the design for a project's plugins was chosen.
- **The Inbox** (needed by auto-mode, the master's reports and the board's "needs you") was not connected in the new app by setup until the user asked.
- **The second Mac had none of the settings made by hand on the first.**
- **A Mac one release behind:** a shared plugin list placed inside the shared profile would have stopped older Macs from receiving any profile edit. A review caught it. A rollback command looped 255 times in 10 seconds because the older release handed back to the newer one; the test had used the new script on both sides. **Check: run the oldest released reader, and the real older release, against the new records.**
- **The test suite replaced the real board daemon** (12-26): a throwaway home does not isolate launchd, the Keychain or ports. About ten hours without a daemon. **Check after any app test: the launchd job still points at the real install.**
- **The guard on where the CLIs may write was keyed on one app's environment marker.** The other app had none for a week. A new app has none until its marker is added.
- **Forty-one failures the first time the suite ran in a real terminal** (12-26): the test runner sets a colour variable there, and colour codes ended up in the app's config. **Check: run the suite from a real terminal early, not only from the agent's sandbox.**
- **Daemon surprises:** its PATH lacked the folder of a tool the restart needs; it kept the old scripts until restarted, so a fix looked broken; its restart request named no project and was refused on a Mac with two (the fixture had one).
- **Small things the first real try showed at once:** the card took a minute to appear and said "no sessions running"; the restart line the session printed had lost `--app`; the restarted window had no colours; later, the board's plugin table said "Claude Code only" for a plugin that worked in Codex through Keel's hooks, and the user had to raise it twice. Look at every screen during the try, not only at the session.
- **What the agent in the new app actually did on its first ticket:** it never offered to skip a phase, said plan mode was on when it wasn't and wrote that into its handoff, kept no task list, ran the research subagents again in both plan sessions, gave each subagent its whole conversation (a fifth of all input tokens), and stopped once mid-plan with no question. **Check: review the first real session line by line against the skills.**

## 4. Tests that passed wrongly

The rules that came out of them are in `testing.md`, section 3; each rule there is a test that once passed for the wrong reason (a "must not happen" test that could not happen in the agent's sandbox, a probe that only reported, a name filter that skipped the subtests, an object built by hand, a stand-in looser than the app, a test that lived off an earlier one's leftovers). Read that section before you write the first test, and again before you believe a green run.

## 5. Mistakes in how the work was run

What `decisions.md` ("How the work is run", "How to ask") doesn't already say:

- **An empty throwaway home hid what another app's settings do** (Grok, 2027-01-02). Grok follows Claude Code's plugin switches, hooks, allow rules and permission mode, so a design that loaded in an empty home loaded nothing on a real Mac, silently. **Give the test home the other apps' files as a real Keel Mac has them (installed for the user, switched off there) for every loading and permission test.**
- **Calling something broken, or impossible, from reading it.** A skill the user had used hours earlier; a cloud start that exists; a status line the docs said couldn't be drawn. Run it, or say "read only".
- **Several builders in one working tree:** one stashed the whole tree, one copied a stale backup over uncommitted work, they overwrote each other's temp files, a rename under a running builder broke a build. Give each its own files and its own temp folder, and snapshot the tree first.
- **A work-around made silently** when the sandbox refused a write. Say it; the user can do the write.
- **A removed command still in the instructions of sessions that were running.** Before removing or renaming a command, ask what open sessions still hold.
- **Following an interesting side problem** in a customer's project during a test of Keel.
- **The last fixes of a feature not reviewed at all**, after eight reviews of the rest.
