# keel-home.sh — where Keel keeps its files on this Mac: ~/.keel
# (docs/keel-home-plan.md). The shell's twin of keel-home.mjs, which explains the
# layout.
# The same file is in plugins/keel/scripts/lib/ and
# plugins/keel/board/scripts/: change both (keel-home.spec.ts compares them).
# Source it; no node (the plugin lookups need jq).

# The settings every Keel plugin reads (KEEL_CONFIG_DIR overrides).
kh_config_dir() {
  if [ -n "${KEEL_CONFIG_DIR:-}" ]; then printf '%s' "$KEEL_CONFIG_DIR"
  else printf '%s' "$HOME/.keel/config"; fi
}

# The time logs (KEEL_TIME_DIR overrides).
kh_time_dir() {
  if [ -n "${KEEL_TIME_DIR:-}" ]; then printf '%s' "$KEEL_TIME_DIR"
  else printf '%s' "$HOME/.keel/time"; fi
}

# A plugin's own folder: kh_plugin_dir <plugin> config|data. keel-board's: kh_board_data, kh_board_config.
kh_plugin_dir() { printf '%s' "$HOME/.keel/plugins/$1/$2"; }

# keel-board's folder in keel's: kh_board_home data|config.
kh_board_home() { printf '%s' "$HOME/.keel/plugins/keel/$1/board"; }

# keel-board's config folder.
kh_board_config() { kh_board_home config; }

# Keel's own copies of a plugin (code/<version>, code/current) and its CLI dependencies.
kh_code_dir() { printf '%s' "$HOME/.keel/plugins/$1/code"; }
kh_deps_dir() { printf '%s' "$HOME/.keel/plugins/$1/deps"; }
kh_marketplaces_dir() { printf '%s' "$HOME/.keel/marketplaces"; }
kh_dev_file() { printf '%s/dev.json' "$(kh_config_dir)"; }

# The dev marker's clone (exit 1 when unset or gone). Needs jq.
kh_dev_root() {
  local r
  r="$(jq -r '.root // empty | strings' "$(kh_dev_file)" 2>/dev/null)" || return 1
  r="${r%/}"
  [ -n "$r" ] && [ -d "$r" ] || return 1
  printf '%s' "$r"
}

_kh_declares() { [ "$(jq -r '.name // empty' "$1/.claude-plugin/plugin.json" 2>/dev/null)" = "$2" ]; }

# Step 2 of keel root: <dev clone>/plugins/<name>, declaring <name>. keel-board is
# plugins/keel/board there.
kh_dev_plugin_root() {
  local r d
  r="$(kh_dev_root)" || return 1
  if [ "$1" = keel-board ]; then d="$r/plugins/keel/board"; else d="$r/plugins/$1"; fi
  [ -d "$d" ] && _kh_declares "$d" "$1" || return 1
  printf '%s' "$d"
}

# A copy's version folder: the copy itself, or, for keel's board/ (code/<version>/board), the folder above.
kh_copy_version_dir() {
  local d="${1%/}" p
  p="${d%/*}"
  if [ "${d##*/}" = board ]; then case "${p%/*}" in (*/code) d="$p" ;; esac; fi
  printf '%s' "$d"
}

# The marketplace a copy (its real folder) is from: its version's .meta/<version>.json, keel when that names none.
kh_copy_marketplace() {
  local m v
  v="$(kh_copy_version_dir "$1")"
  m="$(jq -r '.marketplace // empty | strings' "${v%/*}/.meta/${v##*/}.json" 2>/dev/null)" || m=""
  printf '%s' "${m:-keel}"
}

# Step 4 of keel root: Keel's copy, code/current resolved to its real <version> folder;
# kh_copy_root <name> [<marketplace>]: with one, the copy must be that marketplace's.
# keel-board: the board/ of keel's copy.
kh_copy_root() {
  local d
  if [ "$1" = keel-board ]; then d="$(kh_code_dir keel)/current/board"; else d="$(kh_code_dir "$1")/current"; fi
  d="$(_kh_real "$d")" || return 1
  [ -n "$d" ] && _kh_declares "$d" "$1" || return 1
  [ -z "${2:-}" ] || [ "$(kh_copy_marketplace "$d")" = "$2" ] || return 1
  printf '%s' "$d"
}

# 0 when a folder is (in) one of Keel's copies, ~/.keel/plugins/<plugin>/code/<version>, by path or real path.
kh_is_copy() {
  local d="${1%/}" p rp rd
  p="$HOME/.keel/plugins"
  case "$d/" in ("$p"/*/code/[!.]*/*) return 0 ;; esac
  rp="$(_kh_real "$p")" || return 1
  rd="$(_kh_real "$d")" || return 1
  case "$rd/" in ("$rp"/*/code/[!.]*/*) return 0 ;; esac
  return 1
}

# A namespace's settings file (<namespace>.env): a plugin's own in its config folder.
kh_config_file() {
  local dir
  dir="$(kh_config_dir)"
  if [ -z "${KEEL_CONFIG_DIR:-}" ]; then
    case "$1" in
      (gcs) dir="$(kh_board_config)" ;;
      (linear | slack | grain) dir="$(kh_plugin_dir "keel-$1" config)" ;;
    esac
  fi
  printf '%s' "$dir/$1.env"
}

_kh_real() { (cd "$1" 2>/dev/null && pwd -P); }

# 0 when $1 only names this Mac's normal keel-board folder (by another spelling, or a link to it).
kh_is_normal_board_data() {
  local p
  p="$(kh_board_home data)"
  [ "${1%/}" = "$p" ] || [ "$1" -ef "$p" ]
}

# keel-board's data folder: KEEL_BOARD_DATA, else (KEEL_TRY=1) the try one, else the normal one.
kh_board_data() {
  if [ -n "${KEEL_BOARD_DATA:-}" ] && { [ "${KEEL_TRY:-}" = 1 ] || ! kh_is_normal_board_data "$KEEL_BOARD_DATA"; }; then
    printf '%s' "$KEEL_BOARD_DATA"
  elif [ "${KEEL_TRY:-}" = 1 ]; then printf '%s' "$HOME/.claude/plugins/data/keel-board/try"
  else kh_board_home data; fi
}

# The home of a data folder in ~/.keel, by its path or because it is this Mac's by
# another name; exit 1 for any other folder.
_kh_board_files_home() {
  case "$1" in
    (*/.keel/plugins/keel/data/board) printf '%s' "${1%/.keel/plugins/keel/data/board}" ;;
    (*)
      [ "$1" -ef "$(kh_board_home data)" ] || return 1
      printf '%s' "$HOME" ;;
  esac
}

# kh_board_file <data folder> env|settings|device|master: the parts that live
# outside the data folder in ~/.keel, and inside any other data folder.
kh_board_file() {
  local d="${1%/}" home
  if home="$(_kh_board_files_home "$d")"; then
    case "$2" in
      (env) printf '%s' "$(HOME="$home" kh_board_config)/.env" ;;
      (settings) printf '%s' "$(HOME="$home" kh_board_config)/board-settings.json" ;;
      (device) printf '%s' "$(HOME="$home" kh_config_dir)/device.json" ;;
      (master) printf '%s' "$home/.keel/plugins/keel-master/data" ;;
    esac
  else
    case "$2" in
      (env) printf '%s' "$d/.env" ;;
      (settings) printf '%s' "$d/board-settings.json" ;;
      (device) printf '%s' "$d/device.json" ;;
      (master) printf '%s' "$d/master" ;;
    esac
  fi
}
