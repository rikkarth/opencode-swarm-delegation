#!/usr/bin/env bash
# Installer tests for the optional orchestrator lock: the "orchestrator_pairs" and "orchestrator_default"
# keys of models.json. Without pairs there is no lock. With pairs, --orchestrator-model must be one of them.
# Each case gets a fresh config dir under a scratch dir. No network, no opencode needed.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work/home"
mkdir -p -- "$HOME"
unset OPENCODE_CONFIG_DIR SWARM_BIN_DIR XDG_CONFIG_HOME XDG_BIN_HOME
inst="$ROOT/install.sh"
models='p/cheap#low,high=simple;p/strong#medium,high=hard'

fail() { echo "FAIL: $*" >&2; exit 1; }
fresh() { rm -rf -- "${work:?}/$1"; mkdir -p -- "$work/$1"; printf '%s' "$work/$1"; }
# Run a command expecting a non-zero exit; keep its combined output in $out.
expect_fail() { if out="$("$@" 2>&1)"; then fail "expected failure: $*"; fi; }
# install CFG [args...]: install in a config dir, with no bin dir and no detection.
install_in() { local c="$1"; shift; "$inst" --config-dir "$c" --no-bin --no-detect "$@" > /dev/null; }
check_in() { "$inst" --check --config-dir "$1" --no-bin; }
# agent_field CFG AGENT FIELD: a field of an installed agent ("" when it is not set).
agent_field() {
  python3 -I -c 'import json, sys; print(json.load(open(sys.argv[1])).get("agents", {}).get(sys.argv[2], {}).get(sys.argv[3], ""))' "$1/opencode.json" "$2" "$3"
}
# models_file PATH [KEY=JSON ...]: a models.json with the worker models and the extra keys.
models_file() {
  local path="$1"
  shift
  python3 -I - "$path" "$@" <<'PY'
import json, sys
doc = {"models": {"p/cheap": {"efforts": ["low", "high"], "use": "simple"}, "p/strong": {"efforts": ["medium", "high"]}}, "require_model_for": ["orchestrator"]}
for kv in sys.argv[2:]:
    key, value = kv.split("=", 1)
    doc[key] = json.loads(value)
json.dump(doc, open(sys.argv[1], "w"))
PY
}
pairs='["provider-x/model-a#high","provider-x/model-b#low","provider-y/model-c#medium"]'

# --- no pairs: no lock. The model that the user gives is used, and nothing about a lock is said.
c="$(fresh nopairs)"
install_in "$c" --models "$models" --orchestrator-model provider-x/anything#low
[ "$(agent_field "$c" orchestrator model)" = "provider-x/anything#low" ] || fail "no pairs: --orchestrator-model was not applied"
python3 -I - "$c/opencode.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
main = d["agents"]["main"]["system"]
assert "ORCHESTRATOR MODEL" not in main, "no pairs: the main prompt has the lock rule"
assert "{{" not in main
PY
out="$(check_in "$c")" || fail "no pairs: --check fails: $out"
! grep -q "orchestrator lock" <<< "$out" || fail "no pairs: --check names a lock: $out"
install_in "$c" --force
[ "$(agent_field "$c" orchestrator model)" = "provider-x/anything#low" ] || fail "no pairs: a re-run lost the orchestrator model"
c="$(fresh nopairs-default)"
install_in "$c" --models "$models"
[ -z "$(agent_field "$c" orchestrator model)" ] || fail "no pairs: the orchestrator has a model with no flag"
check_in "$c" > /dev/null || fail "no pairs: --check fails with no orchestrator model"
c="$(fresh emptypairs)"
models_file "$work/empty.json" 'orchestrator_pairs=[]'
install_in "$c" --models-file "$work/empty.json" --orchestrator-model provider-x/anything#low
[ "$(agent_field "$c" orchestrator model)" = "provider-x/anything#low" ] || fail "empty pairs: --orchestrator-model was not applied"
check_in "$c" > /dev/null || fail "empty pairs: --check fails"

# --- pairs and a default
models_file "$work/with.json" "orchestrator_pairs=$pairs" 'orchestrator_default="provider-x/model-b#low"'
c="$(fresh pairs)"
install_in "$c" --models-file "$work/with.json"
[ "$(agent_field "$c" orchestrator model)" = "provider-x/model-b#low" ] || fail "pairs: the default was not written: $(agent_field "$c" orchestrator model)"
python3 -I - "$c/opencode.json" <<'PY'
import json, sys
main = json.load(open(sys.argv[1]))["agents"]["main"]["system"]
assert 'set the `model` of the subagent tool to "provider-x/model-b#low"' in main, "the rule does not name the model"
assert "The only allowed models are provider-x/model-a#high, provider-x/model-b#low, provider-y/model-c#medium." in main
assert "When in doubt, use provider-x/model-b#low." in main
assert "{{" not in main
PY
out="$(check_in "$c")" || fail "pairs: --check fails: $out"
grep -q "orchestrator lock: provider-x/model-b#low" <<< "$out" || fail "pairs: --check does not show the lock: $out"
# a given pair wins; a model outside the pairs is refused, also with --force
install_in "$c" --orchestrator-model provider-y/model-c#medium
[ "$(agent_field "$c" orchestrator model)" = "provider-y/model-c#medium" ] || fail "pairs: --orchestrator-model was not applied"
for bad in provider-x/anything#low provider-x/model-a#low provider-x/model-a provider-z/model-c#medium; do
  expect_fail "$inst" --config-dir "$c" --no-bin --no-detect --orchestrator-model "$bad" --force
  grep -q "must be one of: provider-x/model-a#high, provider-x/model-b#low, provider-y/model-c#medium" <<< "$out" || fail "pairs: the error does not list the pairs: $out"
done
# a re-run and --force keep an allowed pair
install_in "$c"
[ "$(agent_field "$c" orchestrator model)" = "provider-y/model-c#medium" ] || fail "pairs: a re-run lost the orchestrator model"
install_in "$c" --force
[ "$(agent_field "$c" orchestrator model)" = "provider-y/model-c#medium" ] || fail "pairs: --force lost the orchestrator model"
# another model is drift, and the next install replaces it with the default
python3 -I - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["agents"]["orchestrator"]["model"] = "provider-x/model-a#low"; json.dump(d, open(p, "w"), indent=2)
PY
expect_fail "$inst" --check --config-dir "$c" --no-bin
grep -q "agents.orchestrator.model is provider-x/model-a#low, not an allowed pair" <<< "$out" || fail "pairs: --check misses a model outside the pairs: $out"
out="$("$inst" --config-dir "$c" --no-bin --no-detect --force)"
grep -q "It becomes provider-x/model-b#low" <<< "$out" || fail "pairs: the install does not say that it replaced the model: $out"
[ "$(agent_field "$c" orchestrator model)" = "provider-x/model-b#low" ] || fail "pairs: a model outside the pairs was kept"
check_in "$c" > /dev/null || fail "pairs: --check fails after the repair"
# pairs added to an installed models.json with no pairs: the next install pins the orchestrator
c="$(fresh addpairs)"
install_in "$c" --models "$models" --orchestrator-model provider-x/anything#low
install_in "$c" --models-file "$work/with.json"
[ "$(agent_field "$c" orchestrator model)" = "provider-x/model-b#low" ] || fail "pairs added: the model was not replaced"

# --- no default: the first pair
models_file "$work/nodefault.json" "orchestrator_pairs=$pairs"
c="$(fresh nodefault)"
install_in "$c" --models-file "$work/nodefault.json"
[ "$(agent_field "$c" orchestrator model)" = "provider-x/model-a#high" ] || fail "no default: the first pair was not used: $(agent_field "$c" orchestrator model)"
grep -q 'When in doubt, use provider-x/model-a#high.' "$c/opencode.json" || fail "no default: the rule does not name the first pair"
check_in "$c" > /dev/null || fail "no default: --check fails"

# --- an existing models.json with pairs is used when no model flag is given
c="$(fresh keptfile)"
install_in "$c" --models-file "$work/with.json"
install_in "$c" --orchestrator-model provider-x/model-a#high
[ "$(agent_field "$c" orchestrator model)" = "provider-x/model-a#high" ] || fail "kept models.json: the pairs were not read from the installed file"

# --- invalid values are refused, and nothing is written
models_file "$work/bad1.json" 'orchestrator_pairs="provider-x/model-a#high"'
models_file "$work/bad2.json" 'orchestrator_pairs=["provider-x/model-a"]'
models_file "$work/bad3.json" 'orchestrator_pairs=[5]'
models_file "$work/bad4.json" "orchestrator_pairs=$pairs" 'orchestrator_default="provider-z/model-d#low"'
models_file "$work/bad5.json" "orchestrator_pairs=$pairs" 'orchestrator_default=5'
models_file "$work/bad6.json" 'orchestrator_default="provider-x/model-a#high"'
for n in 1 2 3 4 5 6; do
  c="$(fresh "bad$n")"
  expect_fail "$inst" --config-dir "$c" --no-bin --no-detect --models-file "$work/bad$n.json"
  grep -q "orchestrator_" <<< "$out" || fail "bad$n: the error does not name the key: $out"
  [ ! -e "$c/opencode.json" ] || fail "bad$n: the installer wrote opencode.json"
done
# an installed models.json that became invalid is drift
c="$(fresh baddrift)"
install_in "$c" --models-file "$work/with.json"
cp -- "$work/bad4.json" "$c/swarm-delegation/models.json"
expect_fail "$inst" --check --config-dir "$c" --no-bin
grep -q 'models.json: not usable' <<< "$out" || fail "--check does not report an invalid lock key: $out"

echo "installer orchestrator-pairs test: ok"
