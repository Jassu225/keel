# keel-home.sh — where Keel keeps its files on this Mac: ~/.keel
# (docs/keel-home-plan.md). The shell's twin of keel-home.mjs, which explains the
# layout: the new folder when it exists, else the old one when that exists, else
# the new one. keel-board's two folders in keel's are stricter (_kh_pick_board).
# The same file is in plugins/keel/scripts/lib/ and
# plugins/keel/board/scripts/: change both (keel-home.spec.ts compares them).
# Source it; no node (the plugin lookups need jq).

_kh_pick() { if [ -d "$1" ] || [ ! -d "$2" ]; then printf '%s' "$1"; else printf '%s' "$2"; fi; }

# The settings every Keel plugin reads (KEEL_CONFIG_DIR overrides).
kh_config_dir() {
  if [ -n "${KEEL_CONFIG_DIR:-}" ]; then printf '%s' "$KEEL_CONFIG_DIR"
  else _kh_pick "$HOME/.keel/config" "$HOME/.config/keel"; fi
}

# The time logs (KEEL_TIME_DIR overrides).
kh_time_dir() {
  if [ -n "${KEEL_TIME_DIR:-}" ]; then printf '%s' "$KEEL_TIME_DIR"
  else _kh_pick "$HOME/.keel/time" "$HOME/.claude/keel-time"; fi
}

# A plugin's own folder: kh_plugin_dir <plugin> config|data. keel-board's: kh_board_data, kh_board_config.
kh_plugin_dir() { printf '%s' "$HOME/.keel/plugins/$1/$2"; }

# keel-board's folder in keel's: kh_board_home data|config (before: plugins/keel-board/<kind>).
kh_board_home() { printf '%s' "$HOME/.keel/plugins/keel/$1/board"; }

# The new one when it is a real folder and ours (the mark keel-home-move.mjs writes, nothing at all at
# the old place, or both one folder), else the old one when something is there, else the new one.
_kh_pick_board() {
  if [ -d "$1" ] && [ ! -L "$1" ] && { [ -e "$1/.keel-board-folder" ] || { [ ! -e "$2" ] && [ ! -L "$2" ]; } || [ "$1" -ef "$2" ]; }; then printf '%s' "$1"
  elif [ -e "$2" ] || [ -L "$2" ]; then printf '%s' "$2"
  else printf '%s' "$1"; fi
}

_kh_old_board_data() { _kh_pick "$(kh_plugin_dir keel-board data)" "$HOME/.claude/plugins/data/keel-board/mac"; }
_kh_normal_board_data() { _kh_pick_board "$(kh_board_home data)" "$(_kh_old_board_data)"; }

# keel-board's config folder. With neither there and the data still in plugins/keel-board, the old
# place: older code reads it.
kh_board_config() {
  local now before data
  now="$(kh_board_home config)" before="$(kh_plugin_dir keel-board config)" data="$(kh_plugin_dir keel-board data)"
  if [ ! -d "$now" ] && [ ! -d "$before" ] && [ -d "$data" ] && [ "$(_kh_normal_board_data)" = "$data" ]; then printf '%s' "$before"
  else _kh_pick_board "$now" "$before"; fi
}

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
# plugins/keel/board there; plugins/keel-board in a clone from before the merge.
kh_dev_plugin_root() {
  local r d
  r="$(kh_dev_root)" || return 1
  d="$r/plugins/keel/board"
  if [ "$1" != keel-board ] || [ ! -d "$d" ] || ! _kh_declares "$d" "$1"; then d="$r/plugins/$1"; fi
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
# keel-board: the board/ of keel's copy, else keel-board's own copy (an older release).
kh_copy_root() {
  local d=""
  if [ "$1" = keel-board ]; then
    d="$(_kh_real "$(kh_code_dir keel)/current/board")" && _kh_declares "$d" "$1" || d=""
  fi
  [ -n "$d" ] || d="$(_kh_real "$(kh_code_dir "$1")/current")" || return 1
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
  local shared plugin="" own
  shared="$(kh_config_dir)"
  case "$1" in (gcs) plugin=keel-board ;; (linear | slack | grain) plugin="keel-$1" ;; esac
  if [ -n "$plugin" ] && [ -z "${KEEL_CONFIG_DIR:-}" ] && [ "$shared" = "$HOME/.keel/config" ]; then
    if [ "$plugin" = keel-board ]; then own="$(kh_board_config)/$1.env"; else own="$(kh_plugin_dir "$plugin" config)/$1.env"; fi
    if [ -e "$own" ] || [ ! -e "$shared/$1.env" ]; then printf '%s' "$own"; return 0; fi
  fi
  printf '%s' "$shared/$1.env"
}

_kh_real() { (cd "$1" 2>/dev/null && pwd -P); }

# 0 when $1 only names this Mac's normal keel-board folder (by an old path, or a link to it).
kh_is_normal_board_data() {
  local d="${1%/}" p
  for p in "$(kh_board_home data)" "$(kh_plugin_dir keel-board data)" "$HOME/.claude/plugins/data/keel-board/mac"; do
    if [ "$d" = "$p" ] || [ "$d" -ef "$p" ]; then return 0; fi
  done
  return 1
}

# keel-board's data folder: KEEL_BOARD_DATA, else (KEEL_TRY=1) the try one, else the normal one.
kh_board_data() {
  if [ -n "${KEEL_BOARD_DATA:-}" ] && { [ "${KEEL_TRY:-}" = 1 ] || ! kh_is_normal_board_data "$KEEL_BOARD_DATA"; }; then
    printf '%s' "$KEEL_BOARD_DATA"
  elif [ "${KEEL_TRY:-}" = 1 ]; then printf '%s' "$HOME/.claude/plugins/data/keel-board/try"
  else _kh_normal_board_data; fi
}

# The home of a data folder in ~/.keel, by its path (new or old place) or because it is this Mac's by
# another name; exit 1 for any other folder.
_kh_board_files_home() {
  case "$1" in
    (*/.keel/plugins/keel/data/board) printf '%s' "${1%/.keel/plugins/keel/data/board}" ;;
    (*/.keel/plugins/keel-board/data) printf '%s' "${1%/.keel/plugins/keel-board/data}" ;;
    (*)
      [ "$1" -ef "$(kh_board_home data)" ] || [ "$1" -ef "$(kh_plugin_dir keel-board data)" ] || return 1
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
