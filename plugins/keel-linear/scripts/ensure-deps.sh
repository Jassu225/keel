#!/bin/bash
# ensure-deps.sh — this plugin's SessionStart hook: its CLI's dependencies.
# An installed plugin's folder ships without node_modules. A clone read in place
# (directory marketplace) runs npm ci in its own scripts/; an installed copy
# installs into ${CLAUDE_PLUGIN_DATA}/deps (kept across updates, reinstalled only
# when package-lock.json changes) and links scripts/node_modules to it. The same
# steps as the keel plugin's ensure-setup.sh. Keel's own copy (~/.keel/plugins/<p>/code/<v>)
# is never changed here: keel-copies.mjs gives it its dependencies. Prints nothing; never fails the session.
SCRIPTS="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$SCRIPTS/.." && pwd)"
[ -d "$SCRIPTS/node_modules/tsx" ] && exit 0
command -v npm >/dev/null 2>&1 || exit 0
case "$ROOT" in
  "$HOME/.keel/plugins/"*/code/*) exit 0 ;;
  "$HOME/.claude/plugins/cache/"*)
    [ -n "${CLAUDE_PLUGIN_DATA:-}" ] || exit 0
    DEPS="$CLAUDE_PLUGIN_DATA/deps"
    mkdir -p "$DEPS"
    if ! cmp -s "$SCRIPTS/package-lock.json" "$DEPS/package-lock.json" || [ ! -d "$DEPS/node_modules/tsx" ]; then
      cp "$SCRIPTS/package.json" "$SCRIPTS/package-lock.json" "$DEPS/" \
        && ( cd "$DEPS" && npm ci --no-audit --no-fund >"$DEPS/install.log" 2>&1 ) \
        || rm -f "$DEPS/package-lock.json" # retry next session
    fi
    if [ -d "$DEPS/node_modules/tsx" ] && [ ! -e "$SCRIPTS/node_modules" ]; then
      ln -s "$DEPS/node_modules" "$SCRIPTS/node_modules" 2>/dev/null
    fi ;;
  *) ( cd "$SCRIPTS" && npm ci --no-audit --no-fund >/dev/null 2>&1 ) ;;
esac
exit 0
