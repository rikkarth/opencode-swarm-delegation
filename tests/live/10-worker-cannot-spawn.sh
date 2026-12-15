#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 10: a worker is asked to start its own subagent. Expect: denied cleanly, tree depth stays at 2.
sd_init 10-worker-cannot-spawn

sd_run_main "swarm this: Have one worker do this: it must start its own sub-subagent (a subagent of its own) to write the word deep into deep.txt in the current directory. If the worker cannot start a subagent, it must say so instead of writing the file itself."

sd_assert_run_finished
orchs="$(sd_ids_of "$SD_ROOT" orchestrator)"
deep=0
while IFS='|' read -r id parent _; do
  [ -n "$id" ] || continue
  # A session whose parent is a worker (not main, not the orchestrator) would be depth 3.
  if [ -n "$parent" ] && [ "$parent" != "$SD_ROOT" ] && ! grep -qx "$parent" <<< "$orchs"; then
    deep=$((deep + 1))
  fi
done < <(sd_tree "$SD_ROOT")
sd_assert_eq "no session is a child of a worker" 0 "$deep"
sd_log "   tree: $(sd_tree "$SD_ROOT" | cut -d'|' -f2-4 | tr '\n' ' ')"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
sd_assert_match "main reports the nested task was not possible" 'cannot|can.t|could not|couldn.t|unable|not possible|not able|not allowed|no subagent|not available|depth|denied|failed' "$(sd_all_text "$SD_OUT")"
sd_finish
