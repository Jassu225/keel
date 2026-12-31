# The plan's template

Three sets of rules (the whole plan, the P0 requirements, the success criteria), then the template.

Write the plan in the structure under "Template". Keep its headings word for word: `/keel:implement-plan`, the master's plan check and people find a plan's parts by them. Replace the text in `[brackets]`, and leave out an "(if applicable)" part that does not apply. `{dir}` is the workflow folder. "The project's own" means what the research found, and what the project's instructions, rules, README, package scripts, Makefile or CI config say.

## Rules for the whole plan

- Be specific: file paths and line numbers, measurable success criteria.
- Be practical: small changes that can each be tested; migration and rollback; edge cases; what is NOT being done.

## Rules for the P0 requirements

The P0 requirements are what this change must meet, each with the test that shows it.

- **One list.** It replaces the manual-verification steps for these cases: a case listed there is not repeated under "Manual Verification" or "Manual Testing Steps".
- **Who runs it.** Outside auto-mode it is the checklist the user verifies by hand. In auto-mode each test is run in a browser at the end and recorded on video.
- **`(no video)`.** The exception: when nothing a test checks can be seen in the app (a database comparison, a command's output), end the P0's heading with `(no video)`. Its steps are then the query or command, and it is run but not recorded.
- **Steps someone can follow with nothing else.** Every test says where to start (URL, who is signed in, which data), what to do and what they should see.
- **Needs.** What must be in place before the test runs: its data and, when they matter, a setting, who is signed in (a role, a second account), a tool. For what isn't there yet, how to get it (a page, a seed tool).
- **What only the user can give** (a sign-in, access, a missing tool): ask for all of it once, while planning. In auto-mode: one message in the Plannotator Inbox, without waiting.
- **Data** must show the condition the change depends on (plus a case without it, when others must be unaffected), or reach the changed part of the app. Name records only when already known (the ticket, the research); describe customer records, never name them. Otherwise the test run picks or creates them (never in production).

## Rules for the success criteria

Every phase has both kinds, always apart:

- **Automated Verification**, which an agent can run: the project's own test and build commands, its migrations, type checking, compilation. Format and lint only where the project's rules ask for them.
- **Manual Verification**, which needs a person: UI/UX functionality, performance under real conditions, edge cases hard to automate, user acceptance criteria. The cases that matter most go under "P0 requirements", each with its test.

## Template

````markdown
# [Feature/Task Name] Implementation Plan

## Overview

[Brief description of what we're implementing and why]

## References

- **Ticket**: {ticket.identifier} — {ticket name from state.yaml} [a unit: unit.identifier and unit.name]
- **Linear URL**: {ticket URL from state.yaml} [a unit: leave this line out]
- **User Context**: `{dir}/resources/user-context.md`
- **Research**: `{dir}/resources/codebase-research.md` [Phase 2 skipped: write "none: Phase 2 was skipped", and put what the agents found under Key Discoveries, with file:line]

## Current State Analysis

[What exists now, what's missing, key constraints discovered. Each open issue the matching knowledge-base concepts list, and whether the plan works around it, fixes it or leaves it alone]

### Key Discoveries:
- [Important finding with file:line reference]
- [Pattern to follow]
- [Constraint to work within]

## Desired End State

[A specification of the desired end state after this plan is complete, and how to verify it]

## P0 requirements

### P0-1: [The requirement, one sentence]
- **Needs:** [Data (what it must show, or the records), settings, sign-in, tools; how to get what isn't there]
- [ ] **Test:**
  1. [Step]
  2. [Step]
- **Expected:** [What is on screen or in the data when it works]

### P0-2: [...]

## What We're NOT Doing

[Explicitly list out-of-scope items to prevent scope creep.

Not here, but in the plan: whatever acts on a view whose filter, scope or sort this work changes (downloads, "open in…" links, totals, bulk actions). It follows the change, also when the request didn't mention it. A sibling feature with the same gap: include it when cheap, else list it here as an open gap.]

## Implementation Approach

[High-level strategy and reasoning]

## Phase 1: [Descriptive Name]

### Overview
[What this phase accomplishes]

### Changes Required:

#### Database Changes (if applicable)
**File**: `[the project's schema or migration file]`
**Changes**: [Summary of schema changes]

```[language]
// Specific schema modifications, by the project's own schema conventions
```

**Migration**:
```bash
[the project's own migration command]
```

#### API Changes (if applicable)
**File**: `[the API file, by its path in the project]`
**Changes**: [Summary of API changes]

```[language]
// Specific code to add/modify
```

#### UI Changes (if applicable)
**File**: `[the page or component file, by its path in the project]`
**Changes**: [Summary of UI changes]

```[language]
// Specific code to add/modify
```

#### Business Logic (if applicable)
**File**: `[the file that holds this logic, by its path in the project]`
**Changes**: [Summary of logic changes]

```[language]
// Specific code to add/modify
```

### Success Criteria:

#### Automated Verification:
- [ ] Database migration applies cleanly (if applicable)
- [ ] Tests pass (if applicable)
- [ ] Build succeeds

#### Manual Verification:
[Only what the P0 requirements do not cover. Reference a P0 by number instead of repeating its steps.]
- [ ] No console errors in the browser (if it has a page)
- [ ] No regressions in related features

**Implementation Note**: After completing this phase and all automated verification passes, pause here for manual confirmation from the human that the manual testing was successful before proceeding to the next phase. (In auto-mode `/keel:implement-plan` does not pause: the P0 tests run at the end.)

---

## Phase 2: [Descriptive Name]

[Similar structure with both automated and manual success criteria...]

---

## Testing Strategy

### Unit Tests:
- Location: [Where the project keeps its tests for this code]
- Framework: [The project's own test framework]
- Run: `[the project's own test command]`

### Test Cases:
- [What to test]
- [Key edge cases]

### Integration Tests:
- [End-to-end scenarios]

### Manual Testing Steps:
[Cases beyond the P0 requirements only; the P0 list above is the one list for the rest.]
1. [Specific step to verify feature]
2. [Edge case to test manually]

## Project-Specific Considerations

### Components to Use:
- [The project's own shared components and styling patterns this work uses]

### Conventions:
- [The project's own conventions that apply to this work, from its rules]

## Database Migration Notes

[If applicable, how to handle existing data, and the project's own commands for its test and dev databases]

## External Integration Impacts

[If this affects the project's integrations with outside systems]

## Code Quality Requirements

The type check and the tests are run once per phase, during phase verification. The type check is `quality-typecheck.sh` where it is on PATH, else the project's own command: name it here (its README, package scripts, Makefile, CI config). Format and lint are not part of a phase: name them here only where the project's rules or the user ask for them.

## Commit Message Format

[The project's own commit message format, from its rules, with an example for this work]

## Open Questions

[Any remaining questions - ideally this section should be empty before implementation]
````
