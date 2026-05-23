#!/usr/bin/env bash
# Roda toda a test suite do JARVIS.
# Uso: ./tests/run-all.sh   (ou bash tests/run-all.sh)

set -u
cd "$(dirname "$0")/.."

C_GREEN='\033[0;32m'
C_RED='\033[0;31m'
C_YELLOW='\033[1;33m'
C_RESET='\033[0m'

pass=0
fail=0

run() {
  local name="$1"; shift
  printf "→ %s ... " "$name"
  if "$@" > /tmp/jarvis-test-$$.log 2>&1; then
    printf "${C_GREEN}OK${C_RESET}\n"
    pass=$((pass + 1))
  else
    printf "${C_RED}FAIL${C_RESET}\n"
    cat /tmp/jarvis-test-$$.log | sed 's/^/    /'
    fail=$((fail + 1))
  fi
  rm -f /tmp/jarvis-test-$$.log
}

echo "== Syntax checks =="
run "node server.js"     node --check server.js
run "node launcher/main" node --check launcher/main.js
run "node launcher/upd"  node --check launcher/updater.js
run "node pet/main"      node --check pet/main.js
run "node gen-pdf"       node --check system/gen-pdf.cjs

echo
echo "== Python compile =="
run "python compile"     python3 -m unittest tests.test_python_scripts -k ScriptCompileTests -q

echo
echo "== Node smoke =="
run "server smoke"       node --test tests/server-smoke.test.cjs
run "server unit"        node --test tests/server.test.js

echo
echo "== Python smoke =="
run "screenshot.py info" python3 -m unittest tests.test_python_scripts.ScreenshotTests -q
run "file-index"         python3 -m unittest tests.test_python_scripts.FileIndexTests -q
run "ui-automation"      python3 -m unittest tests.test_python_scripts.UIAutomationTests -q

if [[ "$(uname)" == "Darwin" ]]; then
  echo
  echo "== macOS AX =="
  run "ax_macos"         python3 -m unittest tests.test_ax_macos -q
  run "ax integration"   python3 -m unittest tests.test_python_scripts.AxMacosUiAutomationIntegration -q
fi

echo
echo "─────────────────────"
printf "PASS: ${C_GREEN}%d${C_RESET}   FAIL: ${C_RED}%d${C_RESET}\n" "$pass" "$fail"

[[ $fail -eq 0 ]] || exit 1
