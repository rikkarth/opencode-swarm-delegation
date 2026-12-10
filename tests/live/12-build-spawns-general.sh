#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 12: the built-in build agent can still start a general subagent.
sd_init 12-build-spawns-general

# Run the build agent directly (not main). Later --agent flags override the default.
sd_run_main "Use a general subagent (the subagent tool) to write the word hello into hello.txt in the current directory, then confirm." --agent build

sd_assert_run_finished
sd_assert_file "hello.txt written" "$SD_WORK/hello.txt"
kids="$(sd_tree "$SD_ROOT")"
sd_log "   tree: $(printf '%s\n' "$kids" | cut -d'|' -f2-4 | tr '\n' ' ')"
sd_assert_match "a general child session exists" '\|general\|' "$kids"
sd_finish
