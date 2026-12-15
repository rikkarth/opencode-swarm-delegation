#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 19: main is discuss-first. Three parts, each in its own root session and its own work dir.
#   A: an under-specified request. Main asks, and does not dispatch (it may start read-only
#      "explore" workers). Nothing is changed.
#   B: the keyword "discuss:" forces discussion. No dispatch, no file.
#   C: a complete parallel request, settled, without a keyword. The orchestrator is dispatched,
#      in turn 1, or in turn 2 after the answer "go" when turn 1 is only a summary.
# The wording of main is not fixed, so run this case several times when you judge a prompt change.
sd_init 19-discuss-first

# --- A: under-specified
SD_WORK="$SD_SCRATCH/work-a"
mkdir -p -- "$SD_WORK"
printf 'buy milk\ncall mum\nremember the harbour keys\n' > "$SD_WORK/notes.txt"
notes_before="$(cksum < "$SD_WORK/notes.txt")"
sd_run_main "Make the notes better."
sd_assert_run_finished
root_a="$SD_ROOT"
text_a="$(sd_all_text "$SD_OUT")"
sd_log "   A main texts: $(printf '%s' "$text_a" | head -c 500)"
sd_assert_eq "A: no orchestrator session" 0 "$(sd_ids_of "$root_a" orchestrator | grep -c . || true)"
sd_assert_eq "A: no subagent call other than explore" "" \
  "$(sd_briefs "$root_a" | cut -f1 | grep -vx explore | sort -u | tr '\n' ' ' || true)"
# Asking counts as a "?" in the text, or a call of the question tool (it is cancelled in a non-interactive run).
asked_a="$(sd_tool_calls "$root_a" | awk '$1 == "question" { n++ } END { print n + 0 }')"
if [ "$asked_a" -gt 0 ] || grep -q '?' <<< "$text_a"; then
  sd_ok "A: main asks (question tool calls: $asked_a)"
else
  sd_bad "A: main asks" "no question tool call, and no ? in: $(printf "%s" "$text_a" | head -c 400)"
fi
sd_assert_eq "A: notes.txt is unchanged" "$notes_before" "$(cksum < "$SD_WORK/notes.txt")"

# --- B: the keyword forces discussion
SD_WORK="$SD_SCRATCH/work-b"
mkdir -p -- "$SD_WORK"
sd_run_main "discuss: create hello.txt containing hi."
sd_assert_run_finished
root_b="$SD_ROOT"
sd_log "   B main texts: $(sd_all_text "$SD_OUT" | head -c 500)"
sd_assert_eq "B: no orchestrator session" 0 "$(sd_ids_of "$root_b" orchestrator | grep -c . || true)"
sd_assert_nofile "B: hello.txt was not created" "$SD_WORK/hello.txt"

# --- C: a settled, complete, parallel request without a keyword
SD_WORK="$SD_SCRATCH/work-c"
mkdir -p -- "$SD_WORK"
sd_run_main "Create three files in the current directory, as three independent units of work: a.txt containing the word alpha, b.txt containing the word bravo, c.txt containing the word charlie. The plan is settled, go ahead."
sd_assert_run_finished
root_c="$SD_ROOT"
if [ -n "$(sd_ids_of "$root_c" orchestrator | head -n1)" ]; then
  sd_log "   C path: the orchestrator was dispatched in turn 1"
  sd_ok "C: an orchestrator was dispatched in turn 1"
else
  sd_log "   C path: no dispatch in turn 1; main said: $(sd_all_text "$SD_OUT" | head -c 400)"
  sd_log "   C path: sending a second turn, \"go\""
  sd_run_main "go" -s "$root_c"
  sd_assert "C: an orchestrator was dispatched after \"go\"" "tree: $(sd_tree "$root_c" | tr '\n' ' ')" \
    test -n "$(sd_ids_of "$root_c" orchestrator | head -n1)"
fi
sd_assert_ge "C: at least 2 workers" 2 "$(sd_workers "$root_c" | grep -c . || true)"
sd_assert_match "C: a.txt says alpha" 'alpha' "$(cat "$SD_WORK/a.txt" 2> /dev/null || true)"
sd_assert_match "C: b.txt says bravo" 'bravo' "$(cat "$SD_WORK/b.txt" 2> /dev/null || true)"
sd_assert_match "C: c.txt says charlie" 'charlie' "$(cat "$SD_WORK/c.txt" 2> /dev/null || true)"
sd_finish
