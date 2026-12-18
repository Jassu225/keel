# Unit Workflow

A unit is work that did not come from a Linear ticket: `keel start` made it from a backlog entry or from the user's own words. Its `state.yaml` has `unit:` (`identifier`, `name`, `description`, `source`) where a ticket's has `ticket:`; its schema is `unit-state.schema.json`. It runs the same phases with the same commands, iterations, handoffs, session rule and state updates.

The rules below hold in every phase and in every command a phase runs. They replace whatever that command says about Linear, Slack and `~/git/ks-docs`.

1. **Read the project's profile first.** Run `keel project profile --json` once; it prints `{}` when the project has none. From it:
   - `sources`: where this project's work and context come from. Each has `can` (what it offers: `context`, `status`, `updates`). Use a source as its `use` says, or, when it has none, as the project rules say.
   - `knowledge.path`: the project's knowledge base, if it has one.

   Two sources need no profile: the backlog file (`docs/backlog.md`, unless a source of the profile names another) and what the user says.
2. **Phase 1 (context):** the request is `unit.description`. For `unit.source.kind: backlog`, read the entry `unit.source.ref` names in the backlog file, and the entries around it. Then ask each source whose `can` has `context`. With no such source, the context is the request, the repository and what the user tells you: ask the user what a ticket would have answered. Do not look for a Linear ticket or a Slack thread.
3. **Knowledge base:** only when the profile has `knowledge.path`; use that path wherever a text says `~/git/ks-docs`. Without it, skip every knowledge-base step: no pull, no lookup, no "Update ks-docs". In Phase 4, once the PR exists, record `docs: { status: "unavailable" }` on the iteration and skip "Wait for the release": the phase is complete when the user says so.
4. **Updates to a tracker** (a status, a comment, a project update): only through a source whose `can` has `updates`. With none, skip those steps; they are not failures.
5. **Pull request:** `/keel:create_pr` as usual. Write a "Closes" line only when a source's `use` (or, without one, the project rules) says how a PR closes its item. A unit from the backlog or from the user's words has none: give the unit's name in the description and, for a backlog unit, a line "Backlog: <entry title>".
6. **Review request and release note:** send them only through a source that takes `updates` and says where they go. Otherwise tell the user the PR is ready, and stop there.
7. **Backlog units, in Phase 4:** the entry leaves the backlog file when the work ships. Remove it in the same PR, as a commit of its own.
8. **Checks:** this workflow runs no format, lint or type check itself; the project's own plugin may bring them (hooks at the end of a turn, a `quality-typecheck.sh` command). Where a command names `quality-typecheck.sh` and it is not on PATH, find the project's own checks (README, package scripts, Makefile, CI config) and run them during phase verification.
