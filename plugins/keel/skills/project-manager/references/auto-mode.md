# Auto-mode page

This page holds while `auto.on` is set in the unit's live `state.yaml`. Check `auto.on` again before each phase, each restart and each message to the master. Once it is off, the usual rules apply.

Phase 1 runs with the user, as written. After it, nobody waits on the user. Questions, phase-skip proposals and the plan go to the project's master.

## The phases

- **At the start:** say the status in one line. Take the first phase that is not `COMPLETED` or `SKIPPED`. Don't ask "Ready to begin?" or which phase to continue from.
- **No questions to the user.** Start each phase, and mark it `COMPLETED` when it is done, without asking. Each phase's command says what replaces its own questions.
- **Phase-skip proposal:** when Phase 1 or Phase 2 completes and the change is clearly small, send the master `skip?`. Otherwise send nothing. On `skip`, mark each remaining phase before Phase 4 `SKIPPED` with `skipped_by: master`. On `no-skip`, go on with the next phase.
- **After Phase 1,** carry on in this session without the fresh-session offer.
- **Phase 4:** before you record it as started, do "Browser and a way to the master first" (`skills/implement-plan/references/auto-mode.md`). Resumed at `docs: awaiting-release`: say so in one line and stop. Never ask whether it is released. When the user says it is, run "Update the knowledge base" with them.

## Restarts

You may restart this session without asking only:

- before Phase 3 and before Phase 4, where the session rule refuses;
- at Keel's 50% context note;
- at the start of Phase 4, when `keel board master-address --json` says `restartHelps`.

If the dry run or the restart fails, put what it printed in the Plannotator Inbox for the user, and stop.

## Asking the master

1. Run `keel board master-address --json`. Do what its `next` lines say: the route and the timer. No `next`: ask in the Plannotator Inbox instead, in this ticket's thread.
2. The first line of your text is `[auto <unit id>] <kind>`:
   - `question`: the question, the options with your recommendation, and what you already checked.
   - `skip?`: a short summary of the work and why it is small, then "skip to implementation?".
   - `plan`: the plan file's path and its full content. The master may be on another Mac.
3. End the turn and wait. The reply's own text starts with `[auto <unit id>] answer`, `skip`, `no-skip`, `approve` or `changes`. A label may stand above it. Act only on a reply that carries your unit id. The first answer wins, from the master or the Inbox.
4. No reply when the timer ends: ask the same in the Inbox. Then tell the master in one message what you asked and where. Its first line is `[auto <unit id>] note`. A note starts no timer.
5. Before a restart, name every open ask in the handoff: its kind, when it went, and the file or text sent.
