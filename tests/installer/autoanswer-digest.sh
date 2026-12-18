#!/usr/bin/env bash
# Test for bin/autoanswer-digest: window, counts, bad lines, null action, every reason, no session id.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
cmd="$ROOT/bin/autoanswer-digest"
fail() { echo "FAIL: $*" >&2; exit 1; }

log="$work/log.jsonl"
python3 - "$log" << 'PY'
import json, sys
from datetime import datetime, timedelta, timezone
now = datetime.now(timezone.utc)
def rec(h, **kw):
    r = {"ts": (now - timedelta(hours=h)).isoformat().replace("+00:00", "Z"), "mode": "auto", "rule": "r1",
         "answer": "yes", "action": "Run the tests?", "key": "k", "sent": False}
    r.update(kw)
    return json.dumps(r)
lines = [
    rec(1, sent=True, rule="ok-rule", action="x" * 200, sess="0123456789ab"),
    rec(2, mode="dry-run", rule="dry-rule"),
    rec(3, action=None, reason="no rule matched"),
    rec(30, sent=True, rule="old-rule"),
    "not json",
    '{"ts": "bad date"}',
    rec(4, reason="must_match"), rec(4, reason="compound"), rec(4, reason="cap reached"),
    rec(4, reason="max_uses"), rec(4, reason="scope"), rec(4, reason="scope unknown", open=2, extra=1),
]
open(sys.argv[1], "w").write("\n".join(lines) + "\n")
PY

out="$("$cmd" "$log")"
echo "$out"
n=$(printf '%s\n' "$out" | wc -l)
[ "$n" -le 20 ] || fail "output has $n lines"
grep -q "9 records, 1 sent, 1 would-answer, 7 refused" <<< "$out" || fail "bad totals"
grep -q "ok-rule" <<< "$out" || fail "sent rule missing"
grep -q "dry-rule" <<< "$out" || fail "would-answer rule missing"
grep -q "old-rule" <<< "$out" && fail "record outside the window was counted"
for r in "must_match: 1" "compound: 1" "cap reached: 1" "max_uses: 1" "scope: 1" "scope unknown: 1" "no rule matched: 1"; do
  grep -q -- "$r" <<< "$out" || fail "reason count missing: $r"
done
grep -q "skipped 2 bad lines" <<< "$out" || fail "bad lines not counted"
if awk '{ if (length($0) > 130) exit 1 }' <<< "$out"; then :; else fail "a line is too long"; fi
grep -Eq '[0-9a-f]{12}|ses_' <<< "$out" && fail "output has a session id pattern"

# the window: 48 hours counts the old record
grep -q "old-rule" <<< "$("$cmd" --hours 48 "$log")" || fail "--hours 48 missed old-rule"

# missing and empty logs
[ "$("$cmd" "$work/none.jsonl")" = "no auto-answer records in the last 24 hours" ] || fail "missing log text"
: > "$work/empty.jsonl"
[ "$("$cmd" "$work/empty.jsonl")" = "no auto-answer records in the last 24 hours" ] || fail "empty log text"

# the default path
mkdir -p "$work/cfg/swarm-delegation"
cp "$log" "$work/cfg/swarm-delegation/autoanswer.log.jsonl"
grep -q "9 records" <<< "$(OPENCODE_CONFIG_DIR="$work/cfg" "$cmd")" || fail "default path not used"

# wrong arguments
for args in "--hours" "--hours x" "--hours 0" "--bogus" "a b"; do
  # shellcheck disable=SC2086
  if "$cmd" $args > /dev/null 2>&1; then fail "expected exit 2 for: $args"; fi
done
echo "autoanswer-digest: ok"
