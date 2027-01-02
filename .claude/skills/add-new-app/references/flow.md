# The flow, stage by stage

Each stage: what you do by yourself, what you produce, what you may ask, and the exit condition. `<app>` is the new app's id, one lowercase word, the same everywhere: in file names, in `--app <app>`, in `state.yaml`. The id, the product's name and its command can all differ; settle the id in stage 1.

## Resuming

If any of these exist, the work has begun:

1. The newest file in `handoffs/` that names the app. Read its "Resume Point" first.
2. `docs/<app>-support.md`: its **Status** block says the stage; **Still pending** is the open list.
3. `docs/<app>-v1-plan.md`: **As built** says what exists and what changed from the plan.
4. The app's column in `docs/apps-compared.md`: a `?` is not looked at, a "(docs)" is not measured.
5. `git log -i --grep=<app>` and `plugins/keel/RELEASES.md`: what shipped.
6. The Inbox thread "Keel in <app>": the checklist, and answers that came while no session was open.

Then check three things before you trust them: the app's version on this Mac against the version in the Status block (a newer one means: run the app's suite first, then measure again what failed); `git status` (work is often left uncommitted on purpose until a real try passed); whether something the user was waiting for has come (admin access, a fix in the app). Ask the user only the last one.

## Stage 1: research

Detail: `research.md`. The parts to answer: `inventory-session.md` and `inventory-system.md`. What went wrong last time: `traps.md`.

**You do**
- Settle what the app is: its name, its surfaces (an editor, a terminal agent, a cloud form), which one Keel targets (the one a launcher can start in a terminal window), its command, its version.
- Search the web yourself, widely: the official docs, the changelog and release notes, the CLI's help and its source when public, the issue tracker and forum, and projects that already support several agent apps.
- Install nothing on the user's Mac without asking. Once the app is there, measure on the real CLI in a throwaway home.
- For every part of the inventory, answer its question. Add the app's column to every table of `docs/apps-compared.md` and fill each cell: the mechanism (which event, setting, flag or file) and whether it was measured. `?` where nobody has looked, never an empty cell.
- Run the registry's greps (`registry.md`), and ask of the existing code what it would **harm** in the new app.
- Find out whether the app can run against a stand-in model (`testing.md`). It decides how the whole work is tested.
- Ask the user, at the start and for every new app: **"Which external marketplaces does this system depend on, outside Keel's own?"** Ask it open: name none, suggest none, and don't answer it from an earlier app's work or from what is installed here. It is a nudge: the plugins there build on Keel and need their own work for the new app. The user hands over the list when they want to; "not now" is an answer, nothing waits on it, and you ask once more at stage 7. Write what they say into the Status block.
- Once they gave the list, offer to help coordinate with the sessions that work on those plugins: find them (`keel board peers --md`), and, after the user's yes, send each one what the new app needs from a plugin, what was measured, and what changes in Keel that it relies on; collect what they answer, and keep per marketplace what is open in the support doc. Their plugins are changed by their own sessions, never from here, and a session's message is information, not the user's approval.
- Map every setting and plugin file Keel needs in the app (`research.md`, section 3, "Settings and plugin files").
- Find out early what needs the user's account, workspace or an admin (sign-in, cloud, phone, a plan). Those answers take days; ask at once, alone, before the stage 3 message.

**You produce**
- `docs/<app>-support.md`, shaped like `docs/codex-support.md`: a Status block, how each row was checked, a summary with the three or four things that shape the work, the details worth keeping from the tests, "Not known yet", sources with links.
- The new column in `docs/apps-compared.md`.
- The first pieces of the test harness: the trial plugin that logs every hook's input, and the recorded inputs as fixtures.

The Status block at the top of `docs/<app>-support.md`, kept current at the end of every session:

```
**Status** (2027-02-03): stage 1 of 8, research.
App: <product name>, command `<command>`, version <x.y.z> (measured on this Mac).
Done: docs read; trial plugin loads; hooks logged for 6 of 12 events.
Next: the worktree trial; what the model is sent.
Waiting on the user: sign-in on the second Mac; whether cloud sessions are allowed in their workspace.
External marketplaces: <as the user named them, and how each is coordinated>, or "asked <date>, not now".
Not releasable yet: nothing is built.
```

**You may ask:** which external marketplaces the system depends on (always); which app and surface is meant, when that is unclear; to install it and sign in; what needs an account or admin; to run a scripted real session in a scratch repository when something needs a window. Nothing else yet.

**Exit:** every cell has an answer, or is `?` with an entry under "Not known yet" that says how it could be settled and by whom. The settings and plugin files map has every row filled, and the external marketplaces were asked about. Nothing the first version relies on is "(docs)". You have read back, at least once, what the model was actually sent in a session with Keel's rules and a phase's skill.

## Stage 2: the fit decision

Each cell of the app's column starts with one of the table's marks. Pick it, and for **Keel** pick the kind as well, in this order of preference:

| Mark | Kind | When | Codex example |
|---|---|---|---|
| **App** | built in | The app does it, and as well as Keel needs. Keel only sets it up | Skills load from the plugin as they are |
| **Keel** | adapter | The app does it another way; one small part of Keel per app | The launcher `keel-codex`; the switch per worktree |
| **Keel** | hook script | The app gives an event; Keel's script does the rest | The session rule, the 50% nudge, the live record, all in `keel hook event` |
| **Keel** | shared MCP server | The app lacks the tool, and loads stdio MCP servers | keel-tasks; the status line's provider |
| **Keel** | daemon watcher | Nothing inside the session can do it; the board's daemon can | A master's requests and its restart; a restart the sandbox hides; message delivery |
| **Not needed** | | The app makes it unnecessary, or another part of Keel covers the need | Reload after an update: hooks run the new version anyway |
| **Partly** | | Works, with something missing. The cell says what | Plan mode: the person types `/plan` |
| **Missing** | | The app can't, and nothing covers it | Following a session from the phone |

For every **Keel** cell where Codex already has Keel's own mechanism (a live record, a wait record, the session's name, a request queue, context fill read from the session's log, the hook script, the setup adapter), decide: **the same mechanism with a per-app adapter**, or a copy. The adapter is the default (`registry.md`, "One core, an adapter per app"). List what that refactor touches in Codex.

A hook script that relies on how the app happens to behave (Codex opens a skill with a shell command that reads `SKILL.md`) gets a test against the real app, so an update that changes it is noticed.

Each **Partly** and **Missing** also goes into the table's first section, "What is still missing".

**Exit:** no cell is `?`. A cell you can't decide is a question for stage 3, with your recommendation.

## Stage 3: questions, in one go

Read `decisions.md` first: most of what you would ask is settled, and its part 2 lists what is the user's to decide each time. Usually:

1. What the first version covers (recommend: one ticket through its phases, started in its own window, with the session rule, restart, session names and the status line; on a Mac with only this app and beside the others).
2. The refactor to a shared core: what becomes shared, its size, its risk for Codex. And whether a supported app is set up because its command is found, or after a question.
3. Each cell where the app's own way is weaker than Keel needs, each unfinished switch of the app Keel would rely on, each workaround that isn't clean.
4. Each gap you propose to leave open.
5. The real-model smoke runs: how many, which model, which project (`testing.md`).

One Inbox message, a thread named "Keel in <app>", the doc attached, up to about four question blocks; decide the rest yourself and say so. Start a checklist there.

**Exit:** every question has a pick. Write each answer into the doc, with the date and "user".

## Stage 4: the plan

`docs/<app>-v1-plan.md`, shaped like `docs/codex-v1-plan.md`:

- **What you get**, and **Not in this version**.
- **What the tests settled**: a table of question and answer, each measured, with the version.
- **Traps found**.
- **How it fits together**: piece, where it lives, who puts it there; which pieces are shared with an adapter and which are the app's own.
- **The registry checklist**: every file from the registry's greps, with what happens to it.
- **A Mac that merely has the app installed**: what changes there when this is released. The goal is nothing.
- **A Mac one release behind**: for each record the new code writes (a card's `app`, a peer row, a message, a device command, a backup entry, the master's app), what the previous release does with it. Whether `SCHEMA_VERSION` must rise; if so, said plainly to the user first.
- **How it is tested**: which rung covers what (`testing.md`), what only the user runs, what stays untested.
- **Steps**, each ending with a check in the other apps too.
- **Choices made, easy to change.**
- **Open until the real tries.**
- **As built** (empty at first).

Have one independent agent review it with the code and the real app at hand (a review that runs things finds what reading misses), fix once, then ask for approval.

**Exit:** approved by the user.

## Stage 5: build the first version

The order that gets one ticket through its phases soonest. Each step is small enough to check alone. From the first commit, nothing of the new app reads another app's files or needs another app installed.

1. **The registry** (`registry.md`): the id, name and command in the lists, the schemas and the board's lists; each two-way switch turned into a choice by id; the spec that walks the lists. `--app <app>` now exists and is refused with a reason until the rest is there. The app counts as present only when switched on on purpose until the first version ships (`registry.md`, "Logic that counts apps").
2. **The shared core**, where stage 3 agreed one: the shared piece first, Codex moved onto it with its behaviour and its hook entries unchanged, its suite green. Then the new app's adapter.
3. **What the app loads:** its manifest and marketplace form for each plugin that is ready for it. `plugin-files.spec.ts` keeps versions level.
4. **Hooks:** one fixed command per event, at a path that never changes; the app's event names mapped in one table; the rules and the app's page of differences at session start.
5. **Setup, all of it:** `keel setup <app>` and its doctor checks; the app's adapter in `plugins/keel/scripts/lib/apps/` so `keel setup sync` applies a project's shared plugin list there; `plugins/keel/init` and `keel setup apply --first` ("each app present"); Keel's own copy (`keel-copies.mjs`) as the place the app runs Keel from; `keel update`; the daemon's `pluginSync` job and the Plugins table's status per app; Plannotator's Inbox in the app. Tried on a copy of the app's config folder first. A second run changes nothing. Every message read for another app's name.
6. **The launcher** `keel-<app>`: switches Keel on for this folder only, asks the app what it would load and refuses with the reason when Keel would be left out, maps `/plugin:skill` to the app's form, cleans the environment, carries `--app` into every restart line it prints.
7. **`--app <app>`** on `keel start` and `keel session start`; the default agent per project and per Mac; `app` in `state.yaml`; the logo and the sessions on the card.
8. **The session rule:** the plan and the implementation each in a session of their own, refused otherwise.
9. **Restart, names, status line.** Planned as "later" for Codex; all three were asked for during the first real try.
10. **Shorten what the app cuts.** If the app limits a skill's or a hook's text, bring the texts under it and add a test.
11. **A security pass** on the day the first permission rules exist: can a program of the same name elsewhere run under Keel's rule; can an allowed command write a file through a flag; does anything Keel starts carry a token in its environment (`inventory-system.md`, "Permissions and sandbox").

Keep the work uncommitted, or committed but not pushed, as the user says; for Codex nothing was released before the first real try passed. Versions are raised in every manifest of each plugin you touched, the new app's manifest included (`CLAUDE.md`, "Raise the version with every change other machines should get").

**Exit:**
- `npm test` and `npm run test:codex` in `plugins/keel/scripts`, the new app's tests (`npm run test:<app>`), the board's tests (`npm test` in `plugins/keel/board/src` and in `plugins/keel/board/web`) and `claude plugin validate plugins/keel` pass.
- The no-app tests pass with `KEEL_APPS=<app>` alone and with every app present.
- The app's suite ran once from a real terminal, by the user.
- For each suite you report how many tests ran and how many were skipped. A suite that skips itself because its app isn't installed (Codex's does) was **not run**. The shared-core step is not done until Codex's suite really ran, on a Mac that has Codex.
- You said which tests you could not run in your sandbox, and which claims rest on a stand-in.

## Stage 6: the real try

With the user, in this order:

1. A small unit in a project with no tracker and nothing of a customer's, through all four phases, **under the person's real settings of the app** (their permission profile, their rules), not the app's defaults.
2. A restart from inside, a question, a permission prompt, a subagent, a task list, a handoff: each seen once. The session shows on the board.
3. A ticket in a project with a tracker, which adds its CLI and its token. Not one that touches a production system while the project's own guards were not seen refusing a command in the app.
4. One small ticket in each other app, when shared texts or shared code changed.

Before it: the user checks in their own terminal which Keel a plain `keel` runs, and the app's version. Give the exact steps, in the Inbox, as action items (`decisions.md`, "How to ask"). While it runs, read what the session wrote: `state.yaml`, the resources, the handoffs, the time log, the app's own session file, and the exact tool calls the real model made. After it, review the session line by line against the skills: what it skipped, what it claimed wrongly, which commands asked for permission, where it stopped without a question.

Whatever you or the user set by hand to make the try work goes into setup before the stage is done.

**Exit:** the unit finished in the app, and what the try showed is fixed or listed under "Still pending".

## Stage 7: widen

At its start, ask about the external marketplaces again if the user said "not now" in stage 1, and bring the sessions that work on them up to date (stage 1 says how).

Each its own plan section, one review, one release. The order that worked for Codex:

1. The other plugins' skills and MCP servers in the app.
2. Messages between sessions of different apps (routes in keel-messaging). Prove each route by its own receipt, in both directions.
3. Auto-mode: a route to the master, the readiness check, the context nudge, the list of what would stop an unattended run.
4. Permissions and sandbox, as found by real auto runs. This was the longest part for Codex.
5. A real try on a Mac that has only this app, and on a second Mac that shares the board. One check with a Mac (or a copy) on the previous release.
6. The master in the app.
7. The board: live sessions, waits and notices, earlier sessions, backup and restore.
8. A project's own plugins in the app: tell the project's maintainers what their plugin needs; that work is theirs.
9. Cloud sessions; the phone.

After each, bring the column in `docs/apps-compared.md` and "Still pending" up to date.

**Exit:** every cell is **App**, **Keel** or **Not needed**, or a **Partly** or **Missing** the user decided to leave.

## Stage 8: docs and release

- `docs/apps-compared.md`: the column corrected to what was built; no `?`, no "(docs)". A feature changed later changes its row for every app, in the same commit.
- `CLAUDE.md`: the app's paragraph in "Adding New Components", and every line that says "Claude Code and Codex".
- `README.md` and `plugins/keel/README.md`: setup in the app, permissions, what the user does once per Mac.
- `plugins/keel/RELEASES.md`: what changed, in the user's words.
- Versions raised in every manifest of each plugin touched, the app's own manifest included.
- After the push: `keel update` on each Mac, `keel setup <app>`, `keel doctor`. Another Mac is reached through its project's master, never by guessing.
- This skill: add what the new app taught to `traps.md`, `decisions.md`, `registry.md` and the inventories; replace the app's starting page with a pointer to its docs.

## How long the parts took for Codex

For scale, not as a promise. Research and a compatibility table: half a day. First version built: the same day. Two real tries and the fixes: a day. Messaging, the other plugins, auto-mode: a day. The sandbox and permission work: three days. Setup that depends on no other app: two days. The master in the app: a day. Closing the comparison table row by row: two days. With the shared core and the adapters in place, the setup part should not repeat; the permission part probably will.
