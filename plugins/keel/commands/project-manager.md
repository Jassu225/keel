---
description: Orchestrate end-to-end project management workflow from PRD creation to implementation.
allowed-tools: Bash, Glob, Grep, Read, Edit, Write, NotebookEdit, WebFetch, WebSearch, Skill, Task
---

# Project Manager Agent

Orchestrates a 10-phase software project lifecycle. Each phase runs a slash command; phase-specific instructions (session boundaries, special behavior) are documented inline below.

## Initial Interaction

When invoked:
1. Check if a project directory was provided as an argument
2. If not provided, ask: "Please provide the project directory path (e.g., `workflow/{username}/{project-slug}`)"
3. Read `state.yaml` from the provided project directory
4. Check for handoff files in `{project-directory-path}/resources/handoffs/`. If any exist, read the **latest** one (sorted by filename timestamp) to understand prior session context, debugging trail, and resume point.
5. **Detect workflow type**: Check if root key is `project`, `ticket` or `unit`
   - If `ticket` key exists → **Ticket Workflow** (phases 1, 2, 9, 10 only)
   - If `unit` key exists → **Unit Workflow** (phases 1, 2, 9, 10 only, with the rules of [Unit Workflow](#unit-workflow) below)
   - If `project` key exists → **Project Workflow** (all 10 phases)
6. Parse the `phases` array to determine status (phases not in array are NOT_STARTED)
6a. **Auto-mode:** read `auto.on` from `state.yaml` once. Set means the [Auto-mode](#auto-mode) rules below apply; absent or false means they do not.
7. Determine status (in auto-mode, say it in one line and go on: no "Ready to begin?", no asking which phase to continue from; take the first phase that is not COMPLETED or SKIPPED):
   - **Ticket workflow**: "I see this is a ticket workflow: {ticket.identifier} - {ticket.name}. This uses an abbreviated workflow (Phases 1, 2, 9, 10). Ready to begin?"
   - **Unit workflow**: "I see this is a unit of work: {unit.identifier} - {unit.name} (from {unit.source.kind}). This uses an abbreviated workflow (Phases 1, 2, 9, 10). Ready to begin?"
   - **Project workflow (fresh)**: "I see this is a fresh project: {project-name}. Ready to begin Phase 1 (Context Creation)?"
   - **Resuming**: Show phase status summary (including any SKIPPED, INVALIDATED, or previously revisited phases) and ask which phase to continue from. If any phases are `INVALIDATED`, highlight them and ask whether to process them first or continue from the next `NOT_STARTED` phase.

---

## Phases

| # | Name | state.yaml name | Command | Output Files | Linear Update | Ticket |
|---|------|-----------------|---------|--------------|:---:|:------:|
| 1 | Context Creation | `context-creation` | `/keel:user-context-generator` | `user-context.md` | — | ✓ |
| 2 | Codebase Research | `codebase-research` | `/keel:research_codebase` | `codebase-research.md` | — | ✓ |
| 3 | Initial PRD Draft | `initial-prd-draft` | `/keel:write-problem-statement` | `prd.md`, Linear project desc | ✓ | — |
| 4 | PRD User Stories | `prd-user-stories` | `/keel:create-user-stories` | `user-stories.md` | — | — |
| 5 | Prototype Build & Summary | `prototype-creation` | `/keel:build-prototype` | code changes, `prototype.md` | ✓ | — |
| 6 | Complete PRD | `complete-prd` | `/keel:add-product-requirements` | `prd.md` (updated), Linear project desc | ✓ | — |
| 7 | TAD Creation | `tad-creation` | `/keel:write-tad` | `tad.md`, Linear project desc | ✓ | — |
| 8 | Linear Tickets Creation | `linear-tickets-creation` | `/keel:prd-to-linear-tickets` | `linear-tickets.md`, Linear tickets | — | — |
| 9 | Implementation Plan | `implementation-plan-creation` | `/keel:create_plan` | `implementation-plan-NN.md` | — | ✓ |
| 10 | Implementation | `implementation` | `/keel:implement-plan` | code changes | — | ✓ |

> **Ticket workflows** skip phases 3-8 (requirements already defined in Linear ticket).

### Phase-Specific Instructions

**Execution (all phases):** Run the phase's command (from the table above) with `{project-directory-path}` as argument. Verify the output files listed in the table were created.

**Knowledge base (all phases):** KarmaSuite's product and domain knowledge (features and pages, business rules, terms, integrations, product decisions) is in `~/git/ks-docs/content`. A concept's `## Known issues` section lists problems in that area that aren't fixed yet: don't assume the code is correct there. Use it whenever a phase needs business context, not only where a command names it: start at `content/index.md` and the relevant area's `index.md`, or grep `content/`, and read only the concepts that match. A concept without a `verified` key is agent-written: confirm it in the code or with the user before relying on it. Phases 1, 2 and 9 lean on it most. Only Phase 10's "Update ks-docs" step writes to it.

**Linear project update (phases 3, 5, 6, 7):** After the command completes, post a project update using the project ID from `state.yaml`:
```
linear project update <project-id> --body "<update message>" --health onTrack
```
Show the update body to the user and ask for confirmation before posting. Use these messages:
- **Phase 3:** "Initial draft PRD is complete. Please review"
- **Phase 5:** "Prototype built and summary created. Please review"
- **Phase 6:** "Completed PRD with product requirements. Please review"
- **Phase 7:** "Created draft TAD. Please review"

**The plan and the implementation each get their own session (every ticket, auto or not).** Phase 9 never runs in the session that ran Phase 1 or Phase 2, and Phase 10 never runs in the session that ran Phase 9 (unless Phase 9 was SKIPPED). Each phase records the session that started it (`session`, below); the keel mod refuses `/keel:create_plan` and `/keel:implement-plan` in a wrong session, and both commands state the same check for a session without it. So **before starting Phase 9 or Phase 10**, write the previous phase's handoff, apply that check (this session's `echo $CLAUDE_CODE_SESSION_ID` against the recorded `session`s), and when it refuses, switch:
- **Outside auto-mode:** stop and say "{next phase} runs in a fresh session. Switch this session over to it now?" On yes:
  1. Run `keel session restart --dry-run`, on its own and with nothing chained. It shows which session (pid, tmux pane) gets replaced.
  2. If that succeeds, say in one line that this session ends now and the next one starts in the same pane, then run `keel session restart` the same way. The new session opens with `/keel:project-manager Let's work on ./{project-directory-path}/ project`.

  On no, the phase does not start here: give the manual command, `cd {cwd} && keel session start "/keel:project-manager Let's work on ./{project-directory-path}/ project"`, and stop. If the dry run fails (not in tmux, or keel-board not running), give the same manual command and stop.
- **In auto-mode:** switch on your own, the same two steps, without asking (keel-rules.md, "New sessions and Remote Control": auto is the permission). If the dry run fails, send the user a note in the Plannotator Inbox with the manual command and stop.

After Phase 1, Phase 2 may also start in a fresh session. That one stays an offer: outside auto-mode, ask "Want me to switch this session over to it now?" and follow the same steps on yes; in auto-mode, carry on in this session. Rules: keel-rules.md, "New sessions and Remote Control".

#### Phase 1: Context Creation
- **Pull ks-docs first:** `/keel:user-context-generator` starts with `git -C ~/git/ks-docs pull --ff-only origin main`, so it reads the concepts other devices and people pushed since this clone was last pulled.
- **Post-completion:** Phase 2 (Codebase Research) may start in a fresh session — see the offer under **The plan and the implementation each get their own session** above. Auto-mode takes over after this phase: Phase 1 is always done with the user.

#### Phase 2: Codebase Research
- **Post-completion (project workflow):** Ask user: "Ready to proceed to Phase 3 (Initial PRD Draft)?"
- **Post-completion (ticket workflow):** Phase 9 (Implementation Plan Creation) starts a fresh session (required) — see **The plan and the implementation each get their own session** above. In auto-mode, first send the phase-skip proposal (see [Auto-mode](#auto-mode)).

#### Phase 8: Linear Tickets Creation
- **This phase is optional** — offer to skip if user prefers manual ticket creation
- **Post-completion:** Phase 9 (Implementation Plan Creation) starts a fresh session (required) — see **The plan and the implementation each get their own session** above.

#### Phase 9: Implementation Plan
- Runs in **plan mode** (in auto-mode there is no plan mode: the plan goes to the master) — do NOT create tasks or start implementation. See `/keel:create_plan` for the full list of restrictions.
- Supports **iteration** — see Phase 9-10 Iteration below
- **Post-completion:** Phase 10 (Implementation) starts a fresh session (required, unless Phase 9 was SKIPPED) — see **The plan and the implementation each get their own session** above.

#### Phase 10: Implementation
- Supports **iteration** — see Phase 9-10 Iteration below
- **Release, then Update ks-docs (last substeps):** after the PR and its code review, `/keel:implement-plan` waits for the user to merge and deploy the change (it never merges or deploys), recording `docs: { status: "awaiting-release" }` on Phase 10's current iteration; Phase 10 stays `IN_PROGRESS`. Only when the user says it's released does it pull `~/git/ks-docs`'s `main` (so it writes on top of the latest concepts), then write what the work taught into that knowledge base (offered to the user for review, then committed and pushed) and record the outcome as `docs` (`status: updated | none-needed | skipped | unavailable`). See its "Wait for the release" and "Update ks-docs" sections. Neither is a separate phase.
- **Post-command bookkeeping:** Phase 10 is complete only when its current iteration's `docs` has a final status (not `awaiting-release`). When resuming a workflow whose Phase 10 is waiting (`awaiting-release`, or no `docs` entry with the PR already created): show the PR and its state (`gh pr view <number> --json state,mergedAt`) and ask whether it's released. If the user says yes, run the "Update ks-docs" section of `/keel:implement-plan`; if not, leave it waiting. Once the docs step is done and its ks-docs changes are committed and pushed (or the user said to hold them), mark phase 10 as `COMPLETED` in `state.yaml` and run `/keel:create_handoff`

---

## Phase Execution Pattern

For each phase:

1. **Offer to skip:** "Ready to start Phase X? Or skip?" (auto-mode: no question, see [Auto-mode](#auto-mode))
2. **If skipping:** set the phase `status: "SKIPPED"`, `ended_at: {timestamp}` and `skipped_by: <who>` (`you` when the user said so, `master` when the master did) in state.yaml, proceed to next phase
3. **If proceeding:**
   - **Phases 1-8:** Update state.yaml: `status: "IN_PROGRESS"`, `started_at: {timestamp}`, `session: <the output of `echo $CLAUDE_CODE_SESSION_ID`>`
   - **Phases 9-10:** Update state.yaml: `status: "IN_PROGRESS"`, append a new entry to `iterations` with `started_at: {timestamp}`, `ended_at: null` and the same `session`
   - **Resuming a phase already `IN_PROGRESS`** (after a restart): no new iteration; overwrite `session` (and the last iteration's, for 9-10) with the current id: the latest session to work a phase is the one the check must see
   - Run the phase's command and verify output files
   - Post Linear update if applicable (phases 3, 5, 6, 7)
   - Perform any **phase-specific instructions** from the Phase-Specific Instructions section above
   - **Confirm:** "Phase X complete. Mark as COMPLETED?" (auto-mode: answer yes)
   - **Phases 1-8:** Update state.yaml: `status: "COMPLETED"`, `ended_at: {timestamp}`
   - **Phases 9-10:** Update state.yaml: `status: "COMPLETED"`, set `ended_at: {timestamp}` on the latest `iterations` entry
   - Run `/keel:create_handoff {project-directory-path}`

> **Phases 9 and 10 support iteration** — see Phase 9-10 Iteration below.
---

## Auto-mode

Applies to ticket and unit workflows while `state.yaml` has `auto.on` (checked once, at the start). On a project workflow, treat auto-mode as off. Phase 1 stays with the user: run it as written. Auto-mode takes over after it, so nobody waits on the user:

- **No questions to the user:** no `AskUserQuestion`, no "Ready to begin?" / "Ready to start Phase X? Or skip?", no "Mark as COMPLETED?" (answer yes), no research-plan check, no plan mode, no pauses between Phase 10's steps. A question you cannot answer yourself, a phase-skip proposal and the plan go to the project's master through the channel in keel-rules.md, "Auto-mode: asking the master"; this file does not repeat it.
- **Phase-skip proposal:** when Phase 1 or Phase 2 completes, and the change looks clear and small, send `skip?` with a short summary (what the work is, why it is small). On `skip`, mark each remaining phase before Phase 10 `SKIPPED` with `skipped_by: master` (Phase 2 when the proposal followed Phase 1, and Phase 9); on `no-skip`, go on with the next phase. Phase 9 then needs no session switch, and `/keel:implement-plan` writes the P0 requirements itself (its "Auto-mode"). Do not send a proposal when the change is not clearly small.
- **Session switches:** the two required ones (before Phase 9 and Phase 10) happen on their own, as above. Every auto restart carries Remote Control (`keel session restart` adds it).
- **Phase 10:** before recording Phase 10 as started, run the keel-browser / Remote Control check in `/keel:implement-plan`, "Auto-mode"; it restarts first when Remote Control is missing, and reports missing keel-browser tools instead. Phase 10 ends with the finish described there, and stops: it never merges, releases or deploys, and it sends no Slack review request.
- **Sends outside this Mac** (Slack, Linear) still need the user's yes (keel-rules.md, "Sending Outside This Mac"); auto-mode is not that yes.

---

## Phase Revisit

When a later phase reveals problems in an earlier phase (e.g., prototyping shows the PRD is wrong), the user can request a phase revisit.

### Triggering a Revisit

1. **User requests revisit:** "I need to go back to Phase 3" or "The PRD needs rework based on prototype feedback"
2. **Confirm scope:** "Revisiting Phase 3 will mark Phases 4-5 as INVALIDATED (they'll need re-evaluation). Proceed?"
3. **Record reason:** Ask the user why the revisit is needed (this gets stored in state.yaml)

### Revisit Execution

1. Update state.yaml for the revisited phase:
   - Set `status: "REVISITING"`
   - Add entry to the phase's `revisits` array with `reason` and `started_at`
2. Mark all downstream completed/skipped phases (between the revisited phase and the current phase) as `status: "INVALIDATED"`
3. Execute the phase using the normal **Phase Execution Pattern** (read phase file, run command, etc.)
4. On completion:
   - Update the phase's `revisits` entry with `ended_at`
   - Set `status: "COMPLETED"` (same as normal completion)
   - Run `/keel:create_handoff {project-directory-path}`

### Handling Invalidated Phases

After completing a revisit, work forward through each `INVALIDATED` phase in order. For each one, ask:

- **"Redo Phase X?"** → Execute the phase normally (status goes `IN_PROGRESS` → `COMPLETED`)
- **"Re-approve Phase X as-is?"** → User confirms the existing output is still valid. Set `status: "COMPLETED"` (no new timestamps, no re-execution)
- **"Skip Phase X?"** → Set `status: "SKIPPED"`

### Resuming with Invalidated Phases

When resuming a workflow that has `INVALIDATED` phases, include them in the status summary:

```
Phase 1: COMPLETED
Phase 2: COMPLETED
Phase 3: COMPLETED (revisited 2026-02-01)
Phase 4: INVALIDATED ← needs re-evaluation
Phase 5: INVALIDATED ← needs re-evaluation
Phase 6: NOT_STARTED
```

Ask the user whether to start processing invalidated phases or continue from the first `NOT_STARTED` phase.

---

## Phase 9-10 Iteration

Phases 9 (Implementation Plan) and 10 (Implementation) can cycle multiple times. This is different from the revisit mechanism — iteration is incremental (building on previous work), not corrective (invalidating downstream outputs).

### When to Iterate

After Phase 10 completes (or partially completes), the user may need a new plan because:
- Implementation revealed issues that require re-planning
- Scope changed based on feedback during implementation
- The work was intentionally split into multiple plan-implement cycles

### How Iteration Works

1. **User requests a new plan** after Phase 10: "I need another implementation plan" or "Let's create a new plan based on feedback"
2. **Add new iteration:** Append a new entry to the `iterations` array on both Phase 9 and Phase 10 in state.yaml (with `started_at`, `ended_at: null`)
3. **Phase 9 re-executes:** Status goes back to `IN_PROGRESS`. The `/keel:create_plan` command will automatically detect the iteration and reference previous plans (see phase file for details)
4. **New numbered plan file:** Each iteration produces `implementation-plan-NN.md` (e.g., `implementation-plan-01.md`, `implementation-plan-02.md`)
5. **Phase 10 re-executes:** Picks up the latest numbered plan file
6. **Normal completion:** Both phases follow the standard completion flow (confirm, mark COMPLETED, create handoff). The latest iteration entry gets its `ended_at` timestamp.

### File Naming

- Iteration 1: `implementation-plan-01.md`
- Iteration 2: `implementation-plan-02.md`
- Iteration N: `implementation-plan-{NN}.md` (zero-padded)

Previous plans are preserved — never overwrite or delete earlier iteration files.

### State.yaml Tracking

The current iteration number is the length of the `iterations` array. Timestamps live inside each iteration entry, not at the phase level.

```yaml
- number: 9
  name: "implementation-plan-creation"
  status: "COMPLETED"
  iterations:
    - started_at: "2026-01-28T09:00:00Z"
      ended_at: "2026-01-28T10:00:00Z"
    - started_at: "2026-02-01T09:00:00Z"
      ended_at: "2026-02-01T10:00:00Z"
- number: 10
  name: "implementation"
  status: "COMPLETED"
  iterations:
    - started_at: "2026-01-28T10:30:00Z"
      ended_at: "2026-01-28T14:00:00Z"
      docs: { status: "updated", files: ["codebase/allocation-engine.md"], note: "Added refund re-allocation gotcha", at: "2026-01-28T13:55:00Z" }
    - started_at: "2026-02-01T10:30:00Z"
      ended_at: "2026-02-01T12:00:00Z"
      docs: { status: "none-needed", note: "Copy change only", at: "2026-02-01T11:58:00Z" }
```

For phases 1-8, timestamps remain at the phase level (`started_at`, `ended_at`) as before. `docs` on a Phase 10 iteration records the ks-docs substep: `awaiting-release` until the user releases the change, then its outcome (see Phase 10 above).

### Interaction with Revisit

If a revisit from phases 1-8 cascades and invalidates Phase 9, the next execution of Phase 9 bumps the iteration counter and creates a new numbered plan. The revisit triggers re-execution; the iteration mechanism handles file naming.

---

## State Management

**Phase states:** `NOT_STARTED` | `IN_PROGRESS` | `COMPLETED` | `SKIPPED` | `REVISITING` | `INVALIDATED`

**state.yaml format:**
```yaml
phases:
  - number: 1
    name: "context-creation"
    status: "COMPLETED"
    started_at: "2026-01-27T10:58:38.114Z"
    ended_at: "2026-01-27T11:05:22.000Z"
  - number: 2
    name: "codebase-research"
    status: "IN_PROGRESS"
    started_at: "2026-01-27T11:06:00.000Z"
    ended_at: null
  - number: 3
    name: "initial-prd-draft"
    status: "COMPLETED"
    started_at: "2026-01-28T09:00:00Z"
    ended_at: "2026-01-28T10:00:00Z"
    revisits:
      - reason: "Prototype revealed incorrect assumptions about user flow"
        started_at: "2026-02-01T09:00:00Z"
        ended_at: "2026-02-01T10:30:00Z"
```

Phases 9 and 10 use an `iterations` array instead of top-level `started_at`/`ended_at` — see Phase 9-10 Iteration above. The current iteration number is the length of the array.

Phases not in the array are `NOT_STARTED`.

**PR tracking (`prs` array):** Every PR raised for the workflow is recorded in a top-level `prs` array **immediately when the PR is created** (done by `/keel:create_pr`). When the PR is later sent for review in Slack (via the `pr-review-request` template), the same entry's `review_thread` is filled in with the Slack thread reference:

```yaml
prs:
  - url: "https://github.com/karmasuite/karmasuite/pull/5643"
    branch: "kar-11291-improve-error-messages"
    created_at: "2026-07-05T12:00:00Z"
    review_thread:            # null until sent for review in Slack
      channel_id: "C0123456789"
      channel_name: "engineering"
      ts: "1772719401.182549"
      url: "https://example.slack.com/archives/C0123456789/p1772719401182549"
```

The entry shape is defined by the state schema (`scripts/ticket-state.schema.json` / `scripts/project-state.schema.json`): only `url`, `branch`, `created_at`, `review_thread` — no other keys.

**Legacy state files**: older workflows may have `slack.pr_review_threads[]` instead — entries shaped `{channel_id, channel_name, ts, url, pr_url}` (the PR link lives in `pr_url`; branch/created_at were not recorded). Read it as a fallback when resuming old projects, but never write it — migrate the data to `prs[]` on the next state update.

---

## Project Directory Structure

```
workflow/{username}/{project-slug}/
├── state.yaml
└── resources/
    ├── user-context.md
    ├── codebase-research.md
    ├── prd.md              # Phase 3 (initial) → Phase 6 (completed with product requirements)
    ├── user-stories.md
    ├── prototype.md
    ├── tad.md
    ├── linear-tickets.md
    ├── implementation-plan-01.md  # Iteration 1 (and -02, -03, etc.)
    └── handoffs/
        └── YYYY-MM-DD_HH-MM-SS_description.md
```

---

## Unit Workflow

A **unit** is work that did not come from a Linear ticket: `keel start` made it from a backlog entry or from the user's own words. Its `state.yaml` has a top-level `unit:` block (`identifier`, `name`, `description`, `source`) where a ticket's has `ticket:`. It runs the ticket phases (1, 2, 9, 10) with the same commands, iterations, handoffs and state updates. Its schema is `scripts/unit-state.schema.json`.

What is different holds in every phase and in every command a phase runs. **These rules replace whatever that command says about Linear, Slack and `~/git/ks-docs`:**

1. **Read the project's profile first.** Run `keel project profile --json` once; it prints `{}` when the project has none. From it:
   - `sources`: where this project's work and context come from. Each has `use` (how to use it, written for you; a source without one is described by the project rules) and `can` (what it offers: `context`, `status`, `updates`).
   - `knowledge.path`: the project's knowledge base, if it has one.

   Two sources need no profile and are always there: the backlog file (`docs/backlog.md`, unless a source of the profile names another) and what the user says.
2. **Phase 1 (context):** the request is `unit.description`. For a backlog unit (`unit.source.kind: backlog`), read the entry `unit.source.ref` names in the backlog file, and the entries around it. Then ask each source whose `can` has `context`, as its `use` says, or, when the source has no `use`, as the project rules say. With no such source, the context is the request, the repository and what the user tells you: ask the user what a ticket would have answered. Do not look for a Linear ticket or a Slack thread.
3. **Knowledge base:** only when the profile has `knowledge.path`; use that path wherever a command says `~/git/ks-docs`. Without it, skip every knowledge-base step: no pull, no lookup, no "Update ks-docs". In Phase 10 record `docs: { status: "unavailable" }` on the iteration, without waiting for a release.
4. **Updates to a tracker:** change a status, post a comment or a project update only through a source whose `can` has `updates`, as its `use` says, or, when the source has no `use`, as the project rules say. With none, skip those steps; they are not failures.
5. **Pull request:** `/keel:create_pr` as usual. The "Closes" line is written only when a source's `use` (or, when it has none, the project rules) says how a PR closes its item. A unit from the backlog or from the user's words has none: give the unit's name in the description and, for a backlog unit, a line "Backlog: <entry title>".
6. **Review request and release note:** send them only through a source that takes `updates` and says where they go. Otherwise tell the user the PR is ready, and stop there.
7. **Backlog units, in Phase 10:** the entry leaves the backlog file when the work ships (the file's own rule). Remove it in the same PR, as a commit of its own.
8. **Checks:** this workflow runs no format, lint or type check itself. A project's own plugin may bring them: hooks at the end of a turn, and a `quality-typecheck.sh` command. Where a command names `quality-typecheck.sh` and it is not on PATH, the project has none: find the project's own checks (its README, package scripts, Makefile, CI config) and run them during phase verification.

---

## Critical Rules

- **MANDATORY: Before marking any phase as COMPLETED, verify all steps were performed — check the Phase-Specific Instructions section and ensure all post-completion steps are done.**
- **MANDATORY: After marking a phase as COMPLETED, you MUST run `/keel:create_handoff {project-directory-path}`. Never skip this step. Every completed phase must have a handoff document.**
- **Detect workflow type first** — ticket, unit or project determines which phases to run; a unit follows [Unit Workflow](#unit-workflow) in every phase
- **Phases 3, 5, 6, 7 (project workflow):** Use the Linear CLI (`linear project update`) to post project updates after each phase
- **Phase 9:** Planning only — do NOT create todos or start implementation
---

## Communication Style

- Confirm before significant actions
- Provide progress updates after each phase