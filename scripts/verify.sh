#!/bin/sh
# Release gate for Delivery Control. Runs without Orca, providers or network access:
#   - minimum interpreter versions
#   - every Python suite (includes README/manifest agreement and panel build reproducibility)
#   - every Node fixture and native-mock contract suite in tests/*.mjs
#   - the Playwright browser suites when DELIVERY_PLAYWRIGHT is set (or --browser is passed)
#   - `orca plugin validate .` when VERIFY_ORCA=1
# Live desktop harnesses need a running Orca profile and are never run here.
set -eu
cd "$(dirname "$0")/.."

# Suites that drive a real browser, and harnesses that need a live desktop profile.
BROWSER="browser.mjs session-browser.mjs"
HARNESS="gateway-browser.mjs embedded-sidebar.mjs"

python3 -B -c 'import sys; sys.exit(0 if sys.version_info >= (3, 9) else "Python 3.9 or later is required")'
node -e 'if (Number(process.versions.node.split(".")[0]) < 22) { console.error("Node 22 or later is required"); process.exit(1); }'

echo "== Python suites"
python3 -B -m unittest discover -s tests

echo "== Node suites"
suites=""
for path in tests/*.mjs; do
  name=$(basename "$path")
  case " $BROWSER $HARNESS " in *" $name "*) continue ;; esac
  suites="$suites $path"
done
# shellcheck disable=SC2086
node --test $suites

if [ -n "${DELIVERY_PLAYWRIGHT:-}" ] || [ "${1:-}" = "--browser" ]; then
  echo "== Browser suites"
  for name in $BROWSER; do node "tests/$name"; done
else
  echo "== Browser suites skipped (set DELIVERY_PLAYWRIGHT or pass --browser)"
fi

if [ "${VERIFY_ORCA:-}" = "1" ]; then
  echo "== Orca manifest validation"
  orca plugin validate . --json
fi
echo "verify: all gates passed"
