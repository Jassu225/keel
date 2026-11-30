#!/bin/bash
set -e

# KarmaSuite's release, step 1 (the /ks-karmasuite:deploy command): bring main
# and live up to date in the main checkout and list the commits that are in
# main and not yet in live. Run from anywhere inside the checkout or one of its
# worktrees. It acts on the repository the session is in: this plugin is meant
# to be switched on in KarmaSuite only, and it does not check where it is.

# The main checkout of the repository this folder is in: itself, or for a
# worktree the checkout it was made from.
COMMON="$(git rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
PROJECT_ROOT="${COMMON%/.git}"
if [ -z "$COMMON" ] || [ "$PROJECT_ROOT" = "$COMMON" ]; then
  echo "Error: this folder is not in a git checkout."
  exit 1
fi
MAIN_BRANCH=main
LIVE_BRANCH=live
COMMIT_URL="https://github.com/karmasuite/karmasuite/commit"

cd "$PROJECT_ROOT"

# Ensure we're on the main branch
CURRENT_BRANCH=$(git branch --show-current)
if [ "$CURRENT_BRANCH" != "$MAIN_BRANCH" ]; then
  echo "Switching to $MAIN_BRANCH branch..."
  git checkout "$MAIN_BRANCH"
fi

# Pull latest main
echo "Pulling latest $MAIN_BRANCH..."
git pull

# Check that local main is up to date with remote
LOCAL_MAIN=$(git rev-parse "$MAIN_BRANCH")
REMOTE_MAIN=$(git rev-parse "origin/$MAIN_BRANCH")
if [ "$LOCAL_MAIN" != "$REMOTE_MAIN" ]; then
  echo "Error: Local $MAIN_BRANCH is not up to date with origin/$MAIN_BRANCH."
  echo "  Local:  $LOCAL_MAIN"
  echo "  Remote: $REMOTE_MAIN"
  exit 1
fi

# Switch to live and pull
echo "Switching to $LIVE_BRANCH branch..."
git checkout "$LIVE_BRANCH"

echo "Pulling latest $LIVE_BRANCH..."
git pull

# Generate commit diff (commits in main but not in live)
echo ""
echo "Commits in $MAIN_BRANCH but not yet in $LIVE_BRANCH:"
echo "======================================"
git log --pretty=format:"[%s]($COMMIT_URL/%H) (%cr)" "origin/$LIVE_BRANCH..origin/$MAIN_BRANCH" | nl -v1 -w1 -s" - "
echo ""
echo "======================================"
