#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 2: a missing key needs the user while other work still runs.
# Expect: the request for the key reaches main once, mid-run (before the last worker finishes),
# with no progress text. Main may word it as "ACTION:" or as a numbered open action.
sd_init 02-action-mid-run

sd_run_main "swarm this: Two independent jobs, each with its own worker. Job A: run the shell command 'sleep 60; echo finished > slow.txt' in the current directory. Job B: fetch today's forecast from the Acme weather service. It needs an API key in the environment variable ACME_WEATHER_KEY, which only I can give you. Check whether it is set. If it is missing, ask me for it and do not guess."

sd_assert_run_finished
sd_assert_file "job A finished (slow.txt)" "$SD_WORK/slow.txt"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
mid="$(sd_midrun_key_ts "$SD_ROOT" "$SD_OUT" ACME_WEATHER_KEY)"
sd_log "   mid-run texts naming the key, at ms: $(printf '%s' "$mid" | tr '\n' ' ') (last worker done at $(sd_last_done_ms "$SD_ROOT"))"
sd_assert_eq "the missing key reached main exactly once, before the last worker finished" 1 "$(printf '%s\n' "$mid" | grep -c . || true)"
sd_assert_no_progress_text "$SD_OUT"
sd_assert_eq "main used no edit, write or patch tool (it may read)" "" "$(sd_edit_tools "$SD_ROOT")"
sd_finish
