# Stage 1: researching the app

The research decides the whole work. For Codex, half a day of it found the four things that shaped everything after: hooks exist and carry what Keel needs; only the user can switch plan mode; session names are reachable only through the app's server; a plugin can't be installed for one project. Each was found by trying, not by reading.

Do this yourself. Don't ask the user what the app can do.

## 0. What the app is, and what waits on other people

Before the reading:

- **Which product, which surface.** An app can be an editor, a terminal agent and a cloud service under one name, and the name can change. Keel needs the one a launcher can start in a terminal window with a first message. When it is unclear which the user means, ask: that is theirs to say.
- **Is it on this Mac?** Check yourself (`command -v`, its usual folders, its version) before believing a note that says it isn't.
- **What needs an account, a workspace setting or an admin:** sign-in, cloud sessions, following a session from the phone, a paid plan. Ask the user at once who can switch these on. For Codex two of them were still waiting two weeks later.

## 1. Read the web, widely

Search, don't guess URLs. Read the pages themselves, not a search result's summary: facts taken from summaries were wrong more than once. Write down each link as you go.

| Source | What to take from it |
|---|---|
| **Official docs**: the CLI, configuration reference, hooks, plugins or extensions, skills or rules, project instruction files, MCP, subagents, permissions and sandbox, headless mode, worktrees, status line, remote and cloud, "coming from another agent" | The names: events, settings, flags, files, limits. If the docs exist as one file for machines, read that whole. Read the configuration reference whole; it is where switches show up that no guide names |
| **Changelog and release notes**, back some months | How fast things change, what was added lately (young features break), what moved. A cloud command had moved two versions earlier and only the release notes said so |
| **The CLI's own help**: `<app> --help`, each subcommand's `--help`, any `debug`, `doctor`, `config` or `features` command | Flags the docs lack. A command that prints what the app would load for a folder, or the prompt it would send, is the most useful thing to find: Keel's launcher can ask it before every start |
| **The source**, when public; the binary's strings when not | What a doc leaves vague: what exactly a hook receives, what a limit is, why something is skipped. Search for the error text you got. Before you write "the app can't", search here for a second mechanism: Codex's status line provider was found this way after the docs said "built-in items only" |
| **The issue tracker and the forum** | Known bugs and limits in the parts Keel relies on: hooks not firing, plugin settings ignored, sandbox surprises, headless gaps. Search each part's keyword. An open issue with no answer from the maker is a limit to plan around; a merged change that says "intended" ends a search for a bug |
| **The app's server or protocol**, if it has one | What can be driven from outside: list what is loaded, name a session, send it a message, read its state. Generated types, if the app prints them |
| **Projects that support several agent apps** | How they solved the same thing. Read their code for the new app, not their README |
| **The app's own plugin examples and marketplace** | The real shape of a manifest; what a working plugin declares |
| **The other apps' docs**, for the rows you compare | Whether a key means the same in both. A hook setting was assumed equal from one app's docs |

On projects that support several apps: Plannotator was the model for Codex. It has one core, a folder per app for what only that app loads and shared skills, and Keel took that shape. Look first at whether Plannotator already supports the new app and how (its plan review hook, its Inbox connection, its installer): Keel requires it. Then look at other tools that install into several agents (skill sets with one page of tool names per app, rule and skill syncers, MCP installers, session managers, message buses). Note for each what they do for hooks, for switching per project and for waking a session, and what they gave up on.

When a part of Keel would need a replacement in the new app (a task list, a message route), search for existing tools before designing one, and check the app's recent releases for the feature arriving by itself. For Codex's task list five tools were looked at and turned down, each for a reason that is now written down.

Read the official docs before any file on this Mac. A file shows one working example; the docs say what is allowed.

## 2. Measure on the real app

Everything that Keel will rely on is tried. The order that worked for Codex, whose first report came after about ten minutes and whose compatibility table after half a day:

1. **A throwaway home.** A temp folder as `HOME`, the app's config folder inside it (find the app's own variable for it, as `CODEX_HOME` is for Codex), a scratch git repository with one worktree. Never the person's config, not even to read a setting: copy what you need.
2. **Load Keel as it is**, unmodified, and ask the app what it sees. Do it twice: in a clean home, and beside the other apps' setup (a worktree with `.claude/settings.local.json`, `.codex/config.toml` and `CLAUDE.md`, a home with the other apps' folders). In ten minutes this showed for Codex that a key in Keel's hooks file made the whole file be rejected, and that commands did not load at all.
3. **A stand-in model**, so nothing needs an account (`testing.md`). If the app can't be pointed at one, say so at once: it changes how everything after is tested.
4. **A trial plugin**: a manifest, one skill, one hook per event that appends its input to a file, one MCP server that writes its folder and environment to a file. Install it the way a user would.
5. **One trial per part of the inventory**, smallest first. For each: what you did, what happened, the app's version, the date. Mark each route by which text reaches the model with its own code word (one at the start and one at the end of a text as long as Keel's rules), and read back which arrived.
6. **What needs a real window** (the full-screen app, its plan mode, its question dialog, its status line, a sign-in): a small kit the user runs in the scratch repository, which leaves its results in files you read: start scripts, the logging hooks approved beforehand in the throwaway home, a cleanup script, and a result table with a column per app and "not tested" written where that is true. Try the same in the apps Keel already runs in, when you propose to change something shared. Three sessions in the new app and two in the old were enough for Codex.

Always try these, whatever the docs say; each was different from the docs, or silent, in Codex:

- Does a hook that is declared but not approved, trusted or enabled run? How would anyone notice?
- Does changing a hook's text, its position in the list, the script behind it, or the plugin's version cancel an approval?
- When a hook fails (non-zero exit, a timeout, broken output), does the call go through?
- Does a per-project setting that switches a plugin on work in a linked worktree? When only the main checkout is trusted? From which config layer is each setting honoured, and which are dropped from a project's config?
- What does the model actually receive: is a long skill, rule or hook text cut, where, and is the cut marked?
- What happens on a bad value or an unknown key in a config, hooks or MCP file: an error, or the whole file dropped without a word?
- Which folders of a plugin are loaded, and which are ignored without a word?
- **What does the app load that was written for another app?** In a home and a checkout already set up for Claude Code and Codex: their hooks, settings, skills, MCP files, instruction files, a manifest at the plugin's root, a skills folder several apps share. Does anything then run twice, or run believing it is in the other app? And the reverse: is anything Keel would write for the new app read by Claude Code or Codex?
- Does an "allow" both skip the question and leave the sandbox, or only one? Does it match a program by name at any path? When two rules match, which wins?
- Which command shapes does a rule match: a pipe, `&&`, `$(…)`, a heredoc, a leading `VAR=x`, `cd x && …`?
- Through which tool does the **real** model run a command, and with which arguments? Does that path meet the rules at all?
- Which events fire for a subagent, when the window is closed, on an interrupt, after a failed turn, for a file edit, for an MCP tool?
- What does the app put into the environment of a command it runs (its session id, proxy variables, colour switches)? What of it leaks into a session started from there?
- Does a flag or a config override change how the session runs (a shared server, remote access, the session list)?
- What wakes an idle session from outside?
- Does the app update itself, ask about it at start, or keep two versions on one Mac?
- Is the session still reachable by id after its file was moved away and put back?

## 3. Write it down

Two places.

**`docs/apps-compared.md`: a new column in every table.** The file's own rules are at its top: every cell filled, `?` where nobody has looked, the mechanism named and not only "works", a need the new app brings that no row has becomes a new row filled for all apps. Add the app's version to the line at the top.

While you research, end each cell with how it is known, so a reader can tell a fact from a hope:

- **(measured, <version>)**: you tried it on the real app.
- **(session)**: seen in a real session the user ran.
- **(source)** or **(protocol)**: read in the app's code or its server's API, not tried.
- **(docs)**: read only.
- **(proposed)**: your design, nothing tried yet.

At first the column says what the app offers and what you propose. Nothing the first version relies on may stay at "(docs)". When a part ships, its cell is rewritten to what was built, as the other columns read (mark, then mechanism, then the file), and the tag goes. From then on a change to a feature changes its row in the same commit, for every app.

**`docs/<app>-support.md`: the research itself.** Shaped like `docs/codex-support.md`:

- Status block (stage, date, version measured, next, waiting on the user).
- "How it was checked."
- Summary: the three or four findings that shape the work, and the parts that need real work, in order of effort.
- One table per area with what Keel uses today, what the app has, what to do.
- "Settings and plugin files", one map of everything Keel would put in place for the app. Two tables:
  - **Plugin files**, a column per app: the plugin's manifest, the marketplace list, hooks, skills, MCP servers, rules. For the new app: its own file name, which other apps' files it accepts instead, and so whether Keel needs a new file at all. Run the app's own validator on Keel's real plugins, and its marketplace command on a copy of the repository, in a throwaway home. Passing a validator shows the form is right, not that the plugin works.
  - **Settings**, a row per need: a plugin on in one project only (also by a path to Keel's one shared copy); commands allowed, asked about and forbidden; the sandbox (its default, its profiles, the folders Keel writes, whether one command can be let out); which environment variables a command gets; the status line; folder trust; Keel's rules; updates. Each with the key, the file it goes in, who may set it (the person, a project, a flag), whether a worktree reads it, whether Keel already writes the same for another app, and how it is known.
- "Details worth keeping from the tests": the exact facts a later reader would otherwise measure again.
- "Not known yet": each with how it could be settled and who can settle it.
- Sources, with links.

## 4. Per feature, work out what Keel must write

For each row, from the answers (the marks are the table's; `flow.md`, stage 2):

1. Can the app do it as it is? **App**. Keel only writes its setup.
2. Does it do it another way? **Keel**, an adapter: find the one place in Keel where the apps differ (a launcher, an adapter module, a page of rules) and keep the rest shared.
3. Does it give an event at the right moment? **Keel**, a hook script. Check what the hook may answer: block, add context for the model, deny a tool, ask. Codex can block a prompt and deny a tool, but a hook can't make it ask.
4. Does it lack the tool but load MCP servers? **Keel**, a shared MCP server with the tool, written once for every app that lacks it, and never installed where an app has its own.
5. Can nothing inside the session do it? **Keel**, the daemon, reading the app's files or driving its server from outside.
6. Otherwise **Not needed** (another part covers it), **Partly** or **Missing** (say what; the user decides).

Write the mark, the mechanism and one line of why. Count the cells per mark: if most are daemon work, **Partly** or **Missing**, say to the user early that the app is a poor fit, before a plan exists.

## 5. Signs the research is not done

- A cell says "should", "probably" or "the docs say" for something the first version relies on.
- You have not seen a hook's real input.
- You don't know how the app's approval or trust of a plugin is lost.
- You have not run one session from start to end with Keel's rules loaded and read back what the model was sent.
- Nobody tried the worktree case.
- You don't know whether the app can run against a stand-in model.
- You don't know through which tool, and with which arguments, the real model runs a command.
- You have not asked who can switch on what needs an account or an admin.
