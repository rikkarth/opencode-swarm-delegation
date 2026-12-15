#!/usr/bin/env bash
# default_agent: the installer never writes it. An older release did and recorded it in the manifest.
# Cases: fresh install, legacy migration (unchanged value, user-changed value), a user's own value,
# dry-run, uninstall with a legacy manifest, --check and --no-default-agent. Throwaway dirs only.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
models='p/cheap#low,high=simple;p/strong#medium,high=hard'
inst="$ROOT/install.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
fresh() { rm -rf -- "${work:?}/$1"; mkdir -p -- "$work/$1"; printf '%s' "$work/$1"; }
# The value of default_agent in a config file, or "<absent>".
da() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1])).get("default_agent", "<absent>"))' "$1"; }
# The value that the manifest records for default_agent, or "<untracked>".
tracked() { python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))["config"]["keys"].get("default_agent", "<untracked>"))' "$1/swarm-delegation/manifest.json"; }
# Make a legacy install: a normal install, then default_agent=$2 in opencode.json and "main" in the manifest.
legacy() { # name value
  local c; c="$(fresh "$1")"
  printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
  "$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
  python3 - "$c" "$2" <<'PY'
import json, sys
c, value = sys.argv[1:]
p = c + "/opencode.json"; d = json.load(open(p)); d["default_agent"] = value; json.dump(d, open(p, "w"), indent=2)
m = c + "/swarm-delegation/manifest.json"; d = json.load(open(m)); d["config"]["keys"]["default_agent"] = "main"; json.dump(d, open(m, "w"), indent=2)
PY
  printf '%s' "$c"
}

# --- a fresh install writes no default_agent and tracks none
c="$(fresh fresh)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ "$(da "$c/opencode.json")" = "<absent>" ] || fail "a fresh install wrote default_agent"
[ "$(tracked "$c")" = "<untracked>" ] || fail "a fresh install tracks default_agent"
"$inst" --config-dir "$c" --check --no-bin > /dev/null || fail "--check failed after a fresh install"

# --- legacy, value unchanged: removed, untracked, in the plan, and the rest of the file stays
c="$(legacy legacy-same main)"
cp -- "$c/opencode.json" "$work/legacy-before.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --dry-run)"
grep -q 'default_agent: remove installer-set main, OpenCode falls back to build' <<< "$out" || fail "dry run does not show the removal: $out"
cmp -s -- "$c/opencode.json" "$work/legacy-before.json" || fail "dry run changed opencode.json"
[ "$(tracked "$c")" = "main" ] || fail "dry run changed the manifest"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null)"
grep -q 'Backup:' <<< "$out" || fail "the removal made no backup: $out"
[ "$(da "$c/opencode.json")" = "<absent>" ] || fail "the legacy default_agent was not removed"
[ "$(tracked "$c")" = "<untracked>" ] || fail "the legacy default_agent is still tracked"
python3 - "$c/opencode.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["a"] == 1 and "main" in d["agents"] and d["experimental"]["subagent_depth"] == 2, d
PY
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "the run after the migration changed something: $out"

# --- legacy, value changed by the user: kept, untracked, plan says so, no config write
c="$(legacy legacy-changed build)"
cp -- "$c/opencode.json" "$work/legacy-before.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --dry-run)"
grep -q 'default_agent: yours, no longer tracked' <<< "$out" || fail "dry run does not show the untracking: $out"
! grep -q 'Dry run: nothing to do' <<< "$out" || fail "dry run says there is nothing to do"
[ "$(tracked "$c")" = "main" ] || fail "dry run changed the manifest"
"$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null > /dev/null
[ "$(da "$c/opencode.json")" = "build" ] || fail "the user's default_agent was changed"
cmp -s -- "$c/opencode.json" "$work/legacy-before.json" || fail "opencode.json changed, but only the manifest should"
[ "$(tracked "$c")" = "<untracked>" ] || fail "the user's default_agent is still tracked"
"$inst" --config-dir "$c" --uninstall > /dev/null
[ "$(da "$c/opencode.json")" = "build" ] || fail "uninstall removed the user's default_agent"

# --- a default_agent the installer never recorded: untouched, untracked, no conflict (also "main")
for value in main plan; do
  c="$(fresh "own-$value")"
  printf '{\n  "default_agent": "%s"\n}\n' "$value" > "$c/opencode.json"
  out="$("$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null 2>&1)" || fail "own default_agent $value: the install failed: $out"
  ! grep -q 'Conflicts' <<< "$out" || fail "own default_agent $value gave a conflict: $out"
  ! grep -q 'default_agent:' <<< "$out" || fail "own default_agent $value is in the plan: $out"
  [ "$(da "$c/opencode.json")" = "$value" ] || fail "own default_agent $value was changed"
  [ "$(tracked "$c")" = "<untracked>" ] || fail "own default_agent $value is tracked"
  "$inst" --config-dir "$c" --uninstall > /dev/null
  [ "$(da "$c/opencode.json")" = "$value" ] || fail "uninstall removed own default_agent $value"
done

# --- uninstall with a legacy manifest still removes the installer-set value
c="$(legacy legacy-uninstall main)"
"$inst" --config-dir "$c" --uninstall > /dev/null
[ ! -e "$c/opencode.json" ] || [ "$(da "$c/opencode.json")" = "<absent>" ] || fail "uninstall left the legacy default_agent"
c="$(legacy legacy-uninstall-changed build)"
"$inst" --config-dir "$c" --uninstall > /dev/null
[ "$(da "$c/opencode.json")" = "build" ] || fail "uninstall removed a changed legacy default_agent"

# --- --check: a manifest that still tracks default_agent is drift, and a re-run clears it
c="$(legacy legacy-check main)"
expect="installer-set default_agent still tracked; re-run install.sh"
if out="$("$inst" --config-dir "$c" --check --no-bin 2>&1)"; then fail "--check passed with a tracked default_agent: $out"; fi
grep -q "$expect" <<< "$out" || fail "--check does not name the tracked default_agent: $out"
"$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null > /dev/null
"$inst" --config-dir "$c" --check --no-bin > /dev/null || fail "--check still fails after the re-run"
# An untracked default_agent of any value is not drift.
c="$(fresh check-own)"
printf '{\n  "default_agent": "build"\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
"$inst" --config-dir "$c" --check --no-bin > /dev/null || fail "--check reports an untracked default_agent"

# --- --no-default-agent is accepted and does nothing
c="$(fresh flag)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --no-default-agent)" || fail "--no-default-agent was refused"
grep -q 'no longer needed' <<< "$out" || fail "--no-default-agent printed no hint: $out"
[ "$(da "$c/opencode.json")" = "<absent>" ] || fail "default_agent was written"

echo "default-agent: ok"
