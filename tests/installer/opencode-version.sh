#!/usr/bin/env bash
# Tests for the OpenCode version warning of `install.sh --check`, and for the tested version in the docs.
# A stub `opencode` on PATH prints a version. Every case uses a scratch config dir and HOME.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../.." && pwd)"
work="$(mktemp -d)"
trap 'rm -rf -- "$work"' EXIT
export HOME="$work/home"
mkdir -p -- "$HOME" "$work/stub"
unset OPENCODE_CONFIG_DIR SWARM_BIN_DIR XDG_CONFIG_HOME XDG_BIN_HOME

fail() { echo "FAIL: $*" >&2; exit 1; }

tested="$(python3 -I -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("i", sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.TESTED_OPENCODE)' "$ROOT/lib/install.py")"
newest="$(python3 -I -c 'import importlib.util,sys; s=importlib.util.spec_from_file_location("i", sys.argv[1]); m=importlib.util.module_from_spec(s); s.loader.exec_module(m); print(m.NEWEST_CHECKED_OPENCODE)' "$ROOT/lib/install.py")"
[ -n "$tested" ] && [ -n "$newest" ] || fail "lib/install.py has no TESTED_OPENCODE or NEWEST_CHECKED_OPENCODE"

# --- the docs say the same tested version as the constant
grep -q "tested on OpenCode v$tested (newest checked: v$newest)" "$ROOT/README.md" || fail "README.md lacks: tested on OpenCode v$tested (newest checked: v$newest)"
while IFS= read -r hit; do
  v="$(sed -E 's/.*[Tt]ested on OpenCode v?([0-9]+\.[0-9]+\.[0-9]+).*/\1/' <<< "$hit")"
  [ "$v" = "$tested" ] || fail "a doc says tested on OpenCode v$v, lib/install.py says v$tested: $hit"
done < <(grep -rhoiE 'tested on OpenCode v?[0-9]+\.[0-9]+\.[0-9]+' "$ROOT/README.md" "$ROOT/bin/README.md" "$ROOT/tests/live/README.md" "$ROOT/docs/how-the-pieces-talk.md" "$ROOT/docs/one-pager.html" || true)

# --- a throwaway install to check
cfg="$work/cfg"
"$ROOT/install.sh" --config-dir "$cfg" --no-detect --no-bin --models 'p/cheap#low,high=simple;p/strong#medium,high=hard' > /dev/null

# A stub `opencode` that prints "opencode v$STUB_VERSION".
cat > "$work/stub/opencode" << 'STUB'
#!/usr/bin/env bash
echo "opencode v${STUB_VERSION}"
STUB
chmod +x "$work/stub/opencode"

run_check() { # PATH value, rest: environment. Keeps the output in $out and the exit code in $rc.
  rc=0
  out="$(PATH="$1" "$ROOT/install.sh" --config-dir "$cfg" --no-bin --check 2>&1)" || rc=$?
}

# --- another version: a warning, and the exit code is the same as without it
STUB_VERSION=0.0.1 run_check "$work/stub:$PATH"
[ "$rc" = 0 ] || fail "another version: exit $rc: $out"
[ "$(grep -c '^Warning: OpenCode v0.0.1 is installed' <<< "$out")" = 1 ] || fail "another version: expected one warning: $out"
grep -q "tested on OpenCode v$tested (newest checked: v$newest)" <<< "$out" || fail "the warning does not name the tested version: $out"
export STUB_VERSION=0.0.1
mkdir -p -- "$cfg/plugins" && echo "// edited" >> "$cfg/plugins/autoanswer.ts"
run_check "$work/stub:$PATH"
[ "$rc" = 1 ] || fail "drift and another version: expected exit 1, got $rc: $out"
grep -q '^Warning: OpenCode v0.0.1' <<< "$out" || fail "drift: no warning: $out"
grep -q '^DRIFT' <<< "$out" || fail "drift: no DRIFT line: $out"
cp -- "$ROOT/plugins/autoanswer.ts" "$cfg/plugins/autoanswer.ts"

# --- the tested version: no warning
STUB_VERSION="$tested" run_check "$work/stub:$PATH"
[ "$rc" = 0 ] || fail "tested version: exit $rc: $out"
! grep -qi 'warning' <<< "$out" || fail "tested version: unexpected warning: $out"

# --- no opencode on PATH: no message
safe_path="/usr/bin:/bin"
if PATH="$safe_path" command -v opencode > /dev/null 2>&1; then
  echo "skipped: opencode is in $safe_path, so a PATH without it cannot be made here"
else
  run_check "$safe_path"
  [ "$rc" = 0 ] || fail "no opencode: exit $rc: $out"
  ! grep -qiE 'warning|opencode v' <<< "$out" || fail "no opencode: unexpected message: $out"
fi

echo "opencode version tests: ok"
