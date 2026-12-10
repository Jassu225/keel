# lib/project.sh — "is this folder in a project on this Mac's list, and what did
# that project say about itself", for hooks and shell scripts. Source it after
# lib/keel-config.sh:
#   . "<scripts>/lib/keel-config.sh"
#   . "<scripts>/lib/project.sh"
#   root="$(ksp_project_root "$cwd")" || exit 0     # not a project: do nothing
#   dir="$(ksp_profile_get '.worktree.dir' "$cwd")" || exit 0   # the profile has none
#
# The list is ${KEEL_CONFIG_DIR:-~/.config/keel}/projects.json, written by
# `keel-project` (lib/project.ts, the one place that changes it). This file only
# reads it, with jq and one git call, because `keel-project is` costs a node start
# (about 0.1 s) and hooks run on every prompt and at the end of every turn.
# lib/project-sh.spec.ts runs both over the same folders, so they cannot drift.
#
# A folder is a project only after `keel-project add` was run in it. The one
# exception is the checkout named by KEEL_PROJECT_ROOT_PATH, which is added once
# by itself (ksp_import_legacy): it was named by hand before the list existed.
#
# A project's PROFILE is one profile.json in a profile plugin (plugins/ks-<name>
# in this repo): what the keel plugin has to read of that project (its worktree
# folder, copies and setup; its rules; its sources; its knowledge base). A project on the list uses the profile
# folder a person gave it (`keel-project profile --set <folder>`), else the profile
# that names one of its remotes. A profile is NEVER read from the project's own
# repository: its commands are run by hooks, so a cloned repository could
# otherwise run anything at the end of a turn. With no profile the project still gets
# everything that needs none (the time log, the session title, the workflow);
# the scripts that run a project's own commands do nothing. Same lookup in
# lib/profile.ts.

_KSP_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

ksp_registry() { printf '%s/projects.json' "${KEEL_CONFIG_DIR:-$HOME/.config/keel}"; }

# The main checkout the folder $1 (default: the current one) belongs to: itself,
# or for a worktree the checkout it was made from. Exit 1 outside a repository
# and in a bare one. The same rule as mainRoot in lib/project.ts.
ksp_main_root() {
  local dir="${1:-$PWD}" common gitdir first
  common="$(git -C "$dir" rev-parse --path-format=absolute --git-common-dir 2>/dev/null)" || return 1
  common="$(cd "$common" 2>/dev/null && pwd -P)" || return 1
  if [ "${common##*/}" = .git ]; then printf '%s\n' "${common%/.git}"; return 0; fi
  # A git dir kept somewhere else (--separate-git-dir, a submodule) or a bare
  # repository. In its main worktree the git dir is the common dir, and git
  # names the folder itself; a bare repository has no such folder.
  gitdir="$(git -C "$dir" rev-parse --path-format=absolute --git-dir 2>/dev/null)" || return 1
  if [ "$(cd "$gitdir" 2>/dev/null && pwd -P)" = "$common" ]; then
    first="$(git -C "$dir" rev-parse --show-toplevel 2>/dev/null)" || return 1
    (cd "$first" 2>/dev/null && pwd -P)
    return
  fi
  # A linked worktree of such a repository: git lists the main worktree first.
  first="$(git -C "$dir" worktree list --porcelain 2>/dev/null | awk 'BEGIN { RS = "" } NR == 1')"
  case $'\n'"$first"$'\n' in *$'\nbare\n'*) return 1 ;; esac
  first="$(printf '%s\n' "$first" | sed -n 's/^worktree //p' | head -1)"
  [ -n "$first" ] || return 1
  (cd "$first" 2>/dev/null && pwd -P)
}

# Every root on the list $1, one line each: <root, ~ expanded> TAB <project id>
# TAB <the project's remotes as a JSON array> TAB <its profile folder, ~
# expanded, or nothing>.
_ksp_entries() {
  jq -r --arg home "$HOME" '
    def home: if . == "~" then $home elif startswith("~/") then $home + .[1:] else . end;
    select(.v == 1) | .projects | objects | to_entries[] | .value as $p
    | ($p.roots // [])[] | strings
    | [home, ($p.id // ""), (($p.remotes // []) | tojson), (($p.profile // "") | strings | home)] | @tsv
  ' "$1" 2>/dev/null
}

# The list's line (_ksp_entries) for the main checkout $1; exit 1 when it is not on the list $2.
_ksp_entry() {
  local root="$1" entries r rest
  entries="$(_ksp_entries "$2")"
  [ -n "$entries" ] || return 1
  while IFS=$'\t' read -r r rest; do
    [ "$r" = "$root" ] && { printf '%s\t%s\n' "$r" "$rest"; return 0; }
  done <<<"$entries"
  # A root stored through a symlink: compare physical paths.
  while IFS=$'\t' read -r r rest; do
    [ "$(cd "$r" 2>/dev/null && pwd -P)" = "$root" ] && { printf '%s\t%s\n' "$r" "$rest"; return 0; }
  done <<<"$entries"
  return 1
}

# Whether the main checkout $1 is on the list $2.
_ksp_listed() { _ksp_entry "$1" "$2" >/dev/null; }

# The checkout named by KEEL_PROJECT_ROOT_PATH becomes the first project, once per
# Mac. "Once" is the legacyImported mark in the list, not whether the file is
# there, so a project added by hand first does not keep it out, and removing it
# later (`keel-project remove`) is not undone. Quiet; exit 0 when there is nothing
# to do or it was done, 1 when it could not be done.
#
# The import starts node, and this runs from hooks. So an attempt that cannot
# succeed is not repeated by every hook: an unreadable list is left alone, and a
# failed attempt leaves <config dir>/projects.import-failed (why it failed; the
# doctor shows it), after which only `ksp_import_legacy force` tries again
# (session start and keel-setup).
ksp_import_legacy() {
  local file legacy dir stamp err
  # Try mode (KEEL_TRY=1, plugins/keel-board/stash/bin/keel-board-try): a project comes onto the
  # list only by `keel-project add`; the legacy checkout is never imported.
  [ "${KEEL_TRY:-}" = 1 ] && return 0
  file="$(ksp_registry)"
  if [ -s "$file" ]; then
    jq -e '.legacyImported // empty' "$file" >/dev/null 2>&1 && return 0
    jq -e '.v == 1 and (.projects | type == "object")' "$file" >/dev/null 2>&1 || return 1
  fi
  legacy="$(ksc_project_root 2>/dev/null)" || return 0
  [ -d "$legacy" ] || return 0
  dir="${file%/*}"
  stamp="$dir/projects.import-failed"
  if [ -e "$stamp" ] && [ "${1:-}" != force ]; then return 1; fi
  # A config folder that cannot be written (a sandboxed shell): no node start.
  if [ -d "$dir" ] && [ ! -w "$dir" ]; then return 1; fi
  if err="$("$_KSP_LIB/../keel-project" import-legacy "$legacy" 2>&1 >/dev/null)"; then
    rm -f "$stamp" 2>/dev/null
    return 0
  fi
  # Quietly: where the folder cannot be written, the shell's own complaint about
  # the redirect would land in the output of whatever script called this.
  { mkdir -p "$dir" && printf '%s\n' "${err:-keel-project import-legacy failed}" >"$stamp"; } 2>/dev/null
  return 1
}

# The main checkout of the project the folder $1 (default: the current one) is
# in, when that project is on the list; exit 1 otherwise, printing nothing.
ksp_project_root() {
  local file root
  file="$(ksp_registry)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  _ksp_listed "$root" "$file" || return 1
  printf '%s\n' "$root"
}

# Whether the list holds any project.
ksp_any_project() {
  ksp_import_legacy || true
  [ -n "$(_ksp_entries "$(ksp_registry)")" ]
}

# ── profiles ────────────────────────────────────────────────────────────────

# Every profile.json this copy of the plugin can see, one per line, first match
# wins: the folders in KEEL_PROFILE_PATH (colon-separated; a profile kept outside
# this repo, and tests), then the plugins beside this one (a clone, a worktree,
# the marketplace's own copy), then every known marketplace's copy of its
# repo (for an installed copy, whose neighbours in the plugin cache are other
# versions of itself, not other plugins; a project's profile plugin may come
# from a marketplace of its own).
_ksp_profile_files() {
  local d market old_ifs="$IFS"
  IFS=:
  for d in ${KEEL_PROFILE_PATH:-}; do [ -f "$d/profile.json" ] && printf '%s\n' "$d/profile.json"; done
  IFS="$old_ifs"
  for d in "$_KSP_LIB"/../../../*/; do [ -f "${d}profile.json" ] && printf '%s\n' "$(cd "$d" && pwd)/profile.json"; done
  while IFS= read -r market; do
    [ -n "$market" ] || continue
    for d in "${market%/}"/plugins/*/; do [ -f "${d}profile.json" ] && printf '%s\n' "${d}profile.json"; done
  done < <(jq -r '.[]? | objects | (.installLocation // .source.path) // empty' \
    "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/known_marketplaces.json" 2>/dev/null)
  return 0
}

# The profile.json of the project the folder $1 (default: the current one) is
# in: the one in the folder a person gave the project, else the first one that
# names one of the project's remotes. Exit 1 when the folder is not in a project
# on the list, or the project has no profile.
ksp_profile_file() {
  local file root entry remotes own files f
  file="$(ksp_registry)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  own="$(printf '%s' "$entry" | cut -f4)"
  if [ -n "$own" ]; then
    # Given by hand: that one or none. Never a folder inside the project itself.
    own="$(cd "$own" 2>/dev/null && pwd -P)" || return 1
    case "$own/" in "$root"/*) return 1 ;; esac
    jq -e 'type == "object"' "$own/profile.json" >/dev/null 2>&1 || return 1
    printf '%s\n' "$own/profile.json"; return 0
  fi
  remotes="$(printf '%s' "$entry" | cut -f3)"
  [ -n "$remotes" ] && [ "$remotes" != "[]" ] || return 1
  files="$(_ksp_profile_files)"
  [ -n "$files" ] || return 1
  while IFS= read -r f; do
    # Never one that sits inside the project itself.
    f="$(cd "${f%/profile.json}" 2>/dev/null && pwd -P)/profile.json"
    case "$f" in "$root"/*) continue ;; esac
    if jq -e --argjson have "$remotes" \
      '[(.project.remotes // [])[] | strings | ascii_downcase] | any(. as $r | $have | index($r))' \
      "$f" >/dev/null 2>&1; then
      printf '%s\n' "$f"; return 0
    fi
  done <<<"$files"
  return 1
}

# One value from the profile of the folder $2's project: ksp_profile_get <jq
# filter> [dir]. Prints it (a string as it is, anything else as JSON); exit 1
# when there is no profile or the profile does not say (null, false, "", []).
ksp_profile_get() {
  local f v
  f="$(ksp_profile_file "${2:-$PWD}")" || return 1
  v="$(jq -r "($1) // empty | if type == \"string\" then . else tojson end" "$f" 2>/dev/null)" || return 1
  [ -n "$v" ] && [ "$v" != "[]" ] && [ "$v" != "{}" ] || return 1
  printf '%s\n' "$v"
}

# The folder of the profile plugin of the folder $1's project (profile.json's
# own folder): where a profile's rules files and scripts are found.
ksp_profile_dir() {
  local f
  f="$(ksp_profile_file "${1:-$PWD}")" || return 1
  printf '%s\n' "${f%/profile.json}"
}

# Whether the project the folder $1 is in has a profile at all.
ksp_has_profile() { ksp_profile_file "${1:-$PWD}" >/dev/null; }

# ── keel-board ─────────────────────────────────────────────────────────────────

# The id of the project the folder $1 (default: the current one) is in, when
# that project is on the list; exit 1 otherwise, printing nothing. Same lookup as
# ksp_project_root (jq and one git call, no node), and the same registry id
# `keel-project id` prints.
ksp_project_id() {
  local file root entry
  file="$(ksp_registry)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  printf '%s\n' "$entry" | cut -f2
}

# Where keel-board keeps its data on this Mac: one folder per Mac (KEEL_BOARD_DATA
# overrides it). The same answer as keel-board's src/lib/datadir.mjs, without
# starting node.
ksp_flow_data_dir() {
  # KEEL_TRY=1 (try mode): keel-board's own try folder, never the normal one.
  if [ "${KEEL_TRY:-}" = 1 ]; then printf '%s\n' "${KEEL_BOARD_DATA:-$HOME/.claude/plugins/data/keel-board/try}"
  else printf '%s\n' "${KEEL_BOARD_DATA:-$HOME/.claude/plugins/data/keel-board/mac}"; fi
}

# Whether keel-board follows the project the folder $1 (default: the current one)
# is in: the folder is in a listed project and keel-board's daemon lists that
# project's id in <data dir>/tracked.json (it writes one entry for every project
# whose board switch is on and whose root is on disk). Ask this before handing
# keel-board a folder (a backup, a restore, a card). The project's backup switch is
# a separate question: ksp_switch backup. Same rule as flowServes in
# lib/worktree.ts. jq and one git call; no node, no keel-project.
ksp_flow_follows() {
  local id tracked
  id="$(ksp_project_id "${1:-$PWD}")" || return 1
  tracked="$(ksp_flow_data_dir)/tracked.json"
  [ -s "$tracked" ] || return 1
  jq -e --arg id "$id" '[.[]? | objects | select(.id == $id)] | length > 0' "$tracked" >/dev/null 2>&1 || return 1
}

# A switch of the project the folder $2 is in, as `keel-project add` recorded it:
# ksp_switch board|backup [dir]. Exit 0 when on, 1 when off or not a project.
ksp_switch() {
  local file root entry id
  file="$(ksp_registry)"
  root="$(ksp_project_root "${2:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  jq -e --arg id "$id" --arg k "$1" '.projects[$id][$k] != false' "$file" >/dev/null 2>&1
}
