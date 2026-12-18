#!/usr/bin/env bash
# Tests for swarm-status and swarm-abort: a failing experimental job endpoint, and the scope to the
# caller's own session tree ($OPENCODE_SESSION_ID).
# A fake HTTP server on 127.0.0.1 (random port) answers the OpenCode API paths. A stub `opencode` on
# PATH sends `opencode api` calls to it and mirrors the real command: on a non-2xx status it prints
# "HTTP <code>" and exits 1. The mode file tells the server what the job endpoint does. No network
# beyond 127.0.0.1. The server stops by its saved PID. The world file picks the sessions: "empty", or
# "trees" (tree A: main, orchestrator, 2 workers; tree B: main, orchestrator, 1 worker). The server
# writes each POST to a log file, so a test can tell that an abort request was not sent.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
server_pid=""
cleanup() {
  [ -z "$server_pid" ] || kill "$server_pid" 2> /dev/null || true
  rm -rf -- "$work"
}
trap cleanup EXIT
mkdir -p -- "$work/stub"
export HOME="$work/home" SWARM_BOARD_PATH="$work/no-board.json"
mkdir -p -- "$HOME"
unset OPENCODE_SESSION_ID

fail() { echo "FAIL: $*" >&2; exit 1; }

cat > "$work/server.py" << 'PY'
import http.server, json, sys

MODE = sys.argv[1]
PORT_FILE = sys.argv[2]
WORLD = sys.argv[3]
POSTS = sys.argv[4]
JOB = {"id": "job_1", "kind": "shell", "status": "running", "title": "sleep", "sessionID": "ses_x", "time": {"started": 1}}
NOW = 1_800_000_000_000
TREE = {  # id: (parent, agent, title)
    "ses_aaaa_aMAIN001": (None, "main", "title-A-main"),
    "ses_aaaa_aORCH002": ("ses_aaaa_aMAIN001", "orchestrator", "title-A-orch"),
    "ses_aaaa_aWORK003": ("ses_aaaa_aORCH002", "general", "title-A-work1"),
    "ses_aaaa_aWORK004": ("ses_aaaa_aORCH002", "general", "title-A-work2"),
    "ses_bbbb_bMAIN005": (None, "main", "title-B-main"),
    "ses_bbbb_bORCH006": ("ses_bbbb_bMAIN005", "orchestrator", "title-B-orch"),
    "ses_bbbb_bWORK007": ("ses_bbbb_bORCH006", "general", "title-B-work1"),
}
IDLE = "ses_bbbb_bMAIN005"  # the main session of tree B does not run: --all lists it as a recent top-level session
SESSIONS = {
    i: {"id": i, "parentID": p, "agent": a, "title": t, "time": {"created": NOW - 3600000, "updated": NOW, "busy": NOW - 3600000}}
    for i, (p, a, t) in TREE.items()
}
TREE_JOBS = [
    {"id": "jobx_sub_A", "kind": "subagent", "status": "running", "title": "title-A-job", "sessionID": "ses_aaaa_aORCH002", "childSessionID": "ses_aaaa_aWORK003", "time": {"started": 1}},
    {"id": "jobx_sub_B", "kind": "subagent", "status": "running", "title": "title-B-job", "sessionID": "ses_bbbb_bORCH006", "childSessionID": "ses_bbbb_bWORK007", "time": {"started": 1}},
    {"id": "jobx_shell_A", "kind": "shell", "status": "running", "title": "title-A-shell", "sessionID": "ses_aaaa_aWORK004", "time": {"started": 1}},
    {"id": "jobx_shell_B", "kind": "shell", "status": "running", "title": "title-B-shell", "sessionID": "ses_bbbb_bWORK007", "time": {"started": 1}},
    {"id": "jobx_nosess", "kind": "shell", "status": "running", "title": "title-none-shell", "time": {"started": 1}},
    {"id": "jobx_ghost", "kind": "shell", "status": "running", "title": "title-ghost-shell", "sessionID": "ses_ghost_missing", "time": {"started": 1}},
]


class H(http.server.BaseHTTPRequestHandler):
    def log_message(self, *a):
        pass

    def reply(self, code, body):
        raw = body if isinstance(body, bytes) else json.dumps(body).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def mode(self):
        return open(MODE).read().strip()

    def world(self):
        return open(WORLD).read().strip()

    def job(self):
        m = self.mode()
        if m == "ok":
            return self.reply(200, {"data": TREE_JOBS if self.world() == "trees" else [JOB]})
        if m in ("500", "404"):
            return self.reply(int(m), {"message": "boom"})
        if m == "dict":
            return self.reply(200, {"data": {"id": "job_1"}})
        if m == "items":
            return self.reply(200, {"data": ["job_1"]})
        if m == "nodata":
            return self.reply(200, {})
        if m == "notjson":
            return self.reply(200, b"<html>not json</html>")

    def do_GET(self):
        p = self.path.split("?")[0]
        if p == "/api/experimental/job":
            return self.job()
        trees = self.world() == "trees"
        if p == "/api/session/active":
            return self.reply(200, {"data": {i: {"type": "running"} for i in SESSIONS if i != IDLE} if trees else {}})
        if p == "/api/session":
            return self.reply(200, {"data": list(SESSIONS.values()) if trees else []})
        parts = p.split("/")  # "", "api", "session", id[, "message"]
        if trees and len(parts) in (4, 5) and parts[:3] == ["", "api", "session"] and parts[3] in SESSIONS:
            if len(parts) == 4:
                return self.reply(200, {"data": SESSIONS[parts[3]]})
            if parts[4] == "message":
                return self.reply(200, {"data": [{"type": "user", "text": "hello " + parts[3], "time": {"created": NOW}}]})
        self.reply(404, {"message": "no route"})

    def do_POST(self):
        with open(POSTS, "a") as f:
            f.write(self.path + "\n")
        if self.path.startswith("/api/session/") and self.path.endswith("/interrupt"):
            return self.reply(200, {"data": True})
        if self.path.startswith("/api/experimental/job/") and self.path.endswith("/cancel"):
            m = self.mode()
            if m in ("500", "404"):
                return self.reply(int(m), {"message": "boom"})
            return self.reply(200, {"data": {"cancelled": True}})
        self.reply(404, {"message": "no route"})


srv = http.server.HTTPServer(("127.0.0.1", 0), H)
open(PORT_FILE, "w").write(str(srv.server_address[1]))
srv.serve_forever()
PY

cat > "$work/stub/opencode" << 'STUB'
#!/usr/bin/env bash
# Stub of `opencode api METHOD PATH [--param k=v]...` against $FAKE_URL.
set -euo pipefail
[ "${1:-}" = api ] || { echo "stub: only api is supported" >&2; exit 2; }
method="$2" path="$3"
shift 3
q=""
while [ $# -gt 0 ]; do
  [ "$1" = --param ] && q="${q:+$q&}$2"
  shift
done
body="$(mktemp)"
code="$(curl -sS -X "$method" -o "$body" -w '%{http_code}' "$FAKE_URL$path${q:+?$q}")"
cat -- "$body"
rm -f -- "$body"
case "$code" in
  2??) ;;
  *) echo "HTTP $code" >&2; exit 1 ;;
esac
STUB
chmod +x "$work/stub/opencode"
export PATH="$work/stub:$PATH"

echo ok > "$work/mode"
echo empty > "$work/world"
: > "$work/posts"
python3 -I "$work/server.py" "$work/mode" "$work/port" "$work/world" "$work/posts" &
server_pid=$!
for _ in $(seq 1 50); do
  [ -s "$work/port" ] && break
  sleep 0.2
done
[ -s "$work/port" ] || fail "the fake server did not start"
FAKE_URL="http://127.0.0.1:$(cat -- "$work/port")"
export FAKE_URL

status() { # mode: run swarm-status, keep stdout in $out, stderr in $err, exit code in $rc
  echo "$1" > "$work/mode"
  rc=0
  out="$("$ROOT/bin/swarm-status" 2> "$work/err")" || rc=$?
  err="$(cat -- "$work/err")"
}

# --- swarm-status: the job endpoint works
status ok
[ "$rc" = 0 ] || fail "ok: exit $rc: $err"
[ -z "$err" ] || fail "ok: unexpected stderr: $err"
grep -q "shell job" <<< "$out" || fail "ok: the long shell job is not listed: $out"

# --- swarm-status: the job endpoint fails or has another shape: one warning line, exit 0, session API only
for m in 500 404 dict items nodata notjson; do
  status "$m"
  [ "$rc" = 0 ] || fail "$m: exit $rc: $err"
  [ "$(wc -l <<< "$err")" = 1 ] || fail "$m: expected one warning line, got: $err"
  grep -q "^swarm-status: warning: " <<< "$err" || fail "$m: not a warning line: $err"
  grep -q "experimental/job" <<< "$err" || fail "$m: the warning does not name the endpoint: $err"
  ! grep -q "Traceback" <<< "$err" || fail "$m: stack trace: $err"
  grep -q "no running sessions" <<< "$out" || fail "$m: no session output: $out"
  ! grep -q "shell job" <<< "$out" || fail "$m: jobs shown from a bad endpoint: $out"
done

# --- swarm-status --json keeps stdout as JSON when the job endpoint fails
echo 500 > "$work/mode"
"$ROOT/bin/swarm-status" --json 2> /dev/null | python3 -c 'import json,sys; d=json.load(sys.stdin); assert d["sessions"] == [] and d["longShells"] == []' || fail "--json output is not valid after a job failure"

# --- swarm-abort --job: success
echo ok > "$work/mode"
rc=0
out="$("$ROOT/bin/swarm-abort" --job job_1 2> "$work/err")" || rc=$?
[ "$rc" = 0 ] || fail "abort ok: exit $rc: $(cat -- "$work/err")"
grep -q "^sent: POST /api/experimental/job/job_1/cancel" <<< "$out" || fail "abort ok: no sent line: $out"

# --- swarm-abort --job: the endpoint fails: one error line, non-zero exit, no stack trace
for m in 500 404; do
  echo "$m" > "$work/mode"
  rc=0
  out="$("$ROOT/bin/swarm-abort" --job job_1 2> "$work/err")" || rc=$?
  err="$(cat -- "$work/err")"
  [ "$rc" != 0 ] || fail "abort $m: exit 0"
  [ "$(wc -l <<< "$err")" = 1 ] || fail "abort $m: expected one error line, got: $err"
  grep -q "^swarm-abort: cannot cancel job job_1" <<< "$err" || fail "abort $m: not the error line: $err"
  grep -q "HTTP $m" <<< "$err" || fail "abort $m: the status is not in the line: $err"
  ! grep -Eq "Traceback|line [0-9]+:" <<< "$err" || fail "abort $m: stack trace: $err"
  ! grep -q "^sent:" <<< "$out" || fail "abort $m: printed sent: $out"
done

# --- swarm-abort --job --dry-run does not call the server
echo 500 > "$work/mode"
out="$("$ROOT/bin/swarm-abort" --dry-run --job job_1)"
grep -q "dry-run: would POST /api/experimental/job/job_1/cancel" <<< "$out" || fail "dry-run: $out"

# =====================================================================================================
# Scope: with $OPENCODE_SESSION_ID set, swarm-status and swarm-abort act only on the caller's own tree.
# =====================================================================================================
echo trees > "$work/world"
echo ok > "$work/mode"
A_MAIN=ses_aaaa_aMAIN001 A_ORCH=ses_aaaa_aORCH002 A_W1=ses_aaaa_aWORK003 A_W2=ses_aaaa_aWORK004
B_MAIN=ses_bbbb_bMAIN005 B_ORCH=ses_bbbb_bORCH006 B_W1=ses_bbbb_bWORK007
A_IDS="$A_MAIN $A_ORCH $A_W1 $A_W2"
# What must never show up in a scoped output: ids (full and short), titles, jobs and board text of tree B.
B_PATTERN='bMAIN005|bORCH006|bWORK007|title-B|board-text-B|board-tool-B|board-title-B|jobx_sub_B|shell_B'

# A board file with the rows of both trees (the swarm-watchdog plugin writes one file for all trees).
python3 - "$work/board.json" << 'BOARD'
import json, sys
rows = []
for sid, parent, agent, tag in [
    ("ses_aaaa_aMAIN001", None, "main", "A"),
    ("ses_aaaa_aORCH002", "ses_aaaa_aMAIN001", "orchestrator", "A"),
    ("ses_aaaa_aWORK003", "ses_aaaa_aORCH002", "general", "A"),
    ("ses_aaaa_aWORK004", "ses_aaaa_aORCH002", "general", "A"),
    ("ses_bbbb_bMAIN005", None, "main", "B"),
    ("ses_bbbb_bORCH006", "ses_bbbb_bMAIN005", "orchestrator", "B"),
    ("ses_bbbb_bWORK007", "ses_bbbb_bORCH006", "general", "B"),
]:
    rows.append({"id": sid, "parentID": parent, "agent": agent, "title": "board-title-" + tag,
                 "startedAt": 1_799_999_000_000, "lastEventAt": 1_799_999_900_000,
                 "lastTool": "board-tool-" + tag, "lastText": "board-text-" + tag})
json.dump({"sessions": rows}, open(sys.argv[1], "w"))
BOARD

# scoped <caller> [args...]: run swarm-status with OPENCODE_SESSION_ID=<caller> ("-" = unset) and the board file.
# stdout goes to $out, stderr to $err, the exit code to $rc.
scoped() {
  local caller="$1"
  shift
  rc=0
  if [ "$caller" = "-" ]; then
    out="$(env -u OPENCODE_SESSION_ID SWARM_BOARD_PATH="$work/board.json" "$ROOT/bin/swarm-status" "$@" 2> "$work/err")" || rc=$?
  else
    out="$(OPENCODE_SESSION_ID="$caller" SWARM_BOARD_PATH="$work/board.json" "$ROOT/bin/swarm-status" "$@" 2> "$work/err")" || rc=$?
  fi
  err="$(cat -- "$work/err")"
}
ids_of() { # the sorted session ids of a --json output on stdin
  python3 -c 'import json,sys; print(" ".join(sorted(s["id"] for s in json.load(sys.stdin)["sessions"])))'
}
sorted_words() { tr ' ' '\n' <<< "$1" | sort | tr '\n' ' ' | sed 's/ $//'; }

# --- caller = main of A: exactly the sessions of A, nothing of B
scoped "$A_MAIN" --json
[ "$rc" = 0 ] || fail "scope A main: exit $rc: $err"
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS")" ] || fail "scope A main: wrong sessions: $(ids_of <<< "$out")"
! grep -Eq "$B_PATTERN" <<< "$out" || fail "scope A main: tree B shows in --json: $out"
scoped "$A_MAIN"
[ "$rc" = 0 ] || fail "scope A main (text): exit $rc: $err"
for t in title-A-main title-A-orch title-A-work1 title-A-work2 shell_A board-tool-A; do
  grep -q "$t" <<< "$out" || fail "scope A main (text): $t is missing: $out"
done
! grep -Eq "$B_PATTERN" <<< "$out" || fail "scope A main (text): tree B shows: $out"
# no hint and no count of other sessions: a header, 4 sessions and 1 shell job, nothing else
[ "$(wc -l <<< "$out")" = 6 ] || fail "scope A main (text): expected 6 lines (header, 4 sessions, 1 shell job), got: $out"
[ -z "$err" ] || fail "scope A main: stderr: $err"

# --- caller = a WORKER of A: the climb to the root shows the whole tree of A
scoped "$A_W2" --json
[ "$rc" = 0 ] || fail "scope A worker: exit $rc: $err"
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS")" ] || fail "scope A worker: wrong sessions: $(ids_of <<< "$out")"
scoped "$A_W2"
! grep -Eq "$B_PATTERN" <<< "$out" || fail "scope A worker: tree B shows: $out"
# ... and the orchestrator of B shows tree B only (its main session does not run)
scoped "$B_ORCH" --json
[ "$(ids_of <<< "$out")" = "$(sorted_words "$B_ORCH $B_W1")" ] || fail "scope B orch: wrong sessions: $(ids_of <<< "$out")"
! grep -q "title-A" <<< "$out" || fail "scope B orch: tree A shows: $out"

# --- --all shows both trees and the idle top-level session of B
scoped "$A_MAIN" --all --json
[ "$rc" = 0 ] || fail "--all: exit $rc: $err"
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS $B_MAIN $B_ORCH $B_W1")" ] || fail "--all: wrong sessions: $(ids_of <<< "$out")"
scoped "$A_MAIN" --all
for t in title-A-main title-B-main title-B-orch title-B-work1 title-B-shell title-A-shell board-text-B; do
  grep -q "$t" <<< "$out" || fail "--all (text): $t is missing: $out"
done
# --all needs no caller on the server
scoped ses_does_not_exist --all --json
[ "$rc" = 0 ] || fail "--all with an unknown caller: exit $rc: $err"

# --- the env unset: the old default, the running sessions of both trees (the idle B main needs --all)
scoped - --json
[ "$rc" = 0 ] || fail "env unset: exit $rc: $err"
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS $B_ORCH $B_W1")" ] || fail "env unset: wrong sessions: $(ids_of <<< "$out")"
scoped -
for t in title-A-work1 title-B-orch title-B-shell board-text-B; do
  grep -q "$t" <<< "$out" || fail "env unset (text): $t is missing: $out"
done
scoped - --all --json
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS $B_MAIN $B_ORCH $B_W1")" ] || fail "env unset --all: wrong sessions: $(ids_of <<< "$out")"
# an empty OPENCODE_SESSION_ID counts as unset
scoped "" --json
[ "$rc" = 0 ] || fail "env empty: exit $rc: $err"
[ "$(ids_of <<< "$out")" = "$(sorted_words "$A_IDS $B_ORCH $B_W1")" ] || fail "env empty: wrong sessions: $(ids_of <<< "$out")"

# --- the caller is not in the session list: one error line, exit 1, no output
scoped ses_does_not_exist
[ "$rc" = 1 ] || fail "unknown caller: exit $rc"
[ -z "$out" ] || fail "unknown caller: stdout is not empty: $out"
[ "$(wc -l <<< "$err")" = 1 ] || fail "unknown caller: expected one error line, got: $err"
grep -q "^swarm-status: cannot find your session ses_does_not_exist" <<< "$err" || fail "unknown caller: not the error line: $err"
! grep -Eq "title-|Traceback" <<< "$out$err" || fail "unknown caller: a leak or a stack trace: $out $err"
scoped ses_does_not_exist "$A_W1"
[ "$rc" = 1 ] || fail "unknown caller with an id: exit $rc"
[ -z "$out" ] || fail "unknown caller with an id: stdout is not empty: $out"

# --- swarm-status <sessionID>
scoped "$A_MAIN" "$B_W1"
[ "$rc" = 1 ] || fail "tail B from A: exit $rc"
[ "$err" = "swarm-status: not in this session tree" ] || fail "tail B from A: wrong line: $err"
[ -z "$out" ] || fail "tail B from A: stdout is not empty: $out"
scoped "$A_MAIN" "$B_W1" --all
[ "$rc" = 0 ] || fail "tail B from A with --all: exit $rc: $err"
grep -q "hello $B_W1" <<< "$out" || fail "tail B from A with --all: no messages: $out"
scoped "$A_MAIN" "$A_W1"
[ "$rc" = 0 ] || fail "tail A from A: exit $rc: $err"
grep -q "hello $A_W1" <<< "$out" || fail "tail A from A: no messages: $out"
scoped - "$B_W1"
[ "$rc" = 0 ] || fail "tail B with the env unset: exit $rc: $err"
grep -q "hello $B_W1" <<< "$out" || fail "tail B with the env unset: no messages: $out"
scoped "$A_MAIN" ses_ghost_missing
{ [ "$rc" = 1 ] && [ "$err" = "swarm-status: not in this session tree" ]; } || fail "tail of an unknown id: $rc $err"

# --- the board: no row of tree B with the scope on; the rows of tree A stay
scoped "$A_W1" --json
! grep -Eq "board-text-B|board-tool-B|board-title-B" <<< "$out" || fail "board (json): a row of tree B shows: $out"
grep -q "board-text-A" <<< "$out" || fail "board (json): the rows of tree A are gone: $out"

# --- swarm-abort <sessionID>
posts_clear() { : > "$work/posts"; }
abortcmd() { # <caller|-> args...: run swarm-abort; stdout in $out, stderr in $err, exit code in $rc
  local caller="$1"
  shift
  rc=0
  if [ "$caller" = "-" ]; then
    out="$(env -u OPENCODE_SESSION_ID "$ROOT/bin/swarm-abort" "$@" 2> "$work/err")" || rc=$?
  else
    out="$(OPENCODE_SESSION_ID="$caller" "$ROOT/bin/swarm-abort" "$@" 2> "$work/err")" || rc=$?
  fi
  err="$(cat -- "$work/err")"
}

posts_clear
abortcmd "$A_MAIN" "$B_W1"
[ "$rc" = 1 ] || fail "abort B from A: exit $rc"
[ "$(wc -l <<< "$err")" = 1 ] || fail "abort B from A: expected one error line, got: $err"
grep -q "^swarm-abort: refusing: .*not in this session tree" <<< "$err" || fail "abort B from A: wrong line: $err"
[ ! -s "$work/posts" ] || fail "abort B from A: the server got a request: $(cat -- "$work/posts")"
# no override: --force does not help
abortcmd "$A_MAIN" --force "$B_MAIN"
[ "$rc" = 1 ] || fail "abort B main from A with --force: exit $rc"
[ ! -s "$work/posts" ] || fail "abort B main from A with --force: the server got a request"
# a dry run is refused too
abortcmd "$A_MAIN" --dry-run "$B_W1"
[ "$rc" = 1 ] || fail "dry-run abort B from A: exit $rc"
! grep -q "dry-run: would" <<< "$out" || fail "dry-run abort B from A: $out"
# an unknown target is refused
abortcmd "$A_MAIN" ses_ghost_missing
[ "$rc" = 1 ] || fail "abort of an unknown id: exit $rc"
[ ! -s "$work/posts" ] || fail "abort of an unknown id: the server got a request"
# the caller is not on the server: refused, one line
abortcmd ses_does_not_exist "$A_W1"
[ "$rc" = 1 ] || fail "abort with an unknown caller: exit $rc"
[ "$(wc -l <<< "$err")" = 1 ] || fail "abort with an unknown caller: expected one error line, got: $err"
[ ! -s "$work/posts" ] || fail "abort with an unknown caller: the server got a request"
# a session of the own tree is sent (from the main of A, and from a worker of A)
abortcmd "$A_MAIN" "$A_W1"
[ "$rc" = 0 ] || fail "abort A worker from A main: exit $rc: $err"
grep -q "^sent: POST /api/session/$A_W1/interrupt" <<< "$out" || fail "abort A worker from A main: no sent line: $out"
grep -qx "/api/session/$A_W1/interrupt" "$work/posts" || fail "abort A worker from A main: the server got no request"
posts_clear
abortcmd "$A_W2" "$A_ORCH"
[ "$rc" = 0 ] || fail "abort A orchestrator from A worker: exit $rc: $err"
grep -qx "/api/session/$A_ORCH/interrupt" "$work/posts" || fail "abort A orchestrator from A worker: the server got no request"
# the old guards stay: the own session and a main session need --force
posts_clear
abortcmd "$A_W2" "$A_W2"
{ [ "$rc" = 1 ] && grep -q "this session" <<< "$err"; } || fail "abort of the own session: $rc $err"
abortcmd "$A_W2" "$A_MAIN"
{ [ "$rc" = 1 ] && grep -q "main session" <<< "$err"; } || fail "abort of the main session: $rc $err"
[ ! -s "$work/posts" ] || fail "old guards: the server got a request"
# the env unset: the abort of tree B is sent
abortcmd - "$B_W1"
[ "$rc" = 0 ] || fail "abort B with the env unset: exit $rc: $err"
grep -qx "/api/session/$B_W1/interrupt" "$work/posts" || fail "abort B with the env unset: the server got no request"

# --- swarm-abort --job: the job record names its session
posts_clear
abortcmd "$A_MAIN" --job jobx_sub_B
[ "$rc" = 1 ] || fail "abort job of B from A: exit $rc"
{ [ "$(wc -l <<< "$err")" = 1 ] && grep -q "^swarm-abort: refusing: .*not in this session tree" <<< "$err"; } || fail "abort job of B from A: wrong line: $err"
abortcmd "$A_MAIN" --job jobx_shell_B
[ "$rc" = 1 ] || fail "abort shell job of B from A: exit $rc"
abortcmd "$A_MAIN" --dry-run --job jobx_shell_B
[ "$rc" = 1 ] || fail "dry-run abort shell job of B from A: exit $rc"
[ ! -s "$work/posts" ] || fail "abort job of B from A: the server got a request: $(cat -- "$work/posts")"
abortcmd "$A_MAIN" --job jobx_sub_A
[ "$rc" = 0 ] || fail "abort job of A from A: exit $rc: $err"
grep -q "^sent: POST /api/experimental/job/jobx_sub_A/cancel" <<< "$out" || fail "abort job of A from A: no sent line: $out"
grep -qx "/api/experimental/job/jobx_sub_A/cancel" "$work/posts" || fail "abort job of A from A: the server got no request"
abortcmd "$A_W1" --job jobx_shell_A
[ "$rc" = 0 ] || fail "abort shell job of A from an A worker: exit $rc: $err"
# a job with an unknown session, a job with no session, an unknown job: refused when the env is set
posts_clear
for j in jobx_ghost jobx_nosess jobx_missing; do
  abortcmd "$A_MAIN" --job "$j"
  [ "$rc" = 1 ] || fail "abort job $j with the env set: exit $rc"
  { [ "$(wc -l <<< "$err")" = 1 ] && grep -q "^swarm-abort: refusing: " <<< "$err"; } || fail "abort job $j: wrong line: $err"
done
[ ! -s "$work/posts" ] || fail "abort of an unknown job: the server got a request"
# the job list fails while the env is set: refused (fail closed), one line, no stack trace
for m in 500 404; do
  echo "$m" > "$work/mode"
  abortcmd "$A_MAIN" --job jobx_sub_A
  [ "$rc" = 1 ] || fail "abort job, list $m, env set: exit $rc"
  { [ "$(wc -l <<< "$err")" = 1 ] && grep -q "^swarm-abort: " <<< "$err"; } || fail "abort job, list $m, env set: wrong line: $err"
  ! grep -Eq "Traceback|line [0-9]+:" <<< "$err" || fail "abort job, list $m, env set: stack trace: $err"
done
echo ok > "$work/mode"
[ ! -s "$work/posts" ] || fail "abort job, failing list: the server got a request"
# the env unset: the same jobs work as before
abortcmd - --job jobx_shell_B
[ "$rc" = 0 ] || fail "abort job of B with the env unset: exit $rc: $err"
grep -qx "/api/experimental/job/jobx_shell_B/cancel" "$work/posts" || fail "abort job of B with the env unset: the server got no request"
posts_clear
abortcmd - --job jobx_ghost
[ "$rc" = 0 ] || fail "abort of a job with an unknown session and the env unset: exit $rc: $err"
grep -qx "/api/experimental/job/jobx_ghost/cancel" "$work/posts" || fail "abort of a job with an unknown session and the env unset: no request"

echo "scope tests: ok"

echo "bin api tests: ok"
