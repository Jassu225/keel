#!/bin/bash
# newer-build.sh — the newest copy wins the one daemon and the one board per Mac.
#
# Every keel-board copy on this Mac (one per install record: the checkout's, each
# worktree's) can build the daemon (bootstrap.sh) and the board (keel-board open).
# Without this, the last copy to run won, so a session still on an older copy put
# the daemon back on its version until the next self-update raised it again.
#
# kb_newer_root <build.json> <this copy's version>: when the build was made from a
# NEWER version whose folder still holds that version, prints that folder (exit 0),
# and the caller hands the command to it. Otherwise exit 1: same or older build, no
# or unreadable build.json, its folder gone or changed, or KEEL_BOARD_ALLOW_OLDER set
# (keel-board-dev off, going back from a newer clone to the installed copy, sets it).
# Sourced by bootstrap.sh and bin/keel-board.
kb_newer_root() {
  [ -z "${KEEL_BOARD_ALLOW_OLDER:-}" ] || return 1
  local bv br rv
  bv="$(jq -r '.version // empty' "$1" 2>/dev/null)"
  br="$(jq -r '.pluginRoot // empty' "$1" 2>/dev/null)"
  [ -n "$bv" ] && [ -n "$2" ] && [ "$bv" != "$2" ] || return 1
  [ -n "$br" ] && [ -d "$br" ] || return 1
  # The folder must still be that version (a clone may have moved on or back).
  rv="$(jq -r '.version // empty' "$br/.claude-plugin/plugin.json" 2>/dev/null)"
  [ "$rv" = "$bv" ] || return 1
  [ "$(printf '%s\n%s\n' "$2" "$bv" | sort -V | head -1)" = "$2" ] || return 1
  printf '%s' "$br"
}
