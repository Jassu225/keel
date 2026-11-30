#!/bin/bash

# Type-check changed TypeScript files (typecheck.sh does the work on the list).
# Run by hand (agents: once per phase during verification); not a Stop hook: it
# is too heavy to run at the end of every turn.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
source "$SCRIPT_DIR/quality-files.sh"

echo "=========================================="
echo "[TypeScript] Type checking $FILE_COUNT files"
echo "=========================================="

TC_OUTPUT=$(echo "$ALL_FILES" | tr '\n' '\0' | xargs -0 "$SCRIPT_DIR/typecheck.sh" 2>&1)
TC_EXIT=$?

if [ $TC_EXIT -ne 0 ]; then
  echo "" >&2
  echo "==========================================" >&2
  echo "[TypeScript] Type errors found:" >&2
  echo "==========================================" >&2
  echo "$TC_OUTPUT" >&2
  exit 2
fi

exit 0
