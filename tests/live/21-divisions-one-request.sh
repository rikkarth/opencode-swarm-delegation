#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 21: one "swarm this:" request with two unrelated tasks (two subjects).
# Expect: ONE orchestrator session, at least 2 workers under it, both files correct, a brief for each
# task (judged by the subject words), ONE final result from main that names both files and comes
# after both files exist, and one voice: the texts of main name no worker, orchestrator or division.
# The case name is part of the scratch path, and main prints that path. It must not hold a word
# that the one-voice check rejects (so not "divisions").
sd_init 21-two-tasks

sd_run_main "swarm this: two unrelated jobs. 1) Write planets.md with the names of the 8 planets, one per line. 2) Write primes.md with the first 10 prime numbers, one per line."
sd_assert_run_finished
root="$SD_ROOT"

# One orchestrator, workers under it.
sd_assert_eq "exactly one orchestrator session under the root" 1 "$(sd_ids_of "$root" orchestrator | grep -c . || true)"
orch="$(sd_ids_of "$root" orchestrator | head -n1)"
workers="$(sd_workers "$root")"
sd_assert_ge "at least 2 workers" 2 "$(printf '%s\n' "$workers" | grep -c . || true)"
sd_assert_eq "every worker is a child of the orchestrator" "" \
  "$(printf '%s\n' "$workers" | awk -F'|' -v o="$orch" 'NF && $2 != o { print $1 }' | tr '\n' ' ')"

# Both files, with the right content.
planets="$(cat "$SD_WORK/planets.md" 2> /dev/null || true)"
primes="$(cat "$SD_WORK/primes.md" 2> /dev/null || true)"
sd_assert_file "planets.md written" "$SD_WORK/planets.md"
sd_assert_file "primes.md written" "$SD_WORK/primes.md"
for p in Mercury Venus Earth Mars Jupiter Saturn Uranus Neptune; do
  sd_assert_match "planets.md has $p" "(^|[^a-z])$p([^a-z]|$)" "$planets"
done
sd_assert_eq "planets.md has 8 lines" 8 "$(printf '%s\n' "$planets" | grep -c '[^[:space:]]' || true)"
for n in 2 3 5 7 11 13 17 19 23 29; do
  sd_assert_match "primes.md has $n" "(^|[^0-9])$n([^0-9]|$)" "$primes"
done
sd_assert_eq "primes.md has 10 lines" 10 "$(printf '%s\n' "$primes" | grep -c '[^[:space:]]' || true)"

# A brief for each task: one that is about planets and not primes, and one the other way round.
briefs="$(sd_briefs "$orch" | cut -f3-)"
sd_log "   briefs of the orchestrator: $(sd_briefs "$orch" | cut -f1 | tr '\n' ' ')"
sd_assert "a brief for the planets task (names planets, not primes)" "briefs: $(printf '%s' "$briefs" | head -c 500)" \
  bash -c 'printf "%s\n" "$1" | grep -Ei planet | grep -Eivq prime' _ "$briefs"
sd_assert "a brief for the primes task (names primes, not planets)" "briefs: $(printf '%s' "$briefs" | head -c 500)" \
  bash -c 'printf "%s\n" "$1" | grep -Ei prime | grep -Eivq planet' _ "$briefs"

# ONE final result from main, after both files exist, and it covers both tasks.
mt_p="$(date -r "$SD_WORK/planets.md" +%s%3N 2> /dev/null || echo 0)"
mt_q="$(date -r "$SD_WORK/primes.md" +%s%3N 2> /dev/null || echo 0)"
first_file_ms="$mt_p"
last_file_ms="$mt_q"
if [ "$mt_q" -lt "$mt_p" ]; then
  first_file_ms="$mt_q"
  last_file_ms="$mt_p"
fi
sd_log "   main texts ($(sd_text_count "$SD_OUT")): $(sd_text_only "$SD_OUT" | head -c 800)"
# Texts that main wrote after the first file appeared: only the final result may be among them.
late="$(sd_texts "$SD_OUT" | awk -F'\t' -v f="$first_file_ms" '$1 >= f' | wc -l | tr -d ' ')"
sd_assert_eq "main wrote exactly one text after the first file appeared (the final result)" 1 "$late"
last_ts="$(sd_texts "$SD_OUT" | tail -n1 | cut -f1)"
sd_assert "the final result comes after both files exist" "last text at $last_ts ms, last file at $last_file_ms ms" \
  test "${last_ts:-0}" -ge "$last_file_ms"
last_text="$(sd_text_only "$SD_OUT" | tail -n1 | sed 's/\\n/\n/g')"
sd_assert_match "the final result names planets.md" 'planets\.md' "$last_text"
sd_assert_match "the final result names primes.md" 'primes\.md' "$last_text"

# One voice.
sd_assert_nomatch "main text names no worker, orchestrator, division, delegation or session id" \
  'subagent|sub-agent|worker|orchestrator|division|delegat|ses_[A-Za-z0-9]|handed|background (job|task)' "$(sd_all_text "$SD_OUT")"
sd_assert_eq "main used no edit, write or patch tool (it may read)" "" "$(sd_edit_tools "$root")"
sd_finish
