# lib/gitlink-guard.sh — the nested-repo guard (docs/codex-worktree-git-plan.md, section 6). Source it.
#
# A sandboxed session can `git init` a repository inside its worktree, set core.fsmonitor (or a
# filter, core.hooksPath) in that repository's own .git/config and `git add` it: the worktree's
# index gets a gitlink (mode 160000), and the next `git status` outside the sandbox runs that
# command. Keel knows no project, so the rule is not "no gitlinks" but "no gitlink this branch
# added".
#
#   kgg_bad_gitlinks [-z] <checkout>   the checkout's index entries with mode 160000 that are not
#                                      allowed, one path per line (-z: NUL-ended); nothing when none
#   kgg_nested_repos [-z] <checkout>   untracked folders that hold a .git (walks the tree)
#   kgg_unstage <checkout> <path>…     git update-index --force-remove: the folder and any commit
#                                      that has the entry stay; 1 when one could not be removed. When
#                                      update-index fails (the worktree's git dir is writable from the
#                                      sandbox: a session can hold index.lock there or chmod it), the
#                                      guard, which runs outside the sandbox, makes the git dir
#                                      writable, runs update-index on a copy of the index in
#                                      ${TMPDIR:-/tmp} (GIT_INDEX_FILE) and moves the copy over the
#                                      index; an index.lock is left where it is
#   kgg_guard <checkout>               unstages every bad gitlink and prints what it did (nothing
#                                      when there was none); 1 when a path is still staged after
#                                      that (KGG_STUCK: the first such path), else 0
#   kgg_report <checkout>              prints a line per untracked nested repository (nothing when
#                                      none)
#
# A gitlink is allowed only when (a) the main checkout's index has one at the same path (in a
# linked worktree; <common>/index is not writable from the sandbox, unlike the refs), and (b)
# <path>/.git is missing or a gitfile whose target is under <common>/modules (a real submodule: a
# repository of the session's own has a .git folder). In the main checkout itself only (b) counts:
# its index is the one a session writes.
#
# Reads only: ls-files (both indexes) and a stat of each gitlink's .git, never status or diff.
# Every git call runs from the checkout's top, without GIT_DIR, GIT_INDEX_FILE, GIT_WORK_TREE and
# GIT_COMMON_DIR, with optional locks off and core.fsmonitor, core.hooksPath and submodule.recurse
# overridden (update-index runs post-index-change from a hooks folder in the tree otherwise).
# macOS /bin/bash 3.2: no mapfile, no associative arrays; paths may hold spaces, so -z output.
# Every function returns 0 unless it says otherwise (kgg_unstage and kgg_guard say), so a caller under
# `set -e` goes on.

# kgg__git <dir> <git args…>: git, run from <dir>, with nothing of the caller's git environment (but
# KGG_INDEX_FILE, when set, as GIT_INDEX_FILE: kgg__unstage_copy's).
KGG_INDEX_FILE=""
kgg__git() {
  local d="$1"
  shift
  (
    cd "$d" 2>/dev/null || exit 1
    exec env -u GIT_DIR -u GIT_INDEX_FILE -u GIT_WORK_TREE -u GIT_COMMON_DIR GIT_OPTIONAL_LOCKS=0 \
      ${KGG_INDEX_FILE:+"GIT_INDEX_FILE=$KGG_INDEX_FILE"} \
      git -c core.fsmonitor=false -c core.hooksPath=/dev/null -c submodule.recurse=false "$@" </dev/null
  )
}

# kgg__real <dir>: its physical path.
kgg__real() { (cd "$1" 2>/dev/null && pwd -P); }

# kgg__rp <dir>: sets KGG__TOP, KGG__GD, KGG__CD from git's own answers (raw); 1 when there is none.
KGG__TOP="" KGG__GD="" KGG__CD=""
kgg__rp() {
  local out
  out="$(kgg__git "$1" rev-parse --path-format=absolute --show-toplevel --absolute-git-dir --git-common-dir 2>/dev/null)" || return 1
  { IFS= read -r KGG__TOP; IFS= read -r KGG__GD; IFS= read -r KGG__CD; } <<<"$out"
  [ -n "$KGG__TOP" ] && [ -n "$KGG__GD" ] && [ -n "$KGG__CD" ]
}

# kgg__where <checkout>: sets KGG_TOP, KGG_GITDIR and KGG_COMMON (physical paths); 1 when it is no
# checkout (a bare repository, not git). A start folder inside a nested repository shows that
# repository's top: while the folder above the top is in a work tree whose index holds the top as a
# gitlink, the checkout is that outer one (a home folder that is a repository of its own does not
# count: it has no such gitlink).
KGG_TOP="" KGG_GITDIR="" KGG_COMMON=""
kgg__where() {
  local top gd cd_ up rel n=0
  kgg__rp "$1" || return 1
  top="$(kgg__real "$KGG__TOP")" && gd="$(kgg__real "$KGG__GD")" && cd_="$(kgg__real "$KGG__CD")" || return 1
  while [ $n -lt 8 ]; do
    n=$((n + 1))
    up="$(kgg__git "$top/.." rev-parse --path-format=absolute --show-toplevel 2>/dev/null)" || break
    up="$(kgg__real "$up")" || break
    [ -n "$up" ] && [ "$up" != "$top" ] || break
    rel="${top#"$up"/}"
    [ "$rel" != "$top" ] || break
    kgg__git "$up" --literal-pathspecs ls-files -s -z -- "$rel" 2>/dev/null | grep -qz '^160000 ' || break
    kgg__rp "$up" || break
    top="$(kgg__real "$KGG__TOP")" && gd="$(kgg__real "$KGG__GD")" && cd_="$(kgg__real "$KGG__CD")" || return 1
  done
  KGG_TOP="$top" KGG_GITDIR="$gd" KGG_COMMON="$cd_"
  [ -n "$KGG_TOP" ] && [ -n "$KGG_GITDIR" ] && [ -n "$KGG_COMMON" ]
}

# kgg__main_has <path>: 0 when the main checkout's index has a gitlink at exactly <path>.
kgg__main_has() {
  local rec tab=$'\t'
  while IFS= read -r -d '' rec; do
    if [ "${rec%% *}" = 160000 ] && [ "${rec#*"$tab"}" = "$1" ]; then return 0; fi
  done < <(kgg__git "$KGG_TOP" --literal-pathspecs --git-dir="$KGG_COMMON" --work-tree="$KGG_TOP" ls-files -s -z -- "$1" 2>/dev/null)
  return 1
}

# kgg__allowed <path>: 0 when this gitlink is allowed (see the top).
kgg__allowed() {
  local g="$KGG_TOP/$1/.git" t real
  if [ "$KGG_GITDIR" != "$KGG_COMMON" ]; then
    kgg__main_has "$1" || return 1
  fi
  [ ! -L "$g" ] || return 1
  [ -e "$g" ] || return 0 # a submodule not checked out
  [ -f "$g" ] || return 1 # a .git folder: a repository of its own
  t="$(head -c 4096 "$g" 2>/dev/null | sed -n '1s/^gitdir: //p')"
  [ -n "$t" ] || return 1
  case "$t" in (/*) ;; (*) t="$KGG_TOP/$1/$t" ;; esac
  real="$(kgg__real "$t")" || return 1
  case "$real" in ("$KGG_COMMON"/modules/*) return 0 ;; esac
  return 1
}

kgg_bad_gitlinks() {
  local z="" rec path tab=$'\t'
  if [ "${1-}" = -z ]; then z=1; shift; fi
  kgg__where "${1-}" || return 0
  # grep keeps the 160000 records (a path with a newline can match twice: the parse below is exact)
  while IFS= read -r -d '' rec; do
    [ "${rec%% *}" = 160000 ] || continue
    path="${rec#*"$tab"}"
    kgg__allowed "$path" && continue
    if [ -n "$z" ]; then printf '%s\0' "$path"; else printf '%s\n' "$path"; fi
  done < <(kgg__git "$KGG_TOP" ls-files -s -z 2>/dev/null | grep -z '^160000 ')
  return 0
}

kgg_nested_repos() {
  local z="" p d
  if [ "${1-}" = -z ]; then z=1; shift; fi
  kgg__where "${1-}" || return 0
  while IFS= read -r -d '' p; do
    case "$p" in (*/) ;; (*) continue ;; esac
    d="${p%/}"
    [ -e "$KGG_TOP/$d/.git" ] || [ -L "$KGG_TOP/$d/.git" ] || continue
    if [ -n "$z" ]; then printf '%s\0' "$d"; else printf '%s\n' "$d"; fi
  done < <(kgg__git "$KGG_TOP" ls-files --others --directory --no-empty-directory -z 2>/dev/null)
  return 0
}

# kgg__unstage_copy <path>: the fallback of kgg_unstage (KGG_TOP, KGG_GITDIR are set). 1 when it fails.
KGG_LOCKED=""
kgg__unstage_copy() {
  local idx="$KGG_GITDIR/index" tmp
  [ -w "$KGG_GITDIR" ] || chmod u+w "$KGG_GITDIR" 2>/dev/null
  [ -f "$idx" ] && [ ! -d "$idx" ] || return 1
  tmp="$(mktemp "${TMPDIR:-/tmp}/keel-index.XXXXXX" 2>/dev/null)" || return 1
  if cp -p "$idx" "$tmp" 2>/dev/null \
    && KGG_INDEX_FILE="$tmp" kgg__git "$KGG_TOP" update-index --force-remove -- "$1" >/dev/null 2>&1 \
    && mv -f "$tmp" "$idx" 2>/dev/null; then
    [ ! -e "$KGG_GITDIR/index.lock" ] || KGG_LOCKED="$KGG_GITDIR/index.lock"
    return 0
  fi
  rm -f "$tmp" 2>/dev/null
  return 1
}

kgg_unstage() {
  local p rc=0
  kgg__where "${1-}" || return 1
  shift
  for p in "$@"; do
    kgg__git "$KGG_TOP" update-index --force-remove -- "$p" >/dev/null 2>&1 && continue
    kgg__unstage_copy "$p" || rc=1
  done
  return $rc
}

# kgg__clean <text>: no control characters (a path is the session's to name; it ends up in a message).
kgg__clean() { printf '%s' "$1" | LC_ALL=C tr '[:cntrl:]' '?'; }

KGG_STUCK=""
kgg_guard() {
  local p any="" rc=0 told=""
  KGG_STUCK="" KGG_LOCKED=""
  while IFS= read -r -d '' p; do
    any=1
    if kgg_unstage "$1" "$p"; then
      printf 'Keel unstaged a nested git repository at %s: its own config could run commands outside the sandbox the next time git looks at this checkout.\n' "$(kgg__clean "$p")"
    else
      told=1
      printf 'Keel found a nested git repository staged at %s and could not unstage it: its own config could run commands outside the sandbox the next time git looks at this checkout. Run: git rm --cached -- <path> (after clearing any index.lock)\n' "$(kgg__clean "$p")"
    fi
  done < <(kgg_bad_gitlinks -z "$1")
  [ -z "$any" ] || printf 'Delete the folder and drop it from any commit that has it (git restore, reset or checkout would stage it again).\n'
  [ -z "$KGG_LOCKED" ] || printf 'Keel left %s in place (the session made it): git commands in this checkout refuse until it is removed, which is for you to decide.\n' "$KGG_LOCKED"
  # still staged after that? (the one that stays is named for the caller)
  while IFS= read -r -d '' p; do
    [ -n "$KGG_STUCK" ] || KGG_STUCK="$(kgg__clean "$p")"
    rc=1
  done < <(kgg_bad_gitlinks -z "$1")
  if [ $rc -ne 0 ] && [ -z "$told" ]; then printf 'Keel could not unstage %s: the nested repository stays staged here.\n' "$KGG_STUCK"; fi
  return $rc
}

kgg_report() {
  local p
  while IFS= read -r -d '' p; do
    printf 'Keel found a nested git repository at %s that is not staged: anything that runs git inside it reads its own config, which can run commands outside the sandbox. Delete the folder if it is not yours.\n' "$(kgg__clean "$p")"
  done < <(kgg_nested_repos -z "$1")
  return 0
}
