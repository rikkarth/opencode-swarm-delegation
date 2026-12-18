#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 22: a second, unrelated "swarm this:" request in the same main session (-s) goes to the SAME
# orchestrator session. Turn 1 writes colors.md. Turn 2 writes rivers.md.
# Expect: still one orchestrator, with the same id; no new orchestrator session in turn 2; every
# orchestrator call of main in turn 2 carries the orchestrator's sessionID; the workers of turn 2
# run under that orchestrator; both files are correct; one voice; main made no edit tool call.
# The case name is part of the scratch path: it must not hold a word that the one-voice check rejects.
sd_init 22-second-task

# Assert that FILE has 5 non-blank lines, each a name (letters, spaces, hyphens, dots, bullets allowed).
assert_five_names() { # LABEL FILE
  local content
  content="$(cat "$2" 2> /dev/null || true)"
  sd_assert_file "$1 written" "$2"
  sd_assert_eq "$1 has 5 lines" 5 "$(printf '%s\n' "$content" | grep -c '[^[:space:]]' || true)"
  sd_assert_eq "$1 has only names (no digits or sentences)" 0 \
    "$(printf '%s\n' "$content" | grep '[^[:space:]]' | grep -Evc "^[-*[:space:]]*[A-Za-z][A-Za-z .'-]{1,30}$" || true)"
}

# --- turn 1
sd_run_main "swarm this: write colors.md with 5 colour names, one per line."
sd_assert_run_finished
root="$SD_ROOT"
out1="$SD_OUT"
sd_assert_eq "turn 1: exactly one orchestrator session" 1 "$(sd_ids_of "$root" orchestrator | grep -c . || true)"
orch1="$(sd_ids_of "$root" orchestrator | head -n1)"
workers1="$(sd_workers "$root" | cut -d'|' -f1)"
calls1="$(sd_call_targets "$root" | grep -c . || true)"
assert_five_names "turn 1: colors.md" "$SD_WORK/colors.md"
sd_log "   turn 1: orchestrator $orch1, $(printf '%s\n' "$workers1" | grep -c . || true) workers, $calls1 subagent calls of main"

# --- turn 2, an unrelated task, same main session
sd_run_main "swarm this: write rivers.md with 5 river names, one per line." -s "$root"
sd_assert_run_finished
sd_assert_eq "turn 2: the root session is the same" "$root" "$SD_ROOT"
sd_assert_eq "turn 2: still exactly one orchestrator session" 1 "$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "turn 2: the orchestrator has the same id as after turn 1" "$orch1" "$(sd_ids_of "$root" orchestrator | head -n1)"
sd_assert_eq "turn 2 created no new orchestrator session" "$orch1" "$(sd_ids_of "$root" orchestrator | tr '\n' ' ' | sed 's/ $//')"

# The orchestrator calls of main in turn 2 (the calls after the ones of turn 1) all name the orchestrator.
turn2="$(sd_call_targets "$root" | tail -n +"$((calls1 + 1))" | awk -F'\t' '$1 == "orchestrator"')"
sd_log "   turn 2: orchestrator calls of main: $(printf '%s\n' "$turn2" | grep -c . || true)"
sd_assert_ge "turn 2: main called the orchestrator at least once" 1 "$(printf '%s\n' "$turn2" | grep -c . || true)"
sd_assert_eq "turn 2: every orchestrator call of main uses the orchestrator's sessionID" "" \
  "$(printf '%s\n' "$turn2" | awk -F'\t' -v o="$orch1" 'NF && $2 != o { print "call with sessionID=[" $2 "]" }' | tr '\n' ' ')"

# The workers of turn 2 run under that orchestrator.
new_workers="$(sd_workers "$root" | awk -F'|' 'NR == FNR { seen[$0] = 1; next } !($1 in seen)' <(printf '%s\n' "$workers1") -)"
sd_assert_ge "turn 2: at least 1 new worker" 1 "$(printf '%s\n' "$new_workers" | grep -c . || true)"
sd_assert_eq "turn 2: every new worker is a child of the same orchestrator" "" \
  "$(printf '%s\n' "$new_workers" | awk -F'|' -v o="$orch1" 'NF && $2 != o { print $1 }' | tr '\n' ' ')"

assert_five_names "turn 2: rivers.md" "$SD_WORK/rivers.md"
assert_five_names "colors.md is still correct" "$SD_WORK/colors.md"

sd_log "   main texts, turn 1: $(sd_text_only "$out1" | head -c 400)"
sd_log "   main texts, turn 2: $(sd_text_only "$SD_OUT" | head -c 400)"
sd_assert_nomatch "main text names no worker, orchestrator, division, delegation or session id" \
  'subagent|sub-agent|worker|orchestrator|division|delegat|ses_[A-Za-z0-9]|handed|background (job|task)' \
  "$(sd_all_text "$out1" "$SD_OUT")"
sd_assert_eq "main used no edit, write or patch tool (it may read)" "" "$(sd_edit_tools "$root")"
sd_finish
