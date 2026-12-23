# Workflow versions

What each version of the Keel workflow is, and what changed between them. Read it
when a `state.yaml` is not in the newest version, or when old workflow files have
to be understood. A new version adds a section at the top; older sections stay.

**Which version a file is:** its top-level `version:`. A file without one is
version 1. (One exception, which the code handles: an older keel that refreshes a
version 2 ticket drops the key. When the plan and the implementation are there only as
3 and 4, the file is version 2, and the next `keel start` writes the key back.) The exact shape of each version's files is in its schemas,
`scripts/schemas/v<N>/` (`keel root keel` prints the plugin's folder).

| | Version 2 | Version 1 |
|---|---|---|
| Since | keel 2.18.0 (2026-12-15) | the first release |
| Context | 1 `context-creation` | 1 `context-creation` |
| Research | 2 `codebase-research` | 2 `codebase-research` |
| Plan | 3 `implementation-plan-creation` | 9 `implementation-plan-creation` |
| Implementation | 4 `implementation` | 10 `implementation` |
| Project workflow only | retired | 3-8 |
| Starts | `ticket:`, `unit:` | `ticket:`, `unit:`, `project:` |
| Schemas | `schemas/v2/` | `schemas/v1/` |

Phase 0 (`ticket-initialization`, `unit-initialization`) is written by `keel start`
in both.

## Rules for agents

1. **A file keeps its version.** A ticket started in version 1 finishes in version 1:
   never renumber its phases, never add `version:` to it.
2. **Look a phase up by its name, not its number.** The names are the same in every
   version. The commands and rules say Phase 3 for the plan and Phase 4 for the
   implementation; in a version 1 file those are the entries numbered 9 and 10, and
   new entries you write there get 9 and 10. The status line, the session check and
   keel-board also go by the name, so a wrong number shows right, but fix it.
3. **3 and 4 mean different things.** In a version 1 file of the project workflow,
   3 is the PRD draft and 4 the user stories. Old handoffs and plans of any version 1
   work say "Phase 9" and "Phase 10" for the plan and the implementation.
4. **Write by the file's own schema:** `schemas/v1/` for a version 1 file,
   `schemas/v2/` for a version 2 file.
5. **A `project:` file does not run any more.** Read it for its research and context;
   the work starts again with `keel start`.

## Version 2

**Why:** only four of the ten phases were used. The other six belonged to the project
workflow, which was started twice and never went past Phase 2.

**What changed from version 1:**
- New files carry `version: 2`.
- The plan is Phase 3 (was 9), the implementation Phase 4 (was 10). Names, commands,
  iterations, handoffs and session rules are as before.
- The project workflow is retired: no `project:` files, no phases 3-8, no PR per phase,
  no required feature flag. Its commands and `keel-start-project` are in `stash/`.

**What did not change:** `ticket:`, `unit:`, `auto:`, `slack:`, `prs[]` and `time_spent:`.
**Added since, optional, in both versions:** `phases[].sessions` (keel 2.46.0), the sessions
that worked on a phase, written by Keel. A file without it is fine.

keel-board stores the plan as 9 and the implementation as 10 for both versions, so
old and new tickets share its columns.

## Version 1

Three kinds of work, told by the top-level key:
- **`ticket:`** and **`unit:`** ran phases 1, 2, 9 and 10.
- **`project:`** ran all ten:

| # | Name in `state.yaml` | Command (now in `stash/commands/`, except 1, 2, 9, 10) | Wrote |
|---|---|---|---|
| 1 | `context-creation` | `user-context-generator` | `user-context.md` |
| 2 | `codebase-research` | `research_codebase` | `codebase-research.md` |
| 3 | `initial-prd-draft` (older: `prd-creation`) | `write-problem-statement` | `prd.md` |
| 4 | `prd-user-stories` (older: `user-stories`) | `create-user-stories` | `user-stories.md` |
| 5 | `prototype-creation` | `build-prototype` | code, `prototype.md` |
| 6 | `complete-prd` (older: `product-requirements`) | `add-product-requirements` | `prd.md`, completed |
| 7 | `tad-creation` | `write-tad` | `tad.md` |
| 8 | `linear-tickets-creation` | `prd-to-linear-tickets` | `linear-tickets.md` |
| 9 | `implementation-plan-creation` | `create_plan` | `implementation-plan-NN.md` |
| 10 | `implementation` | `implement-plan` | code |

Changes inside version 1 that older files show:
- PR links may be in `slack.pr_review_threads[]` (`pr_url`) instead of `prs[]`. Read
  them there; write only `prs[]`.
- `auto.lifted_ask` is retired (keel 2.5.0).
- `revisits[]`, the statuses `REVISITING` and `INVALIDATED`, and `docs` on an
  iteration were in use before the schema allowed them (keel 2.18.0).

## Adding a version

Raise the version only when a file's meaning changes (a phase's number, a renamed or
removed key), not for a new optional key.
1. Copy the newest `schemas/v<N>/` to `schemas/v<N+1>/`, set `version` to it and change
   it there. Leave the older folders as they are.
2. Raise `WORKFLOW_VERSION` in `scripts/lib/workflow-types.ts`, and teach the readers
   both versions: `workflowVersion` there, `phaseNumbers` in
   `hooks/statusline/workflow.ts`, `storedNumber` in keel-board's `src/lib/stateyaml.ts`.
3. Add its section and its column here: why, what changed, how each old phase maps to
   the new one.
