# KarmaSuite Rules

Rules for work in the KarmaSuite repository. They are added to a session by the
keel plugin when the session's folder is in the KarmaSuite project (this file is
named by `profile.json`).

## Pull Requests

PRs must reference a Linear ticket (KAR-XXX) in the "Closes" section.

## Code Quality

Do not run ESLint or Prettier manually — hooks handle formatting and linting automatically on every Stop and SubagentStop event. Type checking is not a hook (it was too heavy to run on every stop): run `quality-typecheck.sh` (on `PATH`; it checks only the changed files) once per phase during phase verification, not after every edit. Tests must also be run explicitly during phase verification.

## Conventions

- Prisma: Alphabetically ordered attributes, `@map("snake_case")`
- TypeScript: Use dictionaries over arrays for lookups
- React: Use `FC<PropsWithChildren<...>>` for components
- Prefer `packages/react-components` over legacy `components`
- Use `MathUtils.sum()` for calculations
- Never import from client into server or vice versa
- tRPC: procedures in separate files, composed into routers, with Zod validation
- Tests: Vitest, `getTestPrisma()`, `ObjectUtils.mapConcurrently()` for seeding

## Database Changes

1. Update Prisma schema (alphabetically ordered, @map annotations)
2. Run migration: `cd packages/prisma && pnpm migrate:dev`
3. Update related TypeScript types
4. Add/update tRPC procedures
5. Test with: `cd packages/prisma && pnpm migrate:reset:test`

## Database Views

When creating a new view or modifying an existing one, **do not edit `database_views.sql` directly**. Instead:
1. Create a new Prisma migration manually — `mkdir` a new timestamped directory under `packages/prisma/prisma/migrations/` (e.g., `20260317120000_update_portfolio_summary_view`)
2. Write the updated `CREATE OR REPLACE VIEW` SQL in the new migration's `migration.sql`
3. This ensures the change is tracked as a migration and applied in order during deployments

## Neon (the database's branches)

Which Neon connection to use, and how, is in this plugin's `rules/neon.md`. The plugin adds it to the session itself, wherever it is switched on, so it is not repeated here.

## Engine and Business Logic

- Use `MathUtils.sum()` for calculations
- Consider atomic transactions for DB operations

## UI Components

- Handle tRPC errors with onError callbacks

## GL Integrations

- Test with actual GL data structures

## Linear Operations

Always use the `/keel:linear` command for any Linear-related operations:
- Reading tickets/issues (e.g., KAR-XXX)
- Listing project issues or checking project status
- Creating or updating issues
- Posting comments on tickets
- Fetching project updates
- Looking up teams, users, labels, cycles, or initiatives

The `linear` CLI is available in `$PATH`. Do not use the Linear API directly or web-scrape linear.app — use the CLI.

## Slack

Always use the `/keel:slack` command for any Slack-related operations. The `slack` CLI is available in `$PATH`.

When a message should mention or address someone (e.g., "ask John…", "tell Sarah…") or a team ("ask the engineers…"), write the plain handle — `@john`, `@engineers` — in the message text. `slack message send` / `reply` / `update` encode handles into real mentions (`<@U…>` for users, `<!subteam^S…|@handle>` for user groups, `<!here>`/`<!channel>`/`<!everyone>` for the broadcast ones), so no manual ID lookup is needed. Confirm the handle exists first with `slack user info <name>` or `slack usergroup info <name>` — an unresolvable handle is silently left as literal text and notifies nobody. Handles inside `--blocks` JSON are NOT encoded; write `<@U…>` there yourself.

Always show the user the full message and target channel, and get explicit confirmation before sending.

## Slack Templates

KarmaSuite's Slack message templates are files in the `slack-templates` folder of the `ks-karmasuite` plugin (`keel-root ks-karmasuite` prints the plugin's folder):

- `pr-review-request.md`: asking the team to review a pull request.
- `release-announcement.md`: announcing a release.

Before sending either kind of message, read the template, fill in its variables, and follow what its front matter says: `channel_id` is the channel to send to, `tone` the style to write in, and any send flags it names (the review request is sent with `--no-unfurl`).

When a Slack template specifies a channel, ALWAYS use that channel. Never offer alternative channels as options. Just confirm the message content and send to the template's channel.

## Deploying

A release is `/ks-karmasuite:deploy`: it lists the commits in `main` that are not in `live`, posts them after the user confirms, then pulls `main` into `live` and pushes. Its scripts (`pre-deploy.sh`, `deploy.sh`) act on the main checkout of the repository the session is in.
