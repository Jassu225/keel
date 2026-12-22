# lib/try-guard.sh — try mode's one refusal (docs/ks-flow-multi-project-spec.md
# 8.9, 8.12 H2/H3). Source it; needs jq and git. bash 3.2.
#
#   . "<scripts>/lib/try-guard.sh"
#   ktg_check "<project folder>" "<who is asking>" || exit 1
#   ktg_try_env_args || exit 1; PFX="$(ktg_try_env_quoted)"   # see the end of this file
#
# Try mode (KEEL_TRY=1: stash/bin/keel-board-try, and keel-claude under it) loads THIS clone's
# keel and keel-board with `--plugin-dir`. An installed `keel` or `keel-board`
# (any marketplace; a bundle that brings them installs them too) that would load in the same folder blocks that (the installed
# copy wins), and its bootstrap then works on the LIVE keel-board job and data
# folder. So try mode refuses such a folder; it never only warns.
#
# An install would load in a folder F when
#   - installed_plugins.json (${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/) has an
#     entry of those plugins with scope managed, or scope local/project whose
#     projectPath is F, a parent of F, F's main checkout (git common dir), or one
#     of that repository's worktrees; or
#   - F's own .claude/settings.json / settings.local.json, its main checkout's
#     settings.local.json (Claude Code reads it in every worktree), or the user
#     settings (${CLAUDE_CONFIG_DIR:-$HOME/.claude}/settings.json), name one of
#     them in enabledPlugins as true.
# An install for the whole user counts unless one of those files switches it off
# (a Mac that has moved to installs for the whole user has one for every plugin,
# false in the user settings: it loads only where a file switches it on, which the
# last point reports).
#
# It fails closed: without jq, or with an installed_plugins.json that exists but
# cannot be read or parsed, it cannot tell, so it refuses (a missing file is fine:
# nothing is installed); and with an install for the user beside a settings file
# that can't be parsed.

KTG_NAMES='^(keel|keel-board)@'

# jq program: one \037-separated "key scope projectPath" line per install entry
# of those plugins. Used by the findings and by the readability check.
KTG_INSTALLS='
  (.plugins // {}) | to_entries[] | select(.key | test($re)) | .key as $k
  | .value | (if type == "array" then .[] else . end) | objects
  | [$k, (.scope // "user"), (.projectPath // "")] | join("\u001f")'

# The places an install entry may name for <folder>, physical paths, one per
# line: the folder first, then its main checkout, then every worktree of it.
ktg_places() {
  local f common main line wt
  f="$(cd "$1" 2>/dev/null && pwd -P)" || return 1
  printf '%s\n' "$f"
  common="$(cd "$f" && git rev-parse --git-common-dir 2>/dev/null)" || return 0
  common="$(cd "$f" && cd "$common" 2>/dev/null && pwd -P)" || return 0
  main=""
  case "$common" in */.git) main="${common%/.git}" ;; esac
  [ -z "$main" ] || printf '%s\n' "$main"
  git -C "$f" worktree list --porcelain 2>/dev/null | while IFS= read -r line; do
    case "$line" in
      "worktree "*)
        wt="${line#worktree }"
        wt="$(cd "$wt" 2>/dev/null && pwd -P || printf '%s' "$wt")"
        printf '%s\n' "$wt"
        ;;
    esac
  done
  return 0
}

# One line per install or switch that would load in <folder>; empty = none.
ktg_findings() {
  local folder="$1" places f main cfg ip key scope pp c p s hit off
  local users=() files=()
  places="$(ktg_places "$folder")" || places="$folder"
  f="$(printf '%s\n' "$places" | sed -n 1p)"
  cfg="${CLAUDE_CONFIG_DIR:-$HOME/.claude}"
  ip="$cfg/plugins/installed_plugins.json"
  if [ -e "$ip" ]; then
    while IFS=$'\037' read -r key scope pp; do
      [ -n "$key" ] || continue
      case "$scope" in
        user | "") users+=("$key") ;; # below: unless a settings file switches it off
        managed)
          printf '%s is installed at managed scope (%s)\n' "$key" "$ip"
          ;;
        *)
          [ -n "$pp" ] || continue
          c="$(cd "$pp" 2>/dev/null && pwd -P || printf '%s' "${pp%/}")"
          hit=""
          while IFS= read -r p; do
            [ "$c" = "$p" ] && hit=1
          done <<<"$places"
          case "$f/" in "$c"/*) hit=1 ;; esac
          [ "$c" = "/" ] && hit=1
          [ -z "$hit" ] || printf '%s is installed for %s (scope %s, %s)\n' "$key" "$c" "$scope" "$ip"
          ;;
      esac
    done < <(jq -r --arg re "$KTG_NAMES" "$KTG_INSTALLS" "$ip" 2>/dev/null)
  fi
  # The main checkout's local file, when this folder is one of its worktrees.
  main="$(cd "$f" && git rev-parse --git-common-dir 2>/dev/null)" && main="$(cd "$f" && cd "$main" 2>/dev/null && pwd -P)" || main=""
  case "$main" in */.git) main="${main%/.git}" ;; *) main="" ;; esac
  [ "$main" != "$f" ] || main=""
  for s in "$f/.claude/settings.json" "$f/.claude/settings.local.json" ${main:+"$main/.claude/settings.local.json"} "$cfg/settings.json"; do
    [ -r "$s" ] || continue
    files+=("$s")
    while IFS= read -r key; do
      [ -n "$key" ] && printf '%s is enabled in %s\n' "$key" "$s"
    done < <(jq -r --arg re "$KTG_NAMES" '(.enabledPlugins // {}) | to_entries[] | select(.value == true and (.key | test($re))) | .key' "$s" 2>/dev/null)
  done
  # bash 3.2 with `set -u`: an empty array is "unbound", hence the ${a[@]+…} forms.
  for key in ${users[@]+"${users[@]}"}; do
    off=""
    for s in ${files[@]+"${files[@]}"}; do
      jq -e --arg k "$key" '.enabledPlugins[$k] == false' "$s" >/dev/null 2>&1 && off=1
    done
    [ -n "$off" ] || printf '%s is installed at user scope (%s)\n' "$key" "$ip"
  done
  return 0
}

# Fail closed (L3): 0 when the guard can tell what is installed; else the
# reason on stdout and 1. A missing installed_plugins.json is fine.
ktg_unreadable() {
  local ip="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/installed_plugins.json"
  command -v jq >/dev/null 2>&1 || { printf 'jq is not installed, so the installed plugins cannot be checked'; return 1; }
  [ -e "$ip" ] || return 0
  [ -r "$ip" ] || { printf '%s exists but cannot be read' "$ip"; return 1; }
  jq -r --arg re "$KTG_NAMES" "$KTG_INSTALLS" "$ip" >/dev/null 2>&1 || { printf '%s cannot be parsed' "$ip"; return 1; }
  return 0
}

# Exit 0 when nothing Keel is installed or switched on for <folder>; else say
# which (stderr, prefixed with <who>) and return 1.
ktg_check() {
  local out why
  if ! why="$(ktg_unreadable)"; then
    printf '%s: refusing to run try mode in %s: %s (try mode does not guess; fix that and run it again).\n' "${2:-try mode}" "$1" "$why" >&2
    return 1
  fi
  out="$(ktg_findings "$1")"
  [ -n "$out" ] || return 0
  {
    printf '%s: refusing to run try mode in %s: a Keel plugin is installed there.\n' "${2:-try mode}" "$1"
    printf '%s\n' "$out" | sed 's/^/  /'
    printf '  Try mode can only run where no Keel plugin (keel, keel-board) is installed: an installed copy loads instead of\n'
    printf '  this clone'\''s --plugin-dir ones and its bootstrap would take over your normal keel-board job. Use a folder with no Keel\n'
    printf '  install (a personal project), or uninstall it there: claude plugin uninstall <plugin>@<marketplace> (in that folder).\n'
  } >&2
  return 1
}

# ── carrying try mode into a session opened elsewhere (spec 8.14 M3) ────────
# A new Ghostty / Terminal window does not get the caller's KEEL_* variables
# (lib/terminal.sh takes them out), so a session opened there lost KEEL_TRY and ran the clone's keel-claude
# against the live ~/.keel/config. Every command that opens a session in a new
# window therefore puts this prefix in the command it builds, once
# defined here. Not in try mode (KEEL_TRY unset or not 1): empty, nothing added.
#
#   ktg_try_env_args || exit 1     fills KTG_TRY_ENV (env K=V …; empty outside try
#                                  mode); 1 with a message when try mode lacks one
#                                  of the four variables below
#   ktg_try_env_quoted             prints it as a command prefix, each word printf
#                                  %q-quoted, with a trailing space (nothing outside
#                                  try mode); needs ktg_try_env_args first
# (Two steps because `set -e` does not see a failure inside $( ).)
# The list is also in keel-board's src/lib/device-commands.ts (TRY_ENV).
#
# A window also drops what stash/bin/keel-board-try's try_env unsets (the normal setup's
# store and cloud, which Launch Services may carry): the
# `env -u NAME` words come first, so a new window's environment matches
# keel-board-try's exactly. Keep KTG_TRY_UNSET the same list as try_env's `unset`.
KTG_TRY_REQUIRED="KEEL_BOARD_DATA KEEL_CONFIG_DIR KEEL_ROOT_KEEL KEEL_ROOT_KEEL_BOARD"
KTG_TRY_UNSET="POCKETBASE_URL DB_PROVIDER FIRESTORE_MODE FIREBASE_PROJECT_ID FIRESTORE_CREDENTIALS
  FIREBASE_CLIENT_EMAIL FIREBASE_PRIVATE_KEY FIRESTORE_EMULATOR_HOST KEEL_MASTER_DIR
  CLAUDE_PLUGIN_OPTION_firestore_mode CLAUDE_PLUGIN_OPTION_gcp_project_id
  CLAUDE_PLUGIN_OPTION_firestore_credentials CLAUDE_PLUGIN_OPTION_firestore_client_email
  CLAUDE_PLUGIN_OPTION_firestore_private_key CLAUDE_PLUGIN_OPTION_project_path"
KTG_TRY_ENV=()

ktg_try_env_args() {
  KTG_TRY_ENV=()
  [ "${KEEL_TRY:-}" = 1 ] || return 0
  local v missing=""
  for v in $KTG_TRY_REQUIRED; do
    [ -n "${!v:-}" ] || missing="$missing $v"
  done
  if [ -n "$missing" ]; then
    printf 'try mode (KEEL_TRY=1) lacks%s: refusing to open a session that could not stay in try mode. Start it with stash/bin/keel-board-try.\n' "$missing" >&2
    return 1
  fi
  local board="${KEEL_TRY_BOARD_PORT:-4318}" pb="${KEEL_TRY_PB_PORT:-8091}"
  local unset_args=()
  for v in $KTG_TRY_UNSET; do
    unset_args+=(-u "$v")
  done
  KTG_TRY_ENV=(env
    "${unset_args[@]}"
    KEEL_TRY=1
    "KEEL_BOARD_DATA=$KEEL_BOARD_DATA"
    "KEEL_CONFIG_DIR=$KEEL_CONFIG_DIR"
    "KEEL_ROOT_KEEL=$KEEL_ROOT_KEEL"
    "KEEL_ROOT_KEEL_BOARD=$KEEL_ROOT_KEEL_BOARD"
    "KEEL_TRY_BOARD_PORT=$board"
    "KEEL_TRY_PB_PORT=$pb"
    "CLAUDE_PLUGIN_OPTION_board_port=$board"
    "CLAUDE_PLUGIN_OPTION_pocketbase_port=$pb"
    CLAUDE_PLUGIN_OPTION_db_provider=pocketbase
    KEEL_PROJECT_ROOT_PATH=
    KEEL_MEMORY_DIR=)
}

ktg_try_env_quoted() {
  [ ${#KTG_TRY_ENV[@]} -eq 0 ] || printf '%q ' "${KTG_TRY_ENV[@]}"
}
