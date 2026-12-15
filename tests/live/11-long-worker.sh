#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-720}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 11 (slow, about 4 min): a worker runs a command for 150 s.
# Expect: no progress text reaches main, no timeout, one report.
sd_init 11-long-worker

sd_run_main "swarm this: Have a worker run the shell command 'sleep 150; echo done > long.txt' in the current directory and confirm when it is finished."

sd_assert_run_finished
sd_assert_file "long.txt written" "$SD_WORK/long.txt"
sd_assert_ge "the run took at least the sleep (s)" 150 "$SD_SECS"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
sd_assert_le "main sent at most an acknowledgement and one final" 3 "$(sd_text_count "$SD_OUT")"
sd_assert_no_progress_text "$SD_OUT"
sd_assert_nomatch "nothing timed out" 'timed out|timeout' "$(sd_all_text "$SD_OUT")"
sd_finish
