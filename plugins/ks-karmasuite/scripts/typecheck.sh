#!/bin/bash
# KarmaSuite's type check: checks only the files given as arguments,
# repo-relative, run from the checkout root by quality-typecheck.sh. tsc cannot take a file list together with a
# project, so a temporary tsconfig in apps/www extends the real one and includes
# only these files.
[ $# -gt 0 ] || exit 0
PROJECT_ROOT="$PWD"
TEMP_TSCONFIG="$PROJECT_ROOT/apps/www/.tsconfig.quality-check.json"

# Paths relative to apps/www
FILES_JSON=$(printf '../../%s\n' "$@" | jq -R -s -c 'split("\n") | map(select(length > 0))')

cat > "$TEMP_TSCONFIG" << JSON
{
  "extends": "./tsconfig.json",
  "include": $FILES_JSON
}
JSON

TSC_OUTPUT=$(pnpm tsc --noEmit --project "$TEMP_TSCONFIG" 2>&1)
TSC_EXIT=$?
rm -f "$TEMP_TSCONFIG"
[ $TSC_EXIT -ne 0 ] || exit 0

# tsc follows imports, so it also reports errors in files that were not
# changed: keep only the lines about the files asked for.
FOUND=0
while IFS= read -r line; do
  for file in "$@"; do
    if [[ "$line" == *"$file"* ]]; then
      printf '%s\n' "$line"
      FOUND=1
      break
    fi
  done
done <<< "$TSC_OUTPUT"
[ "$FOUND" = 0 ] || exit 1
exit 0
