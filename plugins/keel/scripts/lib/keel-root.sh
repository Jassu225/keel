# lib/keel-root.sh — find a plugin's folder, the same whether the repo is a
# clone or the plugins are installed from the keel marketplace (or another one:
# a project's profile plugin, e.g. ks-karmasuite, comes from its own). Source it:
#   . "<scripts>/lib/keel-root.sh"
#   flow="$(ks_root keel-board)" || exit 1
#
# Never store a path into a versioned plugin-cache folder
# (~/.claude/plugins/cache/<marketplace>/<name>/<version>): an update leaves the old
# folder behind, so a stored path keeps running old code. The current folder is
# derived from Claude Code's own files on every call instead.
#
# Resolution order (the first that names an existing folder wins;
# docs/app-neutral-setup-plan.md, "Step 3: Keel's own copy"):
#   1. KEEL_ROOT_<NAME>  (name upper-cased, - → _; e.g. KEEL_ROOT_KEEL_BOARD)
#   2. the dev marker (<config folder>/dev.json, written by init-dev and keel setup
#      dev on): <root>/plugins/<name> (its plugin.json must declare <name>)
#   3. a directory marketplace: each directory source in known_marketplaces.json,
#      `keel` first, <installLocation>/plugins/<name> (must declare <name>; Claude
#      Code reads the clone in place). Stage 1 only.
#   4. Keel's own copy: ~/.keel/plugins/<name>/code/current, resolved to its real
#      <version> folder (a running script never sees the pointer move), must
#      declare <name> (keel-copies.mjs makes it)
#   5. installed_plugins.json's <name>@<marketplace> entries (<name>@keel before
#      any other marketplace's), best first: a
#      local/project entry whose projectPath holds $PWD (the longest), the Keel
#      checkout's (KEEL_PROJECT_ROOT_PATH, env or ${KEEL_CONFIG_DIR}/keel.env), a
#      user/managed one, then the rest; ties by highest version. An entry whose
#      installPath is gone is skipped.
#   6. the registry <config folder>/plugins.json (lib/keel-home.sh), `mode: local`
#      entries only (a clone loaded some other way, e.g. --plugin-dir)
#   7. the sibling folder next to this plugin (a clone: plugins/<name>)
#   8. ks_root only: `claude plugin list --json` (readFromFolder, else
#      installPath). The shims never spawn `claude`.
# Steps 1-7 are one jq call over the files (KSR_JQ), the same text the
# ~/.local/bin shims carry inline (ksr_write_shim), and the same order as
# keel-board's src/lib/ksroot.ts liveRoot (steps 2 and 4 there come from
# keel-home.mjs; one fixture, fixtures/keel-root.json, checks them all).
# KEEL_CLAUDE_BIN overrides `claude` (tests).

_KSR_LIB="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KSR_PLUGIN_DIR="$(cd "$_KSR_LIB/../.." && pwd)"
KSR_PLUGINS_DIR="$(cd "$KSR_PLUGIN_DIR/.." && pwd)"

. "$_KSR_LIB/keel-home.sh"

ksr_registry() { printf '%s/plugins.json' "$(kh_config_dir)"; }
ksr_cache_dir() { printf '%s/plugins/cache/' "${CLAUDE_CONFIG_DIR:-$HOME/.claude}"; }

# The plugin name a folder declares in .claude-plugin/plugin.json.
ksr_declared_name() {
  jq -r '.name // empty' "$1/.claude-plugin/plugin.json" 2>/dev/null
}

# Steps 1-7 as candidate lines "<flag> <folder>", best first; flag `v` = the
# folder is a guess whose plugin.json name must match, `r` = the same, after
# resolving the link to its real folder (pwd -P), `-` = taken as is.
# Inputs: $n plugin name, $sib sibling folder (or ""), $cwd, $proj
# (KEEL_PROJECT_ROOT_PATH from env, or ""), and the raw text of
# known_marketplaces.json ($kmr), installed_plugins.json ($ipr), the registry
# ($rgr), keel.env ($kse) and the dev marker ($dvr), each "" when missing
# (unparsable = missing). $ENV.HOME places Keel's copy.
# No single quote in this text: the shims embed it in '...'.
KSR_JQ='def trim: if type == "string" then rtrimstr("/") else "" end;
def json($s): $s | fromjson? // null;
def ver: [(.version // "0" | tostring | splits("[.+-]") | tonumber? // 0)] + [0, 0, 0] | .[0:3] | map(-.);
($cwd | trim) as $cwd
| (if $proj != "" then $proj
   else [$kse | splits("\n") | capture("^\\s*(export\\s+)?KEEL_PROJECT_ROOT_PATH\\s*=\\s*(?<v>.*?)\\s*$")? | .v] | last // ""
   end | gsub("^[\"\u0027]|[\"\u0027]$"; "")
   | if test("^(~|\\$HOME|\\$\\{HOME\\})(/|$)") then sub("^(~|\\$HOME|\\$\\{HOME\\})"; ($ENV.HOME // "")) else . end
   | trim) as $ks
| ([json($kmr) | objects | (.keel, (to_entries[] | select(.key != "keel") | .value))] | map(objects)) as $mks
| ($ENV["KEEL_ROOT_" + ($n | ascii_upcase | gsub("-"; "_"))] // empty | select(. != "") | "- " + .),
  (json($dvr) | objects | .root | strings | select(. != "") | "v " + trim + "/plugins/" + $n),
  ($mks[] | select(.source.source? == "directory") | (.installLocation // .source.path) | strings
   | "v " + trim + "/plugins/" + $n),
  ($ENV.HOME // "" | select(. != "") | "r " + trim + "/.keel/plugins/" + $n + "/code/current"),
  ([json($ipr) | objects | .plugins | objects | to_entries[] | select(.key | startswith($n + "@"))
    | (if .key == $n + "@keel" then 0 else 1 end) as $m | .value
    | if type == "array" then .[] else . end | objects
    | select(.installPath | type == "string")
    | (.projectPath | trim) as $pp
    | (if (.scope == "local" or .scope == "project") and $pp != "" and ($cwd == $pp or ($cwd | startswith($pp + "/"))) then 0
       elif $pp != "" and $pp == $ks then 1
       elif .scope == "user" or .scope == "managed" then 2
       else 3 end) as $r
    | {p: .installPath, m: $m, r: $r, l: (if $r == 0 then -($pp | length) else 0 end), v: ver}]
   | sort_by(.m, .r, .l, .v) | .[] | "- " + .p),
  (json($rgr) | objects | .[$n] | objects | select(.mode == "local") | .root | strings | "- " + .),
  ($sib | select(. != "") | "v " + .)'

ksr_candidates() { # name [sibling]
  local pd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins" kd; kd="$(kh_config_dir)"
  local km="$pd/known_marketplaces.json" ip="$pd/installed_plugins.json" rg="$kd/plugins.json" ke="$kd/keel.env" dv="$kd/dev.json"
  [ -r "$km" ] || km=/dev/null; [ -r "$ip" ] || ip=/dev/null
  [ -r "$rg" ] || rg=/dev/null; [ -r "$ke" ] || ke=/dev/null; [ -r "$dv" ] || dv=/dev/null
  jq -nr --arg n "$1" --arg sib "${2:-}" --arg cwd "$PWD" --arg proj "${KEEL_PROJECT_ROOT_PATH:-}" \
    --rawfile kmr "$km" --rawfile ipr "$ip" --rawfile rgr "$rg" --rawfile kse "$ke" --rawfile dvr "$dv" "$KSR_JQ" 2>/dev/null
}

# The folder <name> runs from now (steps 1-7); exit 1 when none. Never spawns claude.
ksr_live_root() {
  local name="$1" l c f
  [ -n "$name" ] || return 1
  while IFS= read -r l; do
    c="${l#? }" f="${l%% *}"
    [ -n "$c" ] && [ -d "$c" ] || continue
    if [ "$f" = r ]; then c="$(cd "$c" 2>/dev/null && pwd -P)" || continue; fi
    if [ "$f" != - ] && [ "$(ksr_declared_name "$c")" != "$name" ]; then continue; fi
    printf '%s' "$c"; return 0
  done < <(ksr_candidates "$name" "$KSR_PLUGINS_DIR/$name")
  return 1
}

ks_root() {
  local name="$1" v
  [ -n "$name" ] || return 1
  ksr_live_root "$name" && return 0
  v="$("${KEEL_CLAUDE_BIN:-claude}" plugin list --json 2>/dev/null | jq -r --arg n "$name" '
      [ .[]? | select((.id // "") | startswith($n + "@")) ]
      | sort_by(.lastUpdated // "") | last
      | if . == null then empty else (.readFromFolder // .installPath // empty) end' 2>/dev/null)"
  if [ -n "$v" ] && [ -d "$v" ]; then printf '%s' "$v"; return 0; fi
  return 1
}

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
# from with --plugin-dir, never an install: the dev marker's clone, a `keel` directory
# marketplace, Keel's own copy as its `current` link (never the version folder behind
# it: /reload-plugins in a running session then follows the link to a new release;
# docs/app-neutral-setup-plan.md, "Step 8"), else its marketplace's copy of the repo
# (another marketplace's plugin, or no copy yet). Try mode: the last one only.
ksr_on_demand_root() {
  local km cur
  if [ "${KEEL_TRY:-}" != 1 ]; then
    kh_dev_plugin_root "$1" && return 0
    km="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins/known_marketplaces.json"
    if ! jq -e '.keel | objects | .source.source? == "directory"' "$km" >/dev/null 2>&1; then
      cur="$(kh_code_dir "$1")/current"
      if kh_copy_root "$1" keel >/dev/null; then printf '%s' "$cur"; return 0; fi
    fi
  fi
  ksr_marketplace_root "$1"
}

# Record <name> → <root> in the registry as a local (clone) root. A root under
# the plugin cache or in Keel's own copy is never recorded, and `mode: marketplace` entries (written
# before the resolver read Claude's files) are dropped. Quiet and best effort:
# a registry write never fails a hook.
ks_register_root() {
  local name="$1" root="$2" reg tmp
  [ -n "$name" ] && [ -d "$root" ] || return 0
  command -v jq >/dev/null 2>&1 || return 0
  reg="$(ksr_registry)"
  case "$root" in "$(ksr_cache_dir)"*|"$HOME/.claude/plugins/cache/"*) root="" ;; esac
  # Keel's own copy is found by step 4, never recorded (a version folder goes stale).
  [ -n "$root" ] && kh_is_copy "$root" && root=""
  if [ -z "$root" ]; then # only a prune, and only when there is something to drop
    jq -e 'any(.[]?; .mode? == "marketplace")' "$reg" >/dev/null 2>&1 || return 0
  fi
  mkdir -p "$(dirname "$reg")" 2>/dev/null || return 0
  tmp="$reg.tmp.$$"
  { [ -s "$reg" ] && cat "$reg" || echo '{}'; } 2>/dev/null \
    | jq --arg n "$name" --arg r "$root" --arg t "$(date -u +%Y-%m-%dT%H:%M:%SZ)" '
        with_entries(select(.value.mode? != "marketplace"))
        | if $r == "" then . else .[$n] = {root: $r, mode: "local", seenAt: $t} end' >"$tmp" 2>/dev/null \
    && mv "$tmp" "$reg" 2>/dev/null || rm -f "$tmp" 2>/dev/null
  return 0
}

# Write the ~/.local/bin shim (or <dir>/<cmd>) that runs <plugin>'s bin/<cmd>.
# Self-contained: it resolves the folder with KSR_JQ itself on every run (no
# baked-in root, no sibling, never `claude`), so a plugin update needs no
# rewrite. Atomic (a running shim is never overwritten in place). The folder
# list comes in on fd 3, closed for the command, so the command keeps the
# caller's stdin (a terminal for `keel config secret`'s hidden prompt, or a
# pipe); v2 read it on stdin, which the command then inherited. v4: Keel's config
# folder is ~/.keel/config, the old one while that isn't there (lib/keel-home.sh).
# Revision 5 (keel 2.29.0): the dev marker and Keel's own copy (steps 2 and 4). The
# line `# keel-shim v4` stays as it is: a keel from before rewrites any shim
# without that exact line (ksr_upgrade_shims), which would undo revision 5; new
# code looks at KSR_SHIM_REV.
KSR_SHIM_MARK='# keel-shim v4'
KSR_SHIM_REV='# keel-shim-rev 5'
ksr_write_shim() { # plugin cmd [dir]
  local plug="$1" cmd="$2" dir="${3:-$HOME/.local/bin}" f tmp
  [ -n "$plug" ] && [ -n "$cmd" ] || return 1
  f="$dir/$cmd"; tmp="$f.tmp.$$"
  mkdir -p "$dir" || return 1
  {
    printf '#!/bin/bash\n%s\n%s\n' "$KSR_SHIM_MARK" "$KSR_SHIM_REV"
    printf '# Written by keel setup: runs the %s plugin'"'"'s bin/%s from the folder Keel\n' "$plug" "$cmd"
    printf '# runs it from now (KEEL_ROOT_*, the dev marker, a directory marketplace, Keel'"'"'s\n'
    printf '# own copy, installed_plugins.json, a local registry entry), looked up on every\n'
    printf '# run. See lib/keel-root.sh.\n'
    printf 'n=%q c=%q\n' "$plug" "$cmd"
    cat <<'EOF'
pd="${CLAUDE_CONFIG_DIR:-$HOME/.claude}/plugins" kd="${KEEL_CONFIG_DIR:-$HOME/.keel/config}"
[ -n "${KEEL_CONFIG_DIR:-}" ] || [ -d "$kd" ] || kd="$HOME/.config/keel"
km="$pd/known_marketplaces.json" ip="$pd/installed_plugins.json" rg="$kd/plugins.json" ke="$kd/keel.env" dv="$kd/dev.json"
[ -r "$km" ] || km=/dev/null; [ -r "$ip" ] || ip=/dev/null
[ -r "$rg" ] || rg=/dev/null; [ -r "$ke" ] || ke=/dev/null; [ -r "$dv" ] || dv=/dev/null
while IFS= read -r r <&3; do
  f="${r%% *}" r="${r#? }"
  [ -n "$r" ] || continue
  if [ "$f" = r ]; then r="$(cd "$r" 2>/dev/null && pwd -P)" || continue; fi
  [ -x "$r/bin/$c" ] || continue
  [ "$f" = - ] || [ "$(jq -r '.name // empty' "$r/.claude-plugin/plugin.json" 2>/dev/null)" = "$n" ] || continue
  exec "$r/bin/$c" "$@" 3<&-
done 3< <(jq -nr --arg n "$n" --arg sib "" --arg cwd "$PWD" --arg proj "${KEEL_PROJECT_ROOT_PATH:-}" \
  --rawfile kmr "$km" --rawfile ipr "$ip" --rawfile rgr "$rg" --rawfile kse "$ke" --rawfile dvr "$dv" '
EOF
    printf '%s' "$KSR_JQ"
    cat <<'EOF'
' 2>/dev/null)
echo "$c: the $n plugin was not found (needs jq); run keel setup (/keel:setup in Claude Code)" >&2
exit 127
EOF
  } >"$tmp" && chmod +x "$tmp" && mv "$tmp" "$f" || { rm -f "$tmp"; return 1; }
}

# Rewrite every shim in <dir> older than this version: v1 (`# ks shim`: a
# baked-in, versioned folder), v2 (the command inherited the folder list as its
# stdin), v3 (only the config folder from before ~/.keel) and v4 without revision 5
# (no dev marker, no Keel copy). Returns 0 when it rewrote any.
ksr_upgrade_shims() { # [dir]
  local dir="${1:-$HOME/.local/bin}" f plug n=0
  for f in "$dir"/*; do
    [ -f "$f" ] || continue
    case "$f" in *.tmp.*) continue ;; esac
    grep -q '^# ks shim\|^# keel-shim v' "$f" 2>/dev/null || continue
    grep -qxF "$KSR_SHIM_MARK" "$f" 2>/dev/null && grep -qxF "$KSR_SHIM_REV" "$f" 2>/dev/null && continue
    plug="$(sed -n 's/^n=\([^ ]*\) c=.*/\1/p' "$f" | head -1)"
    [ -n "$plug" ] || plug="$(sed -n 's/.*\.\["\([^"]*\)"\]\.root.*/\1/p' "$f" | head -1)"
    [ -n "$plug" ] || continue
    ksr_write_shim "$plug" "$(basename "$f")" "$dir" && n=$((n + 1))
  done
  [ "$n" -gt 0 ]
}
