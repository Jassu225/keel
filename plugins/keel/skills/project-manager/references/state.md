# state.yaml: what this skill writes

An annotated example of the `phases` this skill writes, in a version 2 file. The schema has every key: `scripts/schemas/v<version>/ticket-state.schema.json` or `unit-state.schema.json` in the folder `keel root keel` prints. Write no key the schema lacks.

The version is the file's top-level `version:`. A file without one is version 1, where the plan is Phase 9 and the implementation Phase 10 instead of 3 and 4. Never convert a file to another version, and find its phases by name: `WORKFLOW-VERSIONS.md` in that keel folder says what changed in each. `ticket-state.schema.json` is for a ticket, `unit-state.schema.json` for work started with `keel start` from a backlog entry or plain words. The `# yaml-language-server: $schema=` line at the top of `state.yaml` names the schema file as of when it was written; in an older file the path may be gone, so go by the version.

`status` is one of `NOT_STARTED` (also: the phase is missing from `phases`), `IN_PROGRESS`, `COMPLETED`, `SKIPPED`, `REVISITING`, `INVALIDATED`. `session` is the output of `keel session id` in the session that started the phase, or last resumed it.

```yaml
version: 2                    # absent in a version 1 file: never add it
phases:
  - number: 1                 # Phases 1 and 2: timestamps on the phase
    name: "context-creation"
    status: "COMPLETED"
    session: "0f3c-session-a"
    started_at: "2026-01-27T10:58:38Z"
    ended_at: "2026-01-27T11:05:22Z"
    sessions:                 # written by Keel, as are engaged_minutes and time_spent
      - { id: "0f3c-session-a", app: claude, started_at: "2026-01-27T10:58:40Z", ended_at: "2026-01-27T11:05:30Z" }
  - number: 2
    name: "codebase-research"
    status: "COMPLETED"
    session: "4be2-session-r"              # the session of the revisit, the latest to work it
    started_at: "2026-01-27T11:06:00Z"     # the first run's timestamps stay after a revisit
    ended_at: "2026-01-27T12:40:00Z"
    revisits:                 # one entry per revisit; ended_at is null while REVISITING
      - reason: "Planning showed the research covered the wrong table"
        started_at: "2026-02-01T09:00:00Z"
        ended_at: "2026-02-01T10:30:00Z"
  - number: 3                 # 9 in a version 1 file
    name: "implementation-plan-creation"
    status: "COMPLETED"
    session: "77aa-session-d"              # the latest session to work the phase
    iterations:               # Phases 3 and 4: timestamps here, never on the phase
      - started_at: "2026-01-28T09:00:00Z"   # iteration 1 wrote implementation-plan-01.md
        ended_at: "2026-01-28T10:00:00Z"
        session: "51be-session-b"
      - started_at: "2026-02-01T11:00:00Z"   # iteration 2 wrote implementation-plan-02.md
        ended_at: "2026-02-01T12:00:00Z"
        session: "77aa-session-d"
  - number: 4                 # 10 in a version 1 file
    name: "implementation"
    status: "IN_PROGRESS"
    session: "9c2d-session-e"
    iterations:
      - started_at: "2026-01-28T10:30:00Z"
        ended_at: "2026-01-28T14:00:00Z"
        session: "6d10-session-c"
        docs: { status: "updated", files: ["codebase/allocation-engine.md"], note: "Added refund re-allocation gotcha", commit: "bdeee34", at: "2026-01-28T13:55:00Z" }
      - started_at: "2026-02-01T12:30:00Z"   # the current iteration: started, not ended
        ended_at: null
        session: "9c2d-session-e"
        docs: { status: "awaiting-release" }   # then updated | none-needed | skipped | unavailable
```

A skipped phase:

```yaml
  - number: 3
    name: "implementation-plan-creation"
    status: "SKIPPED"
    ended_at: "2026-01-27T12:45:00Z"
    skipped_by: "master"      # or "you", when the user said so
```

- `sessions`, `engaged_minutes` and `time_spent` are written by Keel from the time log: leave them as they are.
- `phases` is the file's last key and `iterations` its phase's last: a new phase or iteration goes at the end of its list, any other key above it.
- The iteration number is the length of `iterations`. It names the plan file, zero-padded: `implementation-plan-01.md`, `implementation-plan-02.md`.
- `docs` is written by `/keel:implement-plan` ("Wait for the release", "Update ks-docs"), on Phase 4's last iteration only.
- `prs[]` is written by `/keel:create_pr`, which has its shape (`url`, `branch`, `created_at`, `review_thread`, no other keys).
- An old file may hold PR links in `slack.pr_review_threads[]` instead: entries `{channel_id, channel_name, ts, url, pr_url}`, with the PR link in `pr_url` and no `branch` or `created_at` (`gh pr view <pr_url> --json headRefName,createdAt` has them). Read them there, never write them: move the entries to `prs[]` at the next state update.

## A phase's command run by itself

`/keel:project-manager` records a phase before and after the phase's command. When it is what runs the command, leave both to it. When the user started the command itself, do both here. A folder without a `state.yaml` gets no record.

**The start,** before any other work, by the phase's `status`:

- `IN_PROGRESS` or `REVISITING`: with this session as its `session`, it is recorded. With another, put this session's id there (Phase 3: on the last iteration too) and change nothing else.
- `NOT_STARTED`, `SKIPPED` or `INVALIDATED`: record the start as "Running a phase", step 4, in `/keel:project-manager` says. Remove a skip's `skipped_by` and `ended_at`.
- `COMPLETED`: Phase 1 or 2 is a revisit, so follow `revisit-and-iterate.md` beside this file. Phase 3 is a new iteration.

**The end,** once the phase's file is written, and for a plan approved:

1. Ask the user whether to mark the phase completed. In auto-mode don't ask.
2. Write `status: "COMPLETED"` and `ended_at`: on the phase for Phases 1-2, on the last iteration for Phase 3, on the `revisits` entry for a revisit.
3. Run `/keel:create_handoff {dir}`.
4. Say which phase is next, and that `/keel:project-manager` goes on with it. In auto-mode nobody is there to start it: run `/keel:project-manager {dir}` yourself and go on.
