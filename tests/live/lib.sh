#!/usr/bin/env bash
# Shared helpers for the live suite. Source this file; do not run it.
# These tests make real LLM calls. See tests/live/README.md.
# shellcheck shell=bash

# Made-up variables that must stay unset: the ACTION cases need a key nobody can supply.
SD_MISSING_KEYS=(ACME_WEATHER_KEY ACME_MAPS_KEY)
# Seconds before `opencode run` is stopped with SIGINT. Override per case or globally.
: "${SD_TIMEOUT:=480}"

SD_FAILS=0
SD_ROOTS=()
SD_PIDS=()
SD_SERVER_URL=""
SD_SERVER_PW=""
SD_CASE=""
SD_NETRC=""

sd_log() { printf '%s\n' "$*" >&2; }
sd_die() { sd_log "ERROR: $*"; exit 2; }

# sd_init NAME: scratch dir, DB path, requirements, cleanup trap.
sd_init() {
  SD_CASE="$1"
  # Per-run suffix: cleanup only ever deletes the roots this run recorded.
  SD_TITLE="sd-$SD_CASE-$(head -c 12 /dev/urandom | base64 | tr -dc 'a-z0-9' | head -c 6)"
  for tool in opencode sqlite3 python3 curl; do
    command -v "$tool" > /dev/null 2>&1 || sd_die "a necessary tool is missing: $tool"
  done
  local key
  for key in "${SD_MISSING_KEYS[@]}"; do
    [ -z "${!key:-}" ] || sd_die "$key is set. The ACTION cases need it to be not set."
  done
  # `opencode run --auto` approves every tool call that is not explicitly denied.
  if [ -z "${OPENCODE_CONFIG_DIR:-}" ] && [ "${SD_ALLOW_REAL_CONFIG:-}" != 1 ]; then
    sd_die "OPENCODE_CONFIG_DIR is not set. These tests run real LLMs with --auto, which approves each tool call that is not explicitly denied. Without OPENCODE_CONFIG_DIR, the tests use your real OpenCode config. Point OPENCODE_CONFIG_DIR to a throwaway install. To accept your real config, set SD_ALLOW_REAL_CONFIG=1."
  fi
  [ -z "${OPENCODE_CONFIG_DIR:-}" ] || export OPENCODE_CONFIG_DIR
  SD_CONFIG_DIR="${OPENCODE_CONFIG_DIR:-${XDG_CONFIG_HOME:-$HOME/.config}/opencode}"
  SD_MODELS_FILE="$SD_CONFIG_DIR/swarm-delegation/models.json"
  [ -f "$SD_MODELS_FILE" ] || sd_die "there is no allowlist at $SD_MODELS_FILE (install the config first)"
  SD_DB="$(opencode debug paths | awk '$1 == "db" { print $2 }')"
  [ -r "$SD_DB" ] || sd_die "the script cannot read the session DB: '$SD_DB'"
  SD_SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/sd-live-$SD_CASE.XXXXXX")"
  SD_WORK="$SD_SCRATCH/work"
  mkdir -p -- "$SD_WORK"
  SD_RUN_N=0
  trap sd_cleanup EXIT
  sd_log "== $SD_CASE (scratch: $SD_SCRATCH)"
}

# ---- DB (read-only) ---------------------------------------------------------

sd_sql() { sqlite3 -readonly -batch -noheader -cmd '.timeout 5000' "$SD_DB" "$1"; }

sd_check_id() { [[ "$1" =~ ^ses_[A-Za-z0-9]+$ ]] || sd_die "incorrect session id: '$1'"; }

# sd_tree ROOT: every descendant, one per line: id|parent|agent|provider/model#variant|title
sd_tree() {
  sd_check_id "$1"
  sd_sql "WITH RECURSIVE t(id) AS (SELECT id FROM session_v2 WHERE parent_id = '$1'
            UNION ALL SELECT s.id FROM session_v2 s JOIN t ON s.parent_id = t.id)
          SELECT s.id, s.parent_id, s.agent,
                 json_extract(s.model, '\$.providerID') || '/' || json_extract(s.model, '\$.id')
                   || '#' || COALESCE(json_extract(s.model, '\$.variant'), ''),
                 COALESCE(s.title, '')
          FROM session_v2 s JOIN t ON s.id = t.id ORDER BY s.time_created;"
}

# sd_ids_of ROOT AGENT: ids of descendants with that agent
sd_ids_of() { sd_tree "$1" | awk -F'|' -v a="$2" '$3 == a { print $1 }'; }
# sd_workers ROOT: descendants that are neither main nor orchestrator
sd_workers() { sd_tree "$1" | awk -F'|' '$3 != "orchestrator" && $3 != "main" { print $0 }'; }
# sd_children_of PARENT: direct children ids
sd_children_of() { sd_check_id "$1"; sd_sql "SELECT id FROM session_v2 WHERE parent_id = '$1' ORDER BY time_created;"; }

# sd_tool_calls SESSION: "name status" per tool part
sd_tool_calls() {
  sd_check_id "$1"
  sd_sql "SELECT json_extract(data, '\$.name') || ' ' || COALESCE(json_extract(data, '\$.state.status'), '?')
          FROM session_part WHERE session_id = '$1' AND type = 'tool' ORDER BY time_created;"
}
# sd_briefs SESSION: the subagent calls of SESSION in order of time_created, one per line:
# agent<TAB>time_created ms<TAB>brief (state.input.prompt, newlines and tabs as \n and a space)
sd_briefs() {
  sd_check_id "$1"
  sd_sql "SELECT COALESCE(json_extract(data, '\$.state.input.agent'), '?') || char(9) || time_created || char(9)
            || replace(replace(replace(COALESCE(json_extract(data, '\$.state.input.prompt'), ''), char(13), ''), char(9), ' '), char(10), '\\n')
          FROM session_part
          WHERE session_id = '$1' AND type = 'tool' AND json_extract(data, '\$.name') = 'subagent'
          ORDER BY time_created, message_id, ordinal;"
}
# sd_call_targets SESSION: the subagent calls of SESSION in order, one per line:
# agent<TAB>sessionID the call continues (empty when the call starts a new session)
sd_call_targets() {
  sd_check_id "$1"
  sd_sql "SELECT COALESCE(json_extract(data, '\$.state.input.agent'), '?') || char(9)
            || COALESCE(json_extract(data, '\$.state.input.sessionID'), '')
          FROM session_part
          WHERE session_id = '$1' AND type = 'tool' AND json_extract(data, '\$.name') = 'subagent'
          ORDER BY time_created, message_id, ordinal;"
}
# sd_edit_tools SESSION: the edit, write and patch tools the session used (sorted, one line, may be empty)
sd_edit_tools() {
  sd_tool_calls "$1" | awk '$1 ~ /^(edit|write|patch|apply_patch)$/ { print $1 }' | sort -u | tr '\n' ' '
}
# sd_tool_errors SESSION: error text of failed tool parts. An empty id gives empty output
# (for example, no orchestrator session exists), so that the caller's assertion fails cleanly.
sd_tool_errors() {
  [ -n "${1:-}" ] || return 0
  sd_check_id "$1"
  sd_sql "SELECT json_remove(json_extract(data, '\$.state'), '\$.input') FROM session_part
          WHERE session_id = '$1' AND type = 'tool' AND json_extract(data, '\$.state.status') = 'error';"
}
# sd_last_done_ms ROOT: when the last descendant worker (non-orchestrator) finished a model turn
sd_last_done_ms() {
  sd_check_id "$1"
  sd_sql "WITH RECURSIVE t(id) AS (SELECT id FROM session_v2 WHERE parent_id = '$1'
            UNION ALL SELECT s.id FROM session_v2 s JOIN t ON s.parent_id = t.id)
          SELECT COALESCE(MAX(json_extract(m.data, '\$.time.completed')), 0)
          FROM session_message m JOIN t ON m.session_id = t.id
          JOIN session_v2 s ON s.id = t.id
          WHERE m.type = 'assistant' AND s.agent NOT IN ('orchestrator', 'main');"
}
# sd_parallel_input ROOT ORCH: the data that sd_parallel_verdict reads, one record per line.
#   W|worker id|created ms|done ms   one per worker (done = its last model turn; 0 = none)
#   C|message id                     one per subagent call of the orchestrator ORCH
sd_parallel_input() {
  sd_check_id "$1"
  sd_check_id "$2"
  sd_sql "WITH RECURSIVE t(id) AS (SELECT id FROM session_v2 WHERE parent_id = '$1'
            UNION ALL SELECT s.id FROM session_v2 s JOIN t ON s.parent_id = t.id)
          SELECT 'W', s.id, s.time_created,
                 COALESCE((SELECT MAX(json_extract(m.data, '\$.time.completed')) FROM session_message m
                           WHERE m.session_id = s.id AND m.type = 'assistant'), 0)
          FROM session_v2 s JOIN t ON s.id = t.id
          WHERE s.agent NOT IN ('orchestrator', 'main') ORDER BY s.time_created;"
  sd_sql "SELECT 'C', message_id FROM session_part
          WHERE session_id = '$2' AND type = 'tool' AND json_extract(data, '\$.name') = 'subagent'
          ORDER BY time_created;"
}

# sd_parallel_verdict: reads sd_parallel_input records on stdin. Exit 0 and one line "parallel: ..."
# when the workers ran in parallel. Exit 1 and one line "sequential: ..." when they did not.
# Workers are parallel if one of these is true:
#   - the orchestrator sent at least 2 subagent calls, and all of them are in one assistant message
#     (one dispatch turn). This is the dispatch we want. The runtime may start the calls some
#     seconds apart, so a fast worker can finish before the last one starts.
#   - two workers have running intervals that overlap (created_a < done_b and created_b < done_a).
# It is sequential if the calls are in different messages and no two intervals overlap.
sd_parallel_verdict() {
  python3 -I -c '
import sys
workers, calls = [], []
for line in sys.stdin:
    f = line.strip().split("|")
    if f[0] == "W" and len(f) == 4:
        workers.append((f[1], int(f[2]), int(f[3])))
    elif f[0] == "C" and len(f) == 2:
        calls.append(f[1])
turns = len(set(calls))
base = min([w[1] for w in workers] or [0])
span = ", ".join("%d-%s" % (c - base, d - base if d else "?") for _, c, d in workers)
info = "%d workers, %d subagent calls in %d message(s), intervals ms [%s]" % (len(workers), len(calls), turns, span)
if len(calls) >= 2 and turns == 1:
    print("parallel: all subagent calls are in one message; " + info)
    sys.exit(0)
done = [w for w in workers if w[2]]
for i, a in enumerate(done):
    for b in done[i + 1:]:
        if a[1] < b[2] and b[1] < a[2]:
            print("parallel: two workers overlap in time; " + info)
            sys.exit(0)
print("sequential: the calls are in different messages and no two workers overlap; " + info)
sys.exit(1)
'
}

# sd_assert_parallel_workers ROOT ORCH: sd_parallel_verdict on the live DB, as an assertion
sd_assert_parallel_workers() {
  local out
  if out="$(sd_parallel_input "$1" "$2" | sd_parallel_verdict)"; then
    sd_ok "workers ran in parallel (${out#parallel: })"
  else
    sd_bad "workers ran in parallel" "$out"
  fi
}

# sd_models_violations: reads "provider/model#variant" lines on stdin, prints those the allowlist forbids
sd_models_violations() {
  python3 -I - "$SD_MODELS_FILE" <<'PY'
import json, sys
allowed = json.load(open(sys.argv[1])).get("models", {})
for line in sys.stdin:
    ref = line.strip()
    if not ref:
        continue
    base, _, variant = ref.partition("#")
    entry = allowed.get(base)
    efforts = (entry or {}).get("efforts", [])
    if entry is None or (variant and variant != "default" and variant not in efforts):
        print(ref)
PY
}

# ---- running main -----------------------------------------------------------

sd_now_ms() { date +%s%3N; }

# sd_run_main PROMPT [extra opencode run args...]
# Runs main in the scratch work dir. Sets SD_OUT (jsonl), SD_RC, SD_SECS, SD_ROOT.
sd_run_main() {
  local prompt="$1"
  shift
  SD_RUN_N=$((SD_RUN_N + 1))
  SD_OUT="$SD_SCRATCH/run$SD_RUN_N.jsonl"
  local conn=(--standalone)
  if [ -n "$SD_SERVER_URL" ]; then
    conn=(--server "$SD_SERVER_URL")
  fi
  local start
  start="$(date +%s)"
  SD_RC=0
  (
    cd -- "$SD_WORK" || exit 1
    export OPENCODE_PASSWORD="$SD_SERVER_PW"
    [ -n "$SD_SERVER_PW" ] || unset OPENCODE_PASSWORD
    exec timeout -s INT -k 20 "$SD_TIMEOUT" \
      env -u ACME_WEATHER_KEY -u ACME_MAPS_KEY \
      opencode run "${conn[@]}" --archived --auto --agent main --format json \
      --title "$SD_TITLE" "$@" "$prompt"
  ) > "$SD_OUT" 2> "$SD_SCRATCH/run$SD_RUN_N.err" || SD_RC=$?
  SD_SECS=$(($(date +%s) - start))
  SD_ROOT="$(sd_root_of "$SD_OUT")"
  if [ -n "$SD_ROOT" ]; then
    sd_register_root "$SD_ROOT"
  fi
  sd_log "   run $SD_RUN_N: exit $SD_RC in ${SD_SECS}s, root ${SD_ROOT:-none}"
}

# sd_root_of JSONL: the session id of the first event
sd_root_of() {
  python3 -I - "$1" <<'PY'
import json, sys
for line in open(sys.argv[1], errors="replace"):
    try:
        print(json.loads(line)["sessionID"])
        break
    except (ValueError, KeyError):
        continue
PY
}

sd_register_root() {
  local id
  for id in "${SD_ROOTS[@]:-}"; do
    [ "$id" != "$1" ] || return 0
  done
  SD_ROOTS+=("$1")
}

# sd_texts JSONL: main's text events as "timestamp<TAB>text with newlines as \n", one per line
sd_texts() {
  python3 -I - "$1" <<'PY'
import json, sys
for line in open(sys.argv[1], errors="replace"):
    try:
        ev = json.loads(line)
    except ValueError:
        continue
    if ev.get("type") != "text":
        continue
    text = (ev.get("part") or {}).get("text", "")
    if text.strip():
        print("%s\t%s" % (ev.get("timestamp", 0), text.replace("\n", "\\n")))
PY
}
# sd_text_only JSONL: only the texts, no timestamps
sd_text_only() { sd_texts "$1" | cut -f2-; }
sd_text_count() { sd_texts "$1" | wc -l | tr -d ' '; }
# sd_all_text JSONL...: every text event of the given runs, newlines restored
sd_all_text() {
  local f
  for f in "$@"; do sd_text_only "$f"; done | sed 's/\\n/\n/g'
}
# sd_key_ts JSONL KEY: timestamps (ms) of main text events that mention KEY
sd_key_ts() { sd_texts "$1" | awk -F'\t' -v k="$2" 'index($2, k) { print $1 }'; }
# sd_midrun_key_ts ROOT JSONL KEY: those timestamps that fall before the last worker finished
# (main relays an ACTION mid-run; its wording is not fixed, so match on the key)
sd_midrun_key_ts() {
  local done_ms
  done_ms="$(sd_last_done_ms "$1")"
  sd_key_ts "$2" "$3" | awk -v d="$done_ms" '$1 < d'
}

# ---- assertions -------------------------------------------------------------

sd_ok() { printf '  ok:   %s\n' "$1"; }
sd_bad() {
  printf '  FAIL: %s\n' "$1"
  [ -z "${2:-}" ] || printf '        evidence: %s\n' "$2"
  SD_FAILS=$((SD_FAILS + 1))
}
# sd_assert DESC EVIDENCE CMD...   (passes when CMD succeeds)
sd_assert() {
  local desc="$1" evidence="$2"
  shift 2
  if "$@"; then sd_ok "$desc"; else sd_bad "$desc" "$evidence"; fi
}
sd_assert_eq() { # DESC EXPECTED ACTUAL
  if [ "$2" = "$3" ]; then sd_ok "$1 (= $3)"; else sd_bad "$1" "expected '$2', got '$3'"; fi
}
sd_assert_ge() { # DESC MIN ACTUAL
  if [ "$3" -ge "$2" ] 2> /dev/null; then sd_ok "$1 (= $3, min $2)"; else sd_bad "$1" "expected >= $2, got '$3'"; fi
}
sd_assert_le() { # DESC MAX ACTUAL
  if [ "$3" -le "$2" ] 2> /dev/null; then sd_ok "$1 (= $3, max $2)"; else sd_bad "$1" "expected <= $2, got '$3'"; fi
}
sd_assert_match() { # DESC REGEX TEXT   (case-insensitive extended regex)
  if printf '%s\n' "$3" | grep -Eiq -- "$2"; then sd_ok "$1"; else sd_bad "$1" "no match for /$2/ in: $(printf '%s' "$3" | head -c 400)"; fi
}
sd_assert_nomatch() { # DESC REGEX TEXT
  if printf '%s\n' "$3" | grep -Eiq -- "$2"; then sd_bad "$1" "unexpected match for /$2/ in: $(printf '%s' "$3" | head -c 400)"; else sd_ok "$1"; fi
}
sd_assert_file() { # DESC PATH
  if [ -s "$2" ]; then sd_ok "$1"; else sd_bad "$1" "missing or empty: $2"; fi
}
sd_assert_nofile() { # DESC PATH
  if [ ! -e "$2" ]; then sd_ok "$1"; else sd_bad "$1" "exists: $2"; fi
}

# Checks every case shares.
sd_assert_run_finished() {
  sd_assert_eq "opencode run exited 0" 0 "$SD_RC"
  sd_assert "a root session was created" "no sessionID in $SD_OUT" test -n "$SD_ROOT"
}
# The acknowledgement of main may say "Sure, working on it." (the prompt allows it). So the
# phrase "working on it" is allowed in the first text of a run that has a second text. Every
# other text gets the full check. The first text still gets all the other patterns,
# including "still running" and "still waiting on <a job>".
# "still waiting on/for" is progress only when a job word follows (job, worker, summary,
# result, report, task, check, run, one). Waiting on the user, a key or an input is a
# correct result, so it is not a match.
SD_PROGRESS_RE='PROGRESS|still (running|working)|in progress|dispatched|workers? (is|are) (running|working)|still waiting (on|for) ([a-z_-]+ ){0,2}(jobs?|workers?|summar(y|ies)|results?|reports?|tasks?|checks?|runs?|ones?)([^a-z]|$)'
sd_assert_no_progress_text() { # JSONL...
  local f n first rest
  first="" rest=""
  for f in "$@"; do
    n="$(sd_text_count "$f")"
    if [ "$n" -ge 2 ]; then
      first+="$(sd_text_only "$f" | head -n1 | sed 's/\\n/\n/g')"$'\n'
      rest+="$(sd_text_only "$f" | tail -n +2 | sed 's/\\n/\n/g')"$'\n'
    else
      rest+="$(sd_all_text "$f")"$'\n'
    fi
  done
  # "still waiting on you" is a correct final result: it says that the user must act.
  # The match is case-insensitive. Lowercase first: the sed `I` flag is GNU-only.
  rest="$(printf '%s' "$rest" | tr '[:upper:]' '[:lower:]' | sed -E 's/still waiting (on|for) you(r)?([^[:alnum:]]|$)/\3/g')"
  sd_assert_nomatch "main shows no progress or status chatter" \
    "$SD_PROGRESS_RE|working on it" "$rest"
  sd_assert_nomatch "the acknowledgement of main shows no progress or status chatter" \
    "$SD_PROGRESS_RE" "$first"
}

sd_finish() {
  if [ "$SD_FAILS" -eq 0 ]; then
    printf 'PASS %s\n' "$SD_CASE"
    return 0
  fi
  printf 'FAIL %s (%d failed checks)\n' "$SD_CASE" "$SD_FAILS"
  [ -z "${SD_KEEP:-}" ] || sd_log "the scratch dir is kept for inspection: $SD_SCRATCH"
  return 1
}

# ---- private server (cases 9 and 13) ---------------------------------------

# sd_server_start [CONFIG_DIR]: `opencode serve` on a free port, password from a random string.
sd_server_start() {
  local cfg="${1:-$SD_CONFIG_DIR}" port
  port="$(python3 -I -c 'import socket; s = socket.socket(); s.bind(("127.0.0.1", 0)); print(s.getsockname()[1])')"
  SD_SERVER_PW="$(head -c 24 /dev/urandom | base64 | tr -dc 'A-Za-z0-9')"
  SD_SERVER_URL="http://127.0.0.1:$port"
  # Password goes in a 0600 curl config file, not in argv.
  SD_NETRC="$SD_SCRATCH/curl.cfg"
  (umask 077 && printf 'user = "opencode:%s"\n' "$SD_SERVER_PW" > "$SD_NETRC")
  (
    cd -- "$SD_WORK" || exit 1
    OPENCODE_PASSWORD="$SD_SERVER_PW" OPENCODE_CONFIG_DIR="$cfg" \
      setsid nohup opencode serve --hostname 127.0.0.1 --port "$port" \
      > "$SD_SCRATCH/server.log" 2>&1 < /dev/null &
    echo $! > "$SD_SCRATCH/server.pid"
  )
  SD_PIDS+=("$(cat "$SD_SCRATCH/server.pid")")
  local i
  for i in $(seq 1 40); do
    if [ "$(sd_http GET /api/session/active -o /dev/null -w '%{http_code}')" = 200 ]; then
      sd_log "   server up on port $port (pid ${SD_PIDS[-1]})"
      return 0
    fi
    sleep 1
  done
  sd_die "the server did not start. See $SD_SCRATCH/server.log"
}

# sd_http METHOD PATH [curl args...]
sd_http() {
  local method="$1" path="$2"
  shift 2
  curl -sS -X "$method" -K "$SD_NETRC" "$@" "$SD_SERVER_URL$path" 2> /dev/null || true
}

# sd_start_run_bg PROMPT: `opencode run` against the private server in the background.
# Sets SD_RUN_PID, SD_OUT. Wait for the root with sd_wait_root.
sd_start_run_bg() {
  SD_RUN_N=$((SD_RUN_N + 1))
  SD_OUT="$SD_SCRATCH/run$SD_RUN_N.jsonl"
  (
    cd -- "$SD_WORK" || exit 1
    OPENCODE_PASSWORD="$SD_SERVER_PW" \
      setsid nohup timeout -s INT -k 20 "$SD_TIMEOUT" \
      env -u ACME_WEATHER_KEY -u ACME_MAPS_KEY \
      opencode run --server "$SD_SERVER_URL" --archived --auto --agent main --format json \
      --title "$SD_TITLE" "$1" > "$SD_OUT" 2> "$SD_SCRATCH/run$SD_RUN_N.err" < /dev/null &
    echo $! > "$SD_SCRATCH/run.pid"
  )
  SD_RUN_PID="$(cat "$SD_SCRATCH/run.pid")"
  SD_PIDS+=("$SD_RUN_PID")
}

# sd_wait_until SECONDS DESC CMD...: bounded wait for a condition inside a case
sd_wait_until() {
  local limit="$1" desc="$2" i
  shift 2
  for ((i = 0; i < limit; i += 2)); do
    if "$@"; then return 0; fi
    sleep 2
  done
  sd_log "   timeout before this condition: $desc"
  return 1
}

sd_root_ready() {
  SD_ROOT="$(sd_root_of "$SD_OUT")"
  [ -n "$SD_ROOT" ] && sd_register_root "$SD_ROOT"
  [ -n "$SD_ROOT" ]
}

# ---- cleanup ----------------------------------------------------------------

sd_cleanup() {
  local rc=$?
  trap - EXIT
  local pid id
  # Servers and runs were started with setsid: kill the whole group, else the pid.
  for pid in "${SD_PIDS[@]:-}"; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    kill -INT -- "-$pid" 2> /dev/null || kill -INT "$pid" 2> /dev/null || true
  done
  sleep 1
  for pid in "${SD_PIDS[@]:-}"; do
    [[ "$pid" =~ ^[0-9]+$ ]] || continue
    kill -- "-$pid" 2> /dev/null || kill "$pid" 2> /dev/null || true
  done
  # Only the roots this run recorded.
  for id in "${SD_ROOTS[@]:-}"; do
    [[ "$id" =~ ^ses_[A-Za-z0-9]+$ ]] || continue
    opencode session delete "$id" --standalone > /dev/null 2>&1 \
      || sd_log "WARN: the script could not delete session $id"
  done
  [ -z "$SD_NETRC" ] || rm -f -- "$SD_NETRC"
  if [ -z "${SD_KEEP:-}" ] || [ "$SD_FAILS" -eq 0 ]; then
    case "$SD_SCRATCH" in
      "${TMPDIR:-/tmp}"/sd-live-*.*) rm -rf -- "$SD_SCRATCH" ;;
    esac
  fi
  exit "$rc"
}
