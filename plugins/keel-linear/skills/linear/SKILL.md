---
name: linear
description: Interact with Linear (linear.app) — read tickets/projects, create/update issues, change ticket status, post comments, post project status updates, manage attachments/documents/labels/cycles/initiatives, and more. ALWAYS invoke this skill for ANY Linear operation — never call the `linear` CLI directly via Bash, never use the Linear API or web. Triggers (non-exhaustive) - linear, linear.app, Linear ticket, a ticket id such as ABC-123, read ticket, get ticket, list tickets, check project, create issue, update issue, edit issue, mark ticket, change status, set status, move ticket, in review, in progress, in triage, done, cancelled, blocked, backlog, todo, assign ticket, reassign, set priority, set estimate, add label, project update, post update, project status, comment on ticket, add comment, attachment, link to ticket, document, label, cycle, initiative, roadmap, screenshot or image in a ticket, uploads.linear.app, download a Linear file.
argument-hint: <action> [args...]
allowed-tools: Bash(linear:*), Read
---

# Linear CLI

Use the `linear` CLI (already in `$PATH`) to interact with Linear. All commands support `--json` / `-j` for machine-readable output.

> **Run it bare and alone.** The `linear` CLI needs network access to `api.linear.app`, its token from the Keychain (`linear.LINEAR_API_KEY`, through `keel config`), and `tsx`, which opens a Unix IPC pipe in `/tmp`: the sandbox blocks all three. `linear` is sandbox-excluded, so make it the first word of its own Bash call (no `cd … &&`, `env …`, pipes or loops), and never supply the token yourself.

## Quick Reference

### Issues

```bash
# Get a single issue (full details with comments; relations are always shown)
linear issue get ABC-123 --full

# List issues with filters
linear issue list --project <project-id>
linear issue list --team ABC
linear issue list --assignee me
linear issue list --state "In Progress"
linear issue list --limit 20

# Issues in a cycle, in the user's manual (drag-and-drop) order
linear issue list --assignee me --cycle current --sort manual
linear issue list --team ABC --cycle 175        # also: next, previous, or a cycle ID
linear issue list --sort updated                # also: created (both newest first)

# Create an issue
linear issue create --title "Fix bug" --team ABC --description "Details..." \
  --project <project-id> --assignee me --priority 2 --estimate 3

# Long or markdown descriptions (backticks, code blocks): write a file, pass the path
linear issue create --title "Fix bug" --team ABC --description-file /path/to/desc.md

# Create and link to existing issues as "related"
linear issue create --title "Follow-up" --team ABC --related ABC-123 ABC-124

# Update an issue
linear issue update ABC-123 --state "In Progress"
linear issue update ABC-123 --assignee me --priority 1
linear issue update ABC-123 --title "New title" --description "New desc"
linear issue update ABC-123 --estimate 5
linear issue update ABC-123 --description-file /path/to/desc.md

# Cycle and manual order (manual order = Linear's drag-and-drop `sortOrder`)
linear issue update ABC-123 --cycle next --position last   # also: current, previous, <number>, <id>, none
linear issue update ABC-123 --after ABC-124                 # or --before ABC-124
linear issue create --title "Follow-up" --team ABC --cycle current --position last

# Bulk: the same fields on many issues in ONE request (issueBatchUpdate, at most 50 issues; one team for --cycle/--state)
linear issue batch-get ABC-1 ABC-2 ABC-3 --json   # read many in one query per team: title, state {name,type,color}, priority, estimate, url
linear issue bulk-update ABC-1 ABC-2 ABC-3 --cycle next --dry-run   # resolve and show, change nothing
linear issue bulk-update ABC-1 ABC-2 ABC-3 --cycle next             # also --state, --assignee, --priority; sends no sortOrder

# Relations (ABC-123 <type> each listed issue)
linear issue relate ABC-123 ABC-124 ABC-125              # related (default)
linear issue relate ABC-123 ABC-124 --type blocks        # ABC-123 blocks ABC-124
linear issue relate ABC-123 ABC-124 --type blocked-by    # ABC-124 blocks ABC-123
linear issue relate ABC-123 ABC-124 --type duplicate     # ABC-123 is a duplicate of ABC-124
linear issue unrelate ABC-123 ABC-124                    # remove any relation, either direction
```

### Projects

```bash
# Get project from a Linear URL
linear project from-url "https://linear.app/acme/project/..."

# Get project by ID or slug
linear project get <id-or-slug>

# List projects
linear project list --team ABC --limit 10

# Edit project properties (accepts ID, slug, or URL)
linear project edit <id-or-slug-or-url> --description "Short summary"
linear project edit <id-or-slug-or-url> --content "Full markdown description"
linear project edit <id-or-slug-or-url> --content-file prd.md   # or --description-file; "-" = stdin
linear project edit <id-or-slug-or-url> --name "New Name" --lead me --priority 2
linear project edit <id-or-slug-or-url> --start-date 2026-03-01 --target-date 2026-06-01

# List project updates (status posts)
linear project updates <id-or-slug-or-url> --limit 5

# Create a project status update
linear project update <id-or-slug-or-url> --body "Update text" --health onTrack

# Create a project update with attachments (appended as links in the body)
linear project update <id-or-slug-or-url> --body "Sprint progress" --health onTrack \
  --attachments "Design Doc|https://..." "PR #45|https://github.com/..."
```

Health options: `onTrack`, `atRisk`, `offTrack`

Note on project updates:
- The `--body` field supports markdown. Use Linear ticket links (e.g., `[ABC-123](https://linear.app/acme/issue/ABC-123)`) so Linear auto-links them in the update.
- Use `--attachments` to append linked resources to the update body. Format: `"Title|URL"` (one or more).
- Always show the user the update body and ask for confirmation before posting.

Note on project text fields:
- `--description` = short summary shown under the project title
- `--content` = full project description in markdown (the "Description" section in the UI)

### Attachments

```bash
# List attachments on an issue
linear attachment list ABC-123

# Create an attachment on an issue
linear attachment create ABC-123 --title "Design Doc" --url "https://..." \
  --subtitle "Optional subtitle"

# Update an attachment
linear attachment update <attachment-id> --title "New Title" --subtitle "Updated"

# Delete an attachment
linear attachment delete <attachment-id>
```

### Files (images, video, PDFs, any upload)

Files people put into Linear (pasted screenshots, videos, PDFs, spreadsheets, any upload) sit on `uploads.linear.app`, which needs the Linear key: `curl` and a web fetch can't open them. These commands download them with the CLI's key and print the local paths; open each of them.

```bash
# What an issue holds: description, comments, uploaded attachments, its documents (numbered)
linear issue files ABC-123 --list

# Download all of them (default folder: $TMPDIR/linear-files/ABC-123)
linear issue files ABC-123

# Only some: by kind, place, name, id or number from --list (combine freely)
linear issue files ABC-123 --type image            # image, video, audio, pdf, document, other
linear issue files ABC-123 --from comments         # description, comments, attachments, documents, updates
linear issue files ABC-123 --name "Screenshot"     # part of the name, any case
linear issue files ABC-123 --id 4e6c0466-3a9c-…    # the last part of the uploads.linear.app URL
linear issue files ABC-123 --pick 1,3 --out ./shots

# A project (id, slug or URL): description, updates and their comments, documents and their comments
linear project files <project> --type pdf

# A document: content and comments
linear document files <id>

# One or more uploads.linear.app links you already have
linear file download https://uploads.linear.app/… [--out <dir>]
```

`--json` gives each file's `path`, `kind`, `source`, `contentType` and `bytes`. Links outside Linear (GitHub PRs, Slack threads, Figma, …) are listed, never downloaded. The key is sent to `uploads.linear.app` only.

### Comments

```bash
# List comments on an issue
linear comment list ABC-123

# Add a comment (markdown supported)
linear comment create ABC-123 "Comment body here"

# Edit a comment in place (replaces the whole body; id from `comment list`)
linear comment update <comment-id> "Full new body"

# Delete a comment
linear comment delete <comment-id>
```

Edit rather than repost: to change part of an existing comment, fetch its body
with `linear comment list ABC-123 --json`, change it, and `update` with the full
new body. `update`/`delete` take a comment id, which is global, so they work on
document comments too.

### Documents

```bash
# List documents (optionally by project or by issue)
linear document list --project <project-id>
linear document list --issue ABC-123

# Get a specific document
linear document get <document-id>

# Create a document (on a project, or on an issue with --issue)
linear document create --title "Doc Title" --content "Markdown content" --project <project-id>
linear document create --title "Doc Title" --content-file /path/to/doc.md --issue ABC-123

# Update a document (--content-file for markdown with backticks)
linear document update <document-id> --title "New Title" --content "Updated content"
linear document update <document-id> --content-file /path/to/doc.md

# Delete (trash) a document
linear document delete <document-id>

# List comments on a document (threads, with replies nested)
linear document comment list <document-id-or-slug>

# Comment on a document
linear document comment create <document-id-or-slug> "Comment body here"

# Reply under an existing document comment
linear document comment create <document-id-or-slug> "Reply body" --parent <comment-id>

# Edit or delete a document comment
linear document comment update <comment-id> "Full new body"
linear document comment delete <comment-id>
```

Document comments are separate from issue comments (`linear comment ...`): they hang
off the document's DocumentContent, so `linear comment list <document-id>` will not
find them.

### Teams, Users, Labels, Cycles, Initiatives

```bash
# Teams
linear team list
linear team get ABC

# Users
linear user me
linear user list --team ABC

# Labels
linear label list --team ABC

# Cycles
linear cycle list --team ABC

# Initiatives / Roadmaps
linear initiative list
```

## Workflow

When the user asks to interact with Linear:

1. **Reading a ticket/issue**: Use `linear issue get ABC-XXX --full` to get complete details including comments. When the description or a comment has `uploads.linear.app` links (screenshots, videos, files), get them with `linear issue files ABC-XXX` (narrow with `--type`, `--from`, `--name`, `--pick`) and Read the paths it prints; never open the issue in a browser for them. To read many issues at once, use `linear issue batch-get ABC-1 ABC-2 …` rather than a series of `issue get` calls
2. **Reading a project**: Use `linear project from-url <url>` or `linear project get <id>`, then `linear issue list --project <id>` for its issues
3. **Finding issues**: Use appropriate filters — `--assignee me`, `--state`, `--team`, `--project`, `--cycle current`. Add `--sort manual` when the user wants the order they arranged issues in
4. **Creating issues**: Always require `--title` and `--team`. Ask the user for missing details before creating
5. **Updating issues**: Use `linear issue update ABC-XXX` with the fields to change. For a description that holds markdown with backticks, write it to a file and pass `--description-file`: backticks in an inline `--description` make the command miss the sandbox exclusion and fail with `listen EPERM`. When several issues get the same `--cycle`, `--state`, `--assignee` or `--priority`, use one `linear issue bulk-update ABC-1 ABC-2 …` instead of a loop of `update` calls: run it with `--dry-run` first, at most 50 issues per call, one team per call for `--cycle`/`--state`
6. **Cycles and ordering**: `--cycle` on `issue create`/`update` moves an issue into a cycle. To move several issues to the same cycle, always use one `bulk-update` (rule 5), even when their order matters. Wanting a particular order is not a reason to loop `update --cycle`.
   - `bulk-update` sends no manual order. The moved issues keep their old `sortOrder` values, so they can end up mixed in with the issues already in the target cycle.
   - When placement matters, set it afterwards with per-issue `update`: `--position first|last` (relative to the issues in its cycle, else project, else team), `--after ABC-Y` or `--before ABC-Y`. For example, `ABC-A --position first`, then `ABC-B --after ABC-A`, then `ABC-C --after ABC-B`.
   - If the user hasn't said where the moved issues go (top, bottom, or after a given ticket), ask before placing them. Don't guess.
7. **Linking issues**: Use `linear issue relate ABC-A ABC-B --type related|blocks|blocked-by|duplicate`, or `--related` on `issue create`, rather than only mentioning the other ticket in the description
8. **Editing projects**: Use `linear project edit <id>` with `--description` (summary) or `--content` (full description). For markdown with quotes or backticks pass `--content-file` / `--description-file` (see rule 5)
9. **Commenting**: Use `linear comment create ABC-XXX "body"` — supports markdown. To change a comment already posted, `linear comment update <comment-id> "full body"` rather than posting a correction or a duplicate
10. **Managing documents**: Create with `linear document create`, update with `linear document update`, delete with `linear document delete`. A document belongs to a project (`--project <id>`) or to an issue (`--issue ABC-XXX`), never both: `document update --issue` takes it off its project. For a ticket's own doc use `--issue` rather than parking it in the project and linking it. Pass markdown with backticks through `--content-file`, for the same `listen EPERM` reason as `--description-file`
11. **Attachments**: Use `linear attachment create ABC-XXX --title "..." --url "..."` to link resources to issues. Use `--attachments` on `linear project update` to embed links in project status updates

## Notes

- An issue identifier is its team key and a number, such as `ABC-123`
- Project IDs are UUIDs — get them from `project from-url` or `project list`
- Use `--assignee me` to filter to the current user's issues
- Use `--json` when you need to parse output programmatically or extract IDs
- Priority values: 1 = Urgent, 2 = High, 3 = Medium, 4 = Low
- All project commands accept ID, slug, or full Linear URL
