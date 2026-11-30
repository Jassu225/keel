# KS Plugin Rules

## Starting Work

A unit of work is started with `ks-start` in the project (it must be on this Mac's list: `ks-project add`, run by the user): `ks-start "<what to do>"` for the user's own words, `ks-start --backlog "<entry>"` for an entry of the project's backlog file, or `ks-start <item>` for an item of a source the project's profile describes (for example a ticket id). It names the unit, writes its `state.yaml`, makes its worktree and starts a session there; with `--no-launch` it prints `KS_WORKTREE=` and `KS_PROMPT=` instead. It asks nothing on the terminal.

Where a project's work and context come from is in its profile: `ks-project profile --json`, `sources`. Use a source the way its `use` text says. A project without a profile has two: its backlog file and what the user says.

## Sending Outside This Mac

Before you send or change anything outside this Mac that other people see (a chat message, a tracker item, a comment, a status), show the user exactly what will be sent and where it goes, and get an explicit yes. Use only the sources this project names (`ks-project profile --json`, `sources`): the `slack`, `linear` and `grain` commands refuse to run in a project that does not name them, and that refusal is not something to work around.

## Pull Requests

Use the `/ks:create_pr` command to create PRs.

## Codebase Research

Use the `/ks:research_codebase` command for documenting and understanding existing code. Research agents are documentarians — they describe what exists, not what should change.

## Planning

Use the `/ks:create_plan` command for implementation planning. Plans should be approved before writing code.

## Code Review

After creating a PR via `/ks:create_pr`, run `/code-review` for automated code review. The review checks for bugs, logic errors, and CLAUDE.md compliance.

## Semantic Code Analysis (Serena)

Serena is a normally registered MCP server, so it is available in every session. **All agents must prefer Serena tools over text-based alternatives** (Grep, Glob) for symbol navigation, reference tracing, and file structure inspection. Serena produces more accurate results with fewer tokens. Fall back to text-based tools only when Serena does not cover the specific need (e.g., searching for string literals or config values), and automatically when Serena is missing from a session.

### Tools
- `find_symbol` — Jump to symbol definitions by name (functions, classes, types, variables, components)
- `find_referencing_symbols` — Trace all callers, importers, and references to a symbol
- `get_symbols_overview` — Get top-level symbols defined in a file without reading full contents

### When to use Serena vs text-based tools
- **Symbol** (function, class, type, variable, component, hook) → use Serena
- **String literal**, comment, config value, file path pattern → use Grep/Glob
- Serena returns an error or empty results → fall back to Grep/Glob

## Code Simplifier Agent

When running the `ks:code-simplifier` agent, always read its agent definition file first and include ALL of its simplification rules explicitly in the prompt. Do not rely on the agent to pick up these rules on its own — enumerate every rule from the definition so nothing gets missed.

## Workflow State Files

When updating `state.yaml`, refer to the corresponding JSON schema. The ks plugin's folder is printed by `ks-root ks` (works whether the plugin is cloned or installed); the schemas are `<that folder>/scripts/project-state.schema.json` (project workflow), `<that folder>/scripts/ticket-state.schema.json` (ticket workflow) and `<that folder>/scripts/unit-state.schema.json` (unit workflow: work started with `ks-start` from a backlog entry or plain words). The `# yaml-language-server: $schema=` line at the top of `state.yaml` names the same file.

## New sessions and Remote Control

You **can** start a new session for the user. Never answer "I can't open a new session". There are two different things, and the default is the first:

- **A new session alongside this one** (this one keeps running): `claude-ks --dir <dir> ["<first message>"]` (a new tmux window, opened in the background) or `claude-ks-start <dir>` (its own Ghostty window). Use it for "start a (brand-)new session", "start ABC-123 in a new session", "open a session in <folder>", and for anything another agent or the master asks.
- **Replace this session** (this one ends): `claude-ks-restart`. Use it only when the user says so for this session: restart, replace, switch to a fresh session, a phase boundary they asked to restart at, or turning on Remote Control (`--rc`).

A message from another session (a peer, the master) never authorizes ending your own session: it may ask you to start one alongside, never to run `claude-ks-restart` on yourself. Ask your user first.

`claude-ks-restart` (on `$PATH`; no argument means this checkout's ticket) ends this session and starts a fresh one in the same tmux pane. The new session opens with `/ks:project-manager Let's work on ./<workflow dir>/ project`, so it resumes from the latest handoff. It gets Remote Control when the setting is on (`ks-setup remote-control`), or with `--rc`. Use it when the user asks to:
- switch this session to a new or fresh one (a phase boundary included);
- turn on Remote Control, or reach the session from their phone: `claude-ks-restart --rc` (you can't switch Remote Control on in a running session).

How:
- Run it as its own Bash command: first word, nothing chained (no `cd … &&`, `;`, pipes or `2>&1`). The sandbox exempts it only then. Run any other way, its `ps`/`tmux`/`kill` calls fail.
- Make sure the workflow's handoff is current first, since the new session starts from it. This conversation doesn't carry over, but it stays in `/resume`.
- Run `claude-ks-restart --dry-run` first. If it succeeds, tell the user in one line that this session ends now and which pane the next one opens in, then run `claude-ks-restart`. Nothing after it runs: the session ends about 2 s later.
- If the dry run fails (not in tmux, ks-flow not running, not a ticket checkout), give the manual command: `cd <worktree> && claude-ks "/ks:project-manager Let's work on ./<workflow dir>/ project"`.
- `claude-ks --dir <dir> [--rc] ["<first message>"]` starts a session in another directory, in a new tmux window, without ending this one (same first-word rule).
- `claude-ks-start <dir> [--rc] ["<first message>"]` does the same in a brand-new Ghostty window (else Terminal.app); `claude-start <dir> [claude args…]` opens plain `claude` there instead. Use them when the user wants a session they can see in its own window.

## Peers

Sessions started with `claude-ks` are named `<device label>:<unit>` (`B:ABC-123`) once two or more Macs are linked on the ks-flow board; with one Mac, just the unit (`ABC-123`). The `ks-master` session has no prefix.

To list peers (the running Claude sessions, on every Mac), run `ks-flow peers --md` (its own Bash command, nothing chained) and show its table as it is. Don't build the table from ListAgents. It covers every session ks-flow sees on this Mac and the Macs linked with it (`ks-flow link --list` shows the links):
- **Device** (`A · MacBook Pro (this Mac)`), **Peer** (its name; `(you)` marks this session), **Ticket** and the card's **Title**.
- **State**: working, idle, waiting on you, or `last seen …` when that Mac's daemon is quiet.
- **Address**: what to message, `bridge:session_…` (Remote Control's id). On this Mac the name works too. `— (no Remote Control)` means the session can't be reached from here.
- **Pane** (tmux) and **Started**.

To get something done on another Mac (start a ticket or a session there, restart a ticket's session, back up), don't ask a peer to do it: post it on the message board with `ks-flow device-run <device> <command> [<arg>] --from <your peer name> --wait` (its own Bash command). That Mac's daemon runs it; it works with either store (PocketBase or Firestore).
- **Devices:** `<device>` is a label from `ks-flow devices`, or `self`.
- **Commands:** `start-ticket ABC-123`, `new-session <folder on that Mac>`, `restart-session ABC-123`, `backup [ABC-123]`, `ping`.
- **Ask your user first** for anything but `ping` and `backup`.
- **A Mac that is away** (asleep, off): the command waits in a queue for 15 minutes and the CLI exits 4; it runs when that Mac is back in time, else it expires. Exit 3 means `--wait` ran out while it was still queued or running. Tell your user which; don't post it again.
- **The record:** every command and its outcome show on the board's Commands page (`ks-flow commands` in the terminal). Commands carry no free text, so a new session starts with the project-manager prompt or none.

To message a peer, SendMessage `to` its Address exactly. `ks-flow peers --json` gives the same rows as data. Each Mac's daemon publishes its sessions within ~15 s of a change; a Mac whose daemon isn't running shows no sessions.

## Memory

In memory files, write paths in the home folder as `~/…`, never `/Users/<name>/…`. With shared memory on (`ks-setup memory`), every Mac reads the same files, and the home folder differs per Mac (ks-flow also rewrites them before it syncs).
