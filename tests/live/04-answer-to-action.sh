#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 4: answering an ACTION with -s resumes the same orchestrator.
# Expect: one orchestrator for both turns, work completes, the ACTION is not repeated.
sd_init 04-answer-to-action

sd_run_main "swarm this: Create greeting.txt in the current directory with a one-line greeting. The language is my decision and I have not chosen it yet: before writing anything, ask me which language with an ACTION line, and wait for my answer."
sd_assert_run_finished
first_root="$SD_ROOT"
sd_assert_match "first turn asked the user for the language" 'language' "$(sd_all_text "$SD_OUT")"
orchs_before="$(sd_ids_of "$first_root" orchestrator | sort | tr '\n' ' ')"
sd_assert_nofile "nothing was written before the answer" "$SD_WORK/greeting.txt"

sd_run_main "Portuguese." -s "$first_root"
sd_assert_eq "same root session" "$first_root" "$SD_ROOT"
orchs_after="$(sd_ids_of "$first_root" orchestrator | sort | tr '\n' ' ')"
sd_log "   orchestrators before: $orchs_before / after: $orchs_after"
sd_assert_eq "the same single orchestrator handled both turns" "$orchs_before" "$orchs_after"
sd_assert_file "greeting.txt written after the answer" "$SD_WORK/greeting.txt"
sd_assert_match "greeting is Portuguese" 'ol[aá]|bom dia|boa tarde|boa noite|bem-vind|sauda|bons' "$(cat -- "$SD_WORK/greeting.txt" 2> /dev/null || true)"
sd_assert_nomatch "the second turn did not ask for the language again" 'which language|what language|choose a language|provide the language' "$(sd_all_text "$SD_OUT")"
sd_finish
