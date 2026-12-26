#!/bin/bash
# newer-build.sh — the newest copy wins the one daemon and the one board per Mac.
#
# Every keel-board copy on this Mac (one per install record: the checkout's, each
# worktree's) can build the daemon (bootstrap.sh) and the board (keel board open).
# Without this, the last copy to run won, so a session still on an older copy put
# the daemon back on its version until the next self-update raised it again.
#
# kb_newer_root <build.json> <this copy's version>: when the build was made from a
# NEWER version whose folder still holds that version, prints that folder (exit 0),
# and the caller hands the command to it. Otherwise exit 1: same or older build, no
# or unreadable build.json, its folder gone or changed, or KEEL_BOARD_ALLOW_OLDER set
# (keel-board-dev off, going back from a newer clone to the installed copy, sets it).
#
# kb_keel_copy_root <this copy's version> [<this plugin folder> <data folder>]: Keel's own copy
# (board/ in ~/.keel/plugins/keel/code/current, else ~/.keel/plugins/keel-board/code/current:
# keel-home.sh kh_copy_root; docs/app-neutral-setup-plan.md "Step 3") and a Claude
# Code cache copy are two folders of one release, and each session start used to flip the daemon
# and the board between them. When THIS folder is a Claude Code cache copy (under
# ${CLAUDE_CONFIG_DIR:-~/.claude}/plugins/cache/), neither dev marker is set (Keel's:
# <config>/dev.json; keel-board's: <data>/dev-mode.json), KEEL_BOARD_ALLOW_OLDER is unset and
# Keel's copy is the same version or newer (sort -V), it prints that folder (exit 0) and the caller
# hands over to it. Otherwise exit 1. A Keel copy is never under the cache, so it never hands over:
# no loop. Defaults: $PLUGIN_ROOT and $DATA_DIR of the caller.
# Sourced by bootstrap.sh and bin/keel-board (both have sourced keel-home.sh first).
#
# A rollback (`keel setup copies use <plugin> <version>`, that copy's code/.meta/hold.json: keel's
# for its board/) turns both round
# until a release newer than the one left: a build of a version up to the one left never wins over
# Keel's copy, and every other copy up to it (Claude Code's cache, Keel's own of the version left)
# hands over to Keel's copy, though that one is older.
_kb_le() { [ "$(printf '%s\n%s\n' "$1" "$2" | sort -V | head -1)" = "$1" ]; } # version $1 <= $2
kb_held() { # → the version a person went back from, while Keel's copy is where they put it
  type kh_copy_root >/dev/null 2>&1 || return 1
  local c left
  c="$(kh_copy_root keel-board)" || return 1
  c="$(kh_copy_version_dir "$c")"
  left="$(jq -r --arg v "${c##*/}" 'select(.version == $v) | .left // empty' "${c%/*}/.meta/hold.json" 2>/dev/null)" || return 1
  [ -n "$left" ] && printf '%s' "$left"
}
kb_keel_copy_root() {
  [ -z "${KEEL_BOARD_ALLOW_OLDER:-}" ] || return 1
  type kh_copy_root >/dev/null 2>&1 || return 1
  local v="$1" root="${2:-${PLUGIN_ROOT:-}}" data="${3:-${DATA_DIR:-}}"
  local base b rc under=0 dr copy code cv left
  [ -n "$v" ] && [ -n "$root" ] || return 1
  for base in "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/cache" "$HOME/.claude/plugins/cache"; do
    rc="$(cd "$base" 2>/dev/null && pwd -P)" || rc=""
    for b in "$base" "$rc"; do
      [ -n "$b" ] || continue
      case "$root/" in "$b"/*) under=1 ;; esac
    done
  done
  copy="$(kh_copy_root keel-board)" || return 1
  left="$(kb_held)" || left=""
  code="$(kh_copy_version_dir "$copy")"; code="${code%/*}"
  if [ -n "$left" ] && [ "$root" != "$copy" ]; then case "$root/" in "$code"/*) under=1 ;; esac; fi
  [ "$under" = 1 ] || return 1
  # Keel's dev marker, then keel-board's own (a marker whose clone is gone doesn't count).
  if kh_dev_root >/dev/null 2>&1; then return 1; fi
  if [ -n "$data" ] && [ -f "$data/dev-mode.json" ]; then
    dr="$(jq -r '.root // empty' "$data/dev-mode.json" 2>/dev/null)" || dr=""
    if [ -n "$dr" ] && [ -x "$dr/bin/keel-board" ]; then return 1; fi
  fi
  [ -x "$copy/bin/keel-board" ] && [ -x "$copy/scripts/bootstrap.sh" ] || return 1
  cv="$(jq -r '.version // empty' "$copy/.claude-plugin/plugin.json" 2>/dev/null)" || cv=""
  [ -n "$cv" ] || return 1
  _kb_le "$v" "$cv" || { [ -n "$left" ] && _kb_le "$v" "$left"; } || return 1
  printf '%s' "$copy"
}
kb_newer_root() {
  [ -z "${KEEL_BOARD_ALLOW_OLDER:-}" ] || return 1
  local bv br rv left
  bv="$(jq -r '.version // empty' "$1" 2>/dev/null)"
  br="$(jq -r '.pluginRoot // empty' "$1" 2>/dev/null)"
  [ -n "$bv" ] && [ -n "$2" ] && [ "$bv" != "$2" ] || return 1
  [ -n "$br" ] && [ -d "$br" ] || return 1
  # The folder must still be that version (a clone may have moved on or back).
  rv="$(jq -r '.version // empty' "$br/.claude-plugin/plugin.json" 2>/dev/null)"
  [ "$rv" = "$bv" ] || return 1
  _kb_le "$2" "$bv" || return 1
  if left="$(kb_held)" && _kb_le "$bv" "$left" && [ "$br" != "$(kh_copy_root keel-board)" ]; then return 1; fi
  printf '%s' "$br"
}
