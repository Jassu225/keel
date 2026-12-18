# Auto-mode

Applies while `state.yaml` has `auto.on`. Nobody waits on the user, and the project's master approves the plan. The channel to the master is keel-rules.md, "Auto-mode: asking the master"; it is not repeated here. The session check, "Planning only" and the research stay as they are. What changes:

- **No plan mode:** no `EnterPlanMode`, no `ExitPlanMode`. The boundary still holds: research and write the plan, change no source.
- **No questions to the user:** no `AskUserQuestion`, and nothing is presented for agreement in Steps 1 to 3 (your understanding, the design options, the outline and its "does this phasing make sense?" round). The master takes the user's place: send each question the code cannot answer to it as `question`, and what this skill tells the user (a missing file, no approach) too. Decide the approach and the phases yourself from the research.
- **Step 4:** write the plan straight to `{dir}/resources/implementation-plan-{NN}.md`, not to Claude Code's plan file.
- **Step 5:** no `ExitPlanMode`, no copy step. Send the plan to the master as `[auto <unit id>] plan` (the file's path and its full content), end the turn and wait. On `changes`, revise the file for each reason and send it again. On `approve` the plan is final and ready for Phase 4.
