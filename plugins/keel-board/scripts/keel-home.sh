# keel-home.sh — where Keel keeps its files on this Mac: ~/.keel
# (docs/keel-home-plan.md). The shell's twin of keel-home.mjs, which explains the
# layout: the new folder when it exists, else the old one when that exists, else
# the new one. The same file is in plugins/keel/scripts/lib/ and
# plugins/keel-board/scripts/: change both (keel-home.spec.ts compares them).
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

# A plugin's own folder: kh_plugin_dir <plugin> config|data. keel-board's data: kh_board_data.
kh_plugin_dir() { printf '%s' "$HOME/.keel/plugins/$1/$2"; }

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

# Step 2 of keel root: <dev clone>/plugins/<name>, declaring <name>.
kh_dev_plugin_root() {
  local r
  r="$(kh_dev_root)" || return 1
  [ -d "$r/plugins/$1" ] && _kh_declares "$r/plugins/$1" "$1" || return 1
  printf '%s' "$r/plugins/$1"
}

# The marketplace a copy (code/<version>, its real folder) is from: its .meta/<version>.json, keel when that names none.
kh_copy_marketplace() {
  local m
  m="$(jq -r '.marketplace // empty | strings' "${1%/*}/.meta/${1##*/}.json" 2>/dev/null)" || m=""
  printf '%s' "${m:-keel}"
}

# Step 4 of keel root: Keel's copy, code/current resolved to its real <version> folder;
# kh_copy_root <name> [<marketplace>]: with one, the copy must be that marketplace's.
kh_copy_root() {
  local d
  d="$(_kh_real "$(kh_code_dir "$1")/current")" || return 1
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
