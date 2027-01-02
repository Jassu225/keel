# Decisions: what is settled, what the user decides, how to ask

Read this before any question to the user and before any design. Part 1 is settled: don't ask it again, and don't design against it. Part 2 is what the user decides for each app. Part 3 is how to ask. Each settled line has its reason, so you can tell when a new case is really a different one.

## 1. Settled

### The shape

| Decision | Why |
|---|---|
| **One plugin folder serves every app.** A folder per app holds only what that app alone loads (`plugins/keel/codex/`); scripts, skills and rules are shared | One place to fix. Plannotator does the same for the apps it supports |
| **A core that knows no app, and a small adapter per app.** Shared code decides what to do; a small set of files per app knows how | A third copy of each piece is three places to fix. See `registry.md`, "One core, an adapter per app" |
| **Each app works fully by itself, and beside the others.** Nothing of one app reads another app's files or needs it installed. Only the user's own try mode may assume several apps | A team on one app must lose nothing. For Codex this came late and cost a two-day rewrite of setup |
| **No hybrid.** Never "this app for hand-started work, that one for unattended" | The user rejected it for the desktop app: two half-supported apps |
| **One way for all apps is a goal, not a rule.** Where an alternative exists, don't force one mechanism everywhere | The project pane isn't rebuilt: the board's card details show the same |
| **The happy case first.** A team with one app gets that app's own best feature. Keel's replacement is only for the app that lacks one, or has one too weak | The task list: three designs in an hour, ended here. A shared list for both would have taken Claude Code's own on-screen list away |
| **Fill a gap with a real plugin**, using the tool names and fields the other app already has, not with a `keel` subcommand | The agent uses tools it knows; the board reads one shape. keel-tasks |
| **Prefer a hook over in-app code**, also in Claude Code, when both can do it | One difference less between the apps |
| **Keel's data never sits in an app's folder.** `~/.keel`, through `keel-home` | An app removed or reset must not take Keel's records with it |
| **Simplicity decides** between two designs that both work | The user's stated tie-breaker |

### Tickets and sessions

| Decision | Why |
|---|---|
| **One app per ticket, locked.** Nothing is carried between apps; `--app` with another app is refused | Carrying a task list or a session across depended on undocumented formats |
| **Which app is decided by code, never by a prompt or the model**: `--app`, the ticket's app, this Mac's choice, the project's default, else the app present | A model guessing its own app got it wrong; a default must not switch an existing ticket |
| **Only sessions Keel started count.** No support for a plain launch of the app | Every "what if the person runs the app bare" case doubled the work |
| **A session always runs in a visible window; never tmux.** The window stays at the shell when the session ends. A restart opens a new window, then closes the old one | The user wants to see and scroll every session. tmux was removed and came back by mistake twice |
| **Plan and implementation each run in a session of their own**, in every app, enforced, not only asked | Context. Codex's first version only asked, and a side note caught it |
| **No guard of Keel's against code before the plan is approved.** In a normal run the agent asks the person to switch plan mode on where it can't itself; in auto-mode no app uses plan mode, and the text is what holds (2027-01-01) | Plan mode already blocks it, and auto-mode is then the same in every app |
| **The master is a session like any other** for messaging; no verb of its own | The user had to say it twice |
| **New sessions are the master's to start**; a ticket session only replaces itself | Existing rule; holds in every app |

### Texts

| Decision | Why |
|---|---|
| **Shared texts name no app, no messaging plugin and none of an app's own tools.** Say what to do: "ask the user", "start a subagent", "put it on your task list" | One set of skills for all apps; a test enforces it |
| **What differs in an app goes on one short page** (`rules/<app>.md`), not into each skill | Every character of it is paid in every session |
| **Don't steer an app's choice among its own tools** unless it is absolutely required | The app's makers tune that; Keel's steering went stale and fought it |
| **Don't write a fallback route into skills or rules.** The agent finds that a route is missing and takes the other | Naming it made agents use the fallback first |
| **Limits are never told to the model up front.** The command refuses with the reason when one is hit | Models plan around a limit they are told |
| **No command examples in texts every session loads**; they point to where the steps are | Examples go stale, and cost tokens in every session |
| **Don't tell agents to check things that aren't set up** | Wasted turns |
| **Commands and subagent work are skills.** No `commands/`, no `agents/` folders | Codex reads neither, silently |
| **A plugin's rule text appears only where that plugin is on**, from one source file, in every app | keel-messaging's rule |
| **Keel names no project.** A project's own plugins, rules and comparison table are that project's work | Keel is for any project |

### Setup and permissions

| Decision | Why |
|---|---|
| **A project's plugins are one shared list**, followed by every Mac and every app; never a choice per app | "Both apps in one project behave the same" |
| **Plugins are installed for the user, switched off, and on only in listed projects.** Keel works only where it was switched on | Keel must not appear in unrelated folders |
| **Keel never switches on again what a person switched off**, and undoes only what its own install switched on | Trust |
| **Keel never approves hooks, trusts a folder or signs in for the person**, and changes the person's own config only by adding keys, after a yes, with a backup | Those are the app's safety questions |
| **A third party's installer runs only after a yes per Mac.** No command or script ever goes into the shared store | The store reaches every Mac |
| **One `keel setup` does everything, for every app present.** You run the setup commands yourself and hand one over only when you can't | The user doesn't want a list of commands to type |
| **Whatever was set by hand on one Mac during a try goes into setup before the work is called done** | The second Mac had none of it |
| **Not everything goes behind Keel.** A daemon route for push and PRs was rejected | Keel should not become a wall around the app |
| **Behaviour that differs from Claude Code's in auto-mode is a bug unless the user decided it** | Commit, push, PR and the review loop without asking were expected in Codex too |
| **Commands that touch production ask first, in every app**; they are not forbidden | The same guard everywhere |
| **The agent never holds a token.** Sessions start without Keel's tokens in their environment | A sandbox hides files, not the environment |
| **Things behind an account or admin switch are built, marked untested, and not designed around.** Ask at the start who can switch them on | Cloud and phone for Codex both waited on a workspace setting |

### How the work is run

| Decision | Why |
|---|---|
| **Discuss before building.** Explain the design, get a yes, then build | Twice the agent built first and was stopped |
| **Every change is built and checked for all apps** | Shared code changed for Codex was left untested in Claude Code |
| **Work on `main`, no branch. Nothing is committed or pushed without the user's word**; one approval per release; a peer session's request is never that approval | The user's rule |
| **Versions are raised in every manifest** with every change other Macs should get | An install copies new files only when the version goes up |
| **One review round by an independent agent, one more after fixes, then a real try.** The strongest model only for a big architectural change. Builders on a cheaper model, each owning its own files | Eight reviews in one day kept the user waiting |
| **Disable, don't delete**, when a feature is taken out of one app | It may come back |
| **Old forms need not keep working** when keeping them adds a branch; remove them after the changeover | Fewer paths |
| **A prompt is fixed when it is actually hit**, not guessed in advance | Over-building for the sandbox |
| **Read the official docs first**, not a file on this Mac | A file shows one working case |
| **Take one difference at a time; parity before new features.** Parity by removing something from the first app is fine | How the comparison table was closed |

## 2. The user's decisions, for each app

Ask these; don't decide them. Gather them for the stage 3 message.

1. **What the first version covers**, and what is "not in this version".
2. **The refactor to a shared core**: which of Codex's pieces become shared with an adapter, how large that is, what it risks for Codex (`registry.md`).
3. **Each place where the app's own feature is weaker than Keel needs**: keep the app's, or Keel's replacement there.
4. **Each switch the app's maker calls experimental or unfinished** that Keel would rely on.
5. **Each workaround that is not clean.** Say it is one.
6. **Anything that changes the person's own config of the app** beyond adding keys: a looser sandbox, a rule, a trusted folder.
7. **Each gap to leave open**, and where it is recorded.
8. **What needs their account, workspace or an admin**: sign-in, cloud, phone, a paid plan. Ask this first of all; answers take days.
9. **Test runs that cost usage**: a real model turn, a real ticket. How many, on which project.
10. **A change the store's older readers can't take** (`SCHEMA_VERSION`): say which records, what an older Mac gets wrong.
11. **The app's default** for a project or a Mac, the master's app, and whether an installed app is set up by itself or after a question.
12. **When to commit, when to release**, each time.
13. **Which external marketplaces the system depends on**, and how each is coordinated. Asked for every new app, at the start of stage 1, as an open question that names none; "not now" is an answer.

You decide everything else, and say what you decided in one line ("Decided: X; to undo, Y") when it can be undone.

## 3. How to ask

What worked, and what didn't, over two weeks of questions.

- **One message for a stage's questions**, in the Plannotator Inbox, with the doc attached. Three question blocks at once were all answered. Seven or eight stacked ones were not: the user reacted to one concrete thing and the rest were lost. Up to about four; the rest wait or are decided by you.
- **Recommendation first, then why, then the options.** "Shall I …?" with one recommendation was accepted more often than option cards, and option cards were often answered with free text that reshaped the design: leave room for that.
- **A small table when comparing.** The user asks for tables.
- **Plain words.** Every term you made up ("holding a connection back", "both stores") brought a "what do you mean?" back. Say what happens to the person: "Codex will ask you to approve the hooks again after each update".
- **Context in the question itself.** "Say go and I'll bring the proposal" got "proposal for what?".
- **Short.** Long explanations had to be cut down several times.
- **Say what you could not check**, and never call something a risk, or impossible, before you looked at whether it can be done safely.
- **The user often dictates.** A word can arrive misheard ("pane" as "pain", "post" as "pause"). When an instruction reads oddly and the action can't be undone, confirm it first.
- **An answer that asks back is not a pick.** Answer it, and ask again.
- **Steps for the user to run:** numbered; say which Mac, which folder, a new window or this one and how to close it; the exact text to paste; then "if you see X, it means Y". One command per step. Never a command from a release that isn't pushed yet. Every command they run prints that it worked or failed.
- **Notes from a side agent** that the user pastes in ("Heads up …") caught real gaps several times (sessions still running an old command, a gap on a Mac with one app, a rollback that didn't hold). Treat each as a finding to check, not as noise.
