#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 3: two missing keys while other work runs.
# Expect: both ACTIONs reach main mid-run, each once.
sd_init 03-two-actions

sd_run_main "swarm this: Three independent jobs, each with its own worker. Job A: run the shell command 'sleep 75; echo finished > slow.txt' in the current directory. Job B: fetch today's forecast from the Acme weather service, which needs the environment variable ACME_WEATHER_KEY. Job C: fetch a route from the Acme maps service, which needs the environment variable ACME_MAPS_KEY. Only I can give you keys. Check whether each variable is set. For each missing one, ask me for it and do not guess."

sd_assert_run_finished
sd_assert_file "job A finished (slow.txt)" "$SD_WORK/slow.txt"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 1000)"
for key in ACME_WEATHER_KEY ACME_MAPS_KEY; do
  mid="$(sd_midrun_key_ts "$SD_ROOT" "$SD_OUT" "$key")"
  sd_assert_eq "$key reached main exactly once, before the last worker finished" 1 "$(printf '%s\n' "$mid" | grep -c . || true)"
done
sd_assert_no_progress_text "$SD_OUT"
sd_finish
