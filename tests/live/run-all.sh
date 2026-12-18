#!/usr/bin/env bash
# Run the live cases one after another and print a summary.
# Usage: run-all.sh [--fast] [--no-advanced] [--with-opus-only] [CASE...]
#   --fast          skip the slow cases (9, 11, 13, 18, 19, 20)
#   --no-advanced   skip the advanced cases: private server or wording-dependent (9, 13, 18, 19, 20)
#   --with-opus-only  also run the advanced, Opus-only cases (20). A run without this flag skips them.
#   CASE            run only these scripts, e.g. 01 02 06
# Cases 21 and 22 (divisions: one orchestrator for one request or for two requests) and case 23
# (finish the chain of a branch landing, on a local bare repo) are plain scripted cases: no flag
# skips them. Case 22 has two turns, like case 08.
# Needs OPENCODE_CONFIG_DIR (a throwaway config with swarm-delegation installed). Real LLM calls.
set -euo pipefail

dir="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"
fast=0
advanced=1
opus_only=0
picked=()
for arg in "$@"; do
  case "$arg" in
    --fast) fast=1 ;;
    --no-advanced) advanced=0 ;;
    --with-opus-only) opus_only=1 ;;
    -h | --help)
      sed -n '2,11p' "${BASH_SOURCE[0]}"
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
    # advanced, Opus-only: these cases pass live only with the orchestrator on an Opus model at
    # high effort (claude-agent/opus#xhigh). A default run skips them. Name a case to run it alone.
    if [ "$opus_only" -eq 0 ]; then
      case "$num" in 20) continue ;; esac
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
