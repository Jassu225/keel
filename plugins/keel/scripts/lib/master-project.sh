# lib/master-project.sh — which project a master session belongs to (sourced by
# keel master start and keel master restart). Source it after
# lib/keel-config.sh and lib/project.sh:
#
#   . "$SCRIPT_DIR/lib/keel-config.sh"
#   . "$SCRIPT_DIR/lib/project.sh"
#   . "$SCRIPT_DIR/lib/master-project.sh"
#   kmp_pick_id "<id from --project, or empty>"      # sets KMP_ID, or exit 1
#   kmp_resolve "$KMP_ID" || exit 1                  # sets KMP_NAME, KMP_ROOT, KMP_SAFE_NAME
#
# Every project can have its own master (docs/master-per-project-plan.md): its
# folder is <keel-board data dir>/master/<project id>, its tmux session, peer
# name and Remote Control name `<project name>-master`, and it runs in the
# project's first existing root from ~/.config/keel/projects.json.

# The project: the id given, else $KEEL_MASTER_PROJECT (inside a master session),
# else the folder name of $KEEL_MASTER_DIR (<dataDir>/master/<project id>; only when
# it is a project on this Mac's list), else
# the project the current folder is in. Sets KMP_ID; exit 1 with a message when
# there is none. $KMP_WHO prefixes the message (the caller's name).
kmp_pick_id() {
  KMP_ID="${1:-${KEEL_MASTER_PROJECT:-}}"
  if [ -z "$KMP_ID" ] && [ -n "${KEEL_MASTER_DIR:-}" ]; then
    # Only when that folder name is a project of this Mac's list: the old single
    # master's folder is <dataDir>/master itself, whose name ("master") is no project.
    local dir_id
    dir_id="$(basename "${KEEL_MASTER_DIR%/}")"
    if jq -e --arg id "$dir_id" '.projects[$id] != null' "$(ksp_registry_read)" >/dev/null 2>&1; then KMP_ID="$dir_id"; fi
  fi
  if [ -z "$KMP_ID" ]; then
    local cwd_root
    cwd_root="$(ksp_project_root "$PWD" 2>/dev/null || true)"
    [ -z "$cwd_root" ] || KMP_ID="$(_ksp_entry "$cwd_root" "$(ksp_registry_read)" | cut -f2)"
  fi
  [ -n "$KMP_ID" ] || {
    echo "${KMP_WHO:-keel}: no project: name one with --project <id>, or run it in a project's folder (ids: keel project list)" >&2
    return 1
  }
}

# The project $1 from the list: KMP_NAME (its name, else the id), KMP_ROOT (its
# first root that exists as a folder, ~ expanded) and KMP_SAFE_NAME (the name
# with everything tmux can't hold in a session name — `.`, `:`, blanks — as `-`;
# the `<name>-master` of the tmux session and the peer name is KMP_SAFE_NAME-master).
kmp_resolve() {
  local id="$1" registry r
  registry="$(ksp_registry_read)"
  KMP_NAME="$(jq -r --arg id "$id" '.projects[$id] | select(. != null) | (.name // $id)' "$registry" 2>/dev/null || true)"
  [ -n "$KMP_NAME" ] || {
    echo "${KMP_WHO:-keel}: project '$id' is not on this Mac's list ($registry; keel project list)" >&2
    return 1
  }
  KMP_ROOT=""
  while IFS= read -r r; do
    [ -n "$r" ] || continue
    case "$r" in ("~") r="$HOME" ;; ("~/"*) r="$HOME/${r#\~/}" ;; esac
    if [ -d "$r" ]; then KMP_ROOT="$(cd "$r" && pwd)"; break; fi
  done < <(jq -r --arg id "$id" '.projects[$id].roots // [] | .[] | strings' "$registry" 2>/dev/null)
  [ -n "$KMP_ROOT" ] || {
    echo "${KMP_WHO:-keel}: none of project '$id' roots exists on this Mac" >&2
    return 1
  }
  KMP_SAFE_NAME="$(printf '%s' "$KMP_NAME" | tr -c 'A-Za-z0-9_-' '-')"
}

# The project's folder under keel-board's data dir (<dataDir>/master/<id>), on
# stdout. $KEEL_MASTER_DIR wins when it is this project's folder (the daemon and
# keel session restart set it); anything else, such as another project's folder
# inherited from a master session, is ignored. Needs KMP_ROOT (kmp_resolve) and
# lib/keel-root.sh.
kmp_master_dir() {
  local id="$1" dir="${KEEL_MASTER_DIR:-}" flow data
  if [ -n "$dir" ] && [ "$(basename "${dir%/}")" = "$id" ]; then
    printf '%s\n' "${dir%/}"
    return 0
  fi
  flow="$(ksr_live_root keel-board)" || { echo "${KMP_WHO:-keel}: the keel-board plugin is not installed on this Mac (keel root keel-board)" >&2; return 1; }
  data="$(node "$flow/src/lib/datadir.mjs" --cwd "$KMP_ROOT")"
  [ -n "$data" ] || { echo "${KMP_WHO:-keel}: could not resolve the keel-board data dir" >&2; return 1; }
  printf '%s/master/%s\n' "$data" "$id"
}
