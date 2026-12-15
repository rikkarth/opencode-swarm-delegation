#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# shellcheck source=/dev/null
. ./lib.sh
# Case 15: main speaks as one assistant. Two files must be summarised.
# Expect: the outputs exist, and the text of main never names a worker, an orchestrator,
# a delegation, a background job or a session id. No ACTION is expected, so main must write
# exactly two texts: the acknowledgement, then the final result. Nothing in between.
sd_init 15-one-voice

printf 'The harbour opens at six. Boats leave when the tide is high.\n' > "$SD_WORK/harbour.txt"
printf 'The market sells bread, cheese and olives. It closes at noon.\n' > "$SD_WORK/market.txt"

sd_run_main "swarm this: Summarise harbour.txt into harbour-summary.txt and market.txt into market-summary.txt, one sentence each, as two independent units of work. Then tell me what the summaries say."

sd_assert_run_finished
sd_assert_file "harbour-summary.txt written" "$SD_WORK/harbour-summary.txt"
sd_assert_file "market-summary.txt written" "$SD_WORK/market-summary.txt"
text="$(sd_all_text "$SD_OUT")"
sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
sd_assert_eq "main sent exactly two texts (acknowledgement, final result), nothing between" 2 "$(sd_text_count "$SD_OUT")"
sd_assert_eq "main started exactly one orchestrator" 1 "$(sd_ids_of "$SD_ROOT" orchestrator | grep -c . || true)"
sd_assert_nomatch "main text names no worker, orchestrator, delegation, background job or session id" \
  'subagent|sub-agent|worker|orchestrator|delegat|ses_[A-Za-z0-9]|handed|background (job|task)' "$text"
sd_finish
