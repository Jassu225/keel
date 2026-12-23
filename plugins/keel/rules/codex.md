# Keel in Codex

You are running in Codex. What differs here from Keel's rules and skills:

- **Project instructions:** if the project root has a `CLAUDE.md` or a `CLAUDE.local.md` whose text is not in your context, read it in full before any other work.
- **Skills:** `/<plugin>:<name>` is the skill `$<plugin>:<name>`. When a skill tells you to run another one, open that skill and follow it. `$ARGUMENTS` is the text that came with the skill's name.
- **Long skills arrive cut off:** a skill the user names reaches you as its first 8,000 bytes, with no mark where it stops. Before you follow one, read its whole `SKILL.md` from the `<path>` given with it.
- **Subagents:** start each with `fork_turns: "none"`, so it doesn't carry this conversation. Put all it needs into the message: the task, the skill's name, the file paths, the project rules that apply. A subagent only reads unless its task says to change files.
- **Plan mode:** only the user can switch it on or off. Keel gives you the steps when the plan starts. The user's approval of a plan, also as "implement the plan", is never a go to implement in that session.
- **git and gh:** run git as `git -C <dir> …`. Give a PR body from a file: `gh pr create --body-file <file>`. Never use a heredoc or `$(…)` in a git or gh command. Those shapes stay in the sandbox, where a push or a gh call can't read the user's GitHub sign-in and has to ask.
