# lib/keel-root.sh — find a plugin's folder, the same whether the repo is a
# clone or the plugins are installed from the keel marketplace (or another one:
# a project's profile plugin, e.g. ks-karmasuite, comes from its own). Source it:
#   . "<scripts>/lib/keel-root.sh"
#   flow="$(ks_root keel-board)" || exit 1
#
# Never store a path into a versioned folder (Keel's copy or Claude Code's plugin
# cache): an update leaves the old folder behind, so a stored path keeps running old
# code. The current folder is looked up on every call instead.
#
# Resolution order (the first that names an existing folder wins;
# docs/app-neutral-setup-plan.md, "Step 3: Keel's own copy" and "Step 10"):
#   1. KEEL_ROOT_<NAME>  (name upper-cased, - → _; e.g. KEEL_ROOT_KEEL_BOARD)
#   2. the dev marker (<config folder>/dev.json, written by init-dev and keel setup
#      dev on): <root>/plugins/<name> (its plugin.json must declare <name>)
#   3. another marketplace's plugin only: a directory marketplace in
#      known_marketplaces.json, <installLocation>/plugins/<name> (must declare <name>;
#      Claude Code reads the clone in place)
#   4. Keel's own copy: ~/.keel/plugins/<name>/code/current, resolved to its real
#      <version> folder (a running script never sees the pointer move), must
#      declare <name> (keel-copies.mjs makes it)
#   5. another marketplace's plugin only: installed_plugins.json's
#      <name>@<marketplace> entries, best first: a
#      local/project entry whose projectPath holds $PWD (the longest), the Keel
#      checkout's (KEEL_PROJECT_ROOT_PATH, env or ${KEEL_CONFIG_DIR}/keel.env), a
#      user/managed one, then the rest; ties by highest version. An entry whose
#      installPath is gone is skipped.
#   6. the sibling folder next to this plugin (a clone: plugins/<name>), or this
#      plugin's own folder when it is <name> (Claude Code loaded it and Keel has no
#      copy yet)
# keel-board is board/ inside keel (docs/keel-board-merge-plan.md): step 2 looks at
# <root>/plugins/keel/board, then <root>/plugins/keel-board (an older clone); step 4 at
# keel's code/current/board, then keel-board's own code/current (an older release);
# step 6 is this plugin's own board/.
# A plugin named keel or keel-* is the keel marketplace's (keel-copies.mjs gives no
# other marketplace such a name) and never comes from Claude Code's records: only
# steps 1, 2, 4 and 6. `claude` is never started.
# Steps 1-5 are one jq call over the files (KSR_JQ), the same text the
# ~/.local/bin shims carry inline (ksr_write_shim), and the same order as
# keel-board's src/lib/ksroot.ts liveRoot (steps 2 and 4 there come from
# keel-home.mjs; one fixture, fixtures/keel-root.json, checks them all).

_KSR_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KSR_PLUGIN_DIR="$(cd "$_KSR_LIB/../.." && pwd)"
KSR_PLUGINS_DIR="$(cd "$KSR_PLUGIN_DIR/.." && pwd)"

. "$_KSR_LIB/keel-home.sh"

ksr_registry() { printf '%s/plugins.json' "$(kh_config_dir)"; }
# Keel's own plugins, by name.
ksr_is_keel() { case "$1" in (keel | keel-*) return 0 ;; (*) return 1 ;; esac; }
ksr_cache_dir() { printf '%s/plugins/cache/' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; }

# The plugin name a folder declares in .claude-plugin/plugin.json.
ksr_declared_name() {
  jq -r '.name // empty' "$1/.claude-plugin/plugin.json" 2>/dev/null
}

# Steps 1-6 as candidate lines "<flag> <folder>", best first; flag `v` = the
# folder is a guess whose plugin.json name must match, `r` = the same, after
# resolving the link to its real folder (pwd -P), `-` = taken as is.
# Inputs: $n plugin name, $sib sibling folder (or ""), $cwd, $proj
# (KEEL_PROJECT_ROOT_PATH from env, or ""), and the raw text of
# known_marketplaces.json ($kmr), installed_plugins.json ($ipr), keel.env ($kse) and
# the dev marker ($dvr), each "" when missing (unparsable = missing). $ENV.HOME
# places Keel's copy. No single quote in this text: the shims embed it in '...'.
KSR_JQ='def trim: if type == "string" then rtrimstr("/") else "" end;
def json($s): $s | fromjson? // null;
def ver: [(.version // "0" | tostring | splits("[.+-]") | tonumber? // 0)] + [0, 0, 0] | .[0:3] | map(-.);
($n | test("^keel($|-)")) as $own
| (if $n == "keel-board" then ["keel/board", $n] else [$n] end) as $clone
| (if $n == "keel-board" then ["keel/code/current/board", $n + "/code/current"] else [$n + "/code/current"] end) as $copy
| ($cwd | trim) as $cwd
| (if $proj != "" then $proj
   else [$kse | splits("\n") | capture("^\\s*(export\\s+)?KEEL_PROJECT_ROOT_PATH\\s*=\\s*(?<v>.*?)\\s*$")? | .v] | last // ""
   end | gsub("^[\"\u0027]|[\"\u0027]$"; "")
   | if test("^(~|\\$HOME|\\$\\{HOME\\})(/|$)") then sub("^(~|\\$HOME|\\$\\{HOME\\})"; ($ENV.HOME // "")) else . end
   | trim) as $ks
| [json($kmr) | objects | .[] | objects] as $mks
| ($ENV["KEEL_ROOT_" + ($n | ascii_upcase | gsub("-"; "_"))] // empty | select(. != "") | "- " + .),
  (json($dvr) | objects | .root | strings | select(. != "") | trim as $r | $clone[] | "v " + $r + "/plugins/" + .),
  ($mks[] | select($own | not) | select(.source.source? == "directory") | (.installLocation // .source.path) | strings
   | "v " + trim + "/plugins/" + $n),
  ($ENV.HOME // "" | select(. != "") | trim as $h | $copy[] | "r " + $h + "/.keel/plugins/" + .),
  ([select($own | not) | json($ipr) | objects | .plugins | objects | to_entries[] | select(.key | startswith($n + "@"))
    | .value
    | if type == "array" then .[] else . end | objects
    | select(.installPath | type == "string")
    | (.projectPath | trim) as $pp
    | (if (.scope == "local" or .scope == "project") and $pp != "" and ($cwd == $pp or ($cwd | startswith($pp + "/"))) then 0
       elif $pp != "" and $pp == $ks then 1
       elif .scope == "user" or .scope == "managed" then 2
       else 3 end) as $r
    | {p: .installPath, r: $r, l: (if $r == 0 then -($pp | length) else 0 end), v: ver}]
   | sort_by(.r, .l, .v) | .[] | "- " + .p),
  ($sib | select(. != "") | "v " + .)'

ksr_candidates() { # name [sibling]
  local pd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins" kd; kd="$(kh_config_dir)"
  local km="$pd/known_marketplaces.json" ip="$pd/installed_plugins.json" ke="$kd/keel.env" dv="$kd/dev.json"
  [ -r "$km" ] || km=/dev/null; [ -r "$ip" ] || ip=/dev/null; [ -r "$ke" ] || ke=/dev/null; [ -r "$dv" ] || dv=/dev/null
  jq -nr --arg n "$1" --arg sib "${2:-}" --arg cwd "$PWD" --arg proj "${KEEL_PROJECT_ROOT_PATH:-}" \
    --rawfile kmr "$km" --rawfile ipr "$ip" --rawfile kse "$ke" --rawfile dvr "$dv" "$KSR_JQ" 2>/dev/null
}

# The folder <name> runs from now; exit 1 when none.
ksr_live_root() {
  local name="$1" l c f sib
  [ -n "$name" ] || return 1
  sib="$KSR_PLUGINS_DIR/$name"
  [ "$name" != keel-board ] || sib="$KSR_PLUGIN_DIR/board"
  while IFS= read -r l; do
    c="${l#? }" f="${l%% *}"
    [ -n "$c" ] && [ -d "$c" ] || continue
    if [ "$f" = r ]; then c="$(cd "$c" 2>/dev/null && pwd -P)" || continue; fi
    if [ "$f" != - ] && [ "$(ksr_declared_name "$c")" != "$name" ]; then continue; fi
    printf '%s' "$c"; return 0
  done < <(ksr_candidates "$name" "$sib")
  if [ "$(ksr_declared_name "$KSR_PLUGIN_DIR")" = "$name" ]; then printf '%s' "$KSR_PLUGIN_DIR"; return 0; fi
  return 1
}

ks_root() { ksr_live_root "$1"; }

# <name>'s folder in a marketplace's own copy of its repo, installed or not: a
# clone (directory marketplace) or Claude Code's clone of the GitHub repo
# (~/.claude/plugins/marketplaces/<marketplace>), which every marketplace update
# refreshes. The keel marketplace first, then every other known one (a
# project's own master-only plugin, named in its profile's master.plugins, comes
# from the project's marketplace). The path is the marketplace.json entry's
# `source`, else plugins/<name>; the folder must declare <name>. A project's own
# master-only plugins load from here with --plugin-dir, so they need no install on
# any machine; keel-master only while Keel has no copy of it (ksr_on_demand_root).
ksr_marketplace_root() {
  local km d src c
  km="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/known_marketplaces.json"
  while IFS= read -r d; do
    d="${d%/}"
    [ -n "$d" ] && [ -d "$d" ] || continue
    src="$(jq -r --arg n "$1" '[.plugins[]? | select(.name == $n) | .source | strings] | first // empty' \
      "$d/.claude-plugin/marketplace.json" 2>/dev/null)"
    for c in ${src:+"$d/${src#./}"} "$d/plugins/$1"; do
      c="${c%/}"
      if [ -d "$c" ] && [ "$(ksr_declared_name "$c")" = "$1" ]; then printf '%s' "$c"; return 0; fi
    done
  done < <(jq -r '(.keel | objects | (.installLocation // .source.path) // empty),
      (to_entries[] | select(.key != "keel") | .value | objects | (.installLocation // .source.path) // empty)' "$km" 2>/dev/null)
  return 1
}

# The folder an on-demand plugin (keel-master, a project's master-only plugins) loads
# from with --plugin-dir, never an install: the dev marker's clone, Keel's own copy as
# its `current` link (never the version folder behind it: /reload-plugins in a running
# session then follows the link to a new release; docs/app-neutral-setup-plan.md,
# "Step 8"), else its marketplace's copy of the repo (another marketplace's plugin, or
# this Mac has no copy yet). Try mode: the last one only.
ksr_on_demand_root() {
  if [ "${KEEL_TRY:-}" != 1 ]; then
    kh_dev_plugin_root "$1" && return 0
    if kh_copy_root "$1" keel >/dev/null; then printf '%s/current' "$(kh_code_dir "$1")"; return 0; fi
  fi
  ksr_marketplace_root "$1"
}

# Whether a shim written now would find <plugin> on this Mac: the dev marker's clone or
# Keel's copy has it. Without either (a Mac that skipped the releases that make copies,
# and couldn't make them yet) an older shim, which still looks in Claude Code's records,
# is left as it is.
ksr_shim_ready() { ! ksr_is_keel "$1" || kh_dev_plugin_root "$1" >/dev/null || kh_copy_root "$1" >/dev/null; }

# Write the ~/.local/bin shim (or <dir>/<cmd>) that runs <plugin>'s bin/<cmd>.
# Self-contained: it resolves the folder with KSR_JQ itself on every run (no
# baked-in root, no sibling, never `claude`), so a plugin update needs no
# rewrite. Atomic (a running shim is never overwritten in place). The folder
# list comes in on fd 3, closed for the command, so the command keeps the
# caller's stdin (a terminal for `keel config secret`'s hidden prompt, or a
# pipe); v2 read it on stdin, which the command then inherited. v4: Keel's config
# folder is ~/.keel/config, the old one while that isn't there (lib/keel-home.sh).
# Revision 5 (keel 2.29.0): the dev marker and Keel's own copy (steps 2 and 4).
# Revision 6 (keel 2.39.0): a Keel plugin never from Claude Code's records or the old
# registry. Revision 7 (keel 2.54.0): keel-board is board/ inside keel; an older shim
# would miss it in a dev clone and run the copy instead. The lines `# keel-shim v4` and
# `# keel-shim-rev 5` and `6` stay as they are: a keel from before rewrites any shim
# without its own exact line (ksr_upgrade_shims), which would undo the newer revision;
# new code looks at KSR_SHIM_REV.
KSR_SHIM_MARK='# keel-shim v4
# keel-shim-rev 5
# keel-shim-rev 6'
KSR_SHIM_REV='# keel-shim-rev 7'
ksr_write_shim() { # plugin cmd [dir]
  local plug="$1" cmd="$2" dir="${3:-$HOME/.local/bin}" f tmp
  [ -n "$plug" ] && [ -n "$cmd" ] || return 1
  f="$dir/$cmd"; tmp="$f.tmp.$$"
  mkdir -p "$dir" || return 1
  {
    printf '#!/bin/bash\n%s\n%s\n' "$KSR_SHIM_MARK" "$KSR_SHIM_REV"
    printf '# Written by keel setup: runs the %s plugin'"'"'s bin/%s from the folder Keel\n' "$plug" "$cmd"
    printf '# runs it from now (KEEL_ROOT_*, the dev marker, Keel'"'"'s own copy), looked up on\n'
    printf '# every run. See lib/keel-root.sh.\n'
    printf 'n=%q c=%q\n' "$plug" "$cmd"
    cat <<'EOF'
pd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins" kd="${KEEL_CONFIG_DIR:-$HOME/.keel/config}"
[ -n "${KEEL_CONFIG_DIR:-}" ] || [ -d "$kd" ] || kd="$HOME/.config/keel"
km="$pd/known_marketplaces.json" ip="$pd/installed_plugins.json" ke="$kd/keel.env" dv="$kd/dev.json"
[ -r "$km" ] || km=/dev/null; [ -r "$ip" ] || ip=/dev/null; [ -r "$ke" ] || ke=/dev/null; [ -r "$dv" ] || dv=/dev/null
while IFS= read -r r <&3; do
  f="${r%% *}" r="${r#? }"
  [ -n "$r" ] || continue
  if [ "$f" = r ]; then r="$(cd "$r" 2>/dev/null && pwd -P)" || continue; fi
  [ -x "$r/bin/$c" ] || continue
  [ "$f" = - ] || [ "$(jq -r '.name // empty' "$r/.claude-plugin/plugin.json" 2>/dev/null)" = "$n" ] || continue
  exec "$r/bin/$c" "$@" 3<&-
done 3< <(jq -nr --arg n "$n" --arg sib "" --arg cwd "$PWD" --arg proj "${KEEL_PROJECT_ROOT_PATH:-}" \
  --rawfile kmr "$km" --rawfile ipr "$ip" --rawfile kse "$ke" --rawfile dvr "$dv" '
EOF
    printf '%s' "$KSR_JQ"
    cat <<'EOF'
' 2>/dev/null)
echo "$c: Keel's copy of the $n plugin was not found (needs jq): run keel setup copies ensure, or, when keel itself is missing, plugins/keel/init in a clone of the keel repository" >&2
exit 127
EOF
  } >"$tmp" && chmod +x "$tmp" && mv "$tmp" "$f" || { rm -f "$tmp"; return 1; }
}

# Rewrite every shim in <dir> older than this version: v1 (`# ks shim`: a
# baked-in, versioned folder), v2 (the command inherited the folder list as its
# stdin), v3 (only the config folder from before ~/.keel), v4 without revision 5
# (no dev marker, no Keel copy), without revision 6 (Claude Code's records) and
# without revision 7 (keel-board's old folders only). One
# whose plugin this Mac has no copy of yet stays (ksr_shim_ready). Returns 0 when it
# rewrote any.
ksr_upgrade_shims() { # [dir]
  local dir="${1:-$HOME/.local/bin}" f plug n=0
  for f in "$dir"/*; do
    [ -f "$f" ] || continue
    case "$f" in *.tmp.*) continue ;; esac
    grep -q '^# ks shim\|^# keel-shim v' "$f" 2>/dev/null || continue
    grep -qxF "$KSR_SHIM_REV" "$f" 2>/dev/null && continue
    plug="$(sed -n 's/^n=\([^ ]*\) c=.*/\1/p' "$f" | head -1)"
    [ -n "$plug" ] || plug="$(sed -n 's/.*\.\["\([^"]*\)"\]\.root.*/\1/p' "$f" | head -1)"
    [ -n "$plug" ] && ksr_shim_ready "$plug" || continue
    ksr_write_shim "$plug" "$(basename "$f")" "$dir" && n=$((n + 1))
  done
  [ "$n" -gt 0 ]
}
