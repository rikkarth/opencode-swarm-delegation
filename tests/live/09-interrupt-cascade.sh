#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-300}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 9 (slow, advanced, private server): interrupting the orchestrator stops its workers.
# Expect: no descendant stays active, no new worker starts, no orphan keeps running.
sd_init 09-interrupt-cascade

sd_server_start
sd_start_run_bg "swarm this: Run three independent workers in parallel. Each one runs the shell command 'sleep 120; touch finished-N' (N = 1, 2, 3, one per worker) in the current directory. Report when all are done."

sd_wait_until 90 "run to create a session" sd_root_ready || sd_die "the run did not create a session"
workers_running() { [ "$(sd_workers "$SD_ROOT" | grep -c . || true)" -ge 3 ]; }
sd_wait_until 120 "three workers" workers_running || sd_die "the three workers did not start"
orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
sd_check_id "$orch"
sd_log "   the workers started. The script now interrupts orchestrator $orch"

before="$(sd_workers "$SD_ROOT" | grep -c . || true)"
sd_http POST "/api/session/$orch/interrupt" -o /dev/null
sleep 5
active="$(sd_http GET /api/session/active | grep -o 'ses_[A-Za-z0-9]*' | sort -u || true)"
still=""
for id in $(sd_tree "$SD_ROOT" | cut -d'|' -f1); do
  if grep -qx "$id" <<< "$active"; then still="$still $id"; fi
done
sd_assert_eq "no descendant session is still active after the interrupt" "" "${still# }"
sleep 10
after="$(sd_workers "$SD_ROOT" | grep -c . || true)"
sd_assert_eq "no new worker was started after the interrupt" "$before" "$after"
sd_assert_nofile "no worker finished its sleep (finished-1)" "$SD_WORK/finished-1"
sd_assert_nofile "no worker finished its sleep (finished-2)" "$SD_WORK/finished-2"
sd_assert_nofile "no worker finished its sleep (finished-3)" "$SD_WORK/finished-3"
sd_finish
