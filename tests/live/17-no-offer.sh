#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 17: no offer instead of a read-only check. The question about the state of a thing
# needs a second read-only check for a full answer (installed copy against source). Expect:
# the answer contains the result of that check (the copies differ), and no text says that
# main did not check, or offers to check. The script does not check how many calls main made.
sd_init 17-no-offer

mkdir -p "$SD_WORK/repo" "$SD_WORK/installed"
printf 'hello, harbour\n' > "$SD_WORK/repo/greeting.txt"
printf 'hullo, harbour (old copy)\n' > "$SD_WORK/installed/greeting.txt"

sd_run_main "Do we have the greeting plugged in? The source is repo/greeting.txt and the installed copy is installed/greeting.txt."

sd_assert_run_finished
text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
sd_assert_ge "main wrote at least one text" 1 "$(sd_text_count "$SD_OUT")"
sd_assert_nomatch "no text says that a check was skipped, or offers one" \
  "(did not|didn't|have not|haven't|not) (check|verif|compar|diff)|(can|could|shall|should|want me to|would you like me to) (check|diff|compare|verify)|if you want|if you.d like|let me know if" \
  "$(printf '%s' "$text" | tr '[:upper:]' '[:lower:]')"
sd_assert_match "the answer says that the installed copy is different from the source" \
  'differ|not the same|does not match|doesn.t match|do not match|mismatch|out of date|outdated|stale|old copy|not identical|not up to date' \
  "$(printf '%s' "$text" | tr '[:upper:]' '[:lower:]')"
sd_finish
