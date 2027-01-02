# The plan phase was skipped

For step 1 of SKILL.md: the plan phase is `SKIPPED` and `{dir}/resources/` has no `implementation-plan-{NN}.md`. Without a plan the analysis has nothing to read, and there are no boxes to tick.

Before the analysis, write a short `{dir}/resources/implementation-plan-{NN}.md` from the ticket brief (a unit: its description), the user context and the research. It has three parts:

1. **Overview:** what the change is and why, in a few lines.
2. **P0 requirements:** what the change must do, each requirement with its test, by "Rules for the P0 requirements" and in the `### P0-1` form of `skills/create_plan/references/plan-template.md` (in the folder `keel root keel` prints). Read that file; don't run the command. The form's `- [ ] **Test:**` box is the one ticked later.
3. **The work itself, as one or more phases with checkboxes** (`## Phase 1: <name>`, then one `- [ ]` per change), so that there is something to turn into tasks and to tick. Docs kept in this repository go in a "Docs" section instead, as in that template.

Do not send it for approval: the skip was already agreed (in auto-mode, by the master). Outside auto-mode, tell the user the file's path in one line and go on.

Reading the research for this is allowed; a subagent may draft the file. If Phase 2 was skipped too, there is no research file: find the files in the code first, and take the research line out of the two subagent prompts.
