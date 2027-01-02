---
name: create_handoff
description: Create handoff document for transferring work to another session. Captures ONLY information not already in project files.
argument-hint: [project-directory-path]
---

# Create Handoff

Create a **minimal** handoff document that captures ONLY:
1. Information NOT already stored in project files
2. Deviations or corrections to existing project files

## Critical Rule

**DO NOT duplicate information from these files:**
- `state.yaml` — project metadata, phase status, ticket IDs
- `resources/implementation-plan-*.md` — task status, technical approach (latest numbered plan)
- `resources/codebase-research.md` — codebase findings, patterns, architecture

**If information exists in a project file, reference the file instead of copying content.**

## Process

### 1. Determine Filepath
- Path: `{project-directory-path}/resources/handoffs/YYYY-MM-DD_HH-MM-SS_description.md`
- Use current date/time in 24-hour format
- Description: brief kebab-case summary (e.g., `phase-3-complete`, `drilldown-bug-fix`)

### 2. Gather Context
Run `keel spec-metadata` to get git commit, branch, and repository info.

### 3. Write Handoff

Use this exact template:

```markdown
---
date: [ISO timestamp with timezone]
git_commit: [commit hash]
branch: [branch name]
phase: [current phase number]
task: [brief task description]
---

# Handoff: [Brief description]

> Captures ONLY deltas from project files. See state.yaml for status, resources/implementation-plan-*.md for tasks.

## What Happened
[1-3 sentences: what you worked on, outcome, anything unexpected]

## Deviations from Project Files
[Corrections or conflicts with existing docs — if none, write "None"]

- `resources/implementation-plan-{NN}.md`: [what differs and why]
- `resources/codebase-research.md`: [what's incorrect or incomplete]

## Debugging Trail
[Only include if non-obvious problem-solving occurred — otherwise omit entire section]

1. Tried: [approach]
2. Failed: [error/symptom]
3. Root cause: [finding]
4. Fix: [solution with file:line references]

## Uncommitted Changes
[Files with uncommitted work — if none, write "None"]

- `path/to/file.ts:45-67` - [brief description]

## Was Running
[Only when this session is about to be replaced and had shells running: what `keel session restart --stop-shells` stopped (command, folder, port), and why each ran. The next session starts again only what it needs. Otherwise omit]

## Resume Point
[Exact next action to take. When the user already said yes to starting the next phase, begin with: User said yes to Phase N. Never write it without their yes]
```

## What to Include vs Exclude

### ✅ INCLUDE (not stored elsewhere)
- Session-specific debugging context
- Corrections to research docs or implementation plan
- User decisions made during session
- Uncommitted file paths
- Non-obvious gotchas discovered
- Exact resume point

### ❌ EXCLUDE (stored in project files)
- Project ID, slug, Linear URL → `state.yaml`
- Phase progress / status → `state.yaml`
- Ticket details → `state.yaml` and the ticket itself
- Implementation plan status → `resources/implementation-plan-*.md`
- Technical findings → `resources/codebase-research.md`
- "Important context files" lists → self-evident from project structure
- Pre-existing unrelated errors → not relevant

## Anti-Patterns

**DON'T write:**
```markdown
## Artifacts
- `workflow/sam/tickets/abc-123/user-context.md`
- `workflow/sam/tickets/abc-123/state.yaml`
- `workflow/sam/tickets/abc-123/resources/codebase-research.md`
```
This just lists project files that already exist.

**DON'T write:**
```markdown
## Workflow Progress
1. ✅ Context Creation (COMPLETED)
2. ✅ Workflow State Setup (COMPLETED)
...
```
This duplicates `state.yaml`.

**DON'T write:**
```markdown
## Linear Tickets
| Ticket | Title | Status |
| ABC-123 | Invoice list query | Done |
...
```
This duplicates the tickets themselves.

## Keep It Concise

If your handoff is getting long, you're likely duplicating project file content. Reference files instead of copying.

## Response Template

After writing the handoff, respond:

```
Handoff created at `{filepath}`
```