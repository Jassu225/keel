# keel-home.sh — where Keel keeps its files on this Mac: ~/.keel
# (docs/keel-home-plan.md). The shell's twin of keel-home.mjs, which explains the
# layout: the new folder when it exists, else the old one when that exists, else
# the new one. The same file is in plugins/keel/scripts/lib/ and
# plugins/keel-board/scripts/: change both (keel-home.spec.ts compares them).
# Source it; no node, no jq.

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

# A plugin's own folder: kh_plugin_dir <plugin> config|data. keel-board's data: kh_board_data.
kh_plugin_dir() { printf '%s' "$HOME/.keel/plugins/$1/$2"; }

# A namespace's settings file (<namespace>.env): a plugin's own in its config folder.
kh_config_file() {
  local shared plugin="" own
  shared="$(kh_config_dir)"
  case "$1" in (gcs) plugin=keel-board ;; (linear | slack | grain) plugin="keel-$1" ;; esac
  if [ -n "$plugin" ] && [ -z "${KEEL_CONFIG_DIR:-}" ] && [ "$shared" = "$HOME/.keel/config" ]; then
    own="$(kh_plugin_dir "$plugin" config)/$1.env"
    if [ -e "$own" ] || [ ! -e "$shared/$1.env" ]; then printf '%s' "$own"; return 0; fi
  fi
  printf '%s' "$shared/$1.env"
}

_kh_real() { (cd "$1" 2>/dev/null && pwd -P); }

# 0 when $1 only names this Mac's normal keel-board folder (by its old path, or a link to it).
kh_is_normal_board_data() {
  local d="${1%/}" now old r
  now="$(kh_plugin_dir keel-board data)" old="$HOME/.claude/plugins/data/keel-board/mac"
  if [ "$d" = "$now" ] || [ "$d" = "$old" ]; then return 0; fi
  r="$(_kh_real "$d")" || return 1
  [ -n "$r" ] || return 1
  [ "$r" = "$(_kh_real "$now")" ] || [ "$r" = "$(_kh_real "$old")" ]
}

# keel-board's data folder: KEEL_BOARD_DATA, else (KEEL_TRY=1) the try one, else the normal one.
kh_board_data() {
  if [ -n "${KEEL_BOARD_DATA:-}" ] && { [ "${KEEL_TRY:-}" = 1 ] || ! kh_is_normal_board_data "$KEEL_BOARD_DATA"; }; then
    printf '%s' "$KEEL_BOARD_DATA"
  elif [ "${KEEL_TRY:-}" = 1 ]; then printf '%s' "$HOME/.claude/plugins/data/keel-board/try"
  else _kh_pick "$(kh_plugin_dir keel-board data)" "$HOME/.claude/plugins/data/keel-board/mac"; fi
}

# kh_board_file <data folder> env|settings|device|master: the parts that live
# outside data/ in the new layout, and inside any other data folder.
kh_board_file() {
  local d="${1%/}" own
  case "$d" in
    (*/.keel/plugins/keel-board/data)
      own="${d%/data}"
      case "$2" in
        (env) printf '%s' "$own/config/.env" ;;
        (settings) printf '%s' "$own/config/board-settings.json" ;;
        (device) printf '%s' "$(HOME="${d%/.keel/plugins/keel-board/data}" kh_config_dir)/device.json" ;;
        (master) printf '%s' "${own%/keel-board}/keel-master/data" ;;
      esac ;;
    (*)
      case "$2" in
        (env) printf '%s' "$d/.env" ;;
        (settings) printf '%s' "$d/board-settings.json" ;;
        (device) printf '%s' "$d/device.json" ;;
        (master) printf '%s' "$d/master" ;;
      esac ;;
  esac
}
