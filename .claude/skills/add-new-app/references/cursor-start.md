# Cursor, now Grok Build: where the work is

The research is done: read `docs/grok-support.md` (Status first), and the Grok Build column of `docs/apps-compared.md`. The kit that runs the real CLI with a stand-in model is `plugins/keel/scripts/grok-test/`.

**Settled: the app is the Grok Build CLI, command `grok`.** The user's decision (2027-01-01): "by Cursor CLI, I mean Grok Build CLI, the latest one". Don't ask which app again. Not the targets: the editor and its agents window, and the legacy `cursor-agent` (that command name may be either program: tell them apart by version).

Never read `~/.grok/auth.json`. The CLI gets a release almost daily: write the version beside every measurement, and read the guide that came with the installed one, `~/.grok/docs/user-guide/`.

## Gemini CLI

Nothing was researched. The only facts: the user named it with Cursor as a target on 2026-12-17; Plannotator's source had a folder for it; another multi-app skill set (Superpowers 7.0.2, seen 2026-12-23) had a page of tool names for it.

## What the user has said about this work

- The agent leads: it does the research and the building from how Keel works, and asks only real doubts.
- For the task list: use the app's own if it is good enough, else keel-tasks.
- Keel's shape should be checked against Cursor and Gemini CLI before it is fixed: a core that knows no app, an adapter per app.
- Keep the system simple.
