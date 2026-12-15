#!/usr/bin/env bash
# Installer hardening tests: mode and symlink handling, untrusted manifest, re-install then
# uninstall, rollback, read-only config, dry-run, flags and model-ref validation.
# Each case gets a fresh config dir under a scratch dir. No network; opencode is faked where needed.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'chmod -R u+rwX -- "$work" 2> /dev/null || true; rm -rf -- "$work"' EXIT
models='p/cheap#low,high=simple;p/strong#medium,high=hard'
inst="$ROOT/install.sh"

fail() { echo "FAIL: $*" >&2; exit 1; }
fresh() { rm -rf -- "${work:?}/$1"; mkdir -p -- "$work/$1"; printf '%s' "$work/$1"; }
mode_of() { stat -c '%a' -- "$1"; }
# Run a command expecting a non-zero exit; keep its combined output in $out.
expect_fail() { if out="$("$@" 2>&1)"; then fail "expected failure: $*"; fi; }

# --- finding 1: re-install, user edits, uninstall keeps the edits
c="$(fresh reinstall)"
printf '{\n  "watcher": { "ignore": ["x"] }\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
# user edit after the first install
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["theme"] = "mine"; json.dump(d, open(p, "w"), indent=2)
PY
# re-install with a changed main model: rewrites the config
"$inst" --config-dir "$c" --no-detect --models "$models" --main-model p/strong#high > /dev/null
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["later"] = "also mine"; json.dump(d, open(p, "w"), indent=2)
PY
"$inst" --config-dir "$c" --uninstall > /dev/null
python3 - "$c/opencode.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d.get("theme") == "mine" and d.get("later") == "also mine", f"user edits lost: {d}"
assert d["watcher"] == {"ignore": ["x"]}
assert "default_agent" not in d and "agents" not in d and "experimental" not in d, f"our keys left: {d}"
PY
[ "$(ls -A "$c/swarm-delegation")" = autoanswer.json ] || fail "uninstall left more than autoanswer.json: $(ls -A "$c/swarm-delegation")"
[ ! -e "$c/plugins" ] || fail "plugins left behind: $(ls -A "$c/plugins")"

# --- swarm-watchdog: an edited watchdog.json survives a re-install and an uninstall
c="$(fresh watchdog)"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ -f "$c/plugins/swarm-watchdog.ts" ] || fail "swarm-watchdog.ts not installed"
printf '{"enabled": false}\n' > "$c/swarm-delegation/watchdog.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "an edited watchdog.json made the re-install change something"
grep -qx '{"enabled": false}' "$c/swarm-delegation/watchdog.json" || fail "re-install replaced the edited watchdog.json"
"$inst" --config-dir "$c" --uninstall > /dev/null
grep -qx '{"enabled": false}' "$c/swarm-delegation/watchdog.json" || fail "uninstall removed the edited watchdog.json"
[ ! -e "$c/plugins/swarm-watchdog.ts" ] || fail "uninstall left swarm-watchdog.ts"

# --- finding 2/3: mode kept, symlink kept and its target updated
c="$(fresh mode)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
chmod 600 "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ "$(mode_of "$c/opencode.json")" = 600 ] || fail "mode not kept: $(mode_of "$c/opencode.json")"
[ -z "$(find "$c" -maxdepth 1 -name '.swarm-delegation-*')" ] || fail "temp file left behind: $(ls -A "$c")"
c="$(fresh newfile)"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ "$(mode_of "$c/opencode.json")" = 600 ] || fail "new opencode.json should be 0600, got $(mode_of "$c/opencode.json")"

c="$(fresh symlink)"
mkdir -p -- "$work/symlink-real"
printf '{\n  "a": 1\n}\n' > "$work/symlink-real/real.json"
chmod 640 "$work/symlink-real/real.json"
ln -s -- "$work/symlink-real/real.json" "$c/opencode.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
[ -L "$c/opencode.json" ] || fail "symlink was replaced by a regular file"
grep -q symlink <<< "$out" || fail "symlink write-through not announced"
grep -q default_agent "$work/symlink-real/real.json" || fail "symlink target not updated"
[ "$(mode_of "$work/symlink-real/real.json")" = 640 ] || fail "target mode changed"
"$inst" --config-dir "$c" --uninstall > /dev/null
[ -L "$c/opencode.json" ] || fail "symlink replaced on uninstall"
! grep -q default_agent "$work/symlink-real/real.json" || fail "uninstall did not clean the target"

# --- finding 4: crafted manifest is ignored
c="$(fresh manifest)"
victim="$work/victim.txt"
echo keep > "$victim"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
python3 - "$c/swarm-delegation/manifest.json" "$victim" "$c" <<'PY'
import hashlib, json, sys
p, victim, cfg = sys.argv[1:]
m = json.load(open(p))
digest = hashlib.sha256(b"keep\n").hexdigest()
m["files"]["../../victim.txt"] = digest
m["files"][victim] = digest
m["files"]["plugins/../../victim.txt"] = digest
m["config"]["backup"] = victim
json.dump(m, open(p, "w"))
PY
out="$("$inst" --config-dir "$c" --uninstall 2>&1)"
[ -f "$victim" ] || fail "crafted manifest deleted a file outside the config dir"
grep -q 'warning' <<< "$out" || fail "no warning for crafted manifest entries"
[ ! -e "$c/plugins/model-allowlist.ts" ] || fail "our own files should still be removed"
# a backup path outside the config dir or without our prefix is ignored
grep -q '"a": 1' "$c/opencode.json" || fail "config damaged"
! grep -q default_agent "$c/opencode.json" || fail "default_agent left"

# --- finding 5: a failure mid-install rolls everything back
c="$(fresh rollback)"
mkdir -p -- "$work/rollback-ro"
printf '{\n  "a": 1\n}\n' > "$work/rollback-ro/real.json"
ln -s -- "$work/rollback-ro/real.json" "$c/opencode.json"
chmod 555 "$work/rollback-ro"
expect_fail "$inst" --config-dir "$c" --no-detect --models "$models"
chmod 755 "$work/rollback-ro"
grep -qi 'restored\|rolled back' <<< "$out" || fail "the installer did not report the rollback: $out"
[ ! -e "$c/plugins" ] && [ ! -e "$c/swarm-delegation" ] || fail "partial state left: $(ls -A "$c")"
[ -z "$(find "$c" -maxdepth 1 -name '*.bak-swarm-delegation-*')" ] || fail "backup left behind after rollback"
[ "$(cat "$work/rollback-ro/real.json")" = "$(printf '{\n  "a": 1\n}')" ] || fail "config changed on failure"

# --- finding 6: read-only config refused unless --force
c="$(fresh readonly)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
chmod 444 "$c/opencode.json"
expect_fail "$inst" --config-dir "$c" --no-detect --models "$models"
grep -qi 'read-only\|not writable' <<< "$out" || fail "there is no read-only message: $out"
[ ! -e "$c/plugins" ] || fail "read-only refusal still wrote plugins"
"$inst" --config-dir "$c" --no-detect --models "$models" --force > /dev/null
[ "$(mode_of "$c/opencode.json")" = 444 ] || fail "forced write changed the mode"
grep -q default_agent "$c/opencode.json" || fail "--force did not write"

# --- --force replaces a hand-edited agent, also when nothing else changed
c="$(fresh force-agent)"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["agents"]["main"]["system"] = "edited by hand"; json.dump(d, open(p, "w"), indent=2)
PY
expect_fail "$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null
grep -q '"edited by hand"' "$c/opencode.json" || fail "the installer replaced an edited agent without --force"
"$inst" --config-dir "$c" --no-detect --models "$models" --force > /dev/null
! grep -q '"edited by hand"' "$c/opencode.json" || fail "--force did not replace the edited agent"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "a re-run after --force changed something"

# --- finding 11: backups are never overwritten
c="$(fresh backups)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
"$inst" --config-dir "$c" --no-detect --models "$models" --main-model p/strong#high > /dev/null
"$inst" --config-dir "$c" --no-detect --models "$models" --main-model p/strong#medium > /dev/null
n="$(find "$c" -maxdepth 1 -name 'opencode.json.bak-swarm-delegation-*' | wc -l)"
[ "$n" -eq 3 ] || fail "expected 3 distinct backups, got $n"

# --- finding 12: uninstall after opencode.json was deleted
c="$(fresh deleted)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
rm -- "$c/opencode.json"
"$inst" --config-dir "$c" --uninstall > /dev/null
[ ! -e "$c/plugins" ] && [ "$(ls -A "$c/swarm-delegation")" = autoanswer.json ] || fail "files left after uninstall with no config: $(ls -A "$c")"
[ ! -e "$c/opencode.json" ] || fail "uninstall created opencode.json"

# --- finding 14: uninstall removes our keys in place and keeps the user's formatting
c="$(fresh format)"
printf '{\n    "watcher": { "ignore": ["x"] },\n    "theme": "mine"\n}\n' > "$c/opencode.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
sed -i 's/"mine"/"mine-edited"/' "$c/opencode.json" # a hand edit: the pre-install backup no longer applies
out="$("$inst" --config-dir "$c" --uninstall)"
grep -q 'in place' <<< "$out" || fail "uninstall did not report in-place removal: $out"
[ "$(cat "$c/opencode.json")" = "$(printf '{\n    "watcher": { "ignore": ["x"] },\n    "theme": "mine-edited"\n}')" ] \
  || fail "uninstall changed the file formatting: $(cat "$c/opencode.json")"

# --- L2: dry-run writes nothing, not even the config dir
d="$work/never-created"
"$inst" --config-dir "$d" --dry-run --no-detect --models "$models" > /dev/null
[ ! -e "$d" ] || fail "dry-run created the config dir"
"$inst" --config-dir "$d" --dry-run --uninstall > /dev/null
[ ! -e "$d" ] || fail "uninstall dry-run created the config dir"

# --- M4: --no-default-agent
c="$(fresh nodefault)"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --no-default-agent)"
python3 - "$c/opencode.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert "default_agent" not in d, "default_agent was set"
assert d["experimental"]["subagent_depth"] == 2 and "main" in d["agents"]
PY
c="$(fresh notice)"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
# shellcheck disable=SC2016 # the backticks are literal text in the notice
grep -q 'makes `main` your default agent. It also sets experimental.subagent_depth to 2 for all projects.' <<< "$out" || fail "the notice is missing"
"$inst" --config-dir "$c" --no-detect --models "$models" --no-default-agent > /dev/null # re-run keeps ownership
"$inst" --config-dir "$c" --uninstall > /dev/null
[ ! -e "$c/opencode.json" ] || [ "$(cat "$c/opencode.json")" = "{}" ] || fail "uninstall left keys: $(cat "$c/opencode.json")"

# --- M4: interactive confirmation (needs a pty; skipped when `script` is missing)
if command -v script > /dev/null 2>&1; then
  c="$(fresh confirm)"
  printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
  printf 'n\n' | script -qec "$inst --config-dir $c --no-detect --models '$models'" /dev/null > /dev/null 2>&1 || true
  [ ! -e "$c/plugins" ] || fail "answering n still wrote plugins"
  ! grep -q default_agent "$c/opencode.json" || fail "answering n still wrote the config"
  printf 'y\n' | script -qec "$inst --config-dir $c --no-detect --models '$models'" /dev/null > /dev/null 2>&1 || true
  grep -q default_agent "$c/opencode.json" || fail "answering y did not install"
fi

# --- M3: model refs checked against `opencode models`
fake="$work/fakebin"
mkdir -p -- "$fake"
cat > "$fake/opencode" <<'SH'
#!/bin/sh
if [ "$1" = "models" ]; then printf 'p/cheap\np/strong\nq/other\nclaude-agent/opus\n'; exit 0; fi
exit 1
SH
chmod +x "$fake/opencode"
c="$(fresh refs)"
export PATH="$fake:$PATH"
"$inst" --config-dir "$c" --models 'p/cheap#low;q/other' > /dev/null
rm -rf -- "$c"; mkdir -p -- "$c"
expect_fail "$inst" --config-dir "$c" --models 'p/cheap#low;p/nope#high'
grep -q 'p/nope' <<< "$out" || fail "the error does not name the unknown ref: $out"
[ ! -e "$c/plugins" ] || fail "unknown ref still installed"
"$inst" --config-dir "$c" --models 'p/cheap#low;p/nope#high' --force > /dev/null 2>&1 || fail "--force should accept unknown refs"
rm -rf -- "$c"; mkdir -p -- "$c"
"$inst" --config-dir "$c" --no-detect --models 'p/cheap#low;p/nope#high' > /dev/null || fail "--no-detect should skip the check"
rm -rf -- "$c"; mkdir -p -- "$c"
expect_fail "$inst" --config-dir "$c" --models 'p/cheap#low' --main-model p/nope#high
grep -q 'p/nope' <<< "$out" || fail "unknown --main-model not named"
expect_fail "$inst" --config-dir "$c" --models 'p/cheap#low' --orchestrator-model z/none
"$inst" --config-dir "$c" --models 'p/cheap#low' --main-model p/strong#high --orchestrator-model claude-agent/opus#medium > /dev/null
# the orchestrator lock: only the three pairs, also with --force; a listed model is not enough
for bad in q/other claude-agent/opus#low claude-agent/opus claude-agent/haiku#low; do
  expect_fail "$inst" --config-dir "$c" --models 'p/cheap#low' --orchestrator-model "$bad" --force
  grep -q 'must be one of: claude-agent/sonnet#xhigh, claude-agent/opus#medium, claude-agent/opus#xhigh' <<< "$out" || fail "the lock error does not list the pairs: $out"
done
# placeholders from config/models.example.json are refused, with or without detection
c="$(fresh placeholder)"
expect_fail "$inst" --config-dir "$c" --no-detect --models-file "$ROOT/config/models.example.json"
grep -q 'placeholder' <<< "$out" || fail "the error does not explain the placeholder: $out"
expect_fail "$inst" --config-dir "$c" --no-detect --models 'provider-b/x#low' --force
[ ! -e "$c/plugins" ] || fail "placeholder install wrote files"

# --- local overlay: swarm-delegation/overlay.json adds text to the agent prompts
# Count the lines in the system prompt of an agent that are exactly $3 (python, so that the
# escaped newlines in the JSON string do not matter).
count_lines() {
  python3 - "$1" "$2" "$3" <<'PY'
import json, sys
p, agent, line = sys.argv[1:]
print(json.load(open(p))["agents"][agent]["system"].splitlines().count(line))
PY
}
expect_overlay() { # cfg-dir line: the line is in both agents, one time, under one heading
  for agent in main orchestrator; do
    [ "$(count_lines "$1/opencode.json" "$agent" "$2")" = 1 ] || fail "overlay line '$2' not one time in $agent"
    [ "$(count_lines "$1/opencode.json" "$agent" '# Local rules')" = 1 ] || fail "not one '# Local rules' heading in $agent"
  done
}
c="$(fresh overlay)"
mkdir -p -- "$c/swarm-delegation"
printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
printf '{"_note": "a comment", "main": "Overlay rule one.", "orchestrator": ["Overlay rule one.", "Overlay rule two."]}\n' > "$c/swarm-delegation/overlay.json"
cp -- "$c/swarm-delegation/overlay.json" "$work/overlay-original.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --dry-run)"
grep -q 'Overlay rule one' <<< "$out" || fail "the dry-run diff does not show the overlay"
grep -q 'Local overlay:' <<< "$out" || fail "the dry run does not name the overlay file"
! grep -q default_agent "$c/opencode.json" || fail "dry run with an overlay wrote the config"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
expect_overlay "$c" "Overlay rule one."
[ "$(count_lines "$c/opencode.json" orchestrator "Overlay rule two.")" = 1 ] || fail "the list value was not applied"
[ "$(count_lines "$c/opencode.json" main "Overlay rule two.")" = 0 ] || fail "the orchestrator text went to main"
python3 - "$c/opencode.json" <<'PY'
import json, sys
s = json.load(open(sys.argv[1]))["agents"]["main"]["system"]
assert s.endswith("\n\n# Local rules\n\nOverlay rule one.\n"), "the overlay is not at the end of the main prompt"
PY
! grep -q overlay.json "$c/swarm-delegation/manifest.json" || fail "the manifest lists overlay.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "a re-run with the same overlay changed something"
expect_overlay "$c" "Overlay rule one."
# --force after a hand edit of an agent: the installer replaces the agent and applies the overlay again.
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["agents"]["main"]["system"] = "edited by hand"; json.dump(d, open(p, "w"), indent=2)
PY
"$inst" --config-dir "$c" --no-detect --models "$models" --force > /dev/null
expect_overlay "$c" "Overlay rule one."
cmp -s -- "$c/swarm-delegation/overlay.json" "$work/overlay-original.json" || fail "--force changed overlay.json"
# A changed overlay is an upgrade of our own agents, not a conflict: no --force, no terminal.
printf '{"main": "Overlay rule three.", "orchestrator": "Overlay rule three."}\n' > "$c/swarm-delegation/overlay.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null 2>&1)" || fail "a changed overlay was refused: $out"
! grep -q 'Conflicts' <<< "$out" || fail "a changed overlay gave a conflict: $out"
expect_overlay "$c" "Overlay rule three."
[ "$(count_lines "$c/opencode.json" main "Overlay rule one.")" = 0 ] || fail "the old overlay text is still in main"
cp -- "$c/swarm-delegation/overlay.json" "$work/overlay-original.json"
out="$("$inst" --config-dir "$c" --uninstall)"
grep -q 'overlay.json is your local overlay' <<< "$out" || fail "uninstall did not tell that it kept overlay.json: $out"
cmp -s -- "$c/swarm-delegation/overlay.json" "$work/overlay-original.json" || fail "uninstall changed or removed overlay.json"
! grep -q '"agents"' "$c/opencode.json" || fail "uninstall left the agents: $(cat "$c/opencode.json")"
[ ! -e "$c/plugins" ] || fail "uninstall with an overlay left the plugins"
[ "$(find "$c/swarm-delegation" -mindepth 1 -maxdepth 1 -printf '%f\n' | sort | tr '\n' ' ')" = "autoanswer.json overlay.json " ] || fail "uninstall left more than autoanswer.json and overlay.json: $(ls -A "$c/swarm-delegation")"
# A removed overlay: the next install gives the agents without the heading.
c="$(fresh overlay-removed)"
mkdir -p -- "$c/swarm-delegation"
printf '{"main": "Overlay rule one."}\n' > "$c/swarm-delegation/overlay.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ "$(count_lines "$c/opencode.json" orchestrator '# Local rules')" = 0 ] || fail "an agent without overlay text got the heading"
rm -- "$c/swarm-delegation/overlay.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" < /dev/null 2>&1)" || fail "removing the overlay was refused: $out"
[ "$(count_lines "$c/opencode.json" main '# Local rules')" = 0 ] || fail "the overlay stayed after its file was removed"
# A bad overlay is refused, with a clear error, and nothing is written.
for bad in '{"main": ' '["x"]' '{"main": 1}' '{"main": ["ok", 2]}' '{"worker": "x"}' '{"main": "{{MODEL_MENU}}"}'; do
  c="$(fresh overlay-bad)"
  mkdir -p -- "$c/swarm-delegation"
  printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
  printf '%s\n' "$bad" > "$c/swarm-delegation/overlay.json"
  expect_fail "$inst" --config-dir "$c" --no-detect --models "$models" --force
  grep -q 'overlay.json' <<< "$out" || fail "the error for overlay $bad does not name the file: $out"
  [ ! -e "$c/plugins" ] && [ ! -e "$c/swarm-delegation/manifest.json" ] || fail "a bad overlay ($bad) still wrote files"
  [ "$(cat "$c/opencode.json")" = "$(printf '{\n  "a": 1\n}')" ] || fail "a bad overlay ($bad) changed the config"
  [ "$(cat "$c/swarm-delegation/overlay.json")" = "$bad" ] || fail "the installer changed a bad overlay"
done

# --- auto-answer: swarm-delegation/autoanswer.json is the user's file
aa_default() { # cfg-dir: the file has the defaults of the installer
  python3 - "$1/swarm-delegation/autoanswer.json" <<'PY'
import json, sys
d = json.load(open(sys.argv[1]))
assert d["mode"] == "dry-run" and d["rules"] == [], d
assert len(d["examples"]) == 2 and all(set(e) >= {"id", "when", "answer"} for e in d["examples"]), d
PY
}
c="$(fresh autoanswer)"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --dry-run)"
grep -q 'Auto-answer: .*autoanswer.json (will be created: mode dry-run, active rules: 0)' <<< "$out" || fail "the dry run does not show autoanswer.json: $out"
grep -Eq 'create +.*/swarm-delegation/autoanswer.json' <<< "$out" || fail "the dry-run file plan does not list autoanswer.json"
[ ! -e "$c/swarm-delegation" ] || fail "the dry run wrote autoanswer.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
aa_default "$c"
[ "$(mode_of "$c/swarm-delegation/autoanswer.json")" = 600 ] || fail "autoanswer.json is not 0600"
! grep -q autoanswer.json "$c/swarm-delegation/manifest.json" || fail "the manifest lists autoanswer.json"
[ -f "$c/plugins/autoanswer.ts" ] || fail "autoanswer.ts not installed"
grep -q '"plugins/autoanswer.ts"' "$c/swarm-delegation/manifest.json" || fail "autoanswer.ts not in the manifest"
# The edit of the user survives a re-run and --force. The output shows the mode and the rules.
printf '{"mode": "auto", "rules": [{"id": "fmt", "when": "asks which format", "answer": "Use format B."}]}\n' > "$c/swarm-delegation/autoanswer.json"
cp -- "$c/swarm-delegation/autoanswer.json" "$work/aa-edited.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "an edited autoanswer.json made the re-run change something"
grep -q '(mode auto, active rules: 1)' <<< "$out" || fail "the re-run does not show the mode and the rules: $out"
"$inst" --config-dir "$c" --no-detect --models "$models" --force > /dev/null
cmp -s -- "$c/swarm-delegation/autoanswer.json" "$work/aa-edited.json" || fail "--force changed autoanswer.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" --dry-run)"
grep -Eq 'keep +.*/swarm-delegation/autoanswer.json' <<< "$out" || fail "the dry run does not show keep for autoanswer.json"
# A removed file is created again with the defaults.
rm -- "$c/swarm-delegation/autoanswer.json"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
aa_default "$c"
# A hard-stop rule gives a warning. The install continues.
printf '{"mode": "auto", "rules": [{"id": "ship", "when": "asks whether to deploy", "answer": "Yes."}]}\n' > "$c/swarm-delegation/autoanswer.json"
out="$("$inst" --config-dir "$c" --no-detect --models "$models" 2>&1)" || fail "a hard-stop rule stopped the install: $out"
grep -q 'rule 1 "ship" is about "production or deploys", a hard-stop category' <<< "$out" || fail "no hard-stop warning: $out"
grep -q '(mode auto, active rules: 0)' <<< "$out" || fail "the hard-stop rule counts as active: $out"
# --uninstall keeps the file and the log, and says so.
cp -- "$c/swarm-delegation/autoanswer.json" "$work/aa-edited.json"
printf '{"rule": "fmt", "sent": false}\n' > "$c/swarm-delegation/autoanswer.log.jsonl"
out="$("$inst" --config-dir "$c" --uninstall)"
grep -q 'kept: swarm-delegation/autoanswer.json, because it holds your rules. Delete it yourself if you do not want it.' <<< "$out" || fail "uninstall did not tell that it kept autoanswer.json: $out"
grep -q 'autoanswer.log.jsonl is the auto-answer log. The installer does not remove it.' <<< "$out" || fail "uninstall did not tell that it kept the log: $out"
cmp -s -- "$c/swarm-delegation/autoanswer.json" "$work/aa-edited.json" || fail "uninstall changed or removed autoanswer.json"
[ -s "$c/swarm-delegation/autoanswer.log.jsonl" ] || fail "uninstall removed the log"
[ ! -e "$c/plugins" ] || fail "uninstall left the plugins"
# A bad file is refused, with a clear error, and nothing is written.
for bad in '{"mode": ' '["x"]' '{"mode": "on"}' '{"mode": "auto", "rules": {}}'; do
  c="$(fresh autoanswer-bad)"
  mkdir -p -- "$c/swarm-delegation"
  printf '{\n  "a": 1\n}\n' > "$c/opencode.json"
  printf '%s\n' "$bad" > "$c/swarm-delegation/autoanswer.json"
  expect_fail "$inst" --config-dir "$c" --no-detect --models "$models" --force
  grep -q 'autoanswer.json' <<< "$out" || fail "the error for autoanswer.json $bad does not name the file: $out"
  [ ! -e "$c/plugins" ] && [ ! -e "$c/swarm-delegation/manifest.json" ] || fail "a bad autoanswer.json ($bad) still wrote files"
  [ "$(cat "$c/opencode.json")" = "$(printf '{\n  "a": 1\n}')" ] || fail "a bad autoanswer.json ($bad) changed the config"
  [ "$(cat "$c/swarm-delegation/autoanswer.json")" = "$bad" ] || fail "the installer changed a bad autoanswer.json"
done

echo "installer hardening test: ok"
