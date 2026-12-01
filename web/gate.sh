#!/usr/bin/env bash
# Deploy gate (docs/WEB.md "Security checklist"): every local check must pass. Usage: web/gate.sh [image-tag]
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
cd "$ROOT/web"
echo "== type check";        npx tsc --noEmit
echo "== build table card";  node src/cards/build.mjs
echo "== engine settings come from the user context only (process.env holds deployment secrets)"
! grep -rnE "process\.env[.[]" src/engine src/tools || { echo "engine/tools read process.env"; exit 1; }
echo "== web tests";         node --test test/*.test.ts > "$TMP/web.log" 2>&1 || { tail -40 "$TMP/web.log"; exit 1; }
grep -E "^ℹ (pass|fail|skipped)" "$TMP/web.log"
cd "$ROOT"
echo "== python unit tests"; python3 -m unittest discover -s tests -p "test_unit*.py" 2>&1 | tail -1
python3 tests/test_issue_tools.py > /dev/null 2>&1 || { echo "issue tool tests failed"; exit 1; }
echo "== hygiene (every tracked file)"
git checkout-index -a --prefix="$TMP/tree/"
python3 tests/test_hygiene.py --root "$TMP/tree" 2>&1 | tail -1
echo "== privacy scan (TS; names file, line and rule, never the private term)"
node web/src/hygiene.ts --root "$TMP/tree"
if [ "${1:-}" != "" ]; then
  echo "== image contents ($1)"
  docker run --rm --entrypoint sh "$1" -c 'cd /app && find . -path ./web/node_modules -prune -o -print' > "$TMP/files.txt"
  if grep -E '(^|/)(\.env|\.token_cache\.json)$|^\./(local|out)(/|$)' "$TMP/files.txt"; then echo "FORBIDDEN FILES IN IMAGE"; exit 1; fi
  echo "image clean ($(wc -l < "$TMP/files.txt") files)"
fi
echo "GATE PASSED"
