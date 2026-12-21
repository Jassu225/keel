# Keel Plugin

Claude Code plugin for Keel: phased development workflows. Takes a ticket or a unit of work through context, research, plan and implementation, using slash commands and specialized agents. Linear, Slack and Grain are separate plugins (`keel-linear`, `keel-slack`, `keel-grain`), installed only where a project uses them.

## Development Setup

For plugin development, clone the repo and run `init-dev`.

```bash
cd plugins/keel
./init-dev
```

After running, restart your terminal (or `source ~/.zshrc`) and use:

```bash
keel session start
```

## Setup

See the repository README, "Setup": install per project from inside your
KarmaSuite checkout (`claude plugin install --scope local ks-suite@karmasuite`,
then `keel setup apply` in a terminal), a first install from any clone
(`plugins/keel/init`: Keel's own copy, then `keel setup apply --first`; Claude Code, Codex or
both), or, for development, `plugins/keel/init-dev`. All run
`scripts/keel-setup`; tokens go in the Keychain (`keel config secret …`), other
settings in `~/.keel/config` (`/keel:config`).

## Sessions start without Keel's tokens

A sandbox hides files, not environment variables, so a token in a session's
environment is readable by every command the agent runs. The Keel CLIs fetch
their tokens themselves (Keychain, `~/.keel/config`); an agent never holds one.
`scripts/lib/session-env.sh` therefore takes out of every session Keel starts
(`keel session start`, `keel start`, `keel session restart`, the master, a
window the keel-board daemon opens): the `secret` keys of
`scripts/lib/keel-config-keys.txt`, the `gcs` keys, and keel-board's own
(the `FIRESTORE_*`, `FIREBASE_*` and `POCKETBASE_*` names only: `GCP_*`, `PB_*`,
`DB_PROVIDER` and `GOOGLE_APPLICATION_CREDENTIALS` can be your own variables for
project work and stay; the no-proxy lists such as `NO_PROXY` always stay). It also takes out a Codex proxy left over
from the session that opened the window (Codex's proxy dies with its session):
the proxy variables that point at the ports named in Codex's own
`GIT_SSH_COMMAND` marker, never a proxy you set yourself. It runs in
`lib/terminal.sh` (the Ghostty window) and first thing in `scripts/keel-claude`
and `scripts/keel-codex`. A token you export in your own shell on purpose is
removed in a Keel session too: that is intended (the rules say never to supply
one). Not covered: the legacy clone launch of `keel-claude`, which exports the
old `scripts/.env` itself until `keel config import-legacy`.
A token kept only in keel-board's own `.env` is no longer passed to sessions or
plugin jobs: move it to the Keychain with
`keel config import-legacy --keel-board-env <keel-board data dir>/.env`.

## Adding Components

### Commands
The phases' commands are skills, `skills/<name>/SKILL.md`, so that Codex loads them too:
`/keel:<name>` in Claude Code, `$keel:<name>` in Codex. What only Claude Code has is
still a `.md` file in `commands/`.

### Agents
Add `.md` files to `agents/`. Reference them with `subagent_type: "keel:agent-name"`.

The research agents (`codebase-locator`, `codebase-analyzer`, `codebase-pattern-finder`, `web-search-researcher`) also hold `SendMessage`, so the orchestrator can keep a follow-up conversation with a running agent instead of re-spawning it with lost context.

### Skills
Add a directory to `skills/` containing a `SKILL.md` with `name` + `description` frontmatter (plus optional `references/` files it links to). Claude Code auto-discovers it — no manifest entry needed — and loads it when the description matches the task.

Current skills:

### Hooks
Edit `hooks/hooks.json` to add event handlers.

The following scripts run automatically on Stop and SubagentStop events:
- none for formatting, linting or type checking: those are a project's own (KarmaSuite's are hooks of the `ks-karmasuite` plugin)


#### Session name

A `SessionStart` hook (`scripts/session-title.sh`, on startup, resume and clear) names the session after the checkout's workflow unit: the ticket id (`KAR-13147`), or for a project its workflow folder name. The name is also the peer name `ListAgents` prints and `SendMessage` takes, so it is kept short and space-free; the statusline's ticket pill carries the ticket. The hook's `sessionTitle` only reaches the transcript: the live peer name is fixed at startup, before hooks run, so a new session would keep its derived `<folder>-<xx>` name until resumed. `keel session start` therefore also launches with `--name <title>` (from `session-title.sh --print`; with this Mac's keel-board device label in front once 2+ Macs share the board, `B:KAR-123`, so peers on different Macs can be told apart), unless you pass `--name`, `--resume` or `--continue` yourself. Outside a workflow checkout the name is left alone. The lookup is `scripts/workflow-unit`, which the shell statusline uses too. (The session's UUID can't be set this way; only `claude --session-id <uuid>` chooses it.)

#### Statusline (split: script + function-hook module)

In `keel session start` sessions the statusline is split in two:

```
@KAR-13147 | 110k/1000k (11%) |  jaswanth/kar-13147-map-employee-fails-to-assign-expenses-to-the-correct-bc
▸▸ bypass permissions on (shift+tab to cycle) · PR #6724 · ← for agents
( KAR-13147 ↗ ) Plan phase ( ● IN PROGRESS ) ≡ more     5h: 13%/21%(3h 56m) 7d: 60%/74%(1d 18h 46m)
```

- **Static half**: `scripts/statusline`, in the statusline's own area: session name, context, branch. `keel session start` exports `KEEL_MOD_STATUSLINE=1`, and the script stops after this line (plain `claude` sessions get its full output, ticket link and rate limits included).
- **Interactive half**: the module `hooks/register.tsx` lists under `modules`, drawn in the prompt's hint line, one row under Claude Code's own line (kept as it draws it, `next(e)`, so its live pills keep working): a ticket pill linking to Linear (brightens under the pointer), the current phase (`Plan phase`) and a status pill (`● IN PROGRESS`, `↺ REVISITING`, `◎ NEXT · NEW SESSION`, `◎ UP NEXT`, `✓ DONE`), `≡ more` / `≡ less` (opens or closes the project pane; closing it any other way flips it back), and the rate-limit windows at the right, colored by projected usage at reset as the script does (`hooks/statusline/usage.ts`).
- **Which workflow**: the `state.yaml` under `workflow/` whose `worktree_dir` is this checkout's git root, or, for older ticket states without `worktree_dir`, `workflow/*/tickets/<id>/state.yaml` from the ticket id in the branch name (the lookup `scripts/workflow-unit` does). Outside a workflow checkout the row has no pills.
- **Live, on one clock**: every refresh runs off a single 5s tick (`hooks/live/schedule.ts`): each job has its own interval, read every tick, and never stacks on itself. `state.yaml` (when its mtime changes) and the rate limits every 5s; the Linear status every 60s and the phase times every 60s, only while the pane is open; the PR previews, also only while the pane is open, every 10s while a build runs or for 90s after a `git push` from the session, else every 2 min. The pane's pulsing dot keeps its own 80ms timer. When a phase completes, a toast names the next phase. A new session in the same process (`/clear`) cancels the previous one's jobs, so they never run twice.
- **Links** everywhere (statusline and pane) are drawn by one `linkTo`: the text underlined, then `↗`; pills by one `pill`. Pills use Nerd Font powerline caps (`\ue0b6` / `\ue0b4`).

#### Project pane (`/keel-project`)

`/keel-project`, or the statusline's `≡ more` button, opens a pane with everything the checkout's `state.yaml` records (docked beside the transcript in fullscreen, inline otherwise):

- **Header**: the ticket pill (links to Linear) and the Linear status pill: live, fetched on open and every 60s while open (`linear issue get --json` from the keel-linear plugin, ~4s; none without it), in Linear's own state color, with `live · 11:31 AM`; until the first fetch (or if it fails) the state `keel start` recorded, marked `snapshot` (`hooks/live/linear.ts`). Below, after a blank row, the current phase and its status pill, exactly as the statusline shows them (one `workflowStatus` feeds both, e.g. `Plan phase ( ● IN PROGRESS )`); then the title, and priority, estimate, assignee (or project lead), due date.
- **Phases**: each phase with its status glyph, start → end in local time, and in brackets the **engaged time** from the ticket's time log (`~/.keel/time/`, see `scripts/README.md`, "Time tracking") with the iteration count, e.g. `(18m engaged, 2 iterations)`; the calendar span is not shown, as it says little. Beneath the phases, **No phase** (time with no phase in progress, when there is any) and **Total**: the unit's engaged time in bold, then agent time. The phase being worked counts up to now, refreshed every 60s. The phase being worked pulses on the terminal: its dot is a one-cell `Raster` repainted every 80ms (`$.ui.blit`, no redraw of the pane) between dim and bright amber, a ~1.6s breath (`hooks/project/pulse.ts`); other surfaces show it still.
- **Slack**: every thread under `slack:` (project thread, release thread, PR review threads), linked.
- **Pull requests**: each PR's GitHub link, its review thread, its Vercel preview, and when it was opened. The preview is the newest deployment of the PR's branch, read through Vercel's MCP server (`$.mcp.call('plugin:vercel:vercel', 'list_deployments', …)`). When a project registers the same server itself as `vercel` (karmasuite does), the session keeps only that one, so the pane falls back to that name and sticks with whichever answers. Each branch is looked up on its own once (`{ slug: <GitHub org>, branch, limit: 1 }`). After that, one call per poll covers every PR: the team's deployments since the last poll (`{ slug, since, limit: 20 }`, reaching back to the oldest build still under way), matched to the PR branches. A full page means more happened than it shows (a pane closed for hours), and each branch is looked up again. The preview is shown as a pill (`▲ DEPLOYING`, `▲ PREVIEW`, `▲ PREVIEW FAILED`), `open preview` (the branch's stable alias, `<project>-git-<branch>.…`, asked of Vercel once per branch with `list_deployment_aliases`) and `build logs`. A failed call (the server still connecting, reconnecting after sleep, refusing on auth, or the vercel plugin not installed) keeps the last preview shown, logs the reason to the transcript once per new reason (`keel: PR previews unavailable, retrying every 2 min: …`), and asks again at the 2-minute idle interval. Without a Vercel server the PRs show no preview. Logic: `hooks/live/vercel.ts`.
- **Linear**: the ticket or project, the parent project, a project's PRD/prototype/TAD/plan tickets, initiatives, labels.
- **Workspace**: the worktree path (with a copy button) and the unit's workflow folder (`workflow/<user>/tickets/<id>`, holding `state.yaml`, `resources/` and the handoffs) as one `file://` link that opens the folder (plain text on desktop, which links only `https:`), with its own copy button for the full path.

The full `state.yaml` is parsed by `node` with the `yaml` package `scripts/` already ships (`hooks/project/info.ts` turns it into the pane's view), and re-read whenever its mtime changes. A plugin gets one hooks module, so `hooks/register.tsx` holds both the statusline's and the pane's hooks; the logic lives in `hooks/statusline/` and `hooks/project/`.

- The `$.state` contract is `types/index.d.ts`, named in `plugin.json` as `"types"`. The engine writes API types into `.claude-plugin/types/` when it loads the plugin, with its own `.gitignore`, so they are never committed.
- Check changes with `claude plugin validate plugins/keel` and `claude plugin test plugins/keel` (tests in `hooks/statusline/statusline.test.ts`, `hooks/project/pane.test.ts`, `hooks/live/live.test.ts` and `hooks/reload/auto-reload.test.ts`), and type-check with `plugins/keel/scripts/node_modules/.bin/tsc -p plugins/keel` from the repo root (the committed `tsconfig.json` extends the generated types, so it works once the plugin has loaded). A `--plugin-dir` session (`keel session start`) hot-reloads the module when its files change.

#### Reload after an update

Open sessions pick up a new Keel release on their own (a port of Plannotator's auto reload, `hooks/reload/`). When the module loads it notes the keel and keel-board versions it loaded (and keel-master's in a master session); every 60s, on the same clock, it compares them with the `plugin.json` versions in each plugin's live folder, found as `keel root` finds it (`hooks/reload/installed.ts`). A clone read in place counts only a `plugin.json` version change, not every edit. When they differ it runs `/reload-plugins` itself (its output hidden), only while the session is idle: no main-loop turn running (subagents don't hold it), no prompt on its way in, and an empty prompt box. It tries each target (the set of versions) once per session, recorded in `$.store` so the record outlives the reload; a run the engine refuses is retried after the next turn, at most 3 times. Never `--force`. When it can't (the reload loaded the old code, the retries are spent, the store fails), the hint row shows an amber pill `⟳ keel 1.1.0 — run /reload-plugins` and one toast says the same; the pill goes once the versions match.

### Permissions in Codex
`keel setup codex` writes the git folders a ticket worktree needs (and the knowledge base's) into the person's Codex permission profile, and `keel setup doctor` names what an auto run still stops at (`codex:auto`). A profile with deny entries (or a shape Keel can't read, which it treats the same way) keeps every command in the sandbox, one a rule allows too, so `git push` and `gh` ask there; a plain profile that extends `:workspace` and has only write/allow/read entries lets a rule take `git` and `gh` out of the sandbox, measured: plain `git -C <dir> add|commit -m "…"` runs outside, a heredoc or `$(…)` message, `cd x && git` or `VAR=x git` stays in (pin git and gh with `host_executable`; docs/codex-worktree-git-plan.md, "A profile without deny entries", has what that gives up).

