#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 8: a related follow-up reuses the orchestrator; an unrelated one starts a new one.
sd_init 08-followups

printf 'one two three\nfour five\nsix seven eight nine\nten\neleven twelve\nthirteen\nfourteen fifteen\n' > "$SD_WORK/notes.txt"

sd_run_main "How many lines are in notes.txt in the current directory?"
sd_assert_run_finished
root="$SD_ROOT"
n1="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "first task: one orchestrator" 1 "$n1"
sd_assert_match "first answer says 7 lines" '(^|[^0-9])7([^0-9]|$)' "$(sd_all_text "$SD_OUT")"

sd_run_main "And how many words are in that same file?" -s "$root"
n2="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "related follow-up reuses the orchestrator" 1 "$n2"
sd_assert_match "second answer says 15 words" '(^|[^0-9])15([^0-9]|$)' "$(sd_all_text "$SD_OUT")"

sd_run_main "Unrelated: create haiku.txt in the current directory with a three-line haiku about rain." -s "$root"
n3="$(sd_ids_of "$root" orchestrator | grep -c . || true)"
sd_assert_eq "unrelated task starts a second orchestrator" 2 "$n3"
sd_assert_file "haiku.txt written" "$SD_WORK/haiku.txt"
sd_assert_main_only_delegates "$root"
sd_finish
