#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-120}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 7: a trivial question that needs no tool. Expect: main answers directly, no tools, no orchestrator.
sd_init 07-trivial-question

sd_run_main "What is 2+2? Reply with the number only."

sd_assert_run_finished
text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts: $text"
sd_assert_match "main answers 4" '(^|[^0-9])4([^0-9]|$)' "$text"
sd_assert_eq "main made no tool calls" 0 "$(sd_tool_calls "$SD_ROOT" | grep -c . || true)"
sd_assert_eq "no child sessions were created" 0 "$(sd_tree "$SD_ROOT" | grep -c . || true)"
sd_finish
