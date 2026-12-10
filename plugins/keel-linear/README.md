# keel-linear

Linear for Keel: the `linear` command and `/keel-linear:linear`. Install it in
a project whose profile names `linear` as a source (KarmaSuite's `ks-suite`
bundle brings it); keel's `keel-start-ticket` and `keel-start-project` read
Linear through it, and the keel status line's Linear pill and keel-board's
Linear ribbon run `linear issue get` / `linear issue batch-get`. Without it,
everything in keel that is not a Linear ticket works as before.

- **Needs keel.** Its config loader (the `linear.LINEAR_API_KEY` token from the
  Keychain, `keel-config`) and the source guard (refuses in a listed project
  whose profile does not name `linear`; `--outside-profile` for a one-off) are
  loaded from the keel plugin's folder when the command runs (`scripts/lib/keel.ts`,
  found with `keel-root keel`), never copied.
- **On PATH** as `linear` (`bin/linear` for Claude's Bash tool; `keel-setup apply`
  writes the `~/.local/bin` shim). It must be sandbox-excluded and the first word
  of its own Bash call (`keel-setup claude-settings`).
- **Dependencies:** `scripts/ensure-deps.sh` (SessionStart) installs them: a clone
  in place, an installed copy into the plugin's data folder; `keel-setup deps`
  does the same.

## The `linear` command

Comprehensive CLI for all Linear operations.

```bash
# Show help
linear --help

# List projects
linear project list
linear project list --json

# Get project details
linear project get <project-id>
linear project from-url "https://linear.app/team/project/my-project-abc123"

# List project updates
linear project updates <project-id-or-url>
linear project updates <project-id> --json

# Create a project update
linear project update <project-id> --body "Completed sprint goals. All tests passing."
linear project update <project-id> --body "On track for delivery" --health onTrack
linear project update "https://linear.app/team/project/my-project" -b "Update text" -h atRisk

# List/get issues
linear issue list --project <project-id>
linear issue get KAR-123 --json
linear issue get KAR-123 --full  # includes comments and attachments (relations always shown)
linear issue list --assignee me --cycle current --sort manual  # cycle in drag-and-drop order

# Link issues (related | blocks | blocked-by | duplicate) and unlink them
linear issue relate KAR-123 KAR-124 --type blocks
linear issue unrelate KAR-123 KAR-124

# Move into a cycle and set manual (drag-and-drop) order
linear issue update KAR-123 --cycle next --position last
linear issue update KAR-123 --after KAR-124
linear issue batch-get KAR-1 KAR-2 KAR-3 --json    # read many issues in one query per team (state name/type/color, priority, estimate, url)
linear issue bulk-update KAR-1 KAR-2 KAR-3 --cycle next  # one issueBatchUpdate request, ≤50 issues, no sortOrder sent
linear issue create --title "Follow-up" --team KAR --related KAR-123 \
  --description-file desc.md   # file form keeps backticks off the command line ("-" = stdin)

# List attachments/resources for an issue
linear issue attachments KAR-123
linear issue attachments KAR-123 --json

# Teams, users, documents, etc.
linear team list
linear user me
linear document list --project <id>       # or --issue KAR-123
linear document create --title "TAD" --content-file tad.md --issue KAR-123   # or --project <id>
linear document update <id> --content-file tad.md
linear project edit <id> --content-file prd.md   # or --description-file

# Document comments (separate from issue comments — see note below)
linear document comment list <document-id-or-slug>
linear document comment create <document-id-or-slug> "Body"
linear document comment create <document-id-or-slug> "Reply" --parent <comment-id>

# Edit / delete a comment (issue or document — comment ids are global)
linear comment update <comment-id> "Full new body"
linear comment delete <comment-id>
```

**Document comments vs issue comments.** `comment list|create` take an *issue*; a
document id there fails with `Issue not found`. Document comments live under
`document comment ...` because the API hangs them off the document's
`DocumentContent` (`CommentCreateInput.documentContentId`), not the document row.
Replies nest under `replies[]` in `--json`, and inline comments carry the
`quotedText` they are anchored to. `update|delete` are the exception: they take
a comment id, which Linear keeps global, so `comment update` and
`document comment update` hit the same `commentUpdate` mutation and either works
on any comment.

**A document has one parent.** It belongs to a project *or* an issue: passing
both `--project` and `--issue` is refused, and `document update --issue` takes
the document off its project (the CLI says so). `--issue` goes through the live
API's `issueId` / `issue` filter, which the pinned `@linear/sdk` 29 types don't
list. Use `--content-file` for markdown with backticks, as with
`--description-file`.

