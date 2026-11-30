#!/bin/bash
set -e

# KarmaSuite's release, step 2 (the /ks-karmasuite:deploy command): pull main
# into live in the main checkout and push live, which deploys. Run from anywhere
# inside the checkout or one of its worktrees. It acts on the repository the
# session is in: this plugin is meant to be switched on in KarmaSuite only, and
# it does not check where it is.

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

cd "$PROJECT_ROOT"

# Ensure we're on the live branch
CURRENT_BRANCH=$(git branch --show-current)
if [ "$CURRENT_BRANCH" != "$LIVE_BRANCH" ]; then
  echo "Switching to $LIVE_BRANCH branch..."
  git checkout "$LIVE_BRANCH"
fi

# Pull main into live
echo "Pulling $MAIN_BRANCH into $LIVE_BRANCH..."
git pull origin "$MAIN_BRANCH"

# Push live to remote
echo "Pushing $LIVE_BRANCH to remote..."
git push

# Switch back to main
git checkout "$MAIN_BRANCH" --quiet
