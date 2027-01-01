# Plan: auto-mode in Codex

> **Changed 2026-12-21 (keel-messaging 0.2.0):** `ask-master` is gone; the master is messaged like any session. An auto-mode session without Remote Control sends `keel-messaging send master --text-file <file> --wait-reply 20m`; `--wait-reply` (any target) is the 20-minute timer. Mentions of `ask-master` below are history.

Proposed 2026-12-18. Revised the same day after a Fable review that ran the real Codex 0.178.0
(verdict: approve with fixes). Built since; the master can run in Codex too (keel 2.36.0). What holds
today is in `apps-compared.md`, sections 8 and 9.

This is item 4 of `codex-support.md`, "Still pending". Read first:
- `auto-mode-plan.md` (what auto-mode is);
- `codex-v1-plan.md` (Keel in Codex);
- `keel-messaging-plan.md` (messages between sessions).

It runs beside `codex-plugins-plan.md`, whose fix round is running now; "Order" says which
files wait for it.

## What you get

- **Same auto run in Codex.** The master, the board or you start a ticket in Codex with auto
  on, and it runs as an auto ticket runs in Claude Code:
  - You still do Phase 1. After it, its questions, phase-skip proposals and plan go to the
    master.
  - It restarts at the phase boundaries and at 50% context.
  - It ends with the PR, the review loop, the P0 video and the Inbox report.
- **The master stays in Claude Code.** The shared auto-mode texts keep saying how to reach it,
  and name no app or plugin.
  - Where a route they name isn't open to a session, such as Remote Control in Codex, the
    session takes another route its instructions give.
  - In Codex that route is keel-messaging's `ask-master`. keel-messaging's own rule describes
    it, and that rule is added only where the plugin is on.
- **Claude Code is unchanged.** Its auto sessions work as today, and still restart for Remote
  Control at Phase 4.

## Measured (Codex 0.178.0, real binary, fake model)

**Sandbox and rules**
- An `allow` rule in a `.rules` file runs the plain command outside the sandbox, also under
  `approval_policy = "never"`.
- Codex's matcher keeps a command in the sandbox when it has any of these: `$(…)`, backticks,
  newlines, `&&`, `;`, pipes, redirects, or env prefixes.
- `approval_policy = "never"` rejects `prompt` rules and escalations before any hook runs.
- A `PermissionRequest` hook fires for a rule's `prompt` (`tool_name: Bash`, the raw shell
  string) and for MCP approvals. Its `allow` is honoured, also in `codex exec`. But it does
  not take a command out of the sandbox unless the call asked for `require_escalated`.
- `default_tools_approval_mode = "approve"` on an MCP server runs its tools with no question.

**Hooks**
- A `Stop` hook's `{decision: "block", reason}` continues the turn:
  - the reason arrives as `<hook_prompt>`;
  - the next `Stop` has `stop_hook_active: true`;
  - no `UserPromptSubmit` runs.
- `PostToolUse` `additionalContext` reaches the model.

**Context figures**
- `token_count` events carry `info.last_token_usage.total_tokens` and
  `info.model_context_window`.
- The window (258,400) is the effective one, so the percentage is the first figure divided by
  the second.

**Waking an idle session**
- A finished background command does **not** wake an idle Codex session.
- A `codex queue` message does: its full text goes to `UserPromptSubmit`.

## What stops it today

| Where | What |
|---|---|
| `scripts/lib/agents.mjs:26`, `:107` | `NO_AUTO`; `keel session start --app codex` refuses a ticket with `auto.on` |
| `agents.mjs:46`, `:52` | A start nobody typed (master, board, auto) gets Claude Code; the default is `skipped` |
| `keel-start-ticket.ts:391-394`, `:479-482` | `--auto` with `--app codex` refused, and a Codex ticket whose `auto.on` is set |
| `keel-start-ticket.ts:471` | `isTyped: … && !auto`: `--auto` never takes the default agent |
| `keel-board/src/lib/device-commands.ts:52` | `start-ticket` has no `app` argument |
| `device-commands.ts:300`, `claude-keel:55-56` | The daemon opens auto tickets with `--rc`, which keel refuses for Codex |
| `keel-board/src/lib/auto-state.ts:26-28`, `:76`; `web/lib/agents.ts:40-43`; `web/components/AutoSwitch.tsx:67` | The daemon and the board refuse `auto.on` on a Codex ticket |
| `keel-board/src/lib/peers.ts:176-189`, `:251`; `src/device-cli.ts:160-164` | `master-address` gives no verdict for the asker: `self` is found by `$CLAUDE_PID`, and an address exists only for Remote Control |
| `rules/keel-rules.md:115`, `:121` | "Reachable" means a Remote Control address; a session without one of its own goes straight to the Inbox |
| `rules/keel-rules.md:122` | The 20-minute timer is a background `sleep 1200`. In Codex its end wakes nothing (measured) |
| `rules/keel-rules.md:74`, `:77`; `skills/project-manager/references/auto-mode.md:10` | Claude-only words: "the keel module's note", "adds `--rc` by itself" |
| `rules/keel-rules.md:75`, `skills/implement-plan/SKILL.md:30`, `project-manager/references/auto-mode.md:12`, `commands/auto.md:32` | Restart at Phase 4 "when Remote Control is missing". In Codex that loops |
| `rules/codex.md:8`, `:18` | "`/keel:auto` doesn't exist"; "Auto-mode: not available" |
| `rules/codex.md:10`, `:16`, `:17` | `SendMessage` means a subagent; ask before `keel session restart`; "Claude Code sessions can't be reached from here" |
| `keel-messaging/rules/messaging.md:1` | "in Codex only when the user asks" |
| `keel-messaging/codex/keel-messaging.rules:7` | `send` asks every time |
| `keel-master/instructions.md:38-41`, `skills/approve-plan/SKILL.md:84-88` | "from its Address (Remote Control)", reply by SendMessage |
| `codex/keel.rules:20` | `keel-board auto`, `status` included, asks |

**What already works:**
- The AUTO badge in Codex's status line (`codex-statusline.ts:77`).
- No plan-mode reminder under auto (`keel-hook:91`).
- The separate-session check (`phase-guard.ts`).
- A Codex session started by Keel replaces itself (`claude-keel-restart:315-345`).
- Codex sessions are in the peers data (`codex-sessions.ts`).
- keel-messaging reaches a Codex session from Claude Code and back: its board route
  (`routes.mjs:97-104`) and `codex queue` in `deliver.mjs`.
- `PostToolUse`, `UserPromptSubmit` and `Stop` already run `keel hook event`
  (`codex/hooks.json`). Nothing here needs a new hook entry or a new approval.

## 1. Starting

- **Readiness,** `autoReadyFor(app, dir)` in a new `scripts/lib/auto-ready.mjs` (no
  dependencies), exposed as `keel auto-ready <dir>`. It replaces `NO_AUTO`.
  - **The question:** can a session of this app, here, reach the master by some route?
  - **Claude Code:** yes, as today.
  - **Codex:** keel-messaging is on in this project for Claude Code (what `codex-setup.mjs
    worktree` copies), **and** on in the project on the master's Mac. The board route needs it
    on both sides (`routes.mjs:97`). Read that Mac from `meta/settings.masters` and its
    `projectPlugins` through `keel-board devices --json --cache`. Code may name the plugin;
    texts don't.
  - **No route:** refused, with the reason and the fix (decision 1).
  - **No Plannotator Inbox MCP in Codex:** a warning only.
  - **Callers:**
    - `agents.mjs:107`;
    - `keel-start-ticket.ts:391` and `:479`;
    - the daemon's `writeAuto` (`auto-state.ts:76`). It runs `keel auto-ready` **only for a
      ticket whose `app` isn't Claude Code**, so a Claude ticket's switch keeps working beside
      an older keel without the command.
  - `web/lib/agents.ts:40-43` and `AutoSwitch.tsx:67` drop their copy.
- **Another Mac's card** (`web/app/api/auto/route.ts:94-109`):
  - Today the route answers at once. `AutoSwitch.tsx` waits 90 s (`WAIT_MS`) for the card to
    change, then reverts with no reason.
  - The switch should follow the posted command (its `uid`) and show the `auto` command's
    outcome message when it fails: the daemon's refusal reason.
- **Which agent** (decision 2). Each caller:
  - `keel-start-ticket.ts:471` and `keel-start.ts:404`: `--no-launch` from `device-run` counts
    as typed for the choice, and `&& !auto` goes. The note at `agents.mjs:52` no longer
    applies to tickets.
  - `claude-keel-start:45` takes the ticket's `app`, written a step earlier.
  - `device-run new-session` on a folder with no ticket keeps Claude Code unless `--app` is
    given.
  - `claude-keel-master` passes `--app claude`: `claude-keel:53` resolves with `--typed`, so
    a Codex default would otherwise reach the master.
- **`device-run start-ticket … --app codex|claude`:**
  - A new arg `app` (`device-commands.ts:52`), checked like `auto` (`:160-161`). Only on
    `start-ticket`, and only a known agent.
  - The daemon passes it to `keel-start-ticket` (`:286`). `keel-board device-run` takes
    `--app`.
  - An older daemon refuses the unknown argument. The change is additive (one optional
    field), so no `SCHEMA_VERSION` raise.
- **`--rc` only for Claude Code, decided in keel.** `claude-keel-start` drops `--rc` for a
  Codex session and prints a note. So the daemon needs no change for it, and an older daemon
  that passes `--rc` works with a newer keel. With an older keel, the open fails as today.
  `autoLaunch` (`lib/worktree.ts:332-335`) sets `KEEL_REMOTE_CONTROL` only for Claude Code.
- **The master's `delegate`** (`SKILL.md:52-55`): with no `--app`, the project's default
  applies; `--app` only when the user names the app.
- **`/keel:auto` in Codex.** `commands/auto.md` moves to `skills/auto/SKILL.md` (same name;
  `$keel:auto` in Codex; `keel-codex` already maps `/keel:*`).
  - Its "After `on`" (`auto.md:30-32`) runs `keel-board master-address --json` and reports
    its verdict (section 2).
- **`keel.rules:20`:** split it. `keel-board auto on|off` asks; `keel-board auto status` is
  allowed.

## 2. Reaching the master

The shared texts keep their channel: `[auto <unit>] <kind>` to the master, its reply, the
Inbox, and the 20-minute rule. No shared text names Codex, keel-messaging or `codex queue`.

- **`master-address` gives a verdict for the asker** (`peers.ts:176-189`, `masterAddress`
  `:235-265`, `device-cli.ts:160-164`).
  - **Who is asking:** found by `$CODEX_THREAD_ID` as well as `$CLAUDE_PID`.
  - **New fields:** `self.app`; `reachable` (true/false), with `why`; and `restartHelps`.
  - **Claude Code asker:** reachable as today: the master has an address and is `fresh`, and
    on another Mac this session has its own Remote Control address. When its own address
    is missing and the master is on another Mac, `restartHelps` is true. That keeps the
    `--rc` restart (`keel-rules.md:121`; decision 5).
  - **Codex asker:** `reachable: false`, `why: "no Remote Control in this app"`,
    `restartHelps: false`.
- **The shared texts:**
  - **`keel-rules.md:115`, `:121`:** reachable per `master-address`; else another route your
    instructions give; else the Inbox.
  - **The Phase 4 restart** (`keel-rules.md:75`, `implement-plan/SKILL.md:30`,
    `project-manager/references/auto-mode.md:12`, `auto.md:32`): restart only when
    `restartHelps` is true. That never happens in Codex, so it doesn't loop.
  - **`keel-rules.md:120`:** `[auto …]` is the first line of the message's own text, after
    any label a route adds.
  - **`keel-rules.md:122`:** "start a timer that wakes this session, unless your instructions
    say the route starts one".
  - **`keel-rules.md:74`:** "the keel module's note" becomes "Keel's context note".
  - **`keel-rules.md:77`, `auto-mode.md:10`:** "adds `--rc` by itself" becomes "adds Remote
    Control by itself where the app has it".
  - **Before a restart:** the handoff names an open ask (its kind, when it went, the file), so
    the next session waits instead of asking again.
- **`keel-messaging ask-master`,** the route a Codex auto session takes (decision 3):
  - **Use:** `keel-messaging ask-master --text-file <file>`, the command standing alone. The
    file must be inside the asking unit's workflow folder (`--text-file` today takes any
    path: `keel-messaging.mjs:154-164`).
  - **It refuses unless:**
    - the asking session's unit has `auto.on` (its live `state.yaml`);
    - the first line is `[auto <its own unit>] question|skip?|plan`;
    - the target is the project's master: it takes no `<to>`.
  - **It sends** like `send master` (board route, label). Where the route is a tool
    (`SendMessage`, Remote Control), it exits 3 and says so, as `send` does.
  - **The timer.** It writes `<keel-messaging data>/auto-asks/<unit>.json` (`{ kind, sentAt,
    session }`). Background commands don't wake Codex, so the plugin's `deliver` job keeps
    the timer:
    - **Fire:** the job already runs every minute on that Mac (`keel-plugin.json`). It finds
      an ask older than 20 minutes and queues "No answer from the master in 20 minutes to your
      `[auto <unit>] <kind>`: ask in the Inbox" to the ticket's newest session, through `codex
      queue` (a Codex target) or its inbox (Claude Code). The ask is then removed.
    - **After a sleep or a reboot,** the next run catches up.
    - **Clear:** `deliver` removes the ask when it delivers a message to that unit whose text
      starts `[auto <unit>]`, that is, the master's reply. An Inbox answer ends the wait by
      "the first answer wins". The note says to ignore it if an answer already came.
  - **Rules:** an `allow` rule for `keel-messaging ask-master` in `codex/keel-messaging.rules`.
    Only the plain form leaves the sandbox (measured), and the verb refuses where it can't
    reach `keel-board`. `send` keeps asking.
- **keel-messaging's rule** (`messaging.md:1`, which Claude Code sessions get too). Worded for
  both apps:
  - message a session only when the user asks, or when a rule you follow tells you to;
  - in auto-mode, when the master isn't reachable per `master-address`, ask it with
    `ask-master`, which starts the 20-minute timer itself;
  - replies come labelled.
- **`rules/codex.md`, neutral fixes:**
  - `:8` drops `/keel:auto`, and `:18` goes.
  - `:10`: `SendMessage` to a subagent you started is a message to that subagent; to another
    session, as your other instructions say.
  - `:16`: ask before restarting, unless the auto-mode rules allow the restart.
  - `:17`: drop "Claude Code sessions can't be reached from here".
- **The master's texts** (`instructions.md:38-41`, `approve-plan/SKILL.md:84-88`):
  - "from a session";
  - answer the way the message came, or the way its label says;
  - `[auto …]` is the first line of the message's own text.

**Verify:**
- The master session runs keel-messaging's module (fresh `module.json`), and the master's
  reply runs without a question in its real permission mode.
- `ask-master` with no master running exits 1, and the session goes to the Inbox.

## 3. Permissions: no stop on a question

**Claude Code.** Auto changes no permission settings (keel 2.5.0). Its sessions run in the
user's own mode, with Keel's commands sandbox-excluded and one line per commit call.

**Codex mirrors it.** Auto changes no Codex setting, and `keel-codex` adds no `-c`. Under
`approval_policy = "never"` every `prompt` rule and escalation is rejected before any hook,
so an auto run assumes this profile:
- `approval_policy = "on-request"`;
- a permission profile whose writable roots include the worktree and the main checkout's
  `.git` (a worktree's index and refs live there), with a network allowlist;
- rules that allow `git`, `gh` and the project's tools.

That is Mac A's hand-made setup (`codex-support.md`, "Still pending", item 1). Mac B gets it
from that item, not from this plan.

| Step | Without the profile | With it, or with this plan |
|---|---|---|
| `git add`, `git commit` in a worktree | Writes the main checkout's `.git`: escalation | Writable root, or an allow rule |
| `git push`, `gh pr create`, `gh pr comment`, `gh api` (greploop) | Network and credentials: escalation | Mac A's `default.rules` allows `git` and `gh` |
| The project's format, lint and type checks (`rules/codex.md:20`) | May fail in the sandbox | An allow rule for its runner (Mac A: `pnpm`, `npx`) |
| The dev server for the P0 video | Listens on a port | Same; the network allowlist covers local |
| `keel-messaging ask-master` | — | Its own `allow` rule (section 2) |
| The Inbox MCP | Asks per call | `default_tools_approval_mode = "approve"` (decision 4) |
| `keel session restart` | — | Allowed (`keel.rules:11`) |
| `keel-board auto status` | Asks | Allowed (section 1) |
| Linear, Slack writes | Ask | Auto never sends them ("Sending Outside This Mac") |
| Browser tools | — | Pre-approved (`codex-plugins-plan.md`, step 3) |

- **The doctor** checks that list for a project whose Codex tickets may run in auto. It checks
  rules with `codex execpolicy check`, as `codex.test.mjs:436` does, and checks the writable
  roots from the config. It warns "an auto run will stop at: …". `keel start --auto --app
  codex` prints the same warning and doesn't refuse.
- **When a question comes anyway,** the session waits in its window, as any Codex session
  does. The time log counts it as a permission wait.
- **Out of scope:** an answer from Keel's `PermissionRequest` hook. Its `allow` doesn't take a
  command out of the sandbox, so it can't replace a rule.

## 4. Restarts and the 50% nudge

- **Restarts:** `keel session restart` replaces a Codex session Keel started
  (`claude-keel-restart:315-345`), and auto sessions are always started that way.
  - **To build:** in the Codex path, `--dry-run` exits 1 when no Codex process is above it.
    Today it prints the next line and exits 0, so "dry run fails → Inbox note and stop"
    (`project-manager/references/auto-mode.md:10`) never fires.
  - The Phase 4 loop goes with `restartHelps` (section 2).
- **The nudge** (Claude Code: `hooks/auto/nudge.ts`, `register.tsx:816-870`):
  - **The figure:** the last `token_count` in the session log (`transcript_path`,
    `keel-hook:82`): `last_token_usage.total_tokens / model_context_window`, the effective
    window. There is no status-line fallback.
  - **`PostToolUse`:** it reads the log only when `auto.on` is set (the awk check of
    `keel-hook:91`, no node), no subagent `agent_id` is present, Phase 1 is not in progress,
    and there is no `<id>.nudged` file. At 50% or more, `NUDGE_NOTE` goes out as
    `additionalContext` and `<id>.nudged` is written. The threshold and the text come from
    `nudge.ts`, through a small `auto-nudge.ts` started only past the threshold.
  - **`Stop`:** the same check. The note is due and was never given, and `stop_hook_active` is
    not set: `{decision: "block", reason: NUDGE_NOTE}`, and the turn continues. It comes once
    per session and replaces Claude Code's 30-second idle timer.
- **`keel-hook`: decide first, then log.** Today it logs every event first (`:68-72`) and
  sets the live record idle at `Stop` (`:146`). A `Stop` the hook blocks goes on working, so
  it is logged as no stop and leaves the live record `busy`.

## 5. The finish

`skills/implement-plan/references/auto-finish.md`, in the same order.
1. **PR:** `/keel:create_pr` runs in Codex. Under auto it sends no Slack request.
2. **Review loop:** `auto-finish.md:11` runs the profile's `review.loop` skill by name
   (`$<name>` in Codex, `rules/codex.md:6`).
   - greploop is in `~/.claude/skills`, which Codex doesn't read. Verify that Greptile's
     skills install for Codex (`npx skills add greptileai/skills -g`); that is the user's
     step, and the doctor checks the skill is listed.
   - Missing: the no-loop branch (`:13`) with Codex's review stand-in (`rules/codex.md:15`).
     The report says so.
3. **P0 video:** keel-browser `test-video`. Waits on `codex-plugins-plan.md` steps 3, 4 and 6.
4. **Inbox report:** the `plannotator-inbox` MCP server, pre-approved (decision 4).
   `auto-finish.md:31` says "the Plannotator Inbox tool", which fits both apps.
   - Verify that an Inbox answer reaches the Codex session (Plannotator replies through
     `codex queue`).

## 6. Board and status line

- **The AUTO switch:** a Codex card loses its refusal. Another Mac's card shows the daemon's
  reason (section 1). The logo and AUTO both come from `state.yaml`, so nothing new goes in the
  store.
- **The status line:** the badge exists (`codex-statusline.ts:77`); it only needs a test.

## 7. Tests, docs, versions, try

**Tests:**
- **`npm run test:codex`** (real Codex, fake model) gets:
  - `keel start --auto --app codex`, written or refused with the fix;
  - `ask-master`:
    - the shell shapes against its allow rule, through `codex execpolicy check`: the plain
      form allowed, the chained forms not;
    - refused without `auto.on`;
    - refused with a wrong first line;
    - refused with a text file outside the unit's folder;
    - refused when sent to someone other than the master;
  - under `approval_policy = "never"`: `ask-master` runs and `send` is rejected;
  - the nudge:
    - once at a set fill;
    - the `Stop` block, with the live record still `busy`;
    - none in Phase 1, for a subagent, or without auto;
  - the badge.

  `codex.test.mjs:438` keeps `send` asking.
- **keel-messaging:**
  - `ask-master` sends on the board route with its label;
  - the `deliver` timer: it fires after 20 minutes (the clock injected), is cleared by a reply,
    and catches up after a gap.
- **keel-board:**
  - `device-commands.test.ts`: `app` checked;
  - `auto-state.test.ts`: readiness only for a non-Claude ticket, and a Claude ticket's switch
    beside an older keel;
  - `peers` tests: `master-address` for a Codex asker, and for a Claude session without
    Remote Control whose master is on another Mac (`restartHelps`).
- **keel:**
  - the `agents` spec, one case per caller in section 1;
  - a spec that greps the shared auto texts for `Codex`, `keel-messaging` and `codex queue`
    and fails on a hit: `keel-rules.md`, `skills/*/SKILL.md`, their `references/`, and
    keel-master's texts.

**Docs:**
- `auto-mode-plan.md`: a pointer here.
- `codex-support.md`: item 4 goes.
- `codex-v1-plan.md`, "After this version": points here.
- `CLAUDE.md`: the Auto-mode paragraph, the Codex section, and "Adding New Components"
  (`commands/` no longer holds `auto`).
- The keel-master README and the keel-messaging README (`ask-master`, the timer).
- keel's `scripts/README.md` (`keel auto-ready`).

**Versions:** keel 2.24.0 (or the next minor after the codex-plugins release), keel-board
0.36.0, keel-master 0.8.0, keel-messaging 0.2.0. Each is raised in its
`.claude-plugin/plugin.json`, its root `plugin.json`, and both marketplace files.

**Real try:** the user tries it after the release.

## Order

**Now** (no file the codex-plugins fix round edits; that round has `codex-setup.mjs`,
`codex-test/`, `keel-browser/`, `CLAUDE.md`, `docs/codex-support.md` and `scripts/README.md`):
1. **keel:**
   - `lib/auto-ready.mjs`, `agents.mjs`;
   - `keel-start-ticket.ts`, `keel-start.ts`, `lib/worktree.ts`;
   - `claude-keel-start`, `claude-keel-master`, `claude-keel-restart`;
   - `codex/keel.rules`;
   - `skills/auto/`;
   - `rules/keel-rules.md`, `rules/codex.md`, and the `implement-plan` and `project-manager`
     texts;
   - `keel-hook` and `hooks/auto/nudge.ts`, with their specs (the grep spec and `agents`).
2. **keel-board:**
   - `peers.ts` and `device-cli.ts` (`master-address`);
   - `device-commands.ts`, `auto-state.ts`;
   - `web/app/api/auto/route.ts`, `AutoSwitch.tsx`, `web/lib/agents.ts`;
   - the `device-run` CLI;
   - their tests.
3. **keel-messaging:** `ask-master`, its rule line, the `deliver` timer, `messaging.md`, and
   the tests.
4. **keel-master:** its texts.

**After the fix round:**
5. **`codex-setup.mjs`:** the Inbox offer, and the doctor's auto checks and warning.
6. **`codex-test/`:** the Codex tests above.
7. **The finish's test video** (keel-browser), once its steps 3, 4 and 6 are in.
8. **Docs:** `CLAUDE.md`, `codex-support.md`, `scripts/README.md`.
9. **Versions** in the marketplace files, then the release.

## Decisions (made 2026-12-18, reversible)

1. **No route to the master:** auto is refused at turn-on, with the fix in the message.
2. **Starts nobody typed** follow the project's default agent, and `--app` overrides. The
   master is pinned to Claude Code.
3. **The route is `keel-messaging ask-master`.** It has its own `allow` rule in
   keel-messaging's Codex rules. It refuses without `auto.on`, checks the format, sends only
   to the master, and starts the 20-minute timer itself.
   - keel-messaging's own rule (where on) tells auto sessions about it; the shared auto texts
     still name no app or plugin.
   - Dropped: an answer from the `PermissionRequest` hook.
   - Kept out: `git`/`gh` on any Keel list.
4. **The Inbox MCP:** `keel setup codex` offers it, after asking, with
   `default_tools_approval_mode = "approve"`. That pre-approves the Inbox tools for **every**
   Codex session on the Mac, not only Keel's.
5. **A Claude Code auto session** keeps restarting for Remote Control at Phase 4, as today
   (`restartHelps`).
6. **The auto gate** stays in `state.yaml`, which the agent can write. That is acceptable
   while the only action it opens is a format-checked message to the master. If that list
   ever grows, the gate must move somewhere the agent can't write.

## Risks

- **Codex and long texts.** Codex once stopped in Phase 3 with no reason
  (`codex-support.md`), and an auto run has nobody watching. The user's try will show it.
- **Formats can change.** The nudge reads the session log, which Codex calls unstable, and
  the `Stop` block relies on today's semantics. `npm run test:codex` checks both after each
  Codex update.
- **Slower answers.** The board route takes seconds, or a minute on a retry, against Remote
  Control's instant reply. A `codex queue` that times out counts as "probably queued" and is
  never sent twice (keel-messaging README).
- **A reply after a restart** reaches the next session. That session knows what it answers
  only if the handoff names the open ask.
- **The phone.** Once Keel moves to Codex's shared server, `keel-codex`'s `-c` and the
  `--no-daemon` restart change. This plan adds neither.
- **Shared release lines.** Both plans raise keel and touch the marketplace files, so release
  them one after the other.
