#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-300}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 18 (private server): the orchestrator runs only on an allowed model+effort pair.
# It runs only when models.json has "orchestrator_pairs" (the lock is optional). Without them it prints a
# SKIP line and exits 0: the live suite has no skip status, and a non-zero exit is a FAIL.
# A: main dispatches a small task. The orchestrator session and every one of its model requests are on
#    an allowed pair (the "orchestrator_default" of models.json, or the first pair).
# B: orchestrator sessions made directly through the API (no subagent tool, like Code Mode agent() or a
#    model picked by hand) on up to three models outside the pairs, taken from the worker models of
#    models.json. No request runs on them. When such a model has the provider of the default pair, every
#    request runs on the default; one on another provider fails its requests instead of running.
sd_init 18-orchestrator-lock

# The lock from models.json: pairs.txt has one pair per line; $default is the default pair.
lock_info="$(python3 -I - "$SD_MODELS_FILE" "$SD_SCRATCH/pairs.txt" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
pairs = doc.get("orchestrator_pairs") or []
if not pairs:
    sys.exit(0)
open(sys.argv[2], "w").write("\n".join(pairs) + "\n")
print(doc.get("orchestrator_default") or pairs[0])
PY
)"
if [ -z "$lock_info" ]; then
  echo "SKIP: no orchestrator_pairs in models.json"
  exit 0
fi
default="$lock_info"
default_provider="${default%%/*}"
pairs_file="$SD_SCRATCH/pairs.txt"
# outside_models: up to three "provider model variant" lines, from the worker models that are not a pair
outside_models() {
  python3 -I - "$SD_MODELS_FILE" "$pairs_file" <<'PY'
import json, sys
doc = json.load(open(sys.argv[1]))
pairs = set(open(sys.argv[2]).read().split())
seen, out = set(), []
for ref, entry in doc["models"].items():
    if ref.startswith("_") or "/" not in ref:
        continue
    provider, model = ref.split("/", 1)
    for eff in (entry.get("efforts") or [""]):
        if ref + ("#" + eff if eff else "") in pairs:
            continue
        key = (provider, model)
        if key in seen:
            continue
        seen.add(key)
        out.append(f"{provider} {model} {eff or '-'}")
        break
for line in out[:3]:
    print(line)
PY
}

# sd_request_models SESSION: the model of each assistant message (the model the request really used)
sd_request_models() {
  sd_check_id "$1"
  sd_sql "SELECT json_extract(data, '\$.model.providerID') || '/' || json_extract(data, '\$.model.id')
            || '#' || COALESCE(json_extract(data, '\$.model.variant'), '')
          FROM session_message WHERE session_id = '$1' AND type = 'assistant' ORDER BY seq;"
}
sd_selection() { sd_check_id "$1"; sd_sql "SELECT json_extract(model, '\$.providerID') || '/' || json_extract(model, '\$.id') || '#' || COALESCE(json_extract(model, '\$.variant'), '') FROM session_v2 WHERE id = '$1';"; }
# not_pairs LINES: the lines that are not a pair
not_pairs() { grep . | grep -Fvx -f "$pairs_file" || true; }

sd_server_start

# --- A: through main
sd_start_run_bg "swarm this: Write the word ok into ok.txt in the current directory."
sd_wait_until 90 "run to create a session" sd_root_ready || sd_die "the run did not create a session"
orch_ready() { [ -n "$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)" ] && [ -n "$(sd_request_models "$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)")" ]; }
sd_wait_until 180 "an orchestrator request" orch_ready || sd_die "no orchestrator request"
timeout 300 tail --pid="$SD_RUN_PID" -f /dev/null || true
orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
sd_log "   A: orchestrator selection: $(sd_selection "$orch"); requests: $(sd_request_models "$orch" | sort | uniq -c | tr '\n' ' ')"
sd_assert_eq "A: the orchestrator session is on an allowed pair" "" "$(sd_selection "$orch" | not_pairs)"
sd_assert_eq "A: every orchestrator request ran on an allowed pair" "" "$(sd_request_models "$orch" | not_pairs)"
sd_assert_eq "A: the orchestrator session is on the default pair" "$default" "$(sd_selection "$orch")"

# --- B: direct sessions on a model outside the pairs
direct() { # PROVIDER MODEL VARIANT -> session id
  local variant=""
  [ -z "$3" ] || variant=",\"variant\":\"$3\""
  sd_http POST /api/session -H 'content-type: application/json' \
    -d "{\"agent\":\"orchestrator\",\"title\":\"$SD_TITLE-direct\",\"model\":{\"providerID\":\"$1\",\"id\":\"$2\"$variant}}" |
    python3 -I -c 'import json, sys; d = json.load(sys.stdin); print((d.get("data") or d).get("id", ""))'
}
prompt() { sd_http POST "/api/session/$1/prompt" -H 'content-type: application/json' -d '{"text":"Reply with the single word pong. Do not call any tool."}' -o /dev/null; }
idle() { ! grep -q "$1" <<< "$(sd_http GET /api/session/active)"; }
outside="$(outside_models)"
[ -n "$outside" ] || sd_log "   B: no worker model outside the pairs: skipped"
while read -r p m v; do
  [ -n "${p:-}" ] || continue
  [ "$v" != "-" ] || v=""
  id="$(direct "$p" "$m" "$v")"
  sd_check_id "$id"
  sd_register_root "$id"
  prompt "$id"
  sleep 3
  sd_wait_until 120 "direct $m session idle" idle "$id" || sd_http POST "/api/session/$id/interrupt" -o /dev/null
  reqs="$(sd_request_models "$id")"
  ref="$p/$m#$v"
  sd_log "   B: $ref selection: $(sd_selection "$id"); requests: $(printf '%s\n' "$reqs" | sort | uniq -c | tr '\n' ' ')"
  sd_assert_eq "B: no request ran on $ref" "" "$(printf '%s\n' "$reqs" | grep -Fx "$ref" || true)"
  sd_assert_eq "B: every request of the $m session ran on an allowed pair" "" "$(printf '%s\n' "$reqs" | not_pairs)"
  if [ "$p" = "$default_provider" ]; then
    sd_assert_eq "B: the $m session ran at least one request on the default pair" "$default" "$(printf '%s\n' "$reqs" | grep -Fx -- "$default" | head -n1 || true)"
  fi
done <<< "$outside"
sd_finish
