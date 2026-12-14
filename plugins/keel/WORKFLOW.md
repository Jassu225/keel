# Workflow Guide

This document explains how the KarmaSuite project manager workflow operates.

## Getting Started

There are two workflow types, each with its own entry point:

### Project Workflow (full 10 phases)

> **Stashed (keel 2.15.0):** `keel-start-project`, which started one, was never
> used and is in `stash/scripts/`. Start new work with `keel start "<what to do>"`
> or `keel start <ticket>`. A project's existing `state.yaml` still works in
> `/keel:project-manager`.

For new features that need requirements, design, and implementation from scratch.

What `keel-start-project <linear-project-url>` did:
1. Fetch the Linear project and its issues
2. Prompt you to select PRD, Prototype, TAD, and Implementation Plan tickets
3. Generate `state.yaml` at `workflow/{username}/{project-slug}/`
4. Create a git worktree for the project
5. Launch Claude with the Keel plugin

### Ticket Workflow (phases 1, 2, 9, 10 only)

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
`../karmasuite-worktree/{branch}` is worked in as it stands — branch and
uncommitted work untouched, nothing created. The refreshed `state.yaml` is
copied in, the reuse is announced, and Claude launches after 10 seconds (press
ENTER to go immediately). Only when there is no worktree does `create-worktree`
run, which is what refuses an existing worktree or branch.

## Running the Project Manager

Once inside the worktree, start the workflow with:

```
/keel:project-manager workflow/{username}/{project-slug}
```

The project manager reads `state.yaml` and detects the workflow type:
- `project` key → Project Workflow (all 10 phases)
- `ticket` key → Ticket Workflow (phases 1, 2, 9, 10)

## The 10 Phases

| # | Phase | Command | Ticket |
|---|-------|---------|:------:|
| 1 | Context Creation | `/keel:user-context-generator` | yes |
| 2 | Codebase Research | `/keel:research_codebase` | yes |
| 3 | Initial PRD Draft | `/keel:write-problem-statement` | — |
| 4 | PRD User Stories | `/keel:create-user-stories` | — |
| 5 | Prototype Build & Summary | `/keel:build-prototype` | — |
| 6 | Complete PRD | `/keel:add-product-requirements` | — |
| 7 | TAD Creation | `/keel:write-tad` | — |
| 8 | Linear Tickets Creation | `/keel:prd-to-linear-tickets` | — |
| 9 | Implementation Plan | `/keel:create_plan` | yes |
| 10 | Implementation | `/keel:implement-plan` | yes |

Ticket workflows skip phases 3–8 since requirements are already defined in the Linear ticket.

## Phase Execution

For each phase, the project manager will:

1. Read the phase file for detailed instructions
2. Ask if you want to proceed or skip
3. Update `state.yaml` to `IN_PROGRESS`
4. Execute the phase command
5. Confirm completion and update `state.yaml` to `COMPLETED`
6. Generate a handoff document via `/keel:create_handoff`
7. Ask if you're ready for the next phase

Phases can be skipped — they are marked as `SKIPPED` in `state.yaml`.

## Phase States

Each phase tracks its status: `NOT_STARTED` | `IN_PROGRESS` | `COMPLETED` | `SKIPPED` | `REVISITING` | `INVALIDATED`

Timestamps depend on whether the phase iterates:

- **Non-iterating phases (1–8)** — `started_at` / `ended_at` on the phase itself.
- **Iterating phases (9 Implementation Plan, 10 Implementation)** — an `iterations[]` array of `{started_at, ended_at}` instead; the current iteration number is the array length, and `ended_at: null` means that iteration is still in progress. The phase-level `started_at`/`ended_at` are unused there.

Both shapes are enforced by `scripts/project-state.schema.json` / `scripts/ticket-state.schema.json`, where only `number`, `name`, and `status` are required.

## PR Tracking

Every PR raised for a workflow is recorded in `state.yaml` under a top-level `prs[]` array **at PR-creation time** (`/keel:create_pr` writes the entry: `url`, `branch`, `created_at`, `review_thread: null`). When the PR is sent for review in Slack (`pr-review-request` template), the same entry's `review_thread` is updated with the Slack thread reference (`channel_id`, `channel_name`, `ts`, `url`) — the main message, whose thread holds the `Changes:` reply. The entry shape is enforced by the state schemas (`scripts/ticket-state.schema.json`, `scripts/project-state.schema.json`) — no other keys are allowed. The legacy `slack.pr_review_threads[]` key has been removed from the schemas; do not write it. When **reading older state files**, that key may still be present — each entry holds a review thread with `channel_id`, `channel_name`, `ts`, `url`, and the PR link in `pr_url` (PR-level metadata like branch/created_at was not recorded). Treat it as a read-only fallback and migrate to `prs[]` on the next write.

## Workflow Directory Layout

```
workflow/{username}/{project-slug}/
├── state.yaml              # Phase tracking
└── resources/
    ├── user-context.md     # Phase 1
    ├── codebase-research.md # Phase 2
    ├── prd.md              # Phase 3 (initial) → Phase 6 (completed with product requirements)
    ├── user-stories.md     # Phase 4
    ├── prototype.md        # Phase 5
    ├── tad.md              # Phase 7
    ├── linear-tickets.md   # Phase 8
    ├── implementation-plan-01.md # Phase 9 (iteration 1, and -02, -03, etc.)
    └── handoffs/           # Between-phase documentation
```

## Session Management

Start a new session for each phase. Use handoff documents to transfer context between sessions.

| Phases | Launch Command |
|--------|---------------|
| all (1–10) | `keel session start` |

Every phase launches the same way. Serena comes from your normal MCP
registration, so the semantic phases (2, 9, 10) get it like any other — no
`claude-ks-serena`, no per-phase launcher. Code review is built in
(`/code-review`), so Phase 10 needs no extra plugin either.

## Key Boundaries

- **Phase 9 is planning only** — no code changes happen until Phase 10
- **Codebase research (Phase 2)** produces an incrementally updatable document — re-run `/keel:research_codebase` to refresh it with new findings at any point
- **Handoffs** are generated between phases to document decisions and context
