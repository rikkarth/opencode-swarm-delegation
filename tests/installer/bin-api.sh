#!/usr/bin/env bash
# Tests for swarm-status and swarm-abort against a failing experimental job endpoint.
# A fake HTTP server on 127.0.0.1 (random port) answers the OpenCode API paths. A stub `opencode` on
# PATH sends `opencode api` calls to it and mirrors the real command: on a non-2xx status it prints
# "HTTP <code>" and exits 1. The mode file tells the server what the job endpoint does. No network
# beyond 127.0.0.1. The server stops by its saved PID.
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
JOB = {"id": "job_1", "kind": "shell", "status": "running", "title": "sleep", "sessionID": "ses_x", "time": {"started": 1}}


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

    def job(self):
        m = self.mode()
        if m == "ok":
            return self.reply(200, {"data": [JOB]})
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
        if p == "/api/session/active":
            return self.reply(200, {"data": {}})
        if p == "/api/session":
            return self.reply(200, {"data": []})
        self.reply(404, {"message": "no route"})

    def do_POST(self):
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
python3 -I "$work/server.py" "$work/mode" "$work/port" &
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

echo "bin api tests: ok"
