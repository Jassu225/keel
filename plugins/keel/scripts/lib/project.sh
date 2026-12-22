# lib/project.sh — "is this folder in a project on this Mac's list, and what did
# that project say about itself", for hooks and shell scripts. Source it after
# lib/keel-config.sh:
#   . "<scripts>/lib/keel-config.sh"
#   . "<scripts>/lib/project.sh"
#   root="$(ksp_project_root "$cwd")" || exit 0     # not a project: do nothing
#   dir="$(ksp_profile_get '.worktree.dir' "$cwd")" || exit 0   # the profile has none
#
# The list is ${KEEL_CONFIG_DIR:-~/.keel/config}/projects.json, written by
# `keel project` (lib/project.ts, the one place that changes it). This file only
# reads it, with jq and one git call, because `keel project is` costs a node start
# (about 0.1 s) and hooks run on every prompt and at the end of every turn.
# lib/project-sh.spec.ts runs both over the same folders, so they cannot drift.
#
# A folder is a project only after `keel project add` was run in it. The one
# exception is the checkout named by KEEL_PROJECT_ROOT_PATH, which is added once
# by itself (ksp_import_legacy): it was named by hand before the list existed.
#
# A project's PROFILE is one profile.json in a profile plugin (plugins/ks-<name>
# in this repo): what the keel plugin has to read of that project (its worktree
# folder, copies and setup; its rules; its sources; its knowledge base). A project on the list uses the profile
# folder a person gave it (`keel project profile --set <folder>`), else the profile
# that names one of its remotes. A profile is NEVER read from the project's own
# repository: its commands are run by hooks, so a cloned repository could
# otherwise run anything at the end of a turn. With no profile the project still gets
# everything that needs none (the time log, the session title, the workflow);
# the scripts that run a project's own commands do nothing. Same lookup in
# lib/profile.ts.
#
# That is the legacy shape. A project whose entry in the list has a `keelProfile`
# object uses that instead (the new shape, docs/project-layers-contract.md):
# ksp_profile_json / ksp_profile_kind answer for both, ksp_profile_get reads
# through ksp_profile_json, and its prompt files are references `<plugin>:<path>`
# resolved by ksp_ref_file. ksp_profile_file and ksp_profile_dir mean legacy only.

_KSP_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

. "$_KSP_LIB/keel-home.sh"

ksp_registry() { printf '%s/projects.json' "$(kh_config_dir)"; }

# The file the readers parse: the list itself, or, while it is there but does not
# parse, keel-board's last good copy of it (<data dir>/projects.last-good.json,
# which its daemon writes every time the file parses; docs/project-layers-contract.md,
# section 1), when there is one. Writers never use this: `keel project` refuses to
# write over a broken list (lib/project.ts). Same rule as readRegistryDetailed.
ksp_registry_read() {
  local file lg
  file="$(ksp_registry)"
  if [ ! -s "$file" ] || jq empty "$file" >/dev/null 2>&1; then printf '%s\n' "$file"; return 0; fi
  lg="$(ksp_flow_data_dir)/projects.last-good.json"
  if [ -s "$lg" ] && jq empty "$lg" >/dev/null 2>&1; then printf '%s\n' "$lg"; else printf '%s\n' "$file"; fi
}

# Whether the list is there but does not parse. Prints the line it stopped at when jq says (`jq empty`'s message).
ksp_registry_broken() {
  local file err
  file="$(ksp_registry)"
  [ -s "$file" ] || return 1
  err="$(jq empty "$file" 2>&1 >/dev/null)" && return 1
  printf '%s\n' "$(printf '%s' "$err" | head -1)"
  return 0
}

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
# later (`keel project remove`) is not undone. Quiet; exit 0 when there is nothing
# to do or it was done, 1 when it could not be done.
#
# The import starts node, and this runs from hooks. So an attempt that cannot
# succeed is not repeated by every hook: an unreadable list is left alone, and a
# failed attempt leaves <config dir>/projects.import-failed (why it failed; the
# doctor shows it), after which only `ksp_import_legacy force` tries again
# (session start and keel setup).
ksp_import_legacy() {
  local file legacy dir stamp err
  # Try mode (KEEL_TRY=1, plugins/keel-board/stash/bin/keel-board-try): a project comes onto the
  # list only by `keel project add`; the legacy checkout is never imported.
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
  file="$(ksp_registry_read)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  _ksp_listed "$root" "$file" || return 1
  printf '%s\n' "$root"
}

# Whether the list holds any project.
ksp_any_project() {
  ksp_import_legacy || true
  [ -n "$(_ksp_entries "$(ksp_registry_read)")" ]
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
# on the list, or the project has no profile. The legacy shape only: a project
# whose entry has a keelProfile is answered by ksp_profile_json / ksp_profile_kind,
# and this still looks for a profile.json as it always did.
ksp_profile_file() {
  local file root entry
  file="$(ksp_registry_read)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  _ksp_legacy_file "$root" "$entry"
}

# The legacy profile.json of the main checkout $1 whose list line (_ksp_entry) is $2.
_ksp_legacy_file() {
  local root="$1" entry="$2" remotes own files f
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
  local j v
  j="$(ksp_profile_json "${2:-$PWD}")" || return 1
  v="$(printf '%s' "$j" | jq -r "($1) // empty | if type == \"string\" then . else tojson end" 2>/dev/null)" || return 1
  [ -n "$v" ] && [ "$v" != "[]" ] && [ "$v" != "{}" ] || return 1
  printf '%s\n' "$v"
}

# The folder of the profile plugin of the folder $1's project (profile.json's
# own folder): where a legacy profile's rules files and scripts are found. A
# profile of the new shape (keelProfile in the list) has no folder: exit 1.
ksp_profile_dir() {
  local f
  f="$(ksp_profile_file "${1:-$PWD}")" || return 1
  printf '%s\n' "${f%/profile.json}"
}

# Whether the project the folder $1 is in has a profile at all, of either shape.
ksp_has_profile() { ksp_profile_kind "${1:-$PWD}" >/dev/null; }

# The effective profile of the project the folder $1 (default: the current one)
# is in, as one line of JSON; exit 1 when the folder is not in a project on the
# list or the project has none. Two shapes (docs/project-layers-contract.md):
#   new     the entry's keelProfile, when it is an object, with this Mac's
#           overrides worktree.dir and knowledge.path on top (plugins.* goes to the
#           settings, not the profile). It is the profile: nothing else is looked at.
#   legacy  no keelProfile: the profile.json of ksp_profile_file, as it is.
# Same answer as findProfile in lib/profile.ts.
ksp_profile_json() {
  local file root entry id out f
  file="$(ksp_registry_read)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  out="$(jq -c --arg id "$id" '
    .projects[$id] as $p
    | ((($p.overrides? // null) | objects) // {}) as $o
    | $p.keelProfile? | objects
    | if ($o["worktree.dir"] | type) == "string" and $o["worktree.dir"] != "" then .worktree = ((.worktree | objects) // {}) + {dir: $o["worktree.dir"]} else . end
    | if ($o["knowledge.path"] | type) == "string" and $o["knowledge.path"] != "" then .knowledge = ((.knowledge | objects) // {}) + {path: $o["knowledge.path"]} else . end
  ' "$file" 2>/dev/null)"
  if [ -n "$out" ]; then printf '%s\n' "$out"; return 0; fi
  f="$(_ksp_legacy_file "$root" "$entry")" || return 1
  jq -c . "$f" 2>/dev/null
}

# `new` or `legacy`: the shape of the profile of the folder $1's project; exit 1
# (printing nothing) when it has none.
ksp_profile_kind() {
  local file root entry id
  file="$(ksp_registry_read)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  if jq -e --arg id "$id" '.projects[$id].keelProfile | type == "object"' "$file" >/dev/null 2>&1; then
    echo new; return 0
  fi
  _ksp_legacy_file "$root" "$entry" >/dev/null || return 1
  echo legacy
}

# ── plugins and references ──────────────────────────────────────────────────
# A profile of the new shape names plugin files as `<plugin>:<path>` (lib/plugin-refs.ts
# is the TypeScript twin; project-sh.spec.ts keeps them equal).

# The plugins this Mac has brought in line with the project's shared list
# (docs/app-neutral-setup-plan.md, section 2): the entry's `keelPluginsApplied`, each
# `<plugin>@<marketplace>`, this Mac's own (never synced), written only once every
# app here matches the shared `settings.keelPlugins`. Prints the plugin names of the
# main checkout $1's project, one per line (none for an empty list); exit 1 when
# there is none yet, or the folder is in no listed project: then Claude Code's
# switches are read, as before. lib/plugin-refs.ts listedPlugins is the twin.
_ksp_listed_plugins() {
  local file entry id
  file="$(ksp_registry_read)"
  [ -s "$file" ] || return 1
  entry="$(_ksp_entry "$1" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  jq -e --arg id "$id" '.projects[$id].keelPluginsApplied | type == "array"' "$file" >/dev/null 2>&1 || return 1
  jq -r --arg id "$id" '.projects[$id].keelPluginsApplied[] | strings | select(test("^[A-Za-z0-9][A-Za-z0-9._-]*(@[A-Za-z0-9._-]+)?$")) | sub("@.*$"; "")' "$file" 2>/dev/null
  return 0
}

# Whether plugin $1 is switched on in the project the folder $2 (default: the
# current one) is in. Once this Mac applied the shared plugin list
# (_ksp_listed_plugins): whether it names it. Without one: any of <main checkout>/.claude/settings.local.json,
# <main checkout>/.claude/settings.json and ~/.claude/settings.json sets
# enabledPlugins["$1@<marketplace>"] to true. `keel` always is.
ksp_plugin_on() {
  local name="$1" root f listed
  [ -n "$name" ] || return 1
  [ "$name" = keel ] && return 0
  root="$(ksp_main_root "${2:-$PWD}")" || return 1
  if listed="$(_ksp_listed_plugins "$root")"; then
    printf '%s\n' "$listed" | grep -qxF -- "$name"
    return
  fi
  for f in "$root/.claude/settings.local.json" "$root/.claude/settings.json" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; do
    [ -r "$f" ] || continue
    if jq -e --arg n "$name" '[.enabledPlugins? | objects | to_entries[] | select((.key | sub("@.*$"; "")) == $n and .value == true)] | length > 0' "$f" >/dev/null 2>&1; then
      return 0
    fi
  done
  return 1
}

# The real path of a file, symlinks followed (macOS bash 3.2, no realpath needed).
# The folder part is entered with `cd -P`, so ".." after a symlinked folder is read
# the way the kernel reads it and the printed path is physical (a plain `cd` would
# resolve "link/.." back to the link's parent and make a file outside look inside).
_ksp_real_file() {
  local f="$1" t d n=0
  while [ -L "$f" ] && [ "$n" -lt 40 ]; do
    t="$(readlink "$f")"
    case "$t" in (/*) f="$t" ;; (*) f="${f%/*}/$t" ;; esac
    n=$((n + 1))
  done
  [ -f "$f" ] || return 1
  d="${f%/*}"; [ "$d" = "$f" ] && d=.
  d="$(cd -P "$d" 2>/dev/null && pwd -P)" || return 1
  printf '%s/%s\n' "$d" "${f##*/}"
}

# The folder of plugin $1 as `keel root` finds it, looked up from the folder $2
# (the project's checkout, which picks the install entry of that project). Never
# spawns `claude`. Exit 1 when it is not found.
_ksp_plugin_folder() {
  type ksr_live_root >/dev/null 2>&1 || . "$_KSP_LIB/keel-root.sh" || return 1
  ( cd "${2:-$PWD}" 2>/dev/null; ksr_live_root "$1" )
}

# The absolute path of the prompt file `<plugin>:<relative path>` $1 for the
# project the folder $2 is in; exit 1 (printing nothing) when it does not
# resolve: the plugin is switched on in the project and found, the path is
# relative, ends in .md and has no "..", the file exists, and its real path is
# inside the plugin's real folder.
ksp_ref_file() {
  local ref="$1" plugin rel root folder real_folder target
  case "$ref" in (*:*) ;; (*) return 1 ;; esac
  plugin="${ref%%:*}"; rel="${ref#*:}"
  case "$plugin" in (''|[!A-Za-z0-9]*|*[!A-Za-z0-9._-]*) return 1 ;; esac
  case "$rel" in (''|/*) return 1 ;; (*.md) ;; (*) return 1 ;; esac
  case "/$rel/" in (*/../*) return 1 ;; esac
  root="$(ksp_main_root "${2:-$PWD}")" || return 1
  ksp_plugin_on "$plugin" "$root" || return 1
  folder="$(_ksp_plugin_folder "$plugin" "$root")" || return 1
  real_folder="$(cd -P "$folder" 2>/dev/null && pwd -P)" || return 1
  target="$(_ksp_real_file "$real_folder/$rel")" || return 1
  case "$target" in ("$real_folder"/*) ;; (*) return 1 ;; esac
  printf '%s\n' "$target"
}

# ── events and the merged config ──────────────────────────────────────────────
# A plugin's keel-plugin.json `events` (docs/project-layers-contract.md, section 5):
# create-worktree runs worktree-setup.before / .after of every plugin switched on in
# a project whose profile has the new shape.

# The names of the plugins switched on in the project the folder $1 (default: the
# current one) is in (the shared list as this Mac applied it, else Claude Code's
# switches, as ksp_plugin_on), one per line, `keel` always, in code-unit order (the order
# events run in; pluginsOn in lib/plugin-refs.ts is the twin).
ksp_plugins_on() {
  local root f listed
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  if listed="$(_ksp_listed_plugins "$root")"; then
    { echo keel; [ -n "$listed" ] && printf '%s\n' "$listed"; } | LC_ALL=C sort -u
    return 0
  fi
  {
    echo keel
    for f in "$root/.claude/settings.local.json" "$root/.claude/settings.json" "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json"; do
      [ -r "$f" ] || continue
      jq -r '.enabledPlugins? | objects | to_entries[] | select(.value == true) | .key | sub("@.*$"; "")' "$f" 2>/dev/null
    done
  } | LC_ALL=C sort -u
}

# The script plugin $1 declares for `events.$2.$3` ($3: before or after), for the
# project the folder $4 is in, as `<the plugin's real folder> TAB <the script's real
# path>`. Exit 1, printing nothing: the plugin is not switched on or found, or
# declares nothing for that event (also: the plugin is not switched on, or it has no
# keel-plugin.json). Exit 2 with the reason on stderr: the plugin is switched on but
# its folder is not found or cannot be entered, its keel-plugin.json does not
# parse, or it declares a script that cannot be run (an absolute path or one with
# "..", a file that is not there or whose real path leaves the plugin's folder,
# not executable). Exit 1 means only "no such event declared".
ksp_event_script() {
  local plugin="$1" event="$2" phase="$3" root folder real_folder rel target
  root="$(ksp_main_root "${4:-$PWD}")" || return 1
  ksp_plugin_on "$plugin" "$root" || return 1
  # A plugin the project's shared list names (as applied here), or one switched on in
  # the project's own settings, must be found: stop (2).
  # One switched on only user-wide (often an inline or built-in one) with no
  # folder on this Mac declares nothing: warn and skip (1).
  if ! folder="$(_ksp_plugin_folder "$plugin" "$root" 2>/dev/null)"; then
    local sf
    if _ksp_listed_plugins "$root" >/dev/null; then
      echo "$plugin: is on this project's shared plugin list, but its folder was not found on this Mac (keel setup doctor says why)" >&2; return 2
    fi
    for sf in "$root/.claude/settings.local.json" "$root/.claude/settings.json"; do
      [ -f "$sf" ] || continue
      if jq -e --arg p "$plugin" \
        '[(.enabledPlugins? // {}) | objects | to_entries[] | select(.value == true and (.key | split("@")[0]) == $p)] | length > 0' \
        "$sf" >/dev/null 2>&1; then
        echo "$plugin: is switched on in this project, but its folder was not found on this Mac" >&2; return 2
      fi
    done
    echo "$plugin: is switched on user-wide, but its folder was not found on this Mac; its events are skipped" >&2; return 1
  fi
  real_folder="$(cd -P "$folder" 2>/dev/null && pwd -P)" || { echo "$plugin: its folder $folder cannot be entered" >&2; return 2; }
  [ -f "$real_folder/keel-plugin.json" ] || return 1
  jq -e 'type == "object"' "$real_folder/keel-plugin.json" >/dev/null 2>&1 || { echo "$plugin: keel-plugin.json is not one JSON object" >&2; return 2; }
  rel="$(jq -r --arg e "$event" --arg p "$phase" '.events? | objects | .[$e]? | objects | .[$p]? | strings' "$real_folder/keel-plugin.json" 2>/dev/null)" || { echo "$plugin: keel-plugin.json cannot be read" >&2; return 2; }
  [ -n "$rel" ] || return 1
  case "$rel" in (/*) echo "$plugin: events.$event.$phase must be a relative path, not $rel" >&2; return 2 ;; esac
  case "/$rel/" in (*/../*) echo "$plugin: events.$event.$phase ($rel) must not contain \"..\"" >&2; return 2 ;; esac
  target="$(_ksp_real_file "$real_folder/$rel")" || { echo "$plugin: events.$event.$phase ($rel) does not exist" >&2; return 2; }
  case "$target" in ("$real_folder"/*) ;; (*) echo "$plugin: events.$event.$phase ($rel) leads out of the plugin's folder" >&2; return 2 ;; esac
  [ -x "$target" ] || { echo "$plugin: events.$event.$phase ($rel) is not executable" >&2; return 2; }
  printf '%s\t%s\n' "$real_folder" "$target"
}

# Whether plugin $1 is a master-only plugin that a plugin switched on in the project
# the folder $2 (default: the current one) is in declares: the name is in the
# top-level "masterPlugins" list of that plugin's keel-plugin.json (docs/project-layers-contract.md,
# section 5). A profile of the new shape may come from the store, so its master.plugins
# loads a plugin only when this says yes (declaredMasterPlugins in lib/plugin-refs.ts
# is the twin). Exit 1 otherwise, also for a plugin that is not found or whose
# keel-plugin.json does not parse (it declares nothing).
ksp_master_plugin_declared() {
  local name="$1" root p folder real_folder
  [ -n "$name" ] || return 1
  root="$(ksp_main_root "${2:-$PWD}")" || return 1
  while IFS= read -r p; do
    [ -n "$p" ] || continue
    folder="$(_ksp_plugin_folder "$p" "$root" 2>/dev/null)" || continue
    real_folder="$(cd -P "$folder" 2>/dev/null && pwd -P)" || continue
    [ -f "$real_folder/keel-plugin.json" ] || continue
    if jq -e --arg n "$name" '.masterPlugins? | arrays | any(.[]?; . == $n)' "$real_folder/keel-plugin.json" >/dev/null 2>&1; then
      return 0
    fi
  done < <(ksp_plugins_on "$root")
  return 1
}

# The merged project config the events (and the daemon's jobs) get, as one line of
# JSON, for the project the folder $1 is in: the effective profile, deep-merged
# with the entry's `settings`, then this Mac's `plugins.<plugin>.<key…>` overrides,
# and the project's `id`, `name` and `root` beside them. The same as the daemon's
# `project.config` (keel-board mergedConfig), with those three added. Exit 1 when
# the folder is not in a project on the list.
ksp_project_config_json() {
  local file root entry id prof
  file="$(ksp_registry_read)"
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  prof="$(ksp_profile_json "$root" 2>/dev/null)" || prof='{}'
  jq -c --arg id "$id" --arg root "$root" --argjson prof "$prof" '
    .projects[$id] as $p
    | ((($p.settings? // null) | objects) // {}) as $s
    | ((($p.overrides? // null) | objects) // {}) as $o
    | ($prof * $s)
    | reduce ($o | to_entries[] | select((.key | startswith("plugins.")) and (.value | type) == "string")
        | select((.key | split(".")) as $k | ($k | length) >= 3 and all($k[]; . != ""))) as $e
        (.; setpath(($e.key | split(".")); $e.value))
    | . + {id: $id, name: ($p.name // $id), root: $root}
  ' "$file" 2>/dev/null
}

# ── keel-board ─────────────────────────────────────────────────────────────────

# The id of the project the folder $1 (default: the current one) is in, when
# that project is on the list; exit 1 otherwise, printing nothing. Same lookup as
# ksp_project_root (jq and one git call, no node), and the same registry id
# `keel project id` prints.
ksp_project_id() {
  local file root entry
  file="$(ksp_registry_read)"
  ksp_import_legacy || true
  [ -s "$file" ] || return 1
  root="$(ksp_main_root "${1:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  printf '%s\n' "$entry" | cut -f2
}

# Where keel-board keeps its data on this Mac: one folder per Mac (KEEL_BOARD_DATA
# overrides it; KEEL_TRY=1, try mode: its own try folder). lib/keel-home.sh, no node.
ksp_flow_data_dir() {
  printf '%s\n' "$(kh_board_data)"
}

# Whether keel-board follows the project the folder $1 (default: the current one)
# is in: the folder is in a listed project and keel-board's daemon lists that
# project's id in <data dir>/tracked.json (it writes one entry for every project
# whose board switch is on and whose root is on disk). Ask this before handing
# keel-board a folder (a backup, a restore, a card). The project's backup switch is
# a separate question: ksp_switch backup. Same rule as flowServes in
# lib/worktree.ts. jq and one git call; no node, no keel project.
ksp_flow_follows() {
  local id tracked
  id="$(ksp_project_id "${1:-$PWD}")" || return 1
  tracked="$(ksp_flow_data_dir)/tracked.json"
  [ -s "$tracked" ] || return 1
  jq -e --arg id "$id" '[.[]? | objects | select(.id == $id)] | length > 0' "$tracked" >/dev/null 2>&1 || return 1
}

# A switch of the project the folder $2 is in, as `keel project add` recorded it:
# ksp_switch board|backup [dir]. Exit 0 when on, 1 when off or not a project.
ksp_switch() {
  local file root entry id
  file="$(ksp_registry_read)"
  root="$(ksp_project_root "${2:-$PWD}")" || return 1
  entry="$(_ksp_entry "$root" "$file")" || return 1
  id="$(printf '%s' "$entry" | cut -f2)"
  jq -e --arg id "$id" --arg k "$1" '.projects[$id][$k] != false' "$file" >/dev/null 2>&1
}

# ── never silent (docs/project-layers-contract.md, section 8) ───────────────────

KSP_SYNC_MESSAGE="Keel: this Mac hasn't synced project settings yet; run \`keel-board start\`."

# keel-board's daemon writes <data dir>/projects-sync.json after every sync
# (`{lastSyncAt, projects: {<id>: {hasProfile, problems}}}`).
ksp_sync_file() { printf '%s/projects-sync.json\n' "$(ksp_flow_data_dir)"; }

# Exit 0, printing KSP_SYNC_MESSAGE, when the project the folder $1 (default: the
# current one) is in has keel-board switched on, has no effective profile (of either
# shape), and keel-board's daemon has not yet synced this Mac's project list
# (projects-sync.json is missing, unreadable, or does not list the project's id).
# Exit 1, saying nothing, in every other case: a project that was synced and has
# no profile may have none.
ksp_sync_missing() {
  local dir="${1:-$PWD}" root id f
  root="$(ksp_project_root "$dir")" || return 1
  ksp_plugin_on keel-board "$root" || return 1
  ksp_profile_kind "$dir" >/dev/null 2>&1 && return 1
  id="$(ksp_project_id "$dir")" || return 1
  f="$(ksp_sync_file)"
  if [ -s "$f" ] && jq -e --arg id "$id" '.projects? | objects | has($id)' "$f" >/dev/null 2>&1; then return 1; fi
  printf '%s\n' "$KSP_SYNC_MESSAGE"
}

# Whether create-worktree must stop for ksp_sync_missing's reason: exit 0, printing the
# message, only when projects-sync.json EXISTS and does not list the project (a new
# daemon ran here and has not synced this project, so a worktree without its copies
# and setup would be wrong). With the file missing altogether the running keel-board
# may be too old to write it (or not started): the SessionStart line and the doctor
# warn, and the worktree is made. Exit 1, saying nothing, otherwise.
ksp_sync_stops() {
  local m
  m="$(ksp_sync_missing "${1:-$PWD}")" || return 1
  [ -e "$(ksp_sync_file)" ] || return 1
  printf '%s\n' "$m"
}
