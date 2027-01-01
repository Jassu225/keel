# Plan: the first Codex version of Keel

> **Since changed:** a ticket stays in the app it was started in (keel 2.58.0), and Codex no longer needs
> Claude Code on the same Mac (keel 2.31.0, 2.39.0). Where the plan below says otherwise, it is history.
> What holds today is in `apps-compared.md`.

Approved by the user on 2026-12-17, after a second agent's check. Being built; see
"As built" at the end. Background, and what was
tested before: `codex-support.md`.

## What you get

- `keel start KAR-123 --app codex` makes the worktree and opens Codex there,
  ready to work. The ticket goes through its four phases, as in Claude Code.
- The plan and the implementation each run in a new session, as today. You start
  each one with `keel session start --app codex`; Keel prints the line to type.
- Time is logged per phase, and the ticket's card shows which app works on it: a
  Claude or ChatGPT logo in its top bar, after the status.
- Each project has a default agent, Claude Code or Codex, chosen at setup and in
  Settings. `--app` picks the other one for a single ticket.
- Claude Code keeps working as it does now.

**Not in this version:** auto-mode, starting from the master,
live Codex sessions and their backup on the board, the context nudge, the status
line pills, the phone. "After this version" says when they come.

## What today's tests settled

Run on this Mac with the real Codex 0.178.0 in a throwaway folder, with a fake
model that answers from a script, so no account was used.

| Question | Answer |
|---|---|
| Do Keel's scripts run as Codex hooks? | Yes, unchanged. `time-log.sh` wrote the right lines, and all 15,469 characters of the Keel rules reached the model |
| Does an approved hook still run after a Keel update? | Yes, when the hook is one fixed command, `keel hook event`. It ran unasked after its script changed and after the `keel` command file was rewritten |
| What if the hooks are not approved yet? | They are skipped. `codex exec` says nothing about it, so `keel setup doctor` has to check |
| Can Keel commands run outside Codex's sandbox? | Yes, with one rule per command. As in Claude Code, the command must stand alone: with a pipe, a redirect or `cd … &&` it ran inside the sandbox |
| Can one worktree switch Keel on, with it off everywhere else? | Yes, with a small `.codex/config.toml` in the worktree, kept out of `git status` |
| Does Codex need `AGENTS.md`? | Not in KarmaSuite: the same file makes it read `CLAUDE.md` where there is no `AGENTS.md`, and can allow writing to the knowledge base. Where both exist, as in agent-works, Codex reads only `AGENTS.md`; there Keel's own page tells the agent to read `CLAUDE.md` first |
| Can some Keel commands run freely and others ask? | Yes. Where two rules match, the stricter one wins |

Traps found:
- **Scripts must not run from Codex's own copy of the plugin.** There,
  `ensure-setup.sh` starts an `npm ci` and records that versioned folder as if it
  were a clone. The fixed `keel` command avoids it: it always finds the copy
  Claude Code uses.
- **The Codex manifest needs its `$schema` line.** Without it Codex silently falls
  back to Claude's manifest and fails on its hooks file.
- **Approval goes by a hook's place in the file.** When another tool puts its hook
  before Keel's, Keel's is no longer approved and stops without a word. Added after
  it, nothing changes. Changing a hook's time limit or text limit also ends its
  approval, so these are settled before you approve, and Keel never rewrites them.
- **A hook that ends with code 2 blocks your prompt,** and an older `keel` ends that
  way on a command it doesn't know. The hooks file covers every Codex session, so the
  hook line ends in `|| true`.
- **Updating a Codex plugin switches it on everywhere.** Keel switches it off again
  after each install or update.
- **Codex ignores the worktree's settings when the main checkout isn't trusted,** and
  says nothing. You trust a folder once, when Codex asks.
- **Two events differ** (from the code). Codex sends `PermissionRequest` where Claude
  Code sends `Notification`, and `Interrupt` when you stop a turn. Unmapped, time
  spent waiting for you would count as the agent's.

## How it fits together

| Piece | Where it lives | Who puts it there |
|---|---|---|
| Skills (the phases, the agents, Linear) | The `keel` and `keel-linear` plugins, installed in Codex but switched off | `keel setup codex` |
| Hooks | `~/.codex/hooks.json`, added after what is there, so Plannotator's stays approved | `keel setup codex`; **you approve them once** with `/hooks` |
| Sandbox rules | `~/.codex/rules/keel.rules`: the reading commands of `keel`, `keel-board`, `linear`, `slack` and `grain` run freely; what changes something (a Linear or Slack write, `keel worktree remove`, `keel-board device-run`) asks | `keel setup codex` |
| Switch, `CLAUDE.md`, knowledge base folder | `<worktree>/.codex/config.toml` | `keel start` / `keel session start` with `--app codex` |
| Keel rules, the project's rules, and a short page on Codex | Added at session start by the hook | Keel |

The hooks file is for every Codex session on the Mac, so `keel hook` does nothing
unless that checkout's `.codex/config.toml` switches Keel on.

`keel setup codex` changes files in `~/.codex`, so it shows them and asks first. It
never approves hooks for you. `git commit`, `git push` and `gh` get no rule: Codex
asks you each time, and you can allow them there.

This version needs Claude Code's Keel on the same Mac, because the scripts run from
that copy.

## Steps

Each step ends with a check in Claude Code too, since it changes what Claude Code loads.

1. **Commands and agents become skills.**
   - `project-manager`, `user-context-generator`, `research_codebase`,
     `create_plan`, `implement-plan`, `create_pr`, `create_handoff` and
     keel-linear's `linear` move from `commands/` to `skills/`, with the same names,
     so `/keel:create_plan` stays. `architect`, `auto` and `demo-video` stay commands.
   - The five agents' texts become skills that say at the top to run in a subagent.
     Claude Code keeps a short agent file for each that loads the skill, so it
     doesn't lose the model and the read-only tool list. Try this with one agent
     first: whether a plugin's agent can load its plugin's skill isn't tested. If it
     can't, Claude Code keeps its full agent files and a test keeps the texts equal.
   - What differs in Codex goes on one page, `rules/codex.md`, not into each skill:
     how to ask, how a plan is approved, how to start a subagent and message it, how
     one skill opens another (`$keel:…`) and takes its arguments, what stands in for
     the task list and `/code-review`, the session id (`CODEX_THREAD_ID`), that Keel
     commands stand alone, and to read `CLAUDE.md` or `CLAUDE.local.md` when it
     wasn't loaded.
   - *Check in Claude Code:* every command opens by its name; the research runs these
     agents and no general one (the time log names each), and one quotes a line of its
     skill; and the plan is still refused in the research session, typed and picked
     by the agent.
2. **The Codex side of the plugins.** `.agents/plugins/marketplace.json` listing
   `keel` and `keel-linear`, and a `plugin.json` with no hooks at each plugin's root.
   A test fails when a plugin's versions differ.
   *Check:* both load in Codex without warnings, and `claude plugin validate` gives
   the same result as before.
3. **Hooks.** A new `keel hook event`, the one command every hook runs; it always ends with
   code 0. `time-log.sh` maps the two events. The session-start hook adds `rules/codex.md` in
   Codex and raises the limit on its text.
   *Check:* the fake-model test becomes part of the repo, so each Codex update can be
   tested without an account. It also runs the hooks against an old `keel`, and stops
   a turn half way, which today's tests didn't. In Claude Code, the same events give
   the same time log as before.
4. **`keel setup codex`,** its doctor checks (installed, off by default, folder
   trusted, hooks approved, rules, versions level with Claude Code's), and the Codex
   copy in `keel setup update`.
   *Check:* on a copy of `~/.codex` first; a second run changes nothing, and after an
   update the plugins are still off by default.
5. **`--app codex`** on `keel start` and `keel session start`. Codex starts by itself
   (`--no-daemon`) and without `-c` (now two for the status line, see "As built"), so the phone can be added later. A repo that
   commits its own `.codex/config.toml` is refused with the reason, and so is `--auto`.
   Before each start it asks Codex what it would load in that folder, and says so when
   Keel's skills are missing (folder not trusted) or its hooks aren't approved.
   `keel session restart` replaces a Codex session too (added later, see "As built"). Auto-mode
   can't be switched on for a Codex ticket, on the board or with a command.
   Closing the window skips Codex's end-of-session hook. That needs nothing here: the
   time log counts no time after the last event, and the test showed that what the
   session left running stops.
   *Check:* `keel start` without `--app` does what it did.
6. **The default agent.** See "Which agent a ticket gets" below.
   - `keel setup` asks for it per project, from the supported agents found on this
     Mac; the board's Settings page shows it in the project's settings, with this
     Mac's own choice under it.
   - One list in the code names the supported agents, so Gemini CLI or Cursor is one
     more entry later.
   *Check:* with nothing chosen, everything starts Claude Code as today. With Codex as
   the default: a ticket started by the master or with `device-run`, and a restart of a
   ticket from before this version, still open Claude Code.
7. **The logo on the card.** It shows the ticket's `app`, a new optional field in
   `state.yaml`: written when the ticket starts, changed only by `--app`, and kept when
   `keel start` runs again. A ticket without it shows Claude's logo. The board already
   stores the whole `state.yaml`, so the store needs no new field.
   *Check:* you see it on the real board in dev mode before it ships.
8. **Real tries, with you:**
   - First a small unit in **agent-works**, through all four phases.
   - Then a **KarmaSuite ticket**, which adds Linear and its token.
9. **Release:** keel 2.21.0, keel-linear 0.2.0, keel-board 0.34.0. Update the docs,
   then Mac B.

Steps 1 and 7 can be released on their own if Codex holds something up.

## Which agent a ticket gets

The first of these that is set:
1. `--app` on the command.
2. The ticket's own agent (`app` in its `state.yaml`), so a later phase doesn't change
   apps by accident. A ticket from before this version has none and counts as Claude
   Code.
3. This Mac's own choice for the project (optional).
4. The project's default, the same on every Mac.
5. Claude Code.

- **Code decides, never an agent.** One function in Keel's scripts reads these in
  order and returns the agent. `keel start`, `keel session start` and later the
  daemon all call it, before any session opens. No prompt or rule text mentions the
  default. Each case in the list gets a test.
- **Why per project, with an optional choice per Mac:** which agent suits a project
  is the same on both Macs, so you set it once. A Mac without Codex, or one where you
  want to try it first, can differ. Worktree folders already work this way.
- **Where it is kept:** the project's default in its shared settings, not in its
  profile: an older Keel refuses a profile with a field it doesn't know, and would
  then make no worktrees. This Mac's choice goes with its other overrides in
  `projects.json`.
- **When the chosen agent isn't set up on this Mac,** `keel start` stops and says so,
  with the `--app claude` line to use instead. It never switches on its own.
- **In this version the default counts only for what you type yourself:** `keel start`
  for new work, and `keel session start` outside a ticket. New tickets from the master,
  the board or in auto-mode get Claude Code, and say so when the default is Codex. The
  next version changes that. A restart names the agent of the session it replaces, so
  it can't switch. The master itself stays in Claude Code.

## Choices made, easy to change

- **A ticket may change apps between phases.** Each phase starts from files, so
  nothing extra is needed: pass `--app` when you start the next one. The logo changes with it.
- **agent-works goes first:** it has no tracker, so fewer new parts at once.
- **The KarmaSuite try runs without KarmaSuite's own hooks** (format, lint, the Neon
  guard): they belong to `ks-karmasuite`, which gets its Codex part in the next
  version. Until then the agent runs the checks itself. Your Codex setup has no Neon
  connection today; don't add one before the guard is there.
- **Reading runs freely, changes ask.** One rule per whole command would mean fewer
  questions, but also Linear writes and worktree removal without one.

## After this version: "master, pick a ticket and run it in auto-mode in Codex"

Built as `codex-auto-mode-plan.md` describes (the text below is the earlier proposal, with `codex queue` where the plan has keel-messaging's `ask-master`).

Not possible with this version. It needs two more:

1. **The master starts Codex tickets, and they restart themselves.**
   `keel-board device-run … start-ticket KAR-123`, which then follows the project's
   default agent or takes `--app codex`, a restart that opens
   the next window and closes the old one, and Codex sessions on the cards. The
   master stays in Claude Code. A Mac that isn't updated refuses the new option with
   a clear message. `ks-karmasuite` gets its Codex part here.
2. **Auto-mode.** Today the ticket's session and the master talk through Claude
   Code's own messages, which Codex doesn't have. Proposed, not tested:
   - **Codex to master:** a `keel` command drops the question in the master's request
     folder, which the master already reads when idle.
   - **Master to Codex:** `codex queue`, which worked in the tests.
   - **Across Macs:** the Inbox at first, because the board's commands carry no free
     text on purpose.

   The context nudge comes here too.

Then the rest of `codex-support.md`: backup of Codex sessions, the
phone once there is access.

## Open until the real tries

- Whether a Keel command gets its token from the Keychain in a real Codex session.
  It runs outside the sandbox there, so it should.
- How well Codex follows the phase texts, which were written for Claude.
- Whether Codex stays quiet about a permission that a rule already allows; if not,
  the time log needs a finer rule.

## As built

- **Agents load their skill** (tested with the real Claude Code and a fake model): each
  of the five gets its full text, also with a limited tool list. No fallback needed.
- **Old and new Keel behave the same in Claude Code** in that test: every command opens
  by its name with its arguments, and the plan is refused in the research session, typed
  or picked by the agent.
- **The Codex event names are mapped in `keel hook`,** so `time-log.sh` did not change.
- **The separate-session check is in this version** (added on 2026-12-17, the user's yes):
  Keel refuses the plan in the session that did the research, and the implementation in
  the one that planned, typed or opened by the agent, with the same rule as in Claude Code.
  It relies on Codex opening a skill with a command that names its `SKILL.md`.
- **Every hook runs one command,** so what comes later, such as the context nudge, needs no
  new approval.
- **The setup question** is asked by `/keel:setup`; `keel project agent` is the command
  behind it.
- **A Codex session replaces itself after all** (asked for on 2026-12-17, during the first
  try): `keel session restart` ends the `codex --no-daemon` it runs under and opens the next
  session in a new window. Only that one: Codex's shared server runs other sessions too.
- **Long skills are cut off at 8,000 bytes** when a message names them (seen in the first
  try). `rules/codex.md` tells the agent to read the whole file; the main skills get shorter
  before the release.
- **The status line is in this version** (asked for on 2026-12-17, after the first try):
  `codex-statusline.ts`, with the figures Claude Code's has. Codex ignores a status line
  chosen in a project's config, so `keel-codex` passes it with `-c`. That has to change when
  Keel moves to Codex's shared server (the phone), which a `-c` keeps a session away from.
  Not yet seen in a real window: the sandbox has no terminal.
- **Sessions have names** (asked for on 2026-12-17): as Claude Code's, shown first on the
  status line, for `codex queue`. Codex to Codex on one Mac only; Claude Code to Codex and
  back, and other Macs, are still open.
- **The plan asks for plan mode:** opening the plan's skill without it makes Keel's hook remind the
  agent to ask for `/plan`. The mode comes from the session's log (`collaboration_mode_kind`):
  Codex 0.178 never sends `plan` in a hook's `permission_mode`, whatever its schema says.
- **The store needs no new field for the logo,** and one optional key for the default.
