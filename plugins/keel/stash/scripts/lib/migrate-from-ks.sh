# lib/migrate-from-ks.sh — `keel-setup migrate-from-ks`: the one-time move of this
# Mac's on-disk and Keychain state from the old KS names to the Keel names
# (docs/keel-split-plan.md, step 8). Sourced by keel-setup, which provides say,
# claude_plugins_dir, ksc_*, ksr_registry and _ksp_entries. THE ONLY PLACE that
# knows the old names: the rest of the code never reads them.
#
# One pass over the steps below, run twice: first as a plan (MIG_DRY=1: each step
# only prints what it would do), then, after one `Move? [y/N]`, for real. A step
# prints its line only when there is something to do, so a second run has an
# empty plan and says so. Nothing is ever overwritten: where the new name already
# exists, only what is missing is moved and the rest is reported.
#
# Every path is rooted at $HOME. Overridable commands (tests fake them):
# KEEL_SECURITY_BIN (security), KEEL_LAUNCHCTL_BIN, KEEL_LSOF_BIN, KEEL_PGREP_BIN;
# KEEL_MIGRATE_TTY is where the answer is read from (default /dev/tty).

MIG_DRY=0
MIG_N=0
MIG_ERR=0
MIG_LEFT=""   # lines for the final report: what was kept as it was

MIG_OLD_PLUGINS=(ks ks-flow ks-master ks-browser ks-agent-limit)
MIG_LABELS=(com.ksflow.ingester com.ksflow.ingester.try)
# Old command name → new one (sandbox excludedCommands and permission rules).
MIG_CMD_MAP='{"ks-setup":"keel-setup","ks-config":"keel-config","ks-project":"keel-project","ks-start":"keel-start",
  "ks-start-ticket":"keel-start-ticket","ks-start-project":"keel-start-project","ks-time":"keel-time","ks-root":"keel-root",
  "ks-claude":"keel-claude","ks-master-view":"keel-master-view","ks-flow":"keel-board","ks-flow-try":"keel-board-try",
  "claude-ks":"claude-keel","claude-ks-start":"claude-keel-start","claude-ks-master":"claude-keel-master",
  "claude-ks-restart":"claude-keel-restart","claude-ks-test":"claude-keel-test"}'

mig_tilde() { case "$1" in "$HOME") echo "~" ;; "$HOME/"*) echo "~/${1#"$HOME"/}" ;; *) echo "$1" ;; esac; }

# A step: its line, and (when not a plan) the work. A failure is counted and shown.
mig_step() { # description command [args...]
  local d="$1"; shift
  MIG_N=$((MIG_N + 1))
  say "  $d"
  [ "$MIG_DRY" = 1 ] && return 0
  "$@" </dev/null || { MIG_ERR=$((MIG_ERR + 1)); say "    FAILED: $d"; return 1; }
}
mig_left() { MIG_LEFT="${MIG_LEFT}  $*"$'\n'; }

# ── is the old board running? ───────────────────────────────────────────────
# `ks-flow stop` boots the launchd job out, kills what listens on the board port
# and pkills PocketBase; so any of these three means it was not stopped: the
# job loaded WITH a pid (launchctl print has `pid = N` only while it runs), a
# process listening on a board port (4317, the try board's 4318) whose working
# folder is the old data folder, or PocketBase serving from it.
mig_old_data_root() { printf '%s/.claude/plugins/data/ks-flow' "$HOME"; }
mig_running() { # prints what runs, one per line; exit 0 when anything does
  local lc="${KEEL_LAUNCHCTL_BIN:-launchctl}" lsof="${KEEL_LSOF_BIN:-lsof}" pg="${KEEL_PGREP_BIN:-pgrep}"
  local label out port pid cwd data found=1
  data="$(mig_old_data_root)"
  for label in "${MIG_LABELS[@]}"; do
    out="$("$lc" print "gui/$(id -u)/$label" 2>/dev/null)" || continue
    if printf '%s\n' "$out" | grep -Eq '^[[:space:]]*pid = [0-9]+'; then echo "the launchd job $label is running"; found=0; fi
  done
  for port in 4317 4318 ${CLAUDE_PLUGIN_OPTION_board_port:-}; do
    for pid in $("$lsof" -ti "tcp:$port" -sTCP:LISTEN 2>/dev/null || true); do
      cwd="$("$lsof" -a -p "$pid" -d cwd -Fn 2>/dev/null | sed -n 's/^n//p' | head -1)"
      case "$cwd" in "$data"|"$data"/*) echo "the old board listens on port $port (pid $pid)"; found=0 ;; esac
    done
  done
  if "$pg" -f "pocketbase serve .*--dir=$data/" >/dev/null 2>&1; then echo "PocketBase is running from the old data folder"; found=0; fi
  return $found
}

# ── folders ─────────────────────────────────────────────────────────────────
# Rename KS_FLOW_ / KSFLOW_ → KEEL_BOARD_ and KS_ → KEEL_ at the start of a line.
mig_rename_keys() { # file
  local f="$1" tmp
  grep -Eq '^[[:space:]]*(export[[:space:]]+)?(KS_|KSFLOW_)' "$f" 2>/dev/null || return 0
  tmp="$f.mig.$$"
  sed -E -e 's/^([[:space:]]*(export[[:space:]]+)?)KS_FLOW_/\1KEEL_BOARD_/' \
    -e 's/^([[:space:]]*(export[[:space:]]+)?)KSFLOW_/\1KEEL_BOARD_/' \
    -e 's/^([[:space:]]*(export[[:space:]]+)?)KS_/\1KEEL_/' "$f" >"$tmp" && cat "$tmp" >"$f"
  rm -f "$tmp"
}

# Files under $1 that $2 does not have (a file or a symlink), as paths relative to $1.
mig_missing() { # old new [skip-rel]
  local rel
  while IFS= read -r rel; do
    rel="${rel#"$1"/}"
    [ "$rel" = "${3:-}" ] && continue
    if [ -e "$2/$rel" ] || [ -L "$2/$rel" ]; then continue; fi
    printf '%s\n' "$rel"
  done < <(find "$1" \( -type f -o -type l \) 2>/dev/null)
}
# Move what $2 lacks out of $1; what it has stays in $1 (reported). Then drop
# $1's empty folders.
mig_merge_dir() { # old new [skip-rel]
  local old="$1" new="$2" rel
  while IFS= read -r rel; do
    rel="${rel#"$old"/}"
    [ "$rel" = "${3:-}" ] && continue
    if [ -e "$new/$rel" ] || [ -L "$new/$rel" ]; then
      mig_left "$(mig_tilde "$old/$rel") stays: $(mig_tilde "$new/$rel") exists and wins (compare, then delete the old one)"
    else
      mkdir -p "$(dirname "$new/$rel")" && mv "$old/$rel" "$new/$rel" || return 1
    fi
  done < <(find "$old" \( -type f -o -type l \) 2>/dev/null)
  find "$old" -depth -type d -empty -delete 2>/dev/null
  return 0
}

# Move a folder to its new name, or merge it in when that exists.
mig_dir() { # old new
  local old="$1" new="$2"
  [ -d "$old" ] && [ ! -L "$old" ] || return 0
  if [ ! -e "$new" ]; then
    mig_step "move $(mig_tilde "$old") → $(mig_tilde "$new")" mig_mv "$old" "$new"
  else
    mig_step "merge $(mig_tilde "$old") into $(mig_tilde "$new") ($(mig_missing "$old" "$new" | wc -l | tr -d ' ') file(s) it lacks; nothing overwritten)" mig_merge_dir "$old" "$new"
  fi
}
mig_mv() { mkdir -p "$(dirname "$2")" && mv "$1" "$2"; }

# The KEY=VALUE lines of $1 whose key $2 lacks (or has empty) are added to $2.
# Returns 1 when a key has another value there: the new one wins, $1 stays.
mig_merge_env() { # src dst
  local src="$1" dst="$2" tmp line key a b conflict=0 t2
  [ -f "$src" ] || return 0
  tmp="$src.mig.$$"; cp "$src" "$tmp" && mig_rename_keys "$tmp"
  [ -f "$dst" ] || { : >"$dst" && chmod 600 "$dst"; }
  while IFS= read -r line || [ -n "$line" ]; do
    key="$(printf '%s\n' "$line" | sed -nE 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=.*/\2/p')"
    [ -n "$key" ] || continue
    a="$(ksc_file_value "$key" "$tmp")" || continue   # nothing set in the old file
    if grep -Eq "^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*=" "$dst"; then
      if b="$(ksc_file_value "$key" "$dst")"; then
        [ "$a" = "$b" ] || conflict=1
        continue
      fi
      t2="$dst.mig.$$"   # an empty value counts as unset: that line goes, the old one comes
      grep -Ev "^[[:space:]]*(export[[:space:]]+)?$key[[:space:]]*=" "$dst" >"$t2"; cat "$t2" >"$dst"; rm -f "$t2"
    fi
    [ -s "$dst" ] && [ "$(tail -c1 "$dst" | wc -l | tr -d ' ')" = 0 ] && echo >>"$dst"
    printf '%s\n' "$line" >>"$dst"
  done <"$tmp"
  rm -f "$tmp"
  if [ "$conflict" = 1 ]; then
    mig_left "$(mig_tilde "$src") stays: some of its keys have another value in $(mig_tilde "$dst"), which wins"
    return 0
  fi
  rm -f "$src"
}

# A config folder (~/.config/ks, ~/.config/ks-try): ks.env becomes keel.env, KS_ keys KEEL_.
mig_config_real() { # old new
  local old="$1" new="$2" f
  if [ ! -e "$new" ]; then
    mig_mv "$old" "$new" || return 1
    if [ -f "$new/ks.env" ] && [ ! -e "$new/keel.env" ]; then mv "$new/ks.env" "$new/keel.env" || return 1; fi
  else
    mig_merge_env "$old/ks.env" "$new/keel.env" || return 1
    mig_merge_dir "$old" "$new" ks.env || return 1
  fi
  for f in "$new"/*.env; do [ -f "$f" ] && mig_rename_keys "$f"; done
  return 0
}
mig_config() { # old new
  local old="$1" new="$2" what
  [ -d "$old" ] && [ ! -L "$old" ] || return 0
  if [ -e "$new" ]; then what="merge $(mig_tilde "$old") into $(mig_tilde "$new") (keel.env gets the keys it lacks; nothing overwritten)"
  else what="move $(mig_tilde "$old") → $(mig_tilde "$new") (ks.env → keel.env, KS_ keys → KEEL_)"; fi
  mig_step "$what" mig_config_real "$old" "$new"
}

# The board's data folder: every .env in it gets the new key names.
mig_data_real() { # old new
  local f
  if [ ! -e "$2" ]; then mig_mv "$1" "$2" || return 1; else mig_merge_dir "$1" "$2" || return 1; fi
  while IFS= read -r f; do mig_rename_keys "$f"; done < <(find "$2" -maxdepth 2 -name .env -type f 2>/dev/null)
  return 0
}
mig_data() {
  local old new root="$HOME/.claude/plugins/data" l t
  old="$(mig_old_data_root)"; new="$root/keel-board"
  if [ -d "$old" ] && [ ! -L "$old" ]; then
    if [ -e "$new" ]; then mig_step "merge $(mig_tilde "$old") into $(mig_tilde "$new") (what it lacks; nothing overwritten)" mig_data_real "$old" "$new"
    else mig_step "move $(mig_tilde "$old") → $(mig_tilde "$new") (KS_ keys in its .env → KEEL_)" mig_data_real "$old" "$new"; fi
  fi
  # Links bootstrap left at old per-repo names, pointing into the old folder: the
  # new board never uses them.
  for l in "$root"/*; do
    [ -L "$l" ] || continue
    t="$(readlink "$l")"
    case "$t" in /*) ;; *) t="$root/$t" ;; esac
    t="${t%/}"
    case "$t" in "$(mig_old_data_root)"|"$(mig_old_data_root)"/*) mig_step "remove the link $(mig_tilde "$l") (it points into the old data folder)" rm -f "$l" ;; esac
  done
}

# ── folder paths inside settings values ─────────────────────────────────────
# A value that names an old folder (FIRESTORE_CREDENTIALS=~/.config/ks/key.json,
# GCS_CREDENTIALS, ...) keeps pointing at where the file was: it is rewritten to
# the new folder, in the form it was written in (absolute, ~/, $HOME/, ${HOME}/).
# Only whole path segments match (.config/ks, then /, a quote, a space or the end:
# never .config/ks-try or plugins/data/ks-flow-karmasuite); comments and keys stay.
MIG_PATH_MAP=".config/ks-try .config/keel-try
.config/ks .config/keel
.claude/plugins/data/ks-flow .claude/plugins/data/keel-board
.claude/ks-time .claude/keel-time"
mig_paths_sed() { # [keys] → the sed -E script, one command per line: rewrite (every rule in one loop until nothing changes), or with -n the keys of the lines it would change
  local h q pre bnd o n
  h="$(printf '%s' "$HOME" | sed -e 's/[]\/$*.^|[(){}+?]/\\&/g')"
  q="'"
  h="(~|\\\$HOME|\\\$\\{HOME\\}|$h)"
  pre='(^|[=:"'"$q"'[:space:]])'
  bnd='(\/|"|'"$q"'|[[:space:]]|$)'
  printf '%s\n' '/^[[:space:]]*(export[[:space:]]+)?[A-Za-z_][A-Za-z0-9_]*[[:space:]]*=/{'
  [ "${1:-}" = keys ] || printf '%s\n' ':a'
  while read -r o n; do
    o="$(printf '%s' "$o" | sed -e 's/[./]/\\&/g')"; n="$(printf '%s' "$n" | sed -e 's/[/]/\\&/g')"
    printf 's/%s%s\\/%s%s/\\1\\2\\/%s\\3/\n' "$pre" "$h" "$o" "$bnd" "$n"
  done <<<"$MIG_PATH_MAP"
  if [ "${1:-}" = keys ]; then
    printf '%s\n' 't k' 'b' ':k' 's/^[[:space:]]*(export[[:space:]]+)?([A-Za-z_][A-Za-z0-9_]*)[[:space:]]*=.*/\2/p' '}'
  else printf '%s\n' 'ta' '}'; fi
}
# The settings files that can hold such a value; $1 = old: the places before the moves.
mig_paths_files() { # [old]
  local f g d roots
  if [ "${1:-}" = old ]; then roots=("$HOME/.config/ks" "$HOME/.config/ks-try"); d="$HOME/.claude/plugins/data/ks-flow"
  else roots=("$(ksc_dir)" "$HOME/.config/keel-try"); d="$HOME/.claude/plugins/data/keel-board"; fi
  for f in "${roots[@]}"; do
    for g in "$f"/*.env; do [ -f "$g" ] && [ ! -L "$g" ] && printf '%s\n' "$g"; done
  done
  [ -d "$d" ] && [ ! -L "$d" ] && find "$d" -maxdepth 2 -name .env -type f 2>/dev/null
  return 0
}
mig_paths_apply() { # file → its text, rewritten, on stdout; with "keys": the keys of the lines it would change
  local args=() l
  while IFS= read -r l; do args+=(-e "$l"); done < <(mig_paths_sed "${2:-}")
  if [ "${2:-}" = keys ]; then sed -nE "${args[@]}" "$1"; else sed -E "${args[@]}" "$1"; fi
}
mig_paths_keys() { mig_paths_apply "$1" keys 2>/dev/null; return 0; } # never a value
mig_paths_real() {
  local f tmp
  while IFS= read -r f; do
    tmp="$f.mig.$$"
    mig_paths_apply "$f" >"$tmp" || { rm -f "$tmp"; return 1; }
    cmp -s "$tmp" "$f" || cat "$tmp" >"$f" || { rm -f "$tmp"; return 1; }
    rm -f "$tmp"
  done < <(mig_paths_files)
  return 0
}
mig_paths() {
  local f k n=0 keys=""
  while IFS= read -r f; do
    k="$(mig_paths_keys "$f")"
    [ -n "$k" ] || continue
    n=$((n + 1)); keys="$keys$k"$'\n'
  done < <(mig_paths_files; [ "$MIG_DRY" = 1 ] && mig_paths_files old)
  [ "$n" -gt 0 ] || return 0
  keys="$(printf '%s' "$keys" | awk 'NF && !s[$0]++' | head -3 | sed 's/$/, /' | tr -d '\n')"
  mig_step "rewrite paths to the old folders in $n settings file(s) (e.g. ${keys%, })" mig_paths_real
}

# ── launchd ─────────────────────────────────────────────────────────────────
mig_launchd_real() { # label
  local lc="${KEEL_LAUNCHCTL_BIN:-launchctl}"
  "$lc" print "gui/$(id -u)/$1" >/dev/null 2>&1 && { "$lc" bootout "gui/$(id -u)/$1" >/dev/null 2>&1 || true; }
  rm -f "$HOME/Library/LaunchAgents/$1.plist"
}
mig_launchd() {
  local label lc="${KEEL_LAUNCHCTL_BIN:-launchctl}"
  for label in "${MIG_LABELS[@]}"; do
    if [ -e "$HOME/Library/LaunchAgents/$label.plist" ] || "$lc" print "gui/$(id -u)/$label" >/dev/null 2>&1; then
      mig_step "remove the launchd job $label (the new board writes its own on start)" mig_launchd_real "$label"
    fi
  done
}

# ── Keychain ────────────────────────────────────────────────────────────────
mig_old_key() { # new key name → the old one
  case "$1" in KEEL_BOARD_*) echo "KS_FLOW_${1#KEEL_BOARD_}" ;; KEEL_*) echo "KS_${1#KEEL_}" ;; *) echo "$1" ;; esac
}
mig_old_ns() { if [ "$1" = keel ]; then echo ks; else echo "$1"; fi; }
mig_keychain_real() { # old-service old-account new-service new-account: copy, read back, then delete the old
  local sec old cur
  sec="$(ksc_security)"
  old="$("$sec" find-generic-password -s "$1" -a "$2" -w 2>/dev/null)" || return 1
  if [ -z "$old" ]; then mig_left "Keychain $1 $2 holds an empty value: left as it is"; return 0; fi
  if cur="$("$sec" find-generic-password -s "$3" -a "$4" -w 2>/dev/null)" && [ -n "$cur" ]; then
    if [ "$cur" != "$old" ]; then
      mig_left "Keychain $1 $2 stays: $3 $4 already holds another value, which wins"
      return 0
    fi
  else
    "$sec" add-generic-password -U -s "$3" -a "$4" -l "$3 $4" -w "$old" >/dev/null 2>&1 || return 1
    cur="$("$sec" find-generic-password -s "$3" -a "$4" -w 2>/dev/null)" || cur=""
    if [ "$cur" != "$old" ]; then   # not read back as written: the new item goes, the old one stays
      "$sec" delete-generic-password -s "$3" -a "$4" >/dev/null 2>&1
      return 1
    fi
  fi
  "$sec" delete-generic-password -s "$1" -a "$2" >/dev/null 2>&1
}
mig_keychain() {
  local sec ns key osv oak
  sec="$(ksc_security)"
  while read -r ns key; do
    osv="ks.$(mig_old_ns "$ns")"; oak="$(mig_old_key "$key")"
    "$sec" find-generic-password -s "$osv" -a "$oak" >/dev/null 2>&1 || continue
    mig_step "Keychain: $osv $oak → keel.$ns $key (copied, read back, then the old item deleted)" mig_keychain_real "$osv" "$oak" "keel.$ns" "$key"
  done < <(awk '!/^#/ && $3 == "secret" { print $1, $2 }' "$KSC_KEYS_FILE")
}

# ── projects: the master's folder, plugin entries, settings ─────────────────
mig_roots() { # the checkouts: both project lists, and the one KEEL_PROJECT_ROOT_PATH / KS_PROJECT_ROOT_PATH names
  local f v
  {
    for f in "$(ksc_dir)/projects.json" "$HOME/.config/ks/projects.json"; do
      [ -f "$f" ] && _ksp_entries "$f" | cut -f1
    done
    v="$(ksc_file_value KEEL_PROJECT_ROOT_PATH "$(ksc_dir)/keel.env" 2>/dev/null)" && ksc_expand_home "$v" && echo
    v="$(ksc_file_value KS_PROJECT_ROOT_PATH "$HOME/.config/ks/ks.env" 2>/dev/null)" && ksc_expand_home "$v" && echo
  } | awk 'NF && !seen[$0]++'
}

# The settings program: old command names → new in the sandbox excludedCommands and
# the permission rules, env KS_MOD_STATUSLINE → KEEL_MOD_STATUSLINE; with $drop the
# old plugins out of enabledPlugins. Everything else as it was.
MIG_JQ='def m: '"$MIG_CMD_MAP"';
def ren: if type == "string" then (capture("^(?<pre>(Bash\\()?)(?<cmd>[^ )]+)(?<post>.*)$")? // null) as $c
    | if $c == null then . else $c.pre + (m[$c.cmd] // $c.cmd) + $c.post end else . end;
def uniq: reduce .[] as $x ([]; if any(.[]; . == $x) then . else . + [$x] end);
(if (.sandbox.excludedCommands | type) == "array" then .sandbox.excludedCommands |= (map(ren) | uniq) else . end)
| reduce ("allow", "deny", "ask") as $k (.; if (.permissions[$k] | type) == "array" then .permissions[$k] |= (map(ren) | uniq) else . end)
| (if (.env | type) == "object" and (.env | has("KS_MOD_STATUSLINE"))
   then .env |= ((if has("KEEL_MOD_STATUSLINE") then . else . + {KEEL_MOD_STATUSLINE: .KS_MOD_STATUSLINE} end) | del(.KS_MOD_STATUSLINE)) else . end)
| (if $drop and (.enabledPlugins | type) == "object" then .enabledPlugins |= with_entries(select(.key as $k | $old | index($k) | not)) else . end)'
mig_old_ids() { local p; for p in "${MIG_OLD_PLUGINS[@]}"; do printf '"%s@karmasuite"\n' "$p"; done | jq -sc .; }
mig_settings_new() { # file drop(true|false) → the new text on stdout
  jq --argjson drop "$2" --argjson old "$(mig_old_ids)" "$MIG_JQ" "$1"
}
mig_settings_real() { # file drop backup
  local f="$1" tmp="$1.mig.$$"
  [ "$3" = 1 ] && cp "$f" "$f.bak-ks"
  mig_settings_new "$f" "$2" >"$tmp" && cat "$tmp" >"$f"
  local rc=$?; rm -f "$tmp"; return $rc
}
mig_settings() { # file drop(true|false) [backup(1)]
  local f="$1" new
  [ -f "$f" ] || return 0
  new="$(mig_settings_new "$f" "$2" 2>/dev/null)" || return 0
  [ "$(jq -S . <<<"$new")" = "$(jq -S . "$f" 2>/dev/null)" ] && return 0
  if [ "$2" = true ]; then
    mig_step "update $(mig_tilde "$f"): drop the old ks plugin entries (ks, ks-flow, ks-master, ks-browser, ks-agent-limit @karmasuite), rename old command names" mig_settings_real "$f" "$2" 0
  else
    mig_step "update $(mig_tilde "$f"): rename old command names in the sandbox and permission rules (backup: settings.json.bak-ks)" mig_settings_real "$f" "$2" 1
  fi
}

mig_projects() {
  local root wt d
  while IFS= read -r root; do
    [ -d "$root" ] || continue
    for d in "$root"/workflow/*/ks-master; do
      [ -d "$d" ] && [ ! -L "$d" ] && mig_dir "$d" "${d%/ks-master}/keel-master"
    done
    mig_settings "$root/.claude/settings.local.json" true
    while IFS= read -r wt; do
      [ -n "$wt" ] && [ "$wt" != "$root" ] && [ -d "$wt" ] && mig_settings "$wt/.claude/settings.local.json" true
    done < <(git -C "$root" worktree list --porcelain 2>/dev/null | sed -n 's/^worktree //p')
  done < <(mig_roots)
  return 0
}

# ── shims, rc file, registry ────────────────────────────────────────────────
mig_old_shims() { # the files in ~/.local/bin that carry the old shim marker
  local f
  for f in "$LOCAL_BIN"/*; do
    [ -f "$f" ] && grep -Eq '^# ks( shim|-shim v)' "$f" 2>/dev/null && printf '%s\n' "$f"
  done
  return 0
}
mig_rm_shims() { local f; while IFS= read -r f; do rm -f "$f" || return 1; done < <(mig_old_shims); return 0; }
mig_shims() {
  local n names
  n="$(mig_old_shims | wc -l | tr -d ' ')"
  [ "$n" -gt 0 ] || return 0
  names="$(mig_old_shims | xargs -n1 basename | tr '\n' ' ')"
  mig_step "remove $n old command shim(s) from ~/.local/bin (${names% }); keel-setup apply writes the new ones" mig_rm_shims
}

MIG_RC_BEGIN='# >>> ks remote-control (ks-setup remote-control) >>>'
MIG_RC_END='# <<< ks remote-control <<<'
MIG_RC_PATH='# KS plugins (ks-setup)'
mig_rc_files() { local f; for f in "$HOME/.zshrc" "$HOME/.bash_profile" "$HOME/.bashrc"; do [ -f "$f" ] && { grep -qF "$MIG_RC_BEGIN" "$f" || grep -qF "$MIG_RC_PATH" "$f"; } && printf '%s\n' "$f"; done; return 0; }
mig_rc_real() {
  local f tmp
  while IFS= read -r f; do
    tmp="$f.mig.$$"
    # The old `claude` function block goes; the PATH line keeps its place (a
    # terminal opened before apply still finds the commands) under the new comment.
    awk -v b="$MIG_RC_BEGIN" -v e="$MIG_RC_END" '
      $0 == b { skip = 1; blank = 0; next }
      skip { if ($0 == e) skip = 0; next }
      $0 == "" { if (blank) print ""; blank = 1; next }
      { if (blank) print ""; blank = 0; print }
      END { if (blank) print "" }' "$f" | sed 's/# KS plugins (ks-setup)$/# Keel plugins (keel-setup)/' >"$tmp" && cat "$tmp" >"$f"
    rm -f "$tmp"
  done < <(mig_rc_files)
  return 0
}
mig_rc() {
  local files
  files="$(mig_rc_files | while IFS= read -r f; do mig_tilde "$f"; done | tr '\n' ' ')"
  [ -n "$files" ] || return 0
  mig_step "rewrite the old KS marks in ${files% } (PATH comment; the old \`claude\` function block, if any, goes)" mig_rc_real
}

mig_registry_real() {
  local reg tmp; reg="$(mig_cfg_file plugins.json)"; tmp="$reg.mig.$$"
  jq --argjson k "$(printf '%s\n' "${MIG_OLD_PLUGINS[@]}" | jq -R . | jq -sc .)" 'delpaths([$k[] | [.]])' "$reg" >"$tmp" && cat "$tmp" >"$reg"
  local rc=$?; rm -f "$tmp"; return $rc
}
mig_cfg_file() { if [ -e "$(ksc_dir)/$1" ]; then echo "$(ksc_dir)/$1"; else echo "$HOME/.config/ks/$1"; fi; }
mig_registry() {
  local reg; reg="$(mig_cfg_file plugins.json)"
  [ -f "$reg" ] || return 0
  jq -e --argjson k "$(printf '%s\n' "${MIG_OLD_PLUGINS[@]}" | jq -R . | jq -sc .)" '. as $r | type == "object" and any($k[]; . as $n | $r | has($n))' "$reg" >/dev/null 2>&1 || return 0
  mig_step "drop the old plugin names from the clone registry plugins.json (apply registers the new ones)" mig_registry_real
}

# ── the report ──────────────────────────────────────────────────────────────
mig_old_installs() { # lines "<id> <scope> <projectPath>" of old plugin entries still in Claude's registry
  local f; f="$(claude_plugins_dir)/installed_plugins.json"
  [ -f "$f" ] || return 0
  jq -r --argjson k "$(mig_old_ids)" '.plugins | objects | to_entries[] | select(.key as $i | $k | index($i))
    | .key as $id | (.value | if type == "array" then .[] else . end | objects) | "\($id) \(.scope // "user") \(.projectPath // "")"' "$f" 2>/dev/null
}
mig_report() {
  local id scope pp any=0
  if [ -n "$MIG_LEFT" ]; then say "== kept as it was (the new copy wins)"; printf '%s' "$MIG_LEFT"; fi
  while read -r id scope pp; do
    [ -n "$id" ] || continue
    [ "$any" = 0 ] && { say "== left for you: old plugin installs (keel-setup does not run claude)"; any=1; }
    case "$scope" in
      user) say "  claude plugin uninstall $id --scope user" ;;
      *) say "  (cd ${pp:-<project>} && claude plugin uninstall $id --scope $scope)" ;;
    esac
  done < <(mig_old_installs)
}

# ── the command ─────────────────────────────────────────────────────────────
mig_steps() {
  mig_launchd
  mig_config "$HOME/.config/ks" "$(ksc_dir)"
  mig_config "$HOME/.config/ks-try" "$HOME/.config/keel-try"
  mig_keychain
  mig_data
  mig_dir "$HOME/.claude/ks-time" "$HOME/.claude/keel-time"
  mig_paths
  mig_projects
  mig_settings "$SETTINGS" false
  mig_shims
  mig_rc
  mig_registry
}

mig_confirm() { # Move? [y/N], read from the terminal (KEEL_MIGRATE_TTY overrides, for tests)
  local tty="${KEEL_MIGRATE_TTY:-/dev/tty}" a=""
  printf 'Move? [y/N] '
  { read -r a <"$tty"; } 2>/dev/null || { echo; say "No terminal to ask on: run this in a terminal."; return 1; }
  case "$a" in [Yy]*) return 0 ;; *) return 1 ;; esac
}

migrate_from_ks() {
  local dry=0 a why
  for a in "$@"; do
    case "$a" in
      --dry-run) dry=1 ;;
      *) say "usage: keel-setup migrate-from-ks [--dry-run]"; return 2 ;;
    esac
  done
  if why="$(mig_running)"; then
    say "The old KS board is still running:"; printf '%s\n' "$why" | sed 's/^/  /'
    say "Stop it first (ks-flow stop, on every Mac, and close the Claude sessions there), then run this again."
    return 1
  fi
  MIG_DRY=1; MIG_N=0; MIG_ERR=0; MIG_LEFT=""
  say "== what will move (one time, this Mac)"
  mig_steps
  if [ "$MIG_N" = 0 ]; then
    say "  nothing: this Mac is already on the Keel names."
    MIG_LEFT=""; mig_report
    return 0
  fi
  say "  then: keel-setup apply (shims, registry, checkout settings); the board is not started"
  if [ "$dry" = 1 ]; then say "(dry run: nothing was changed)"; return 0; fi
  mig_confirm || { say "Nothing changed."; return 1; }
  MIG_DRY=0; MIG_N=0; MIG_LEFT=""
  say "== moving"
  mig_steps
  say "== keel-setup apply"
  "$SCRIPT_DIR/keel-setup" apply || { MIG_ERR=$((MIG_ERR + 1)); say "keel-setup apply failed: run it again by hand"; }
  mig_report
  if [ "$MIG_ERR" -gt 0 ]; then
    say "== $MIG_ERR step(s) failed (see FAILED above); fix the cause and run this again: it finishes what is left."
    return 1
  fi
  say "== done: $MIG_N step(s). Next: keel-board migrate-projects --go once (on one Mac), then keel-board start and keel-setup doctor on each."
}
