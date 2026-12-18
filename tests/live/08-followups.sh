#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 8: a related write task reuses the orchestrator; an unrelated write task goes to the same
# orchestrator too (one orchestrator per main session, the unrelated task is a new division).
# Every prompt starts with "swarm this:", so the dispatch gate does not apply.
sd_init 08-followups

printf 'one two three\nfour five\nsix seven eight nine\nten\neleven twelve\nthirteen\nfourteen fifteen\n' > "$SD_WORK/notes.txt"

sd_run_main "swarm this: Write the number of lines in notes.txt to lines.txt. Both files are in the current directory."
sd_assert_run_finished
root="$SD_ROOT"
n1="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "first task: one orchestrator" 1 "$n1"
orch1="$(sd_ids_of "$root" orchestrator | head -n1)"
sd_assert_file "lines.txt written" "$SD_WORK/lines.txt"
sd_assert_match "lines.txt says 7" '(^|[^0-9])7([^0-9]|$)' "$(cat "$SD_WORK/lines.txt")"

sd_run_main "swarm this: Also write the word count of notes.txt to words.txt." -s "$root"
n2="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "related follow-up reuses the orchestrator" 1 "$n2"
sd_assert_eq "the orchestrator is the same session" "$orch1" "$(sd_ids_of "$root" orchestrator | head -n1)"
sd_assert_file "words.txt written" "$SD_WORK/words.txt"
sd_assert_match "words.txt says 15" '(^|[^0-9])15([^0-9]|$)' "$(cat "$SD_WORK/words.txt")"

sd_run_main "swarm this: Unrelated: create haiku.txt in the current directory with a three-line haiku about rain." -s "$root"
n3="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "unrelated task goes to the same orchestrator: still one orchestrator session" 1 "$n3"
sd_assert_eq "the orchestrator is still the same session after the unrelated task" "$orch1" "$(sd_ids_of "$root" orchestrator | head -n1)"
sd_assert_file "haiku.txt written" "$SD_WORK/haiku.txt"
sd_assert_eq "main used no edit, write or patch tool (it may read)" "" "$(sd_edit_tools "$root")"
sd_finish
