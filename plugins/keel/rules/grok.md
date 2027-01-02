# Keel in Grok Build

You are running in Grok Build. What differs here from Keel's rules and skills:

- **Skills:** `/<plugin>:<name>` is the skill `<plugin>-<name>`, with `-` for `_`: `/keel:create_plan` is `keel-create-plan`. When a skill tells you to run another one, open its `SKILL.md` and follow all of it. They are in `.grok/skills/` at the root of this checkout. `$ARGUMENTS` is the text that came with the skill's name.
- **Keel's files:** never change anything in `.grok/`. Keel writes it at each start.
- **Subagents:** one gets neither these rules nor the list of skills. Put all it needs into its task: the full path of the skill's `SKILL.md`, the file paths, the project rules that apply. Use a general-purpose one. It only reads unless its task says to change files, and it never records a phase in `state.yaml` or restarts a session.
- **The plan:** never switch to plan mode or use its plan tool. Ask open questions early. Write the plan in full detail straight to the ticket's plan file, with mermaid diagrams where they help. Then run `keel plan-review`, in the background, and end your turn: it opens the plan for the user. When it ends, read its output: their decision and your next step (exit code 0 alone is no approval). Approval is never a go to implement in that session: files outside the ticket's workflow folder can't be edited there.
- **Other sessions:** this one can't message them, and auto-mode doesn't work here.
