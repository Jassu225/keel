# KS for any project, and several at once: design proposal

Status: **design agreed; step 1's four pieces built, acceptance run open** (see
Decisions and Progress at the end). Written 2026-11-28 from three read-only
surveys (the `ks` plugin; `ks-flow`, `ks-master`, `ks-browser`; Plannotator
0.29.7 as installed). File references come from those surveys; the ones marked
✓ were re-read by hand.

## The three problems

1. **Hard-coded to KarmaSuite.** Product names, paths, the build recipe, stack
   rules and domain skills sit inside the generic workflow plugin.
2. **One project at a time.** One config key holds the project, one daemon
   tracks it, the store has no project level.
3. **Hackery.** The config store, the shims, the plugin-root resolver, the
   per-worktree settings copies and a 1,649-line setup script exist mostly to
   work around choices 1 and 2 forced.

They share one root cause: **"the project" is a value configured once per
machine** (`ks.KS_PROJECT_ROOT_PATH`, resolved by `ksc_project_root`,
`plugins/ks/scripts/lib/ks-config.sh:110` ✓). Plannotator has no such value. It
computes the project from git every time, and that single difference is why it
needs no per-project setup, no settings copies and no resolver.

## What is already fine

Worth saying first, because the change is smaller than the hit counts suggest.

- Ticket start, workflow lookup, the status line, the time-log hook and the
  Linear, Slack and Grain CLIs already take the project from the current
  folder.
- The Linear CLI reads the team from the ticket id. `KAR` is not hard-coded in
  code, only in examples and two prompts.
- ks-flow already derives a data folder per repo, its hooks and CLI already
  pick the project from the current folder, and PocketBase rows already carry
  a `projectKey` column.
- Of roughly 300 "karmasuite" mentions in `ks`, most are wording in prompts
  and examples. Behaviour is concentrated in about a dozen files.

## Design

### 1. Project identity: computed, never configured

A **project** is a git repository. Its worktrees belong to it.

- **Root**: the main checkout, found from the git common dir of the current
  folder. Same rule as Plannotator, so a card and an Inbox thread always agree
  on which project they are in.
- **Identity and location are two things.** *Which project this is* is shared
  by every Mac. *Where it sits on disk* is a fact about one Mac, like its
  hostname. Today the two are mixed: the store has no project at all, so every
  Mac's checkout counts as the same project simply because nothing says
  otherwise.
- **Id**: a generated id (`karmasuite-k3f9x2`: a readable start for people, six random characters), created once and kept in the
  shared store as `projects/<id>`. It is not derived from the path or from a
  remote, so it survives a moved folder, a renamed repo and a changed remote.
- **Matching**: the project doc lists the remotes it is known by, normalised
  (`github.com/owner/repo`, ssh and https forms alike). A checkout is
  recognised as the project when **any** of its remotes is on that list
  (recognised, not joined: joining takes the command in section 1a). Remotes are how a Mac
  *finds* the project, not what the project *is*.
  - This repo shows why one remote cannot be the id: it has `jassu` and
    `origin`, two addresses for one project. Both go on the list.
  - A fork matches through its `upstream` remote, so your fork of a team repo
    is the same project.
- **Location**: each Mac keeps its own `id → folder` map (its device record
  and a local file). Two clones of one repo on one Mac are two folders of one
  project.
- **Linking by hand is the exception.** `ks-project add --id <id>` covers a repo
  with no remote, or one whose remote is not on the list yet. A merge command
  (not built; it comes with the board's multi-project work) retags the cards
  if two Macs registered the same project separately. Neither is needed in
  the normal case.
- **Until the board's store holds the project list** (step 3), `add` cannot
  look an id up, so each Mac would generate its own for the same project.
  Two rules cover the gap:
  - Nothing shared carries the id before step 3: no card id, no bucket
    folder, no time-log name. A local id can still be replaced without a
    migration.
  - `add` prints the command for the other Macs (`ks-project add --id <id>`).
    A Mac that did not use it is brought in line when step 3 arrives: on a
    remote match with a different id, it takes the store's id before its
    first write.
- **One implementation**, in TypeScript, with a one-line shell entry
  (`ks-project id|root|show|is`). Today the root is resolved in three places
  (shell, `lib/env.ts`, ks-flow's `ksconfig.ts`) plus once inside every shim.

### 1a. What makes a folder a project: you say so, once per Mac

The plugins are installed for the whole user account, so they load in every
Claude session, in every repo. Working out *which* project a folder is must
never decide *whether* it is one. Otherwise any repo Claude is opened in (a
client's, a personal one) would get a card, its session records would go to
the shared store, and its transcripts to the backup bucket.

- **A folder is a project only after `ks-project add` is run in it**, once
  per Mac. Nothing registers by itself: not a first session, not a matching
  remote, not an installed profile plugin.
- **In every other folder the plugins do nothing**: no hook output, no time
  log, no card, no backup, no rules added to the session. The commands and
  skills are still listed, as for any user-wide plugin.
- **`ks-project add` says what will leave the Mac before it does anything**:
  which board store the cards go to and which bucket the transcripts go to.
  The board and the backup are each a per-project switch, so a project can
  use the workflow and stay off the board, or be on the board with no backup.
- **A matching remote only answers "which project is this".** On a second
  Mac, `ks-project add` finds the project that already exists in the store
  and joins it; without the command that Mac does not join.
- **`ks-project remove`** stops tracking on this Mac. Cards and backups
  already in the store stay until removed there.
- The registered list is one local file per Mac (`projects.json` in the data
  folder), which is also what every hook checks first, so the check costs one
  file read.

`KS_PROJECT_ROOT_PATH` is removed. Every reader of it (about 20 call sites in
`ks-setup`, the quality gate, `keel worktree remove`, the launchers, ks-flow's
bootstrap and daemon) asks "which project is this folder in?" instead.

### 2. Project profile: everything KarmaSuite-specific moves out of the core

The core plugin keeps the generic 10-phase workflow. What is specific to one
project becomes a **profile**: one small declarative file plus optional
content.

```yaml
# project.yaml (sketch)
name: KarmaSuite
worktree:
  dir: ../karmasuite-worktree          # default: ../<repo>-worktree
  copy: [apps/www/.env, packages/prisma/.env, CLAUDE.local.md, .mcp.json]
  setup: [pnpm install, pnpm build --filter ..., pnpm hypertune:generate]
quality:
  globs: ["**/*.ts", "**/*.tsx"]
  format: pnpm prettier --write
  lint: pnpm eslint --fix
  typecheck: pnpm tsc -p apps/www
tracker:
  kind: linear
  workspace: karmasuite                # picks the token; see section 4
  pr_closes: "Closes {ticket}"
slack:
  review_channel: C051A3TSM5K
  release_channel: C087VMGSD6X
knowledge:
  path: ~/git/ks-docs
rules: [rules/karmasuite.md]
deploy: {main: main, live: live}
```

Where each current piece goes:

| Today, inside `ks` | Becomes |
|---|---|
| `create-worktree`: pnpm, six named packages, env file paths, `karmasuite-worktree` | `worktree:` in the profile; the script runs whatever the profile lists |
| Quality hooks: pnpm, `apps/www`, only `.ts`/`.tsx`; gate = "is this the configured root" | `quality:` in the profile; **no profile, no quality hook** (today an unset root means "run in every repo", `quality-files.sh:18-25` ✓) |
| `rules/ks-rules.md`: generic rules mixed with Prisma/tRPC/GL rules, injected into every session | generic half stays in core; stack half becomes a profile rules file |
| Skills `add-page-ai-chat`, `create-report-agent`; Neon branch guard; Slack channel ids; `deploy.sh` main→live | profile content |
| `~/git/ks-docs` in five commands | `knowledge.path`; commands say "the project's knowledge base" |
| `workflow/jaswanth/…`, `KAR-123`, `linear.app/karmasuite` in prompts | neutral examples |

A registered project (section 1a) **without** a profile still works: the
workflow, time tracking and the board need nothing. Only the worktree recipe
and the quality hooks need to be told what to run.

Where the profile lives is decision 2 below.

### 2a. Split by module: one plugin per integration

The config keys are already grouped per tool (`linear`, `slack`, `grain`,
`gcs`) with a note that a CLI may later move into its own plugin. This does
that.

| Plugin | Holds | Depends on |
|---|---|---|
| `ks` (core) | the 10-phase workflow, worktrees, `state.yaml`, time tracking, status line, project pane | nothing |
| `ks-linear` | the `linear` CLI, `/linear`, its skill, its token | nothing |
| `ks-slack` | the `slack` CLI, `/slack`, message templates, its token | nothing |
| `ks-grain` | the `grain` CLI, its skill, the recording-watcher agent | nothing |
| `ks-flow`, `ks-master`, `ks-browser` | as today | `ks` |
| profile plugin (e.g. `ks-karmasuite`) | one project's recipe, rules, skills, guards | `ks` |

Three rules keep the split from adding machinery:

- **Integration plugins are leaves.** Each is complete on its own (CLI, skill,
  config, token) and useful without the workflow. The core never reads a
  file inside one; it calls the command by name, the way Plannotator's hooks
  call `plannotator`.
- **The core talks to sources, not products** (section 2b). The profile lists
  a project's sources; the workflow uses whatever each one offers and skips a
  step no source can do. A Microsoft Teams or Jira plugin would be another
  leaf answering the same few calls; none is built until one is needed.
- **Choosing per project happens in the profile, not in Claude's plugin
  switches.** Claude's per-project switch lives in each folder's
  `.claude/settings.local.json`, which a new worktree does not have, so using
  it brings back the copy-into-every-worktree step. Plugins are installed
  once; the profile says which ones a project uses, and a plugin's hooks do
  nothing in a project that does not use it.

Cost: more versions to raise and release, and the small config reader is
copied into each leaf (kept equal by a test) instead of shared.

### 2b. Sources: where a project's work comes from

The goal in the owner's words: many projects, any number of Macs per project,
a different setup per project, and the ability to choose the sources the
workflow finds work in.

| Project | Sources |
|---|---|
| KarmaSuite | Linear, Slack, Grain |
| KS plugins (this repo) | no external source: `docs/backlog.md` and what the user says |
| some later project | e.g. Microsoft Teams in place of Slack, once such a plugin exists |

A **source** is anything a unit of work, or the context for one, can come
from. The profile lists a project's sources:

```yaml
# KarmaSuite                         # KS plugins
sources:                             sources:
  - linear                             - backlog: docs/backlog.md
  - slack
  - grain
```

- **Two sources are built into the core and always on:** `backlog` (a
  markdown file in the repo; an entry's bold lead sentence is the title, and
  the entry is removed when the work ships, as the file's own header says) and
  `prompt` (what the user says). A project with no profile has exactly these.
- **Every other source is a leaf plugin** (section 2a). It tells the core
  what it can do, and the core uses only what is offered:

  | Ability | Used for | Linear | Slack | Grain | backlog | prompt |
  |---|---|---|---|---|---|---|
  | start a unit from an item | `ks start <item>` | ✓ | ✓ (a thread) | | ✓ | ✓ |
  | give context to Phase 1 | user-context | ✓ | ✓ | ✓ | ✓ | ✓ |
  | report an item's status | the card's ribbon | ✓ | | | ✓ (still listed or not) | |
  | take updates back | status change, review request, release note | ✓ | ✓ | | ✓ (remove the entry) | |

- **The workflow never names a product.** Phase 1 says "ask each of the
  project's sources for context on this unit". The PR step says "post the
  review request to the project's sources that take updates". With no such
  source the step is skipped, not failed.

**What this changes underneath.** Today a unit *is* a Linear ticket:

- `state.yaml` requires a `ticket:` block with Linear's fields, and Slack
  thread fields are required inside it (`ticket-state.schema.json`).
- The unit's id, the worktree name, the branch name and the card id are all
  the ticket key.

Proposed:

- `state.yaml` gets a generic `unit:` block: `id`, `title`, and `source`
  (`kind`, `ref`, `url`). The Linear fields stay, as that source's own data.
  Existing files with `ticket:` keep working: the reader accepts both.
- The unit id is the source's own reference when it has one (`KAR-123`),
  otherwise a short slug of the title (`shared-board-listeners`), checked for
  uniqueness within the project.
- `ks-start-ticket` becomes `ks start <item or text>`. Each source says which
  references it recognises (Linear: `ABC-123` and its URLs); anything
  unrecognised is the user's own words.
- "Closes KAR-123" in a PR is written only when the unit came from a source
  that closes items that way.
- The board shows a source's ribbon only on cards that have one.

**Per project or per person.** Sources also decide where some of today's
board-wide settings belong:

| Setting today (one for the whole board) | Becomes |
|---|---|
| Backup bucket | per project |
| Briefing (Slack messages that need you) | per chat source: it runs for the workspaces your projects use, and each item links to its project when it can |
| Notes, reminders, master device | stay per person |

**First test of all this: the KS plugins repo itself.** It has no tracker, no
chat and a backlog file, so running a backlog entry through the workflow here
proves the core carries no KarmaSuite, Linear or Slack assumption.

### 2c. Core, batteries and outside tools

**Three tiers.**

| Tier | What | Chosen by |
|---|---|---|
| Core | `ks`: the workflow, worktrees, the state file, time tracking, the two built-in sources (backlog, prompt), pull requests through `gh` | always on |
| Batteries | ours, opt-in: `ks-linear`, `ks-slack`, `ks-grain`, `ks-browser`, a profile plugin; `ks-flow` (the board) is opt-in per person rather than per project | the project's profile |
| Outside | anyone's CLI, MCP server or plugin: a Teams CLI, a Jira MCP, a company's own tool | the project's profile, by describing it |

**The start step today** (`ks-start-ticket.ts`, 556 lines ✓) is tied to both
products: it imports Linear's SDK, accepts only a Linear ticket or URL, reads
the ticket's attachments to find a Slack thread, asks for a Slack link when
there is none, and names the workflow folder after the Linear user. In the
new shape the start step does five things and names no product: find the
project, name the unit, make the worktree, write the state file, start the
session. Fetching the item's content moves into Phase 1, inside the session.

**How an outside tool plugs in: by description.** The workflow is carried
out by an agent, so for most of it a source needs no code, only instructions
the agent reads. A source is one small entry:

```yaml
sources:
  - name: teams
    use: >                       # read by the agent in Phase 1 and at each step
      Messages live in Microsoft Teams. Use the `teams` MCP server:
      `search_messages` for context on a unit, `post_message` for the
      review request (channel "Engineering").
    can: [context, updates]      # which abilities from section 2b it offers
    # optional, only for what runs without an agent:
    recognises: 'https://teams\.microsoft\.com/.*'
    get: teams-cli item {ref} --json    # prints {title, body, url, status}
```

- **Described only** (`use` + `can`): enough for context in Phase 1, for
  starting a unit from an item, and for sending updates back. Works with any
  CLI or MCP server the session can reach. Nothing to install on our side.
- **With a command** (`get`, `recognises`): needed only for the two places
  no agent is running. The board's daemon cannot call an MCP server, so a
  card gets a status ribbon only when the source has a command that prints
  status. And `ks start` can name the unit from the item's title before the
  session exists.
- **Our own batteries are the same thing, pre-written.** `ks-linear` ships
  this entry inside the plugin, so a profile only writes `- linear`. There is
  no private path that only our plugins can use.

What an outside source cannot get without a command: the card ribbon, and
being started from the board.

### 3. ks-flow: one daemon, one board, many projects

Following Plannotator's rule: *the project is a label on the row and a
filter, never a separate store.*

| Part | Today | Proposed |
|---|---|---|
| Daemon | one launchd job, one `project.conf`, project held as module constants across ~3,000 lines of `src/daemon.ts` | still one launchd job; a list of projects, each a `ProjectContext` object passed to the jobs |
| Which projects | the configured one | only those added by hand on this Mac (`ks-project add`, section 1a); removable on the board |
| Data folder | one per repo, holding the daemon build, the board build and the device record too | one per Mac; `projects/<id>/` inside it for per-project state |
| Device record | one `projectPath`, one `worktreePaths` | `projects: {<id>: {path, worktreePaths}}` |
| Cards | `workUnits/{ticket key}`: two projects with the same key overwrite each other | `uid = <project id>~<unit>`, plus a `projectId` field on cards, backups, runs, reminders, commands |
| Store layout | flat collections, `projectId` ignored (`firestore.ts:6-8` ✓) | still flat; new `projects/<id>` collection (name, known remotes, colour, phase model) |
| Backup bucket | `<prefix>/<unit>/…` | `<prefix>/<project id>/<unit>/…` |
| Board | one "Tracked project"; columns = union of all cards' phases | **a project switcher in the header; the board shows one project at a time, exactly as today** (owner, chat, 2026-11-30; decision 13). No "all" or "several" view, no project chips |
| Device commands | `start-ticket KAR-123` runs in *the* checkout | optional `--project <id or name>`; needed only when the device tracks more than one |
| Time logs, task-list ids, peer names, shared-memory folder | keyed by ticket, branch or folder name: silent collisions | prefixed with the project: its id in file and folder names, its short name where a person reads it (peer names) |
| Master, Briefing, Notes | one per board | unchanged: they are about the person, not a project (decision 5) |

This is a data-format change: `SCHEMA_VERSION` goes to 2 with a one-time
backfill (existing docs get KarmaSuite's id; bucket objects move under its
prefix). A Mac that has not updated goes read-only until it does, as designed.

### 4. Less hackery

| Today | Why it exists | Proposed |
|---|---|---|
| Plugins installed per project (`--scope local`), copied into every worktree's `settings.local.json`, patched in `installed_plugins.json` when versions drift | the plugin is KarmaSuite-only, so it must not load elsewhere | once the core is generic, install **user-wide** like Plannotator; hooks do nothing in a repo that is not a registered project. Removes the worktree sync, the version-drift patch and most of the resolver's ranking |
| 26 shims in `~/.local/bin`, each with the whole resolver inlined; `ks-root`; `~/.config/ks/plugins.json` | commands must be reachable outside Claude and must find a plugin whose folder changes per version | one `ks` entry point that resolves once (`ks linear …`, with the short names kept as links to it) |
| Config in `~/.config/ks/<namespace>.env`, plus legacy `scripts/.env` and `.config`, read by three implementations | grew over time | one data folder: `config.json` (settings you choose), `state.json` (what the machine writes), Keychain for tokens; order env → file → default; one reader; legacy paths dropped after one import |
| One Linear key and one Slack token per Mac | single project | Keychain entries per workspace; the profile names the workspace |
| `ks-setup` 1,649 lines | most subcommands exist to set up *the* project | shrinks to: tools, tokens, sandbox excludes, doctor, update. Per-project steps disappear with sections 1–2 |
| 17 sandbox-excluded command names, each needing to be the first word on the line | the sandbox hides `.env` files and the Keychain | **later, optional**: Linear and Slack as in-process tools through the module, the way Plannotator's tools work, so the sandbox does not apply. Not needed for the first two problems |

### 5. Plannotator Inbox

Today ks-flow only reads the Inbox's files and shows a sash and rows on the
card. Plannotator offers three supported ways in for other programs: its MCP
endpoint, `plannotator inbox call <action> <json>`, and a file/event stream.
Three things become possible:

- **A. Workflow gates ask in the Inbox.** Plan approval, "PR ready for
  review", "released yet?" (today's `awaiting-release`), and the ks-docs
  review become Inbox questions instead of chat prompts. Sessions already have
  the tool; this is a rules change in the workflow commands. Cheapest.
- **B. The board shows and answers threads.** A card opens its thread inside
  the board (Plannotator allows embedding for origins listed in its
  `inboxFrameAncestors` setting) instead of linking out. Fits ks-flow's role as
  the one hub. Also fixes two gaps in today's reader: threads in combined
  projects are missed, and the Inbox's own cards file is not read.
- **C. The daemon writes to the Inbox.** Errors, "update available", due
  reminders and Briefing asks become threads; the daemon reads your answer
  from the store and acts (for example runs the update). This would make the
  Inbox the single "needs you" list and replace the parked Needs-you page.

Aligning project identity (section 1) is what makes all three reliable.

Decided: A and B (B after a short test of the frame).

### 6. The master session

**Today.** One always-on session per board. Its work is three scheduled jobs
(Briefing four times a day, log-in, log-off), a few errands and the docs
review. Keeping it alive takes a tmux session and viewer window, a daemon
that starts and restarts it, a heartbeat, request files submitted as turns, a
restart before its context fills, and a handoff file: about 3,000 lines
across `ks-master`, three launcher scripts and ks-flow, of which about 600
are the skills.

**What is published** (researched 2026-11-28; links in the Inbox thread):

- Anthropic's **Claude Code Projects** (beta since 2026-09-17) is the
  coordinator pattern people describe Anthropic staff using: one ongoing
  conversation that routes work to threads. Each thread is a separate session
  with its own context. The coordinator sees what threads report, not their
  steps. Its memory is files, not its own conversation.
- The same docs send a job "that repeats on a schedule with no conversation
  around it" to a separate scheduled task, not to the coordinator. The best
  practices page warns against leaving repeated runs going in one long
  conversation.
- Anthropic's engineering posts say long contexts lose coherence, compaction
  is not a clean slate, and the fix is a fresh session plus a handoff in
  files. They put multi-agent cost at several times a single session.
- **First-hand: Lydia Hallie (Claude Code team), "Rethinking Claude Code
  Best Practices", AI Engineer, 2026-11-12**
  (https://www.youtube.com/watch?v=vlfCjWuv4es, transcript read from the
  auto captions). At Anthropic "we even have sessions orchestrate other
  sessions". Where they see it going, from 15:05:
  - "you just have one main session that's your orchestrator"; "you just
    tell it what needs to be done and the orchestrator splits that up and
    then starts other sessions for each task and it keeps track of what
    comes back".
  - "the main session doesn't write the code itself". It wants a model that
    is good at deciding and judging; the threads want a model that is good at
    doing the work; the two are set separately.
  - Work that comes back not done is sent back until it passes.
  - "instead of talking to eight sessions, you're just talking to one".
  - In Claude Code Projects, context is managed for you.
  Other points from the talk that bear on this design:
  - `CLAUDE.md` should hold only what Claude cannot see from the code; "what
    stack you're on or where to look" is no longer needed, and "important" /
    "never" wording can make results worse. Much of the KarmaSuite stack
    section of `ks-rules.md` may be deleted, not moved to the profile.
  - Checks that must run belong in hooks, and a failing hook has to exit
    with code 2 for Claude to go back and fix it; code 1 lets the task count
    as done. Our quality hooks should be checked against this.
  - The talk says nothing about scheduled jobs.

**What that means here.** The master mixes two jobs the published pattern
keeps apart, and runs the scheduled one in the way the docs advise against.

| Job | Published practice | Proposed |
|---|---|---|
| Scheduled (Briefing, log-in, log-off) | a fresh run each time | fresh sessions on a schedule: Plannotator Routines if a test works, else the daemon |
| Orchestrating (you talk to one session; it starts a session per unit, tracks what comes back, checks it, sends it back or brings it to you) | one main session that writes no code, keeps its memory in files and runs on its own model | one orchestrator per project. First test whether Claude Code Projects can be it with our plugins; build our own (an ordinary session with rules, `ks start` and peer messages) only if it cannot |

Open point for the test: Claude Code Projects runs threads in the cloud by
default and, per its docs, hooks do not run there and it is not in the
terminal, so time tracking and the board would not see that work. Its docs
also mention threads on your own computer. Whether such a thread runs in a
worktree with our plugins and hooks loaded is what the test has to answer.

Consequence for the core either way: `ks start` must work with no questions
asked on the terminal, so an orchestrator can call it.

## Order of work

Each step ships on its own and KarmaSuite keeps working throughout.

1. **Project identity and profile in `ks`.** Resolver, profile file,
   KarmaSuite content moved into its profile, project-prefixed names. After
   this the workflow runs in any repo, several at once (without the board).
2. **Install and config clean-up.** User-wide install, one `ks` entry point,
   `config.json`, per-workspace tokens, smaller `ks-setup`.
3. **ks-flow multi-project.** Daemon contexts, store format 2 and backfill,
   bucket layout, board switcher, device commands. Since 2026-11-29 also:
   what devices say to each other leaves the store (decision 12).
   The spec: `docs/ks-flow-multi-project-spec.md` (2026-11-30).
4. **Inbox.** A, then B, then C.
5. **Leftovers.** Master's home folder, ks-browser's saved sign-in name,
   `docs-review` reading the knowledge path from the profile, and the
   knowledge-base pull sync asked about earlier (same engine as shared memory,
   pull only).

Steps 1 and 3 are the two you named as the priority. Step 2 sits between them
because user-wide install removes code step 3 would otherwise have to carry.

## Risks

- **Store migration.** Every card id changes. Needs a dry run, a backup of the
  collections, and both Macs updated close together.
- **Renames reach installed machines.** Anything that changes an install id or
  a shim needs a version bump and an update path, not only a code change.
- **`daemon.ts`.** Threading a project context through it is the largest
  single edit; it has tests for parts only.
- **Plannotator moves fast.** B and C depend on its file format and settings;
  A does not.

## Decisions

Answered by the owner in the Inbox thread "Multi-project KS", 2026-11-28.

| # | Question | Decided |
|---|---|---|
| 1 | Who is this for | The owner's projects now, other people later. No KarmaSuite names in the core; the marketplace and config folder keep their names until someone else needs them. |
| 2 | Where a project's profile lives | A small profile plugin per project in this repo (e.g. `ks-karmasuite`). |
| 3 | Install scope | User-wide. The plugins do nothing outside a registered project. |
| 4 | Card ids | The project id goes into the id; existing cards and backups are migrated once. |
| 5 | Inbox | A (workflow gates ask in the Inbox) and B (a card opens its thread inside the board, in a frame, after a test). Not C. |
| 6 | Project identity | Its own generated id, recognised through a list of known remotes; each Mac records where its copy is (section 1). |
| 7 | Unit of work | Not a ticket any more: a unit records its source; one start command takes a ticket, a backlog entry or plain words (section 2b). |
| 8 | When a folder becomes a project | Only by `ks-project add`, once per Mac (section 1a). |
| 9 | Outside tools | A source is a described entry, with an optional command for the card ribbon and for starting from the board (section 2c). |
| 10 | Module split | Linear, Slack and Grain become their own plugins; per-project choice lives in the profile (section 2a). Raised by the owner; the shape was not objected to. |
| 11 | The main session | Today's always-on master goes away. Briefing, log-in and log-off become fresh sessions on a schedule. We build our own thin orchestrator, one per project, after the multi-project parts (section 6). Claude Code Projects is not available on the owner's Team plan. |
| 12 | How devices talk to each other (chat, 2026-11-29) | Not through the database. Each Mac keeps its own store; daemons are linked once and talk over Tailscale, as Plannotator's Inboxes do. Tailscale only for now. The existing data is ported. See the last section. **Reversed by the owner on 2026-11-30:** more than one Mac means one shared Firestore, one Mac may use PocketBase; no links and no Tailscale in ks-flow (`docs/ks-flow-links-spec.md`, sections 39 and 40). |
| 13 | The board with several projects (chat, 2026-11-30) | A project switcher in the header; the board loads one project at a time and every page looks as it does today. The owner, choosing between a stacked "all projects" view, a merged board with project chips, and this: "I like the switcher thingy because that way we can have minimal changes on the board. Everything just stays almost the same. It's just that which project we load the data from changes." Designer's defaults, open to change: the switcher shows each project's "needs you" count; Notes, Briefing and the Daily log ignore the switcher; Activity, Commands and Errors show the selected project's rows and the rows that have no project. |

Nothing is open here; the last section lists its own open points.

## Progress

| Date | What | State |
|---|---|---|
| 2026-11-28 | Project registry and `ks-project` (`plugins/ks/scripts/lib/project.ts`, `ks-project.ts`, `bin/ks-project`; 22 tests). Records projects only: nothing reads the list yet, so KarmaSuite is unaffected. | built; on branch `multi-project` as ks 1.5.0, not merged or pushed |
| 2026-11-28 | The `ks` plugin follows the project list (`lib/project.sh`, the one-time import, the readers in the plan's two tables, the `projects` doctor check; `lib/project-sh.spec.ts`). Built as planned below, with the differences listed under the plan. | built; same branch and version |
| 2026-11-28 | Project profiles: `profile.json`, its readers (`lib/project.sh`, `lib/profile.ts`), `ks-project profile`; the scripts run the profile's commands; new plugin `ks-karmasuite` with KarmaSuite's profile, rules, two skills and the Neon guard; `ks-rules.md` split. | built; same branch; ks-karmasuite 0.1.0, ks-suite 1.1.0 |
| 2026-11-28 | The unit and `ks-start` (`lib/unit.ts`, `ks-start.ts`, `unit-state.schema.json`, `/ks:start`); the three readers of state.yaml accept `unit:`; `/ks:project-manager` has "Unit Workflow" rules; `sources` and `knowledge` in the profile. | built; same branch and versions |

**Next in step 1**, in this order:

1. **The `ks` plugin follows the project list** (plan below; built).
2. The profile file and its reader; the KarmaSuite recipe, rules and skills
   move into `ks-karmasuite` (built; see "As built: the profile" below).
3. The generic `unit:` block and `ks start`, with `backlog` and `prompt` as
   built-in sources and Linear as the first described source (built; see
   "As built: the unit and `ks-start`" below).
4. Acceptance: one entry of `docs/backlog.md` taken through the workflow in
   this repo.

### Plan for the next piece: the `ks` plugin follows the project list

Scope: the `ks` plugin only. ks-flow, the master launchers, the plugin
finder with its shims, and the machine-level parts of `ks-setup` keep reading
`KS_PROJECT_ROOT_PATH` until their own steps.

1. **KarmaSuite comes over by itself, once.** When there is no
   `projects.json` and `KS_PROJECT_ROOT_PATH` names a checkout, that checkout
   becomes the first project (board and backup on, as today). It runs at
   session start and in `ks-setup apply` / `update`. This is the one case
   where a project is added without the command: the folder was already named
   by hand, and each Mac updates the plugins by itself, so without it the
   hooks on the other Mac would stop without a word.
2. **A fast check for hooks.** `ks-project is` takes about 0.1 s (measured),
   and the time-log hook runs after every tool call. Hooks get a shell
   function that reads the list with `jq` and asks git once. One test runs it
   and the TypeScript resolver over the same folders, so the two cannot drift.
3. **Readers switch in two groups.** Some carry nothing about KarmaSuite and
   can serve any project on the list. Others run KarmaSuite's own commands or
   text, and would do harm in another project: the format hook runs
   `pnpm exec prettier`, the worktree hook runs the KarmaSuite build recipe,
   and the rules file has KarmaSuite's stack rules.

   **Follow the list now** (nothing KarmaSuite-specific in them):

   | Reader | Today | After |
   |---|---|---|
   | Time log, session title | wherever the plugin loads | only in a project on the list |
   | `keel worktree remove` | refuses unless run in the configured project's folder | runs in the main checkout of any project on the list |
   | Session name (device label) | data folder of the configured project | data folder of the current folder's project |
   | Session start: the "run setup" line | when no project is configured | when the list is empty and nothing can be imported |

   **Stay with the project that has a recipe** until the profile piece. A
   project counts as having one when it has a profile; until the profile
   reader exists, that is only the checkout named by `KS_PROJECT_ROOT_PATH`.
   One function answers "does this folder's project have a recipe", so the
   profile piece changes one place:

   | Reader | Today | After |
   |---|---|---|
   | Format and lint hooks, `quality-typecheck.sh` | only in the configured project; **in every repo when none is configured** | only in a project with a recipe; never anywhere else |
   | WorktreeCreate hook (KS worktree for a ticket-like name) | in the configured project | in a project with a recipe |
   | `deploy.sh`, `pre-deploy.sh` | act on the configured project | act on the current folder's project, and refuse when it has no recipe |
   | Session start: the KS rules | in every session the plugin loads in | only in a project with a recipe |

4. **`ks-setup doctor`** gains one check: the checkout named by
   `KS_PROJECT_ROOT_PATH` is on the list.
5. **Not in this piece:** project ids in any shared name (see section 1), the
   `karmasuite-worktree` folder name, the KarmaSuite build recipe.
6. Tests for each switched reader, a `RELEASES.md` entry, `CLAUDE.md` updated.

Visible effect on KarmaSuite: none. Visible effect here: this repo is not on
the list and has no recipe, so sessions in it stop getting the KS rules.

**What this piece does not give a project that is not KarmaSuite.** After
it, adding another project gets that project a time log and a session title,
and nothing else. It still cannot start work without a Linear ticket, and it
has no recipe, so no format, lint or worktree help. Trying the new flow in
another project needs the next two pieces as well:

- **The profile** (piece 2): a project says which format, lint and worktree
  commands to run and which rules to add. Without it the plugin runs none.
- **The unit and the start command** (piece 3): `ks start` takes a backlog
  entry or plain words, so no tracker is needed.

The first point where a non-KarmaSuite project can be tried end to end is
after piece 3.

**As built, where it differs from the plan above:**

- **"Once" is a mark in the list, not a missing file.** The import runs when
  the list has no `legacyImported` mark, so a project added by hand before the
  first session does not keep KarmaSuite out. Removing KarmaSuite later is
  still not undone.
- **The hooks import too.** The first hook that checks the list runs the import
  when it is still due. An open session that reloads the plugins after an
  update therefore keeps working without waiting for a new session.
- **The device label falls back to the configured checkout's data folder.**
  ks-flow keeps its data per project and tracks only that checkout until step
  3, so another project has no `device.json` of its own. Without the fallback
  its sessions would lose the `B:` prefix in their names.
- **`claude-ks` follows the rules row too.** The launcher passed the KS rules
  to every session it started; it now passes them only in a project with a
  recipe, like the session-start hook.
- **Two fixes found by the tests.** The WorktreeCreate hook's ticket branch
  failed under macOS's bash 3.2. A repository with its git dir kept elsewhere
  resolved to the git dir instead of its folder.

**Found by the independent check of that piece, and fixed:**

- **Cloud backup of another project.** Outside its project ks-flow falls back
  to "the only project I know", so `keel worktree remove` in another listed project
  would have uploaded that project's sessions to KarmaSuite's bucket. Now the
  backup, the restore offer and the card's device check run only for the
  checkout ks-flow tracks, with the project's own switch on.
- **A failed import repeated on every hook.** A failed attempt now leaves
  `projects.import-failed`; only session start and `ks-setup` try again.

**Still open after that piece** (not in its plan): the status line and the
project pane (`hooks/register.tsx`) still show wherever the plugin loads; a
project's `board` and `backup` switches are recorded but only the two guards
above read them; `--rc --settings '{}'` is untried against the real CLI.

### As built: the profile

- **JSON, not YAML.** The hooks read the profile with jq; a YAML file would
  need a node start in every hook. The file is `profile.json`.
- **Found, not configured.** A project on the list uses the first profile that
  names one of its remotes; nothing is stored. Looked at: `KS_PROFILE_PATH`,
  the plugins beside the `ks` copy, the marketplace's copy of the repo. So the
  commands and rules of a profile apply without installing its plugin; only
  its skills and hooks need the plugin enabled.
- **By hand too.** `ks-project profile --set <folder>` records a folder on the
  project's entry, for a project with no remote or a profile kept elsewhere.
- **Never from the project itself.** A profile's commands are run by hooks
  outside the sandbox, so a profile inside the project's checkout is never
  read. This repo as a project therefore takes its profile, if it ever needs
  one, from a folder outside it.
- **Only what is read is in it.** `worktree`, `quality`, `rules`, `deploy`.
  `tracker`, `slack` and `knowledge` from the sketch in section 2 come with the
  piece that reads them (the unit and its sources).
- **A project without a profile** gets a plain worktree in
  `../<folder>-worktree` (KarmaSuite's own name is in its profile), the KS
  rules, and no format, lint, type check or deploy.
- **Rules.** `ks-rules.md` (how the workflow is used) goes to every project on
  the list. KarmaSuite's rules moved to its profile; the lines that only said
  where code lives or gave general advice were deleted, as the talk in section
  6 suggests. The deleted lines are listed in the piece's report to the owner.
- **Reaching other Macs.** `ks-suite` 1.1.0 depends on `ks-karmasuite`, and a
  new dependency is installed by `claude plugin update` plus `/reload-plugins`
  (Claude Code 2.1.319 or later, per its docs; not tried). Only the two skills
  depend on it. The doctor's `profile:plugin` line catches a Mac where it did
  not happen.
- **The Neon guard does not depend on that install.** It is a `guards` entry
  of the profile, run by a hook of `ks` itself (`profile-guard.sh`) wherever
  `ks` loads, as before. A guard on a database must not be able to vanish
  because a plugin was not enabled.
- **The guard's values are data.** The protected Neon branch ids are in the
  guard's entry of `profile.json` (`protected_branches`), not in the script.
- **The guard had never fired, and now can.** Found on 2026-11-29 from Neon's
  own tool list (`GET https://mcp.neon.tech/api/list-tools`, 143 tools, saved
  by the checking session as `docs/neon-mcp-tools.md` in the main checkout):
  - KarmaSuite registers the server as `neon`, so its tools are
    `mcp__neon__*`. The hook's matcher said `mcp__Neon__.*`, which is
    case-sensitive and matched nothing, on `main` too. Both matchers now
    accept either spelling.
  - The branch argument is `branch_id` (104 tools), never `branchId`, which
    is the only name the old script read. Others are `target_branch_id`,
    `base_branch_id`, `parent_branch_id`, `temporary_branch_id` and a
    `branch_ids` list. The guard now denies when a protected id appears
    anywhere in the arguments, under any name.
  - `call_api` takes a free `path`, where the id sits inside a longer string.
    The guard looks for the id as a whole id inside every value, so that is
    caught too.
- **Known issue: a Neon call that names no branch is allowed.** Ten tools then
  act on the project's default branch, by their own descriptions ("Omit it for
  the default branch"): `run_sql`, `run_sql_transaction`,
  `explain_sql_statement`, `describe_table_schema`, `get_database_tables`,
  `inspect_database`, `list_slow_queries`, `get_connection_string`,
  `get_neon_auth_config`, `complete_query_tuning`. The first three are not on
  KarmaSuite's deny list, so a session can call them. Whether the protected
  branch is the project's default could not be checked from here. If it is,
  `run_sql` without a branch runs on it. Blocking those ten when no branch is
  named is a small addition to the guard's entry; it waits for the owner.
- **Known limit: the guard runs for tools named `mcp__neon__*` or
  `mcp__Neon__*`.** A Neon server registered under another name is not guarded.
- **Step 2 must undo one thing.** `ks-suite` depending on `ks-karmasuite` is
  right while the suite is enabled only in the KarmaSuite checkout. Once the
  plugins are installed for the whole user account, KarmaSuite's skills would
  be listed in every project: the dependency has to go, and the profile's
  skills need another way to load only in their project. (Since 2026-11-29
  the owner's answer to this is a move: `ks-suite` and `ks-karmasuite` go to
  their own repository, a new marketplace that refers to this one. See "No
  project test inside `ks-karmasuite`".)
- **A broken profile file is said.** `ks-project profile --set` refuses a
  `profile.json` that does not parse; `ks-project profile` and the doctor name
  the file. The hooks stay quiet.

### As built: the unit and `ks-start`

- **The command is `ks-start`**, not `ks start`: the single `ks` entry point
  belongs to step 2, as with `ks-project`.
- **The block's fields are `identifier`, `name`, `url`**, not `id` and `title`
  as sketched in section 2b, plus `description` and `source` (`kind`, `ref`,
  `url`). With the ticket's own names, each of the three readers needed one
  more block name and nothing else, and ks-flow on `main` reads a unit's file
  without a change (by its folder name).
- **A ticket's file is not rewritten.** `ks-start KAR-123` hands the ticket to
  `ks-start-ticket` through the profile's described `linear` source
  (`recognises` and `start`). So the Linear path still asks what it asked
  before (the Slack thread, a cloud restore). Making it ask nothing, and giving
  tickets a `unit:` block too, is left for the module split (`ks-linear`).
- **Sources are described, as decided.** `sources` in the profile: `name`,
  `use` (text for the agent), `can`, and optionally `recognises` with `start`.
  The card-ribbon command (`get`) is not built: nothing would call it before
  the board reads sources.
- **The workflow's wording is not neutral yet.** The commands still speak of
  Linear, Slack and `~/git/ks-docs`. A unit follows the "Unit Workflow" rules in
  `/ks:project-manager`, which replace those steps, and each phase command
  points there. Rewriting the commands themselves ("the project's sources",
  "the project's knowledge base") is the wording work of section 2.
- **Quiet in a foreign repository.** `ks-start` ignores `workflow/` and
  `.claude/settings.local.json` in `.git/info/exclude` when the repository does
  not ignore them; it never edits the repository's own `.gitignore`.
- **A project's sources are enforced, not only described.** The Slack, Linear
  and Grain tokens are per Mac and their commands are on PATH everywhere, so in
  a project that is not KarmaSuite only the written "Unit Workflow" rules stood
  between a session and KarmaSuite's channels. The three CLIs and
  `ks-start-ticket` now refuse in a listed project whose profile does not name
  the source (`lib/source-guard.ts`; `--outside-profile` for a deliberate
  one-off; outside the list nothing changes). KarmaSuite's Slack templates and
  channel ids moved into its profile plugin, and the rule "show what and
  where, get a yes" is back in the rules every project gets. Per-workspace
  tokens (section 4) are the real fix; this is the guard until then. Raised
  by the independent check.
- **Coming back to a unit works without a remote.** `create-worktree` used to
  refuse a branch that already exists; a ticket got round that because its
  branch is on GitHub and is re-made from there. A unit in a repository with no
  remote has its commits only on the local branch, so the worktree is now made
  on a kept branch as it stands (tickets too). Found by the independent check,
  with the first one: a second `ks-start` wrote the main checkout's stale
  state over the worktree's live one.
- **For step 3:** today's board reads a unit's state.yaml without failing, as
  a project-type card whose id and title are the unit's folder name (its
  parser knows `ticket:` and `project:` only). A unit started inside KarmaSuite
  shows that way until the board learns `unit:`.
- **Acceptance (item 4) is not run yet:** one entry of `docs/backlog.md` taken
  through the workflow in this repo, and the owner's own try in a personal
  project. Both need a real session with this branch's plugin loaded.

### After the owner's review (2026-11-29)

The owner read the three reports and asked for these changes. They replace
what the sections above say where the two differ.

- **A project's own things are its plugin's own, not profile entries run by
  `ks`.** Moved wholly into `ks-karmasuite`, with nothing left in `ks`:
  - the **Neon guard**: the plugin's own PreToolUse hook. Its data is under
    `neon` in the plugin's `profile.json` (`protected_branches`,
    `require_branch`). The `guards` entry and `profile-guard.sh` in `ks` are
    gone. The guard therefore runs only where `ks-karmasuite` is switched on;
    a session says so in one line when a project's own plugin is not, and the
    doctor warns;
  - the **deploy scripts and command** (`/ks-karmasuite:deploy`). The `deploy`
    part of the profile is gone;
  - the **Slack templates**: plain files in the plugin, which its rules point
    at. The `slack template` subcommand is removed from `ks`.
- **The Neon guard also refuses the ten default-branch tools when no branch is
  named.** The owner said the protected branch is the production branch and
  must be protected, without saying whether it is Neon's default. Refusing is
  right either way: if it is not the default, the only cost is that a session
  names the branch it means.
- **The guard fails closed.** When its `profile.json` cannot be read (missing,
  not valid JSON, or a `neon` that is not an object) it refuses every Neon call
  and names the file. The owner confirmed the "must name a branch" rule. (It
  first applied only in a session whose folder is in the KarmaSuite
  repository; since 2026-11-29 every rule applies wherever the plugin is on,
  see the last section.)
- **Not closed, the owner's to decide:** `call_api` can send any request to
  Neon's API, and KarmaSuite's permission settings leave it allowed. The guard
  stops only requests that name a protected branch. Blocking the tool is a line
  in the checkout's own settings.
- **The status line and the project pane follow the project and its sources.**
  Nothing of the workflow shows outside a project on the list. Inside one: the
  Linear status and links with `linear`, Slack threads with `slack`, Vercel
  previews with `vercel` (`scripts/project-context`, read by
  `hooks/register.tsx`). KarmaSuite's profile names `vercel` too.
- **`ks` has no format, lint or type-check hook.** The owner chose this over
  a general hook that runs a profile's commands: the hooks and scripts are
  `ks-karmasuite`'s own (Stop and SubagentStop; `quality-typecheck.sh`).
  (They first ran only inside the KarmaSuite repository; that test is gone,
  see "No project test inside `ks-karmasuite`" below.) The `quality` part of the
  profile is gone. A project that wants format-on-stop writes its own hook.
- **What a profile is now:** only what `ks` itself has to read: the project's
  remote, its worktree recipe, its rules files, its sources and its knowledge
  base. Section 2's sketch (`quality`, `deploy`, `slack`) is superseded.
- **Step 2 gets one rename, not several.** The owner wants the launcher
  general (they suggested `claude-dev`) with `claude-ks` as KarmaSuite's own
  command that calls it, and the marketplace and all its plugins renamed too.
  They chose to do this with step 2, together. The new names are to be asked
  for when that step starts.

Known and unrelated: `lib/ks-setup.spec.ts` has one test that expects the shim
marker `# ks-shim v2` while `lib/ks-root.sh` writes `v3`. It failed before
this work.

### Neon: two connections, and production read-only (2026-11-29)

The owner asked for "reads yes, writes no" on the production branch, then for
the set-up itself to bring it. Asked and answered in the Inbox thread
"Multi-project KS"; their two conditions were: a request to production that
does not go through `readonly=true` is blocked, and every call names its
branch. This replaces what the sections above say about the guard where the
two differ. All of it is in `ks-karmasuite`; `ks` has none of it.

- **The plugin brings both connections** (`.mcp.json`): `neon`, which can
  write, and `neon-ro`, whose address is `https://mcp.neon.tech/mcp?readonly=true`.
  In that mode Neon removes every write tool and runs SQL in a READ ONLY
  transaction (Neon's README, "Scopes and Read-Only Mode"). Claude Code names
  a plugin's tools `mcp__plugin_<plugin>_<server>__<tool>`, so the tools are
  `mcp__plugin_ks-karmasuite_neon__…` and `mcp__plugin_ks-karmasuite_neon-ro__…`.
- **Production is allowed only on the plugin's read-only connection.** The
  guard takes the server from the tool name and reads that server's address
  from the plugin's own `.mcp.json`, the file Claude Code started the
  connection from. Not a name, and not a settings file. Every other Neon
  connection (added by hand under any name, the plugin's `neon`, a file that
  cannot be read) counts as one that can write, and production is refused on
  it, reads included.
- **The read-only connection may name any branch.** Neon keeps it read-only
  (with the one known exception in the read-only-mode limit below), so the
  guard does not keep it from any branch; only the connections that can write
  are kept off production. (First built as "for production only": a call on it that named
  another branch was refused. The owner asked why, and there was no safety
  reason; it also stood in the way of comparing a dev branch with production.
  Removed the same day.)
- **Every call names its branch.** The ten default-branch tools, and
  `restore_snapshot` (`target_branch_id`, which defaults to the snapshot's
  source branch). On both connections. `create_branch` without a parent stays
  allowed: it copies production, it does not change it.
- **A new branch from production is allowed in both forms** (owner, chat,
  2026-11-29: "Creating a branch from a parent is okay"). Before, naming
  production as `parent_id` was refused by rule 1 while leaving the parent
  out passed, the same act with two answers. The exception is data,
  `copy_from` in `profile.json`: a tool and the one argument in which a
  protected branch may stand (`create_branch`, `parent_id`). The id anywhere
  else in that call, and a protected compute anywhere, is still refused.
- **Production reached without its branch id.** `protected_computes` (rule 1
  matches them like a branch id) and `protected_projects` with `project_tools`
  (`update_project`, `delete_project`, `set_default_branch`) and `api_tools`
  (`call_api`: a write whose path is the project itself). The owner gave both
  ids on 2026-11-29: compute `ep-young-night-859618`, project
  `shiny-king-488253`.
- **Where the rules apply:** all of them wherever the plugin is on, in any
  folder, on every Neon connection. The guard no longer asks which folder the
  session is in. Before, "names its branch" applied only inside the
  KarmaSuite repository, which was right while
  the connection was added by hand in that checkout. Now the plugin carries
  the connections, so they load wherever it is on (`ks-suite` still brings
  it to any project that installs the suite), and a session outside
  KarmaSuite could send SQL with no branch to Neon's default branch. The
  owner's words: wherever the plugin is loaded, the production check is
  loaded as well. The cost: in such a project, a Neon connection added by
  hand for that project's own database also has to name its branch.
- **Not chosen:** a read-only database role on the connection. The owner
  picked read-only mode only.
- **Facts from Claude Code's docs that shape this:**
  - a plugin's connection with the same address as one added by hand is a
    duplicate, and the hand-added one wins, under its old tool names. So the
    hand-added `neon` and `neon-ro` have to be removed, or production stays
    refused everywhere;
  - sign-ins are kept per address, so each connection is signed in once;
  - a hook matcher on the bare server name never fires for a plugin's server.
    The matcher is `^mcp__.*[Nn][Ee][Oo][Nn].*__`: every server with "neon" in
    its name, the plugin's and hand-added ones.
- **Known limits:**
  - the guard reads the address, not Neon's side. The proof is one query after
    sign-in: through `neon-ro` on production, `SHOW transaction_read_only`
    answers `on`. Not yet run;
  - permission rules written for `mcp__neon__…` (the owner's list of blocked
    tools) do not match the plugin's tool names;
  - Neon's read-only mode is a READ ONLY transaction per statement, as the
    database owner, on the read-write compute. The master session tried it on
    a dev branch (2026-11-29): rows cannot be changed, but
    `EXPLAIN ANALYZE CREATE TABLE … AS …` and the same for a materialized view
    create permanent objects. The guard does not read SQL. A read-only
    database role on that connection would close it; the owner was asked;
  - of the plugin's own part, nothing was run in a live Claude session: the plugin's two
    connections side by side, the sign-ins, and the hook firing on the
    plugin's tool names are from the docs and from tests of the script.

### No project test inside `ks-karmasuite` (2026-11-29)

The owner's rule, given in the chat: assume the plugin loads only in
KarmaSuite. If it loads anywhere else, it runs the same, without restricting
itself. Who switches it on is responsible for switching it on only for
KarmaSuite. A plugin that behaves differently per project is the inconsistency
to avoid.

- **Removed:** `scripts/karmasuite-checkout.sh` and every use of it. The
  format and lint hooks and `quality-typecheck.sh` ran only in a KarmaSuite
  checkout; the deploy scripts refused anywhere else; the Neon guard applied
  two of its rules only there. All of them now run in whatever repository the
  session is in. The deploy scripts still find the main checkout from a
  worktree, by git alone.
- **Added:** the plugin's own SessionStart hook (`scripts/session-rules.sh`)
  adds `rules/neon.md`, which Neon connection to use, to every session the
  plugin is on in. It is not in the profile's `rules`: the `ks` plugin adds
  those only for a project on its list, and would add it a second time there.
- **Not touched:** `project.remotes` in `profile.json`. That is how the `ks`
  plugin finds the profile for a project on its list; it is read by `ks`, not
  a test inside this plugin.
- **What follows from it:** `ks-suite` still depends on `ks-karmasuite`, so a
  project that installs the suite gets KarmaSuite's format and lint hooks,
  its deploy command and its Neon connections too. Measured: in a repository
  without pnpm, prettier and eslint, one changed `.ts` file makes both Stop
  hooks exit 2 at the end of every turn. Until the move below, the suite is
  for the KarmaSuite checkout only; another project installs `ks` alone.
- **The owner's decision on that (Inbox, 2026-11-29): the dependency stays
  for now.** Their words: "When everything is working as is and this also
  starts working in a new project, we will just move ks-suite and
  ks-karmasuite into its own repo (new marketplace), and then that
  marketplace will reference this one." So nothing is built for it in step
  1. The move belongs with the later steps, next to the renames, and it
  replaces "step 2 must undo the dependency": a project that installs from
  this marketplace then never gets the KarmaSuite plugin.

### Devices talk over Tailscale; the store is each Mac's own (2026-11-29)

> **Reversed on 2026-11-30, before release.** The owner decided that more than
> one Mac means one shared Firestore, and that one Mac may use PocketBase: no
> links and no Tailscale in ks-flow. ks-flow went back to `main`'s 0.9.2 with
> a short list on top (eleven fixes, and `ks-flow store-switch --go` for a
> PocketBase Mac that joins). The decision and the build are sections 39 and
> 40 of `docs/ks-flow-links-spec.md`. What follows is kept as the record of
> the design that was built and dropped; its code is the branch's first
> commit.

Decided by the owner in the chat. **Built in two phases and checked by an
independent session (round 14); not tried on real hardware** (see "Phase 2
status" below). It belongs to step 3 (ks-flow) and replaces the "Store layout"
row of section 3 where the two differ.

**What the owner asked.** Several Macs on one board work only because every
Mac reads and writes the same Firestore database; on PocketBase a board is one
Mac. Their words: "all the communication part should move out of the DB", so
that the two stores can do the same. They pointed at how Plannotator links
its Inboxes. A network-agnostic door (own certificate, any network) was
looked at and put aside: "let's just restrict it to Tailscale for now". The
other Mac may be set up again from scratch, but "all the existing data should
be ported to work with this new generic system".

**What goes through Firestore today** (`lib/live-sources.ts`,
`lib/db/devicestore.ts`; on PocketBase `daemon.ts` switches device mode off):

- every other device's cards and sessions on each board;
- each device's record: running sessions (`ks-flow peers`), worktrees, the
  master's status, Inbox ids, the shared memory's head, versions;
- the message board (`deviceCommands`) and the master requests;
- the shared settings, the master device, the data-format and release numbers
  (`meta/settings`);
- card ownership (`deviceId`, `ks-flow card-move`);
- what belongs to the person, written from any board: notes, reminders,
  Briefing items and runs, daily logs.

**How Plannotator does it** (read from its help text, its `machines.json` and
the messages in its binary; its source was not read):

- no shared database: each Mac keeps its own data;
- the Inbox listens on 127.0.0.1; `tailscale serve` publishes a separate door
  for linked machines (port 8443) over HTTPS, inside the tailnet only;
- two Macs are linked once with a code that is valid for ten minutes; each
  then stores the other's id, address and a token;
- each window reads the other Mac's threads through the door, and a change to
  a thread goes to the Mac that owns it;
- a Mac that is asleep shows as offline with its last list, and changes for it
  wait until it is back; an older version answers "needs update";
- a linked machine's token opens that door only, never the agent tools.

**The design.**

- **The store holds this device's own data, and nothing else.** Listeners on
  other devices' rows, the message board, the master requests and the version
  numbers leave the store's interface. What is left is plain reads and writes,
  which both providers already have: PocketBase and Firestore become equal.
- **Each daemon gets a door.** A second listener in the daemon, on 127.0.0.1,
  published to the tailnet with `tailscale serve`. The board is not published
  and keeps its own checks (`web/proxy.ts`). The door has a fixed set of
  calls:
  - out: this device's record, its cards and sessions, its backup status, as
    one snapshot and then a live stream of changes;
  - in: a command from the fixed list (`lib/device-commands.ts`, checked as
    today; still no free text), a master request, a change to something this
    device owns, the shared settings.
- **Linking, once per pair of Macs, by a person.** `ks-flow link --offer`
  prints a code; `ks-flow link <code>` on the other Mac; `ks-flow link --list`
  and `ks-flow unlink <device>`. Each side keeps the other's device id, name,
  address and token, in `<dataDir>/links.json` (readable by the user only;
  Plannotator keeps its own the same way, and the daemon pairs without a
  person at a Keychain prompt). Every call through the door carries the
  token. Nothing is relayed: with three Macs, each pair is linked.
- **Each board shows its own store, plus each linked Mac.** Live while that
  Mac answers; otherwise its last snapshot, kept in the data folder, marked
  "away since …". A Mac that is asleep changes nothing, so its last snapshot
  is its state.
- **A change for a Mac that is away waits.** It goes into this Mac's outbox
  and is shown laid over the last snapshot, which is what offline mode does
  today for Firestore (`lib/db/outbox.ts`, the board's cache). A command still
  expires after 15 minutes.

**Who owns what**, since nothing is shared by a database any more:

| Data | Lives on | From another Mac |
|---|---|---|
| A card, its sessions, its reminders and pause flag, its backup rows | the card's device (as today: only the owner writes a card) | read through the door; a change is a request to the owner |
| Notes, Briefing items and runs, daily logs, master events | the master device | read through the door; a change is a request to the master device |
| Shared settings, and which device is the master | every device keeps a copy with its save time | exchanged when two Macs connect and on every save; the newer save wins (`sharedUpdatedAt` is already there) |
| The backup index | each device, for its own units | the bucket is the truth; the index can be rebuilt from it (`--reindex`) |
| Version, data format, announced releases | each device's record | a peer on a newer data format answers "needs update" and takes no change from the older one; the older Mac's own board keeps working |

- **Moving a card** (`ks-start-ticket` on a ticket another Mac had): this Mac
  asks the other through the door whether it still has a live worktree for
  it. When the other Mac is away, the last snapshot answers, and a card it
  shows as live is refused.
- **Switching the master device** needs both Macs awake: the person-level
  rows are copied to the new master over the link. When the old master is not
  linked, the new one takes them from the old layout (Firestore, once), else it
  starts with what it has (spec section 17).

**What changes for the person, against Firestore.**

- Tailscale, with one account, is needed on every Mac once there are two.
  Today only "one Inbox across the Macs" needs it.
- Two Macs must be awake at the same time for anything to pass between them.
  Firestore held it in between.
- A note or a Briefing change made on the Mac that is not the master waits
  until the master's Mac is awake.
- No Google Cloud project or key is needed for several Macs. Firestore, where
  it stays, is only a place to keep one Mac's rows.

**Porting the existing data.** The first-start copy does for Firestore what the
table below describes, once per Mac, with no dry run: the daemon reads the old
layout, writes the Mac's part, reads it back, and only then marks it done
(spec section 13). The old layout is only read, apart from the mark, and stays
as the way back (`ks-flow port-store unmark`, then the old version).
`ks-flow port-store` (dry run first) is for the rest: moving a Mac's rows
between kinds of store by hand (`ks-flow store-switch --go` does it for one Mac, with guards), adopting
a Mac that is gone, and going back to PocketBase. The data-format change of
section 3 (the project id in card ids, bucket paths and time-log names) is not
part of this copy; it is a later local step on each Mac.

| Data in Firestore | Ends up |
|---|---|
| Cards and sessions | in the store of the device named on each row. Live ones are also rebuilt from disk when a daemon starts (worktrees, the main checkout's `workflow/`, transcripts); a session whose transcript Claude has already pruned comes only from the copy |
| Notes, reminders, Briefing items and runs, daily logs, master events, Slack names, shared settings | the master device's store (card reminders: the card's device) |
| Backup index and run history | each device's rows by its `deviceId` |
| Commands (kept 30 days) | the device that ran them; waiting master requests are dropped |
| Device names and labels | kept; the device id is made from the hardware id, so a Mac set up again gets the same id and its rows still match |

- **The Mac that is set up again:** before that, "back up all" there (its
  sessions, workflow folders and time logs go to the bucket) and push its
  branches. Its device id is made from the hardware id, so after the new setup
  its first start finds its own rows in the old layout and copies them; no
  bundle is needed on Firestore. A bundle (`ks-flow port-store export`, then
  `import`) is for a Mac whose rows go to PocketBase or to another Mac. Then
  the two Macs are linked.
- **A Mac that is gone for good:** `ks-flow port-store export` on a Mac that
  reads the database (it reads the old layout; the manifest lists every Mac), then
  `import <bundle> --as <its device id> --force` on the Mac that adopts its
  rows. It takes what the gone Mac had in the old layout.
- **Not in Firestore, done on each Mac by the new setup:** the bucket objects
  move under the project id once; time logs, task-list ids and the shared
  memory folder get the project id in their names (section 3).

**Built in two phases** (owner, chat, 2026-11-29: "Design for these next two
things in two phases", then build).

*Phase 1: links.* What devices say to each other goes through the doors. As
first designed, no data moves: a Firestore database two Macs still share keeps
working, because the code stops using it as a channel (**this did not hold, see
"Changed after the independent check" below**). Three rules make a shared
database and two separate stores behave the same; they still hold:

1. From its store a device reads only its own rows: its cards, sessions,
   backup rows, commands and its own device record.
2. What belongs to the person (every reminder and note, Briefing items and
   runs, daily logs) is read from the store only on the master device. Every
   other device gets it from the master's door, and sends its changes there.
3. Nothing in the store tells another device anything: no listener on another
   device's rows, no command, no request, no version number. (The one
   exception first written here, raising the data-format number in a shared
   Firestore at the daemon's start, became the mark: see "Changed after the
   independent check" below.)

No board writes into another device's record any more: a device's name and
label are its own (another board asks it to change them), "forget" is
unlinking while keeping the last copy, and the master device is part of the
shared settings (newest save wins).

The build spec, with the protocol, the files, the calls and what each slice
must test, is `docs/ks-flow-links-spec.md`. The design is written in this
session; the code is written by subagents (owner, chat, 2026-11-29).

| Slice | What | State |
|---|---|---|
| 1 | The link itself, on its own: door, follower, link codes, last-copy files, the queue for a device that is away (`src/lib/peer/`), tested with two doors on one Mac | built, 102 tests; not committed |
| 2 | The two stores equal, the adding half: what both providers must offer for the daemon to work without a shared database (a device's own rows, its commands), PocketBase included | built, 16 tests (the contract also ran against a real local PocketBase); not committed |
| 3a | The daemon uses the links: publishes its record, cards, sessions and commands; takes commands and master requests through the door; learns devices, card owners, versions, releases and the shared memory's head from the links | built, 35 tests; two real daemons smoke-run against each other with throwaway folders; not committed |
| 3b | The commands: `ks-flow link`, `unlink`, `device-run`, `commands`, `peers`, `devices`, `card-owner`. Three fixes (no timed read of commands; Tailscale touched only for a link; calls the board queues are sent at once). Then the listeners, commands and master requests leave the store's interface | built, 523 tests in `src/`; two daemons and the commands smoke-run on loopback; not committed |
| 4 | The board: other devices' cards from the links; person-level pages on a device that is not the master; Commands and Settings → Devices | built, 35 tests, type check and build clean; tried against a fake door only; not committed |
| 5 | Tailscale: publish the door, clear our own leftover mapping at start, `ks-setup doctor` checks, the docs, versions | built: the door's publishing and the mapping check were slices 1 and 3a; this slice made the three fixes of 3b's answers (`unlink` asks y/N; `ks-start-ticket` refuses on `card-move`'s exit 1; `moveCardVia` first set the new owner and put it back when the old owner refused, which the each-Mac-in-its-own-part change removed: a move is now the old owner releasing the card and the new Mac writing it), the doctor's `ks-flow:door` and `ks-flow:links` checks and the "2+ Macs" count from the links (also on PocketBase), the setup skill, the KS rules, the docs and release notes, and the versions (ks-flow 0.10.0, ks 1.5.1); 526 tests in `src/`, 10 more in the `ks` scripts at the time; not committed; Tailscale and two real Macs not tried |
| Fix slice | The findings of round 14 (the door's security, the `person.get` bug on the board, a single Mac with no link) | built; 653 tests in `src/`; not committed; not tried on real hardware (spec sections 12, 16, 19) |
| Phase 2, 1 | The port tool: `ks-flow port-store export` and `import` (a bundle folder, dry run by default, own rows or the whole store), with the leftovers of phase 1 | built, 571 tests in `src/` at the time (the tool also ran against a throwaway PocketBase); not committed; not run on real data |
| Phase 2, 2 | Each Mac in its own part of Firestore (`ksFlowDevices/<device id>/…`): the first-start copy, the write gate, the mark and `ks-flow port-store unmark`; the backfill and the shared-Firestore rules go | built; not committed; not tried on a real database (spec sections 13 and 18) |
| Phase 2, 3 | Becoming the master (the notes, reminders and Briefing come over the link, as the exact set) and, first, an automatic store switch (Settings → Store) | built; 710 tests in `src/` after the follow-up slice; the automatic switch was replaced in the round 15 fixes (spec sections 17, 20, 21, 22) |
| Docs pass | README, `CLAUDE.md`, release notes, the setup and config skills, the doctor's key fix, this section and the spec brought in line with the code | done; ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, none released |
| Round 15 fixes | The independent check of phase 2 (spec section 23): notes that waited for an old master are never lost, the copy gate closed where it was open and held writes that fail, `unmark` puts both numbers back and `mark` exists, commands run only when handed over (PocketBase's open command table), a wrong clock, a closed door only with a link | built; 763 tests in `src/` (spec section 24) |
| Store move | The automatic store switch is gone. A person moves each Mac with one command, `ks-flow store-switch --go`, in the foreground (`--back`, `--status`); `.env` wins for the store names; `meta/left` marks a store a Mac left; a daemon that starts on it writes nothing | built; 782 tests in `src/`, 67 in `web`; not committed; not tried: the real stop and start, a real Firestore, a daemon on a left store (spec section 25) |
| Docs pass 2 | The same files again, after the round 15 fixes and the store move | done; ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, none released |
| Round 16 | The independent check of the store move (spec sections 26 to 28) and its fixes: a command's hand-over carries a digest, the take-over writes the waiting notes before it is done, going back to 0.9 after a branch trial is caught (`recopy`), the complete-set rule for a take-over, the clocks compared at the `hello`, one rule for reading `.env`, and the move rebuilt around a lock and a journal (spec sections 29 and 30). Two points left by that (an empty provider line is no line; bootstrap leaves PocketBase alone while the lock exists) are decided in section 31 and built in a last small slice | built; 913 tests in `src/`, 72 in `web`; not committed; not tried on real hardware |
| Docs pass 3 | The same files again, after round 16 | done; ks-flow 0.10.0, ks 1.5.1, ks-master 0.1.2, none released |

**Phase 2 status (2026-11-30).** Built: the port tool, each Mac in its own part
of Firestore with its first-start copy, becoming the master (with the notes
that waited for the old master, written before the take-over is done, and the
complete-set rule), the fixes after the independent checks (rounds 15 and 16),
going back to 0.9 after the copy (`ks-flow port-store recopy`), and the store
move: each Mac is moved by a person with one command, in a terminal, not by its
daemon, and the move runs under a lock with a journal and one undo. Measured on
2026-11-30, after the last small slice: 913 tests in `plugins/ks-flow/src`, 72
in `web`, 167 in `plugins/ks/scripts` (166 pass; one old failure). No test
starts the daemon, `bin/ks-flow`, the real stop and start of ks-flow, the
board's pages or `bootstrap.sh` as a whole, and none reaches Firestore. Never
tried on real hardware: two real Macs, Tailscale itself, the first-start copy
on a real Firestore, the mark, `unmark` and `mark` on a real database,
`recopy` after a real trial of 0.9, normal running inside a Mac's part of a
real Firestore, a real store move and its real stop and start, a daemon that
starts on a store it left or under a move's lock, a take-over between two real
Macs, `port-store` on real data. **`ks-flow store-switch --go` is not to be run
on real data before it was tried on a Mac whose data can be lost.**

**Changed after the independent check (round 14, 2026-11-29).** "No data
moves, and three rules keep a shared Firestore working" did not hold: rules
kept by a filter cannot stop two Macs writing the same document (the backup
index, a card that moved, the master choice of a new Mac). So on Firestore
each Mac now works in its own part of the database
(`ksFlowDevices/<device id>/…`). At its first start on 0.10 a Mac copies its
own data there from the old layout and never writes the old layout again;
the master Mac also takes the notes, reminders, Briefing rows and shared
settings. The old layout stays as the way back. When a release build has
copied, it marks the old layout so a Mac still on 0.9 stops writing there
and updates; `ks-flow port-store unmark` undoes the mark. A build from this
branch copies but never marks. The spec has it as section 13, the findings
as sections 12, 15 and 16.

*Phase 2: porting.* On Firestore, each Mac's first start copies what it owns
from the old layout into its own part (table below), and a tool, `ks-flow
port-store`, copies between stores (one file per Mac, dry run first). Built;
see "Phase 2 status" above.

- **Changed from the first draft:** the project id in card ids (section 3) is
  not part of this copy. Once each Mac has its own store, that change is a
  local step on each Mac, with no second Mac to keep in step. So data crosses
  between places once (here), and step 3 re-keys it in place later.

**Cannot be tried from the session that builds it:** two real Macs, and
Tailscale itself (its command does not run inside the session's sandbox).
The link is tested with two doors on one Mac; the Tailscale part is written
from its docs and from what `ks-flow inbox-check` already does, and needs the
owner's try.

**Decided by the owner in the Inbox (2026-11-29).**

- **Notes, reminders and Briefing live on the master Mac only.** Another Mac
  reads them through the link; a change made there waits while the master
  Mac is asleep.
- **Which store: PocketBase by default, and the user can switch to
  Firestore.** Their words: "This is not a per-project or per-device setting.
  This will be a per-system (I mean it applies to all projects in all
  connected systems) setting." So the kind of store is one choice for every
  linked Mac and every project, carried with the shared settings. Each Mac
  still holds only its own rows: in Firestore each Mac gets its own part of
  the database. A Mac that lacks what the chosen store needs (the Firestore
  key) says so and stays on its current store until it has it. Each Mac is
  moved by a person with one command, `ks-flow store-switch --go`, which copies
  that Mac's own rows into the new store with the port tool's code (spec
  section 25; section 30 replaces its gate, undo, `--yes` and outbox with a lock
  and a journal). **Decided by the owner (Inbox, 2026-11-30): one command per
  Mac is how it should be.** A Mac never moves to the chosen store by itself.
  The automatic version was taken out because it could replace a live store's
  rows with old ones (spec section 23, A1 to A5).

**Open.**

- `tailscale serve` keeps its mappings across a reboot, and Plannotator's
  door then refuses to start over its own leftover (`ks-flow inbox-check` is
  the stopgap). Ours uses fixed ports on both sides, so a kept mapping is
  still the right one (spec, "Ports"). Untried.
- Per Tailscale's docs, `serve` passes the caller's Tailscale login in a
  header. Whether the door also checks it, on top of the token, is untried.
- The network-agnostic door (own certificate pinned at link time, any
  network) stays possible later: a link already stores an address and a
  token.
