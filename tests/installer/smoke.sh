#!/usr/bin/env bash
# Smoke test for install.sh in a throwaway config dir: dry-run, install, idempotence,
# conflict refusal, JSONC refusal and a byte-exact uninstall. No network, no opencode needed.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export OPENCODE_CONFIG_DIR="$work/cfg"
mkdir -p -- "$OPENCODE_CONFIG_DIR"
printf '{\n  "watcher": { "ignore": ["x"] }\n}\n' > "$OPENCODE_CONFIG_DIR/opencode.json"
cp -- "$OPENCODE_CONFIG_DIR/opencode.json" "$work/original.json"
models='p/cheap#low,high=simple;p/strong#medium,high=hard'

fail() { echo "FAIL: $*" >&2; exit 1; }

"$ROOT/install.sh" --dry-run --no-detect --models "$models" > /dev/null
cmp -s -- "$OPENCODE_CONFIG_DIR/opencode.json" "$work/original.json" || fail "dry run changed opencode.json"
[ ! -e "$OPENCODE_CONFIG_DIR/plugins" ] || fail "dry run wrote plugins"

"$ROOT/install.sh" --no-detect --models "$models" --main-model p/strong#high > /dev/null
python3 - "$OPENCODE_CONFIG_DIR/opencode.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["watcher"] == {"ignore": ["x"]}, "existing key lost"
assert d["default_agent"] == "main" and d["experimental"]["subagent_depth"] == 2
assert d["agents"]["main"]["model"] == "p/strong#high"
assert d["agents"]["orchestrator"]["model"] == "claude-agent/opus#xhigh", "the orchestrator default must be opus xhigh"
assert 'set the `model` of the subagent tool to "claude-agent/opus#xhigh"' in d["agents"]["main"]["system"]
assert "p/cheap (#low|high): simple" in d["agents"]["orchestrator"]["system"]
assert "{{" not in d["agents"]["orchestrator"]["system"]
PY

for plugin in autoanswer model-allowlist subagent-cascade orchestrator-quiet swarm-watchdog; do
  cmp -s -- "$ROOT/plugins/$plugin.ts" "$OPENCODE_CONFIG_DIR/plugins/$plugin.ts" || fail "plugin $plugin.ts not installed"
done
[ -f "$OPENCODE_CONFIG_DIR/swarm-delegation/watchdog.json" ] || fail "watchdog.json not written"
grep -q '"swarm-delegation/watchdog.json"' "$OPENCODE_CONFIG_DIR/swarm-delegation/manifest.json" || fail "watchdog.json not in the manifest"
grep -q '"plugins/swarm-watchdog.ts"' "$OPENCODE_CONFIG_DIR/swarm-delegation/manifest.json" || fail "swarm-watchdog.ts not in the manifest"
grep -q '"mode": "dry-run"' "$OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.json" || fail "autoanswer.json not written with mode dry-run"
! grep -q 'autoanswer.json' "$OPENCODE_CONFIG_DIR/swarm-delegation/manifest.json" || fail "the manifest lists autoanswer.json"

out="$("$ROOT/install.sh" --no-detect --models "$models" --main-model p/strong#high)"
grep -q "Nothing to do" <<< "$out" || fail "the second run changed something"

# An existing, different agent named main is refused without --force.
conflict="$work/conflict"
mkdir -p -- "$conflict"
echo '{"agents":{"main":{"system":"mine"}}}' > "$conflict/opencode.json"
if "$ROOT/install.sh" --config-dir "$conflict" --no-detect --models "$models" < /dev/null > /dev/null 2>&1; then fail "conflict was overwritten"; fi
grep -q '"mine"' "$conflict/opencode.json" || fail "the installer changed the conflicting config"

# JSONC is refused, untouched.
jsonc="$work/jsonc"
mkdir -p -- "$jsonc"
printf '{\n // note\n "a": 1\n}\n' > "$jsonc/opencode.json"
if "$ROOT/install.sh" --config-dir "$jsonc" --no-detect --models "$models" > /dev/null 2>&1; then fail "JSONC was edited"; fi

"$ROOT/install.sh" --uninstall > /dev/null
cmp -s -- "$OPENCODE_CONFIG_DIR/opencode.json" "$work/original.json" || fail "uninstall did not restore the original file"
[ ! -e "$OPENCODE_CONFIG_DIR/plugins" ] || fail "uninstall did not remove the plugins"
# Only the auto-answer settings of the user stay.
[ "$(ls -A "$OPENCODE_CONFIG_DIR/swarm-delegation")" = autoanswer.json ] || fail "uninstall left more than autoanswer.json: $(ls -A "$OPENCODE_CONFIG_DIR/swarm-delegation")"
echo "installer smoke test: ok"
