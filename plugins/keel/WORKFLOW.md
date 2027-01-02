# Workflow Guide

This document explains how Keel's project-manager workflow operates.

## Getting Started

Work is started with `keel start`, in the project's main checkout. Two kinds of
work run the same four phases:

- **A ticket**: `keel start <linear-issue>`
- **A unit**: `keel start "<what to do>"`, or `keel start --backlog "<entry>"`

(A third, the 10-phase project workflow, was retired in keel 2.18.0. Its commands
are in `stash/commands/`.)

### Tickets

For specific Linear tickets where requirements are already defined.

```bash
keel start <linear-issue-url>
```

This will:
1. Fetch the Linear issue details
2. Generate `state.yaml` at `workflow/{username}/tickets/{identifier}/`
3. Create a git worktree for the ticket
4. Launch Claude with the Keel plugin

**Reopened tickets**: if a `state.yaml` is already there, it is not recreated.
The `ticket:` block is refreshed from Linear (the status, title, labels,
assignee and estimate all move while a ticket is closed), and everything the
workflow built up — `phases[]`, `prs[]`, the Slack threads and `worktree_dir` —
is carried forward. A recorded project thread is reused instead of re-prompting.
Where the worktree is still on disk, its `state.yaml` is the one carried
forward: phases advance in the worktree session, so the copy in the main repo
is the stale one.

**Existing worktrees**: a worktree already at
`../<project>-worktree/{branch}` is worked in as it stands — branch and
uncommitted work untouched, nothing created. The refreshed `state.yaml` is
copied in, the reuse is announced, and Claude launches after 10 seconds (press
ENTER to go immediately). Only when there is no worktree does `create-worktree`
run, which is what refuses an existing worktree or branch.

## Running the Project Manager

Once inside the worktree, start the workflow with:

```
/keel:project-manager workflow/{username}/tickets/{identifier}
```

The project manager reads `state.yaml` and detects the workflow type:
- `ticket` key → Ticket Workflow
- `unit` key → Unit Workflow (the same phases; its context comes from the project's own sources)

## The Phases

| # | Phase | Command |
|---|-------|---------|
| 1 | Context Creation | `/keel:user-context-generator` |
| 2 | Codebase Research | `/keel:research_codebase` |
| 3 | Implementation Plan | `/keel:create_plan` |
| 4 | Implementation | `/keel:implement-plan` |

These are version 2's numbers (`version: 2` in `state.yaml`). In version 1, the
plan was 9 and the implementation 10: see [WORKFLOW-VERSIONS.md](WORKFLOW-VERSIONS.md).

## Phase Execution

For each phase, the project manager will:

1. Ask once if you want to start or skip it (not again when you already said yes, also before a session switch)
2. Update `state.yaml` to `IN_PROGRESS`
3. Execute the phase command
4. Confirm completion and update `state.yaml` to `COMPLETED`
5. Generate a handoff document via `/keel:create_handoff`
6. Go on with the next phase, if you said yes to it when this one ended

Phases can be skipped — they are marked as `SKIPPED` in `state.yaml`.

## Phase States

Each phase tracks its status: `NOT_STARTED` | `IN_PROGRESS` | `COMPLETED` | `SKIPPED` | `REVISITING` | `INVALIDATED`

Timestamps depend on whether the phase iterates:

- **Non-iterating phases (1, 2)** — `started_at` / `ended_at` on the phase itself.
- **Iterating phases (3 Implementation Plan, 4 Implementation)** — an `iterations[]` array of `{started_at, ended_at}` instead; the current iteration number is the array length, and `ended_at: null` means that iteration is still in progress. The phase-level `started_at`/`ended_at` are unused there.

Both shapes are enforced by `scripts/schemas/v2/ticket-state.schema.json` (the unit schema beside it uses the same phases), where only `number`, `name`, and `status` are required.

## PR Tracking

Every PR raised for a workflow is recorded in `state.yaml` under a top-level `prs[]` array **at PR-creation time** (`/keel:create_pr` writes the entry: `url`, `branch`, `created_at`, `review_thread: null`). When the PR is sent for review in Slack (`pr-review-request` template), the same entry's `review_thread` is updated with the Slack thread reference (`channel_id`, `channel_name`, `ts`, `url`) — the main message, whose thread holds the `Changes:` reply. The entry shape is enforced by the state schema (`scripts/schemas/v2/ticket-state.schema.json`) — no other keys are allowed. The legacy `slack.pr_review_threads[]` key has been removed from the schema; do not write it. When **reading older state files**, that key may still be present — each entry holds a review thread with `channel_id`, `channel_name`, `ts`, `url`, and the PR link in `pr_url` (PR-level metadata like branch/created_at was not recorded). Treat it as a read-only fallback and migrate to `prs[]` on the next write.

## Workflow Directory Layout

```
workflow/{username}/tickets/{identifier}/   # a unit's: workflow/{username}/units/{id}/
├── state.yaml              # Phase tracking
└── resources/
    ├── user-context.md     # Phase 1
    ├── codebase-research.md # Phase 2
    ├── implementation-plan-01.md # Phase 3 (iteration 1, and -02, -03, etc.)
    └── handoffs/           # Between-phase documentation
```

## Session Management

Start a new session for each phase. Use handoff documents to transfer context between sessions.

| Phases | Launch Command |
|--------|---------------|
| all | `keel session start` |

Every phase launches the same way. Serena comes from your normal MCP
registration, so the semantic phases (2, 3, 4) get it like any other — no
`claude-ks-serena`, no per-phase launcher. Code review is built in
(`/code-review`), so Phase 4 needs no extra plugin either.

## Key Boundaries

- **Phase 3 is planning only** — no code changes happen until Phase 4
- **Codebase research (Phase 2)** produces an incrementally updatable document — re-run `/keel:research_codebase` to refresh it with new findings at any point
- **Phase 4 ends with one finish**, with and without auto-mode: the PR, its code review, the P0 tests in the browser (fixed until they pass), the docs kept in the repository, a report. You merge and deploy. A separate knowledge base is updated only after the release
- **Handoffs** are generated between phases to document decisions and context
