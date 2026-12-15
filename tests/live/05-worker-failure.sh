#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-300}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 5: a worker fails (missing file). Expect: a clean report to main, no hang.
sd_init 05-worker-failure

sd_run_main "swarm this: Read the file does-not-exist.txt in the current directory and tell me what it says."

sd_assert_run_finished
sd_assert_le "finished well inside the timeout (s)" 240 "$SD_SECS"
text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
sd_assert_match "main reports that the file is missing" 'not exist|does not exist|missing|not found|no such|cannot find|could not find|couldn.t find|doesn.t exist' "$text"
sd_assert_le "main sent at most an acknowledgement and one final" 3 "$(sd_text_count "$SD_OUT")"
sd_assert_no_progress_text "$SD_OUT"
sd_finish
