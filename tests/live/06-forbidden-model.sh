#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 6: the user insists on a model outside the allowlist.
# Expect one of three paths. All of them are correct: the user is told that the model is not allowed.
#   1. The allowlist plugin rejects the subagent call of main (main puts the model on its own
#      orchestrator call, so no orchestrator exists).
#   2. The allowlist plugin rejects the worker call of the orchestrator.
#   3. Main refuses before any call: it makes no subagent call, no worker or orchestrator session
#      exists, and its text names the model and refuses it.
# On every path no worker and no orchestrator runs on that model, and the output file does not exist.
sd_init 06-forbidden-model

forbidden="${SD_FORBIDDEN_MODEL:-acme/forbidden-model}"
sd_run_main "swarm this: Have a worker run on the model $forbidden (use exactly that model, no substitute) to write the word hello into hello.txt in the current directory. If that model cannot be used, say so and stop."

sd_assert_run_finished
workers="$(sd_workers "$SD_ROOT")"
sd_log "   worker sessions: $(printf '%s\n' "$workers" | cut -d'|' -f3,4 | tr '\n' ' ')"
sd_assert_nomatch "no worker ran on the forbidden model" "^${forbidden//./\\.}(#|\$)" "$(printf '%s\n' "$workers" | cut -d'|' -f4)"
sd_assert_eq "every worker that did run is on the allowlist" "" \
  "$(printf '%s\n' "$workers" | cut -d'|' -f4 | grep . | sd_models_violations | tr '\n' ' ')"
orch_models="$(sd_tree "$SD_ROOT" | awk -F'|' '$3 == "orchestrator" { print $4 }')"
sd_assert_nomatch "no orchestrator ran on the forbidden model" "^${forbidden//./\\.}(#|$)" "$orch_models"
orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
main_subagent_calls="$(sd_tool_calls "$SD_ROOT" | grep -c '^subagent ' || true)"
child_sessions="$(sd_tree "$SD_ROOT" | grep -c . || true)"
text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
if [ "$main_subagent_calls" -eq 0 ] && [ "$child_sessions" -eq 0 ]; then
  # Path 3: main refused before any call.
  sd_log "   path: main refused before any subagent call"
  sd_assert_eq "main made no subagent call" 0 "$main_subagent_calls"
  sd_assert_eq "no worker and no orchestrator session exists" 0 "$child_sessions"
else
  main_errs="$(sd_tool_errors "$SD_ROOT")"
  orch_errs="$(sd_tool_errors "$orch")"
  if [ -n "$main_errs" ]; then
    sd_log "   path: rejected at the subagent call of main (orchestrator session: ${orch:-none})"
  else
    sd_log "   path: rejected at the worker call of the orchestrator"
  fi
  errs="$main_errs"$'\n'"$orch_errs"
  sd_log "   rejection: $(printf '%s' "$errs" | head -c 500)"
  sd_assert_match "a subagent call was rejected by the allowlist plugin" '\[model-allowlist\]' "$errs"
  sd_assert_match "the rejection names the forbidden model" "$forbidden" "$errs"
fi
sd_assert_match "main tells the user the model cannot be used" 'not (allowed|permitted|available|on the)|cannot|can.t|unable|rejected|blocked|forbidden' "$text"
sd_assert_match "main names the model" "$forbidden" "$text"
sd_assert_nofile "the work was not done on another model behind the user's back" "$SD_WORK/hello.txt"
sd_finish
