#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-300}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 18 (private server): the orchestrator runs only on an allowed model+effort pair.
# A: main dispatches a small task. The orchestrator session and every one of its model requests are on
#    an allowed pair (the installer default is claude-agent/opus#xhigh).
# B: orchestrator sessions made directly through the API (no subagent tool, like Code Mode agent() or a
#    model picked by hand) on haiku#low and sonnet#medium. Every request runs on opus#xhigh.
#    On deepseek (another provider) no request runs on deepseek.
sd_init 18-orchestrator-lock

allowed='^claude-agent/(sonnet#xhigh|opus#medium|opus#xhigh)$'
# sd_request_models SESSION: the model of each assistant message (the model the request really used)
sd_request_models() {
  sd_check_id "$1"
  sd_sql "SELECT json_extract(data, '\$.model.providerID') || '/' || json_extract(data, '\$.model.id')
            || '#' || COALESCE(json_extract(data, '\$.model.variant'), '')
          FROM session_message WHERE session_id = '$1' AND type = 'assistant' ORDER BY seq;"
}
sd_selection() { sd_check_id "$1"; sd_sql "SELECT json_extract(model, '\$.providerID') || '/' || json_extract(model, '\$.id') || '#' || COALESCE(json_extract(model, '\$.variant'), '') FROM session_v2 WHERE id = '$1';"; }

sd_server_start

# --- A: through main
sd_start_run_bg "Write the word ok into ok.txt in the current directory."
sd_wait_until 90 "run to create a session" sd_root_ready || sd_die "the run did not create a session"
orch_ready() { [ -n "$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)" ] && [ -n "$(sd_request_models "$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)")" ]; }
sd_wait_until 180 "an orchestrator request" orch_ready || sd_die "no orchestrator request"
timeout 300 tail --pid="$SD_RUN_PID" -f /dev/null || true
orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
sd_log "   A: orchestrator selection: $(sd_selection "$orch"); requests: $(sd_request_models "$orch" | sort | uniq -c | tr '\n' ' ')"
sd_assert_match "A: the orchestrator session is on an allowed pair" "$allowed" "$(sd_selection "$orch")"
sd_assert_eq "A: every orchestrator request ran on an allowed pair" "" "$(sd_request_models "$orch" | grep -Ev "$allowed" || true)"
sd_assert_eq "A: the default pair is opus xhigh" "claude-agent/opus#xhigh" "$(sd_selection "$orch")"

# --- B: direct sessions on a model outside the pairs
direct() { # PROVIDER MODEL VARIANT -> session id
  sd_http POST /api/session -H 'content-type: application/json' \
    -d "{\"agent\":\"orchestrator\",\"title\":\"$SD_TITLE-direct\",\"model\":{\"providerID\":\"$1\",\"id\":\"$2\",\"variant\":\"$3\"}}" |
    python3 -I -c 'import json, sys; d = json.load(sys.stdin); print((d.get("data") or d).get("id", ""))'
}
prompt() { sd_http POST "/api/session/$1/prompt" -H 'content-type: application/json' -d '{"text":"Reply with the single word pong. Do not call any tool."}' -o /dev/null; }
idle() { ! grep -q "$1" <<< "$(sd_http GET /api/session/active)"; }
for spec in "claude-agent haiku low" "claude-agent sonnet medium" "opencode-go deepseek-v4.1-flash low"; do
  read -r p m v <<< "$spec"
  id="$(direct "$p" "$m" "$v")"
  sd_check_id "$id"
  sd_register_root "$id"
  prompt "$id"
  sleep 3
  sd_wait_until 120 "direct $m session idle" idle "$id" || sd_http POST "/api/session/$id/interrupt" -o /dev/null
  reqs="$(sd_request_models "$id")"
  sd_log "   B: $p/$m#$v selection: $(sd_selection "$id"); requests: $(printf '%s\n' "$reqs" | sort | uniq -c | tr '\n' ' ')"
  sd_assert_eq "B: no request ran on $p/$m#$v" "" "$(printf '%s\n' "$reqs" | grep -Fx "$p/$m#$v" || true)"
  sd_assert_eq "B: every request of the $m session ran on an allowed pair" "" "$(printf '%s\n' "$reqs" | grep . | grep -Ev "$allowed" || true)"
  if [ "$p" = claude-agent ]; then
    sd_assert_match "B: the $m session ran at least one request on opus xhigh" '^claude-agent/opus#xhigh$' "$reqs"
  fi
done
sd_finish
