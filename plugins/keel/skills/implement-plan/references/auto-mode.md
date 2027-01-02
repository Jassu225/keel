# Auto-mode in the implementation

Applies while `state.yaml` has `auto.on`. Nobody waits on the user. Where the skill asks or tells the user, send the project's master a `question` instead (keel-rules.md, "Auto-mode: asking the master"), unless it says otherwise.

- **Session check:** on a match, restart as the auto-mode page says instead of telling the user.
- **Browser and a way to the master first,** before the implementation phase is recorded as started. It needs keel-browser (the agent-browser MCP tools are among your tools). `keel board master-address --json` with `restartHelps` true: write the handoff, run `keel session restart --dry-run`, then `keel session restart` (auto permits it; it adds Remote Control itself). Otherwise no restart: reach the master as its `next` lines say. Agent-browser tools missing: keel-browser isn't installed or enabled in this project, and a restart doesn't fix that. Tell the master (or the user) and go on.
- **No questions to the user, no pauses.** The phase summary is a progress note: when the checks pass, commit, tick and go on.
- **Plan phase skipped:** step 1 writes the P0 requirements. A `(no video)` mark on one of them needs the master's yes (a `question` with the P0 and why nothing shows on screen).
- **The end:** the finish has its own lines for auto-mode (the review loop, the video, the Inbox report). The phase then waits for the release, as always.
