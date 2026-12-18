#!/usr/bin/env bash
# Installer tests for the bin/ commands and for --check (the drift check).
# Every case uses a fresh config dir, bin dir and source copy under one scratch dir. HOME is a scratch
# dir too, so nothing here can touch the real ~/.config or ~/.local/bin. No network.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'chmod -R u+rwX -- "$work" 2> /dev/null || true; rm -rf -- "$work"' EXIT
export HOME="$work/home"
mkdir -p -- "$HOME"
unset OPENCODE_CONFIG_DIR SWARM_BIN_DIR XDG_CONFIG_HOME XDG_BIN_HOME
# `--check` runs `opencode --version`. The real command makes its own cache and log files under HOME, so a stub
# takes its place here: the cases that prove that `--check` writes nothing must not see files of OpenCode.
mkdir -p -- "$work/stub"
printf '#!/usr/bin/env bash\necho "opencode v0.0.0"\n' > "$work/stub/opencode"
chmod +x "$work/stub/opencode"
export PATH="$work/stub:$PATH"
models='p/cheap#low,high=simple;p/strong#medium,high=hard'
inst="$ROOT/install.sh"
cmds=(autoanswer-digest autoanswer-lint pr-board swarm-abort swarm-reap swarm-status)

fail() { echo "FAIL: $*" >&2; exit 1; }
fresh() { rm -rf -- "${work:?}/$1"; mkdir -p -- "$work/$1"; printf '%s' "$work/$1"; }
sha() { sha256sum -- "$1" | cut -d' ' -f1; }
# Run a command expecting a non-zero exit; keep its combined output in $out.
expect_fail() { if out="$("$@" 2>&1)"; then fail "expected failure: $*"; fi; }
# A hash of every file under a dir (names and bytes), to prove that a command wrote nothing.
tree_hash() { (cd -- "$1" && find . -type f -print0 | sort -z | xargs -0 sha256sum | sha256sum); }
# A copy of the repo parts that the installer reads, so that a case can edit lib/bin-known-hashes.json.
src_copy() {
  local d
  d="$(fresh "$1")"
  cp -R -- "$ROOT/bin" "$ROOT/lib" "$ROOT/config" "$ROOT/plugins" "$ROOT/install.sh" "$d/"
  printf '%s' "$d"
}

old_text=$'#!/usr/bin/env bash\necho "an older release"\n'
old_sha="$(printf '%s' "$old_text" | sha256sum | cut -d' ' -f1)"
edit_text=$'#!/usr/bin/env bash\necho "my own edit"\n'

# --- install: new files are copied, executable, equal to the repo, and in the manifest
c="$(fresh cfg1)"
b="$work/bin1"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
for f in "${cmds[@]}"; do
  cmp -s -- "$ROOT/bin/$f" "$b/$f" || fail "$f is not installed or differs"
  [ -x "$b/$f" ] || fail "$f is not executable"
  grep -q "\"$f\"" "$c/swarm-delegation/manifest.json" || fail "$f is not in the manifest"
done
out="$("$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models")"
grep -q "Nothing to do" <<< "$out" || fail "the second run changed something"

# --- an executable bit that was lost is repaired, without a backup
chmod 0644 "$b/pr-board"
out="$("$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models")"
grep -q "chmod" <<< "$out" || fail "no chmod in the plan: $out"
[ -x "$b/pr-board" ] || fail "pr-board is still not executable"
[ -z "$(find "$b" -name '*.bak-swarm-delegation-*')" ] || fail "a mode repair made a backup"

# --- update: a file that an earlier run installed is replaced, with a backup
src="$(src_copy src1)"
c="$(fresh cfg2)"
b="$(fresh bin2)"
"$src/install.sh" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
printf '\n# a new line in the repo\n' >> "$src/bin/swarm-reap"
out="$("$src/install.sh" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models")"
grep -q "update .*swarm-reap" <<< "$out" || fail "swarm-reap not updated: $out"
cmp -s -- "$src/bin/swarm-reap" "$b/swarm-reap" || fail "swarm-reap was not replaced"
[ "$(find "$b" -name 'swarm-reap.bak-swarm-delegation-*' | wc -l)" -eq 1 ] || fail "swarm-reap has no backup"

# --- stale copy (no manifest entry, equals an older release): replaced in one normal run, with a backup
src="$(src_copy src2)"
python3 - "$src/lib/bin-known-hashes.json" "$old_sha" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["swarm-status"].append(sys.argv[2]); json.dump(d, open(p, "w"))
PY
c="$(fresh cfg3)"
b="$(fresh bin3)"
printf '%s' "$old_text" > "$b/swarm-status"
chmod 0755 "$b/swarm-status"
out="$("$src/install.sh" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" < /dev/null)"
grep -q "stale copy of an older release" <<< "$out" || fail "stale copy not recognised: $out"
cmp -s -- "$src/bin/swarm-status" "$b/swarm-status" || fail "the stale swarm-status was not replaced"
bak="$(ls "$b"/swarm-status.bak-swarm-delegation-*)"
[ "$(cat "$bak")" = "$(printf '%s' "$old_text")" ] || fail "the backup does not hold the old file"

# --- no clobber: an unknown different file is a conflict. Nothing is written without --force.
c="$(fresh cfg4)"
b="$(fresh bin4)"
printf '%s' "$edit_text" > "$b/swarm-abort"
chmod 0755 "$b/swarm-abort"
before="$(tree_hash "$b")"
expect_fail "$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" < /dev/null
grep -q "swarm-abort" <<< "$out" || fail "the conflict does not name the file: $out"
[ "$(tree_hash "$b")" = "$before" ] || fail "the conflict run changed the bin dir"
[ ! -e "$c/plugins" ] || fail "the conflict run wrote plugins"
[ ! -e "$b/pr-board" ] || fail "the conflict run installed another command"
# --dry-run reports it and exits 0, and writes nothing
out="$("$inst" --dry-run --config-dir "$c" --bin-dir "$b" --no-detect --models "$models")"
grep -q "overwrite .*swarm-abort" <<< "$out" || fail "dry-run does not show the conflict: $out"
grep -q "my own edit" <<< "$out" || fail "dry-run shows no diff for the edited file"
[ "$(tree_hash "$b")" = "$before" ] || fail "dry-run changed the bin dir"
[ ! -e "$c/plugins" ] || fail "dry-run wrote plugins"

# --- --force: replaces the edited file, keeps a backup
"$inst" --force --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
cmp -s -- "$ROOT/bin/swarm-abort" "$b/swarm-abort" || fail "--force did not replace swarm-abort"
bak="$(ls "$b"/swarm-abort.bak-swarm-delegation-*)"
[ "$(cat "$bak")" = "$(printf '%s' "$edit_text")" ] || fail "the --force backup does not hold the edited file"

# --- uninstall: removes only unchanged, tracked commands. Edited ones and backups stay.
printf '# edited after the install\n' >> "$b/swarm-reap"
"$inst" --uninstall --config-dir "$c" > /dev/null
for f in pr-board swarm-abort swarm-status; do [ ! -e "$b/$f" ] || fail "uninstall left $f"; done
[ -e "$b/swarm-reap" ] || fail "uninstall removed the edited swarm-reap"
ls "$b"/swarm-abort.bak-swarm-delegation-* > /dev/null || fail "uninstall removed a backup"
# Only the auto-answer settings of the user stay.
[ "$(ls -A "$c/swarm-delegation")" = autoanswer.json ] || fail "uninstall left more than autoanswer.json: $(ls -A "$c/swarm-delegation")"
# a file that was never ours stays, too
c="$(fresh cfg5)"
b="$(fresh bin5)"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
printf '#!/bin/sh\n' > "$b/mine"
"$inst" --uninstall --config-dir "$c" > /dev/null
[ -e "$b/mine" ] || fail "uninstall removed a file that is not ours"
[ -z "$(find "$b" -name 'swarm-*' -o -name pr-board)" ] || fail "uninstall left commands: $(ls "$b")"
# uninstall --dry-run writes nothing
c="$(fresh cfg6)"
b="$(fresh bin6)"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
before="$(tree_hash "$work")"
"$inst" --uninstall --dry-run --config-dir "$c" > /dev/null
[ "$(tree_hash "$work")" = "$before" ] || fail "uninstall --dry-run wrote something"

# --- where the commands go
c="$(fresh cfg7)"
"$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null # custom config dir, no bin dir
[ ! -e "$HOME/.local/bin" ] || fail "a custom config dir installed into ~/.local/bin"
out="$("$inst" --dry-run --config-dir "$c" --no-detect --models "$models")"
grep -q "Bin commands: not installed" <<< "$out" || fail "no note about the bin dir: $out"
b="$(fresh bin7)"
SWARM_BIN_DIR="$b" "$inst" --config-dir "$c" --no-detect --models "$models" > /dev/null
[ -x "$b/pr-board" ] || fail "SWARM_BIN_DIR was not used"
c="$(fresh cfg8)"
b="$(fresh bin8)"
"$inst" --config-dir "$c" --bin-dir "$b" --no-bin --no-detect --models "$models" > /dev/null
[ -z "$(ls -A "$b")" ] || fail "--no-bin installed commands"
# the default config dir: the default bin dir is ~/.local/bin
mkdir -p -- "$HOME/.config/opencode"
"$inst" --no-detect --models "$models" > /dev/null
[ -x "$HOME/.local/bin/swarm-status" ] || fail "the default config dir did not install to ~/.local/bin"
"$inst" --uninstall > /dev/null
[ ! -e "$HOME/.local/bin/swarm-status" ] || fail "uninstall left ~/.local/bin/swarm-status"

# --- --check: equal
c="$(fresh chk1)"
b="$(fresh chkbin1)"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
before="$(tree_hash "$work")"
out="$("$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "--check failed on an equal install: $out"
grep -q "No drift" <<< "$out" || fail "--check does not say that there is no drift: $out"
[ "$(tree_hash "$work")" = "$before" ] || fail "--check wrote something"

# --- --check: drifted bin, missing bin
printf '# drift\n' >> "$b/pr-board"
rm -f -- "$b/swarm-abort"
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "bin/pr-board: differs" <<< "$out" || fail "--check does not list the drifted bin: $out"
grep -q "bin/swarm-abort: missing" <<< "$out" || fail "--check does not list the missing bin: $out"
cp -- "$ROOT/bin/pr-board" "$b/pr-board"
cp -- "$ROOT/bin/swarm-abort" "$b/swarm-abort"
"$inst" --check --config-dir "$c" --bin-dir "$b" > /dev/null || fail "--check still fails after the repair"
# without a bin dir, the bin commands are not checked, and that is said
out="$("$inst" --check --config-dir "$c")"
grep -q "bin commands: not checked" <<< "$out" || fail "--check does not say that it skipped the bin commands: $out"

# --- --check: drifted plugin
printf '// drift\n' >> "$c/plugins/model-allowlist.ts"
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "plugins/model-allowlist.ts: differs" <<< "$out" || fail "--check does not list the drifted plugin: $out"
cp -- "$ROOT/plugins/model-allowlist.ts" "$c/plugins/model-allowlist.ts"

# --- --check: drifted prompt
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["agents"]["orchestrator"]["system"] += "\nan edit"; json.dump(d, open(p, "w"), indent=2)
PY
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "agents.orchestrator differs" <<< "$out" || fail "--check does not list the drifted prompt: $out"
grep -q "an edit" <<< "$out" || fail "--check shows no diff of the prompt: $out"
"$inst" --force --config-dir "$c" --bin-dir "$b" --no-detect > /dev/null
"$inst" --check --config-dir "$c" --bin-dir "$b" > /dev/null || fail "--check fails after the prompt was repaired"

# --- --check: the overlay is honoured. An overlay edit that was not installed yet is drift.
printf '{"orchestrator": "Always be brief."}\n' > "$c/swarm-delegation/overlay.json"
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "agents.orchestrator differs" <<< "$out" || fail "--check ignores a new overlay: $out"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect > /dev/null
"$inst" --check --config-dir "$c" --bin-dir "$b" > /dev/null || fail "--check fails on an installed overlay"

# --- --check: models.json, depth, watchdog, nothing installed
printf '{"enabled": false}\n' > "$c/swarm-delegation/watchdog.json"
out="$("$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "an edited watchdog.json is drift: $out"
grep -q "watchdog.json differs from the defaults" <<< "$out" || fail "no note about the edited watchdog.json"
rm -- "$c/swarm-delegation/watchdog.json"
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "watchdog.json: missing" <<< "$out" || fail "--check misses a missing watchdog.json: $out"
printf '{"enabled": true, "stall_min": 30, "tick_s": 60, "include_snippets": true}\n' > "$c/swarm-delegation/watchdog.json"
python3 - "$c/opencode.json" <<'PY'
import json, sys
p = sys.argv[1]; d = json.load(open(p)); d["experimental"]["subagent_depth"] = 1; json.dump(d, open(p, "w"), indent=2)
PY
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "subagent_depth" <<< "$out" || fail "--check misses a wrong subagent_depth: $out"
c="$(fresh chk2)"
expect_fail "$inst" --check --config-dir "$c" --bin-dir "$b"
grep -q "not installed" <<< "$out" || fail "--check on an empty dir does not say not installed: $out"
[ -z "$(ls -A "$c")" ] || fail "--check wrote into an empty config dir"
expect_fail "$inst" --check --force --config-dir "$c"
[ ! -e "$work/new-cfg-dir" ] || fail "unexpected dir"
"$inst" --check --config-dir "$work/new-cfg-dir" > /dev/null 2>&1 && fail "--check of a missing dir passed"
[ ! -e "$work/new-cfg-dir" ] || fail "--check created the config dir"

# --- --check runs the auto-answer lint when bun is on PATH. Its findings are notes, not drift.
c="$(fresh chk3)"
b="$(fresh chkbin3)"
"$inst" --config-dir "$c" --bin-dir "$b" --no-detect --models "$models" > /dev/null
cat > "$c/swarm-delegation/autoanswer.json" <<'JSON'
{"mode": "dry-run", "rules": [{"id": "bare-yes", "when": "The orchestrator asks if it can go on with the next step of the plan.", "answer": "yes"}]}
JSON
# A PATH without bun: every PATH dir that has a bun is left out.
nobun=""
IFS=: read -r -a path_dirs <<< "$PATH"
for d in "${path_dirs[@]}"; do
  [ -n "$d" ] && [ ! -x "$d/bun" ] && nobun="${nobun:+$nobun:}$d"
done
PATH="$nobun" command -v bun > /dev/null 2>&1 && fail "the PATH without bun still has bun"
before="$(tree_hash "$work")"
out="$(PATH="$nobun" "$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "--check without bun failed: $out"
grep -q "No drift" <<< "$out" || fail "--check without bun does not say that there is no drift: $out"
grep -qi "lint\|bun" <<< "$out" && fail "--check without bun is not silent about the lint: $out"
[ "$(tree_hash "$work")" = "$before" ] || fail "--check without bun wrote something"
if command -v bun > /dev/null 2>&1; then
  out="$("$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "a lint warning made --check fail: $out"
  grep -q 'Note: auto-answer lint: warning: .*rule "bare-yes": the "answer" is only "yes"' <<< "$out" || fail "--check does not show the lint warning: $out"
  grep -q "No drift" <<< "$out" || fail "a lint warning is drift: $out"
  # a rule that the plugin ignores is a note too
  printf '{"mode": "dry-run", "rules": [{"id": "bad-re", "when": "The orchestrator asks which format to use for the report.", "answer": "Use B.", "must_match": "("}]}\n' > "$c/swarm-delegation/autoanswer.json"
  out="$("$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "an ignored rule made --check fail: $out"
  grep -q 'Note: auto-answer lint: problem: .*rule 1 "bad-re": "must_match"' <<< "$out" || fail "--check does not show the ignored rule: $out"
  # a clean file gives no lint note
  printf '{"mode": "dry-run", "rules": [{"id": "fmt", "when": "The orchestrator asks which format to use for the report.", "answer": "Use format B."}]}\n' > "$c/swarm-delegation/autoanswer.json"
  before="$(tree_hash "$work")"
  out="$("$inst" --check --config-dir "$c" --bin-dir "$b")" || fail "--check failed on a clean autoanswer.json: $out"
  grep -q "auto-answer lint" <<< "$out" && fail "a clean autoanswer.json gives a lint note: $out"
  [ "$(tree_hash "$work")" = "$before" ] || fail "--check with the lint wrote something"
else
  echo "note: bun is not on PATH. The --check lint case with bun is skipped."
fi

# --- the list of commands equals bin/, and the known hashes cover the git history
listed="$(python3 - "$ROOT" <<'PY'
import importlib.util, sys
spec = importlib.util.spec_from_file_location("inst", sys.argv[1] + "/lib/install.py")
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print("\n".join(sorted(m.BINS)))
PY
)"
actual="$(find "$ROOT/bin" -maxdepth 1 -type f ! -name README.md -printf '%f\n' | sort)"
[ "$listed" = "$actual" ] || fail "BINS in lib/install.py ($listed) is not the content of bin/ ($actual)"
if git -C "$ROOT" rev-parse --is-inside-work-tree > /dev/null 2>&1 && [ "$(git -C "$ROOT" rev-list --count HEAD 2> /dev/null || echo 0)" -gt 1 ]; then
  for f in "${cmds[@]}"; do
    now="$(sha "$ROOT/bin/$f")"
    while read -r commit; do
      h="$(git -C "$ROOT" show "$commit:bin/$f" | sha256sum | cut -d' ' -f1)"
      [ "$h" = "$now" ] && continue
      grep -q "$h" "$ROOT/lib/bin-known-hashes.json" || fail "lib/bin-known-hashes.json lacks an earlier version of bin/$f ($commit). Run: lib/bin-hashes.sh > lib/bin-known-hashes.json"
    done < <(git -C "$ROOT" log --format=%H -- "bin/$f")
  done
fi
echo "installer bin and --check tests: ok"
