#!/usr/bin/env bash
# Pre-reload gate for the Mentat plugin.
#
# Orca loads a development plugin straight from its folder, so a slip in
# the working tree (for example an undefined identifier in activate())
# takes the running supervisor clock down. Run this before reloading or
# merging into the folder Orca has loaded. It never talks to the Orca app:
# every step runs on this machine against the files in this folder.
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."

fail=0
step() { printf '\n== %s\n' "$1"; }

step 'Manifest'
orca plugin validate . || fail=1

step 'Syntax of panel and editor scripts'
for file in panel/*.js editor/*.js; do
  case "$file" in *.test.js) continue ;; esac
  node --check "$file" || fail=1
done

step 'Tests (these also load src/worker.ts and call activate())'
orca plugin test . || fail=1

if [ "$fail" -ne 0 ]; then
  printf '\nFAILED: do not reload the plugin from this folder.\n' >&2
  exit 1
fi
printf '\nOK: safe to reload.\n'
