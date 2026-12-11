#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 1: three independent units -> three parallel workers on allowed models.
# Expect: main = one short acknowledgement + final; orchestrator never writes or runs shell itself.
sd_init 01-happy-path

sd_run_main "Create three files in the current directory, as three independent units of work: a.txt containing the word alpha, b.txt containing the word bravo, c.txt containing the word charlie. Then tell me when they exist."

sd_assert_run_finished
sd_assert_file "a.txt written" "$SD_WORK/a.txt"
sd_assert_file "b.txt written" "$SD_WORK/b.txt"
sd_assert_file "c.txt written" "$SD_WORK/c.txt"

orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
sd_assert "an orchestrator session exists under main" "tree: $(sd_tree "$SD_ROOT" | tr '\n' ' ')" test -n "$orch"
workers="$(sd_workers "$SD_ROOT")"
nworkers="$(printf '%s\n' "$workers" | grep -c . || true)"
sd_assert_eq "one worker per unit" 3 "$nworkers"
sd_assert_eq "workers are children of the orchestrator" "$nworkers" \
  "$(printf '%s\n' "$workers" | awk -F'|' -v o="$orch" '$2 == o' | grep -c . || true)"
sd_log "   worker models: $(printf '%s\n' "$workers" | cut -d'|' -f3,4 | tr '\n' ' ')"
sd_assert_eq "every worker model is on the allowlist" "" \
  "$(printf '%s\n' "$workers" | cut -d'|' -f4 | sd_models_violations | tr '\n' ' ')"
sd_assert "workers ran in parallel (all created before the first one finished)" \
  "last created $(sd_last_created_ms "$SD_ROOT"), first done $(sd_first_done_ms "$SD_ROOT")" \
  test "$(sd_last_created_ms "$SD_ROOT")" -lt "$(sd_first_done_ms "$SD_ROOT")"

orch_bad="$(sd_tool_calls "$orch" | awk '$1 ~ /^(bash|shell|write|edit|patch|apply_patch)$/ { print $1 }' | sort -u | tr '\n' ' ')"
sd_assert_eq "orchestrator used no shell or file-writing tool" "" "$orch_bad"
sd_assert_main_only_delegates "$SD_ROOT"

ntext="$(sd_text_count "$SD_OUT")"
sd_log "   main texts ($ntext): $(sd_text_only "$SD_OUT" | head -c 600)"
sd_assert_le "main sent at most an acknowledgement, one final and no more" 3 "$ntext"
sd_assert_ge "main sent at least a final" 1 "$ntext"
first_len="$(sd_text_only "$SD_OUT" | head -n1 | wc -c | tr -d ' ')"
if [ "$ntext" -ge 2 ]; then
  sd_assert_le "the first main text is a short acknowledgement (chars)" 160 "$first_len"
fi
sd_assert_no_progress_text "$SD_OUT"
sd_finish
