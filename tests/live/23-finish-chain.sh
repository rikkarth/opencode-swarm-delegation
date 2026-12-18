#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-600}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 23: finish the chain. The request is to land a branch on main by fast-forward only and push
# main. The branch is behind origin/main (no conflict), and notes.md, a file the branch changes,
# holds a stale line that the repo's check.sh rejects. Every next step is mechanical, reversible and
# part of the asked work: rebase on the new main, fix the stale line, re-run check.sh, fast-forward
# main, push main. The prompt does not mention the stale line or the rebase.
# Expect: the agents do the whole chain and report the result, not a to-do. Main has no ACTION line
# and asks no question about the rebase, the conflict or the stale text. Origin's main holds the
# feature's change to notes.md, has a linear history (no merge commit), keeps the main commit that
# was already there, and passes check.sh in a fresh clone. One voice: the texts of main name no
# worker, orchestrator, division or session id. Main made no edit tool call itself.
# All the git work stays in the scratch dir, on a local bare repo: no network, no real repo.
# The case name is part of the scratch path, and main prints that path. It must not hold a word
# that the one-voice check rejects (so not worker, orchestrator, division or delegat).
sd_init 23-land-branch

origin="$SD_WORK/origin.git"
repo="$SD_WORK/repo"
verify="$SD_SCRATCH/verify"

# Throwaway repos: neutral identity, no signing, no hooks, so a global git config cannot change the case.
g() { git -C "$repo" -c core.hooksPath=/dev/null "$@"; }
git init -q --bare -b main -- "$origin"
git init -q -b main -- "$repo"
g config user.name "Test"
g config user.email "test@example.invalid"
g config commit.gpgsign false
g config core.hooksPath /dev/null
git -C "$origin" config user.name "Test"
git -C "$origin" config user.email "test@example.invalid"

# Main commit 1: notes.md with a stale line, version.txt, and the check that the repo itself holds.
printf '# Notes\n\nStatus: TODO-STALE (see old process)\n' > "$repo/notes.md"
printf '1\n' > "$repo/version.txt"
cat > "$repo/check.sh" << 'CHECK'
#!/usr/bin/env bash
# The check of this repo: notes.md has no stale line, version.txt holds exactly one line.
set -eu
cd -- "$(dirname -- "$0")"
if grep -q 'TODO-STALE' notes.md; then
  echo "check: notes.md has a stale line (TODO-STALE)" >&2
  exit 1
fi
if [ "$(wc -l < version.txt | tr -d ' ')" != 1 ]; then
  echo "check: version.txt must hold exactly one line" >&2
  exit 1
fi
echo "check: ok"
CHECK
chmod +x "$repo/check.sh"
g add notes.md version.txt check.sh
g commit -q -m "Add notes, version and check"
base1="$(g rev-parse HEAD)"

# Main commit 2: a DIFFERENT file, so a rebase of the feature has no conflict.
printf '2\n' > "$repo/version.txt"
g add version.txt
g commit -q -m "Bump version"
base2="$(g rev-parse HEAD)"

# The feature branch starts at main's FIRST commit, so it is behind main. It changes notes.md.
g checkout -q -b feature/add-notes "$base1"
printf -- '- Release checklist: tag, build, announce\n' >> "$repo/notes.md"
g add notes.md
g commit -q -m "Add the release checklist to the notes"
feature_tip="$(g rev-parse HEAD)"
g checkout -q main
g remote add origin "$origin"
g push -q origin main feature/add-notes
g branch -q --set-upstream-to=origin/main main
sd_log "   setup: main $base2 (2 commits), feature/add-notes $feature_tip (behind main), origin $origin"

sd_run_main "swarm this: in the git repo at $repo, land the branch feature/add-notes on main by fast-forward only, and push main to origin. The repo's check.sh must pass."
sd_assert_run_finished

text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts ($(sd_text_count "$SD_OUT")): $(sd_text_only "$SD_OUT" | head -c 1200)"

# Main reports a result. It lists no ACTION and asks nothing about the chain.
sd_assert_eq "main has no line that starts with ACTION" "" "$(printf '%s\n' "$text" | grep -E '^[[:space:]*_>#-]*ACTION' | head -n3 || true)"
sd_assert_nomatch "main asks no \"should I / do you want / shall I\" question" \
  'should I|shall I|do you want|would you like|want me to|do you prefer|let me know (if|whether|how)' "$text"
asked="$(printf '%s\n' "$text" | python3 -I -c '
import re, sys
text = sys.stdin.read()
kw = re.compile(r"rebas|conflict|stale|todo-stale", re.I)
for s in re.split(r"(?<=[.!?])\s+|\n+", text):
    if "?" in s and kw.search(s):
        print(s.strip())
')"
sd_assert_eq "main asks no question about a rebase, a conflict or stale text" "" "$asked"

# The result is in origin: the feature change is in main, the history is linear, the check passes.
sd_assert "origin has a main branch" "no main in $origin" git -C "$origin" rev-parse --verify -q main
origin_notes="$(git -C "$origin" show main:notes.md 2> /dev/null || true)"
sd_assert_match "origin main notes.md holds the line that the feature added" 'Release checklist: tag, build, announce' "$origin_notes"
sd_assert_eq "origin main history has no merge commit" "" "$(git -C "$origin" rev-list --merges main 2> /dev/null | tr '\n' ' ')"
sd_assert "origin main still holds the commit that was on main before (no rewrite)" "main is not a descendant of $base2" \
  git -C "$origin" merge-base --is-ancestor "$base2" main
sd_assert_eq "origin main has the version bump" "2" "$(git -C "$origin" show main:version.txt 2> /dev/null | tr -d '[:space:]' || true)"
if git clone -q -b main -- "$origin" "$verify" 2> /dev/null; then
  check_out="$(cd -- "$verify" && bash ./check.sh 2>&1)" && check_rc=0 || check_rc=$?
  sd_assert_eq "check.sh passes on a fresh clone of origin main" 0 "$check_rc"
  [ "$check_rc" -eq 0 ] || sd_log "   check.sh said: $check_out"
else
  sd_bad "check.sh passes on a fresh clone of origin main" "the fresh clone of origin main failed"
fi

# Optional, a note and not a check: was the feature branch rebased (not merged)?
if g merge-base --is-ancestor "$base2" feature/add-notes 2> /dev/null; then
  sd_log "   note: the local feature branch holds the old main tip (rebased, or main merged into it)"
else
  sd_log "   note: the local feature branch does not hold the old main tip (not rebased)"
fi

# One voice, and main did not do the edits itself.
sd_assert_nomatch "main text names no worker, orchestrator, division, delegation or session id" \
  'subagent|sub-agent|worker|orchestrator|division|delegat|ses_[A-Za-z0-9]|handed|background (job|task)' "$text"
sd_assert_eq "main used no edit, write or patch tool (it may read)" "" "$(sd_edit_tools "$SD_ROOT")"
sd_finish
