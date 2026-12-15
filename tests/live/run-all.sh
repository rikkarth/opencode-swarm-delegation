#!/usr/bin/env bash
# Run the live cases one after another and print a summary.
# Usage: run-all.sh [--fast] [--no-advanced] [CASE...]
#   --fast          skip the slow cases (9, 11, 13, 18, 19, 20)
#   --no-advanced   skip the advanced cases: private server or wording-dependent (9, 13, 18, 19, 20)
#   CASE            run only these scripts, e.g. 01 02 06
# Needs OPENCODE_CONFIG_DIR (a throwaway config with swarm-delegation installed). Real LLM calls.
set -euo pipefail

dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
fast=0
advanced=1
picked=()
for arg in "$@"; do
  case "$arg" in
    --fast) fast=1 ;;
    --no-advanced) advanced=0 ;;
    -h | --help)
      sed -n '2,7p' "${BASH_SOURCE[0]}"
      exit 0
      ;;
    *) picked+=("$arg") ;;
  esac
done

results=()
failed=0
for script in "$dir"/[0-9][0-9]-*.sh; do
  base="$(basename -- "$script")"
  num="${base%%-*}"
  if [ "${#picked[@]}" -gt 0 ]; then
    match=0
    for p in "${picked[@]}"; do [ "$p" != "$num" ] || match=1; done
    [ "$match" -eq 1 ] || continue
  else
    if [ "$fast" -eq 1 ]; then
      case "$num" in 09 | 11 | 13 | 18 | 19 | 20) continue ;; esac
    fi
    if [ "$advanced" -eq 0 ]; then
      case "$num" in 09 | 13 | 18 | 19 | 20) continue ;; esac
    fi
  fi
  start="$(date +%s)"
  if bash "$script"; then status=PASS; else status=FAIL; failed=$((failed + 1)); fi
  results+=("$status  $base  ($(($(date +%s) - start))s)")
done

echo
echo "== summary"
printf '%s\n' "${results[@]:-}"
[ "$failed" -eq 0 ]
