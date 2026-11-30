#!/bin/bash
# Deletes the git-tracked files under .claude in the current checkout, except
# agents/test-writer.md. Untracked files (settings.local.json, .cc-writes/,
# local additions) are never touched. Run by create-worktree for KarmaSuite: in
# the main checkout before a worktree is made (profile.json worktree.before),
# and in the new worktree (worktree.setup).
set -euo pipefail
[ -d .claude ] || exit 0
while IFS= read -r -d '' f; do
  [ "$f" = ".claude/agents/test-writer.md" ] && continue
  rm -f "$f"
done < <(git ls-files -z -- .claude)
git checkout -- .claude/agents/test-writer.md 2>/dev/null || true
echo "Removed tracked .claude files in $PWD (kept agents/test-writer.md and untracked files)" >&2
