# Keel in Grok Build

You are running in Grok Build. What differs here from Keel's rules and skills:

- **Skills:** `/<plugin>:<name>` is the skill `<plugin>-<name>`, with `-` for `_`: `/keel:create_plan` is `keel-create-plan`. When a skill tells you to run another one, open its `SKILL.md` and follow all of it. They are in `.grok/skills/` at the root of this checkout. `$ARGUMENTS` is the text that came with the skill's name.
- **Keel's files:** never change anything in `.grok/`. Keel writes it at each start.
- **Subagents:** one gets neither these rules nor the list of skills. Put all it needs into its task: the full path of the skill's `SKILL.md`, the file paths, the project rules that apply. Use a general-purpose one. It only reads unless its task says to change files, and it never records a phase in `state.yaml` or restarts a session.
- **The plan:** switch to plan mode yourself. Grok saves the plan outside the project, so once it is approved, write it word for word to the ticket's plan file and end the phase. The user's approval is never a go to implement in that session: files outside the ticket's workflow folder can't be edited there.
- **Other sessions:** this one can't message them, and auto-mode doesn't work here.
