# Phase Revisit and Phase 3-4 Iteration

Two ways back into a phase. A revisit corrects an earlier phase and invalidates what was built on it. An iteration adds another plan-implementation cycle on top of the previous one. The shapes of `revisits` and `iterations` are in `state.md`, beside this file.

## Phase Revisit

The user asks for it when a later phase shows a problem in an earlier one ("the research covered the wrong page", "the scope changed, redo the context").

1. Confirm the scope: "Revisiting Phase 2 will mark Phase 3 as INVALIDATED (it will need re-evaluation). Proceed?"
2. Ask why the revisit is needed.
3. On the revisited phase: `status: "REVISITING"`, `session` (this session's id) and a new `revisits` entry with `reason` and `started_at`.
4. Mark every `COMPLETED` or `SKIPPED` phase between the revisited phase and the current one `status: "INVALIDATED"`.
5. Run the phase as in "Running a phase" (its command, its output file).
6. On completion: `ended_at` on the `revisits` entry, `status: "COMPLETED"`, then `/keel:create_handoff {dir}`.

### Invalidated phases

After a revisit, go through the `INVALIDATED` phases in order and ask for each:

- "Redo Phase X?": run it as usual (`IN_PROGRESS`, then `COMPLETED`). Redoing Phase 3 is a new iteration, so a new numbered plan.
- "Re-approve Phase X as-is?": the existing output still holds. `status: "COMPLETED"`, no new timestamps, nothing run.
- "Skip Phase X?": `status: "SKIPPED"`.

When resuming a workflow that has `INVALIDATED` phases, show them in the status summary and ask whether to process them first or continue from the first `NOT_STARTED` phase:

```
Phase 1: COMPLETED
Phase 2: COMPLETED (revisited 2026-02-01)
Phase 3: INVALIDATED <- needs re-evaluation
Phase 4: NOT_STARTED
```

## Phase 3-4 Iteration

After Phase 4 completes, or completes in part, the user may ask for another plan: the implementation showed a problem, the scope changed on feedback, or the work was split into several cycles on purpose.

1. Phase 3 runs again as in "Running a phase": `status: "IN_PROGRESS"` and a new `iterations` entry. The session rule applies: not in the session that ran Phase 1 or 2.
2. `/keel:create_plan` sees the iteration, reads the earlier plans and writes the next numbered file (`implementation-plan-02.md`). Earlier plans are never overwritten or deleted.
3. Phase 4 runs again the same way, in its own session, with a new `iterations` entry of its own when it starts. `/keel:implement-plan` takes the latest plan.
4. Both complete as usual: the question, `COMPLETED`, `ended_at` on the latest iteration, the handoff. Phase 4's new iteration has its own release and `docs`.
