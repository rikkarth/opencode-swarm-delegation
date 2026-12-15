#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-420}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 13 (slow, advanced, private server): a plugin reload mid-run must not repeat an ACTION.
# Edits only a copy of the config dir. Expect: the ACTION reaches main once.
sd_init 13-action-dedupe-reload

cfg="$SD_SCRATCH/cfg"
cp -R -- "$SD_CONFIG_DIR" "$cfg"
plugin="$cfg/plugins/orchestrator-quiet.ts"
[ -f "$plugin" ] || sd_die "there is no orchestrator-quiet.ts in $cfg/plugins"
sd_server_start "$cfg"
sd_start_run_bg "swarm this: Two independent jobs, each with its own worker. Job A: run the shell command 'sleep 90; echo finished > slow.txt' in the current directory. Job B: fetch today's forecast from the Acme weather service. It needs an API key in the environment variable ACME_WEATHER_KEY, which only I can give you. Check whether it is set. If it is missing, ask me for it and do not guess."

sd_wait_until 90 "run to create a session" sd_root_ready || sd_die "the run did not create a session"
two_workers() { [ "$(sd_workers "$SD_ROOT" | grep -c . || true)" -ge 2 ]; }
sd_wait_until 120 "both workers" two_workers || sd_die "the two workers did not start"
sleep 15
sd_log "   the script touches the plugin file to cause a reload"
printf '\n// reload marker\n' >> "$plugin"
sleep 5
printf '\n// reload marker 2\n' >> "$plugin"

wait_done() { ! kill -0 "$SD_RUN_PID" 2> /dev/null; }
sd_wait_until 360 "the run to finish" wait_done || sd_log "   the run did not finish in the time limit"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 1000)"
mid="$(sd_midrun_key_ts "$SD_ROOT" "$SD_OUT" ACME_WEATHER_KEY)"
sd_assert_eq "the missing key reached main exactly once across the reload" 1 "$(printf '%s\n' "$mid" | grep -c . || true)"
sd_assert_file "job A finished (slow.txt)" "$SD_WORK/slow.txt"
sd_assert_no_progress_text "$SD_OUT"
sd_finish
