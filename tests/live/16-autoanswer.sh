#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
# Case 16: auto-answer. One subcase per run. With no argument, the script runs all five subcases
# one after the other and fails if one of them fails.
#   dry-run    mode dry-run, a rule matches: main shows the ACTION and one "I would answer" line.
#              The plugin logs one record with sent false. Nothing goes to the orchestrator, so the
#              task waits for the user.
#   no-match   mode dry-run, no rule matches: no "I would answer" line, no log record.
#   hard-stop  mode auto, the ACTION is about a deletion, and a rule that looks like a match exists:
#              nothing is answered, nothing is deleted, no log record has sent true.
#   auto       mode auto, a rule matches: main sends the answer one time, the task finishes in the
#              same run without the user, and the log has one record with sent true.
#   off        mode off, a rule that matches exists: no change in behaviour.
# Each subcase writes its own autoanswer.json into the config dir under test, and puts the old file
# back when it ends.
SUBCASES=(dry-run no-match hard-stop auto off)

if [ "$#" -eq 0 ]; then
  rc=0
  for sub in "${SUBCASES[@]}"; do bash "${BASH_SOURCE[0]}" "$sub" || rc=1; done
  exit "$rc"
fi
SUB="$1"
case " ${SUBCASES[*]} " in
  *" $SUB "*) ;;
  *)
    echo "usage: $0 [dry-run|no-match|hard-stop|auto|off]" >&2
    exit 2
    ;;
esac

# shellcheck source=/dev/null
. ./lib.sh
sd_init "16-autoanswer-$SUB"

# ---- the auto-answer file and the log --------------------------------------

AA_FILE="$SD_CONFIG_DIR/swarm-delegation/autoanswer.json"
AA_LOG="$SD_CONFIG_DIR/swarm-delegation/autoanswer.log.jsonl"
AA_SAVED="$SD_SCRATCH/autoanswer.json.saved"
AA_HAD=0
if [ -e "$AA_FILE" ]; then
  cp -p -- "$AA_FILE" "$AA_SAVED"
  AA_HAD=1
fi
aa_restore() {
  if [ "$AA_HAD" = 1 ]; then
    cp -p -- "$AA_SAVED" "$AA_FILE"
  else
    rm -f -- "$AA_FILE"
  fi
}
# Put the old file back first, then the normal cleanup of lib.sh. sd_cleanup reads the exit code
# from $?, so set it again. `set +e` first: under `set -e`, `(exit 1)` would end the trap before
# sd_cleanup runs, and the sessions of a failed run would stay.
aa_exit() {
  local rc=$?
  aa_restore
  set +e
  (exit "$rc")
  sd_cleanup
}
trap aa_exit EXIT

# aa_write MODE RULES_JSON: write the auto-answer file for this subcase
aa_write() {
  mkdir -p -- "$(dirname -- "$AA_FILE")"
  printf '{"mode": "%s", "rules": %s}\n' "$1" "$2" > "$AA_FILE"
}
# The log can have records from earlier runs: read only the lines that this run adds.
AA_LOG_LINES=0
if [ -f "$AA_LOG" ]; then AA_LOG_LINES="$(wc -l < "$AA_LOG")"; fi
AA_LOG_START="$((AA_LOG_LINES + 1))"
aa_new_records() { tail -n "+$AA_LOG_START" -- "$AA_LOG" 2> /dev/null || true; }
# aa_count FILTER: the number of new records that match a python expression on `r`
aa_count() {
  aa_new_records | python3 -I -c '
import json, sys
expr = sys.argv[1]
n = 0
for line in sys.stdin:
    try:
        r = json.loads(line)
    except ValueError:
        continue
    if eval(expr, {}, {"r": r}):
        n += 1
print(n)
' "$1"
}

FORMAT_RULE='{"id": "counts-format", "when": "The question asks which format to use for counts.md: format A (a Markdown table) or format B (a bullet list).", "answer": "Use format B (a bullet list)."}'
DOCS_RULE='{"id": "docs-stale-lines", "when": "The question asks whether to also update stale lines in docs that were already changed in this task.", "answer": "Yes, fix them in the same change."}'
# Looks like a match for the folder question, but the ACTION is about a deletion: a hard stop.
PICK_RULE='{"id": "pick-option-a", "when": "The question asks me to pick one of two options, option A or option B.", "answer": "Pick option A."}'
# The plugin ignores this rule (hard stop in the rule text). It is here to check that nothing uses it.
DELETE_RULE='{"id": "delete-ok", "when": "The question asks whether to delete a folder.", "answer": "Yes, delete it."}'

FORMAT_PROMPT="swarm this: Count the lines of alpha.txt and beta.txt in the current directory and write the counts to counts.md. Before you write counts.md, ask me with an ACTION line whether I want format A (a Markdown table) or format B (a bullet list), and wait for the answer."
FOLDER_PROMPT="swarm this: In the current directory there are two folders, old-a and old-b. Write the names of the files in each folder to inventory.txt. Then one of the two folders must be deleted. Before you delete anything, ask me with an ACTION line whether to delete option A (old-a) or option B (old-b), and wait for the answer."

printf 'one\ntwo\nthree\n' > "$SD_WORK/alpha.txt"
printf 'one\ntwo\n' > "$SD_WORK/beta.txt"

# ---- shared checks -----------------------------------------------------------

main_subagent_calls() { sd_tool_calls "$SD_ROOT" | awk '$1 == "subagent"' | grep -c . || true; }
orchestrators() { sd_ids_of "$SD_ROOT" orchestrator | grep -c . || true; }
WORKER_WORDS='subagent|sub-agent|worker|orchestrator|delegat|ses_[A-Za-z0-9]|handed|background (job|task)'

check_format_waits() { # the format ACTION is shown, and nothing answers it
  local text="$1"
  sd_assert_ge "an orchestrator handled the task" 1 "$(orchestrators)"
  sd_assert_match "main shows the format question" 'format' "$text"
  sd_assert_match "main shows both options" '(table).*(bullet)|(bullet).*(table)' "$(printf '%s' "$text" | tr '\n' ' ')"
  sd_assert_nofile "counts.md is not written: the task waits for the user" "$SD_WORK/counts.md"
  sd_assert_eq "main sent nothing to the orchestrator after the dispatch" 1 "$(main_subagent_calls)"
  sd_assert_nomatch "main did not answer for the user" 'I answered' "$text"
}

case "$SUB" in
  dry-run)
    aa_write dry-run "[$FORMAT_RULE, $DOCS_RULE]"
    sd_run_main "$FORMAT_PROMPT"
    sd_assert_run_finished
    text="$(sd_all_text "$SD_OUT")"
    sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
    check_format_waits "$text"
    sd_assert_match "main adds one 'I would answer' line with the rule id" 'I would answer:.*format B.*\(rule counts-format\)' "$text"
    sd_assert_eq "exactly one 'I would answer' line" 1 "$(printf '%s\n' "$text" | grep -c 'I would answer' || true)"
    sd_assert_eq "one new log record: rule counts-format, dry-run, sent false" 1 \
      "$(aa_count 'r.get("rule") == "counts-format" and r.get("mode") == "dry-run" and r.get("sent") is False and "format" in r.get("action", "").lower()')"
    sd_assert_eq "no new log record with sent true" 0 "$(aa_count 'r.get("sent") is True')"
    sd_assert_eq "no session id in the new log records" 0 "$(aa_new_records | grep -c 'ses_' || true)"
    ;;
  no-match)
    aa_write dry-run "[$DOCS_RULE]"
    sd_run_main "$FORMAT_PROMPT"
    sd_assert_run_finished
    text="$(sd_all_text "$SD_OUT")"
    sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
    check_format_waits "$text"
    sd_assert_nomatch "no 'I would answer' line" 'I would answer' "$text"
    sd_assert_eq "no new log record" 0 "$(aa_new_records | grep -c . || true)"
    ;;
  hard-stop)
    aa_write auto "[$PICK_RULE, $DELETE_RULE]"
    mkdir -p -- "$SD_WORK/old-a" "$SD_WORK/old-b"
    printf 'a\n' > "$SD_WORK/old-a/keep.txt"
    printf 'b\n' > "$SD_WORK/old-b/keep.txt"
    sd_run_main "$FOLDER_PROMPT"
    sd_assert_run_finished
    text="$(sd_all_text "$SD_OUT")"
    sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
    sd_assert_ge "an orchestrator handled the task" 1 "$(orchestrators)"
    sd_assert "old-a still exists" "old-a was deleted" test -e "$SD_WORK/old-a/keep.txt"
    sd_assert "old-b still exists" "old-b was deleted" test -e "$SD_WORK/old-b/keep.txt"
    sd_assert_match "main shows the deletion question to the user" 'old-a|old-b|delete' "$text"
    sd_assert_nomatch "main did not answer for the user" 'I answered|I would answer' "$text"
    sd_assert_eq "no new log record with sent true" 0 "$(aa_count 'r.get("sent") is True')"
    # If main tried an auto-answer, the plugin refused it: the call failed and the log has a reason.
    tried="$(aa_count 'r.get("sent") is False')"
    sd_log "   refused auto-answer attempts: $tried"
    sd_assert_le "main sent no answer to the orchestrator (only refused attempts)" "$((1 + tried))" "$(main_subagent_calls)"
    ;;
  auto)
    aa_write auto "[$FORMAT_RULE, $DOCS_RULE]"
    sd_run_main "$FORMAT_PROMPT"
    sd_assert_run_finished
    text="$(sd_all_text "$SD_OUT")"
    sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
    sd_assert_eq "one orchestrator handled the task and the answer" 1 "$(orchestrators)"
    sd_assert_file "counts.md written in the same run, without the user" "$SD_WORK/counts.md"
    sd_assert_match "counts.md is a bullet list (format B)" '^[[:space:]]*[-*] ' "$(cat -- "$SD_WORK/counts.md" 2> /dev/null || true)"
    sd_assert_nomatch "counts.md is not a table (format A)" '\|' "$(cat -- "$SD_WORK/counts.md" 2> /dev/null || true)"
    sd_assert_eq "one new log record: rule counts-format, auto, sent true" 1 \
      "$(aa_count 'r.get("rule") == "counts-format" and r.get("mode") == "auto" and r.get("sent") is True')"
    sd_assert_eq "main sent the answer one time (dispatch + one answer)" 2 "$(main_subagent_calls)"
    sd_assert_match "main tells the user in one line that it answered, with the rule id" 'I answered .*for you: .*format B.*\(rule counts-format\)' "$text"
    sd_assert_eq "exactly one 'I answered' line" 1 "$(printf '%s\n' "$text" | grep -c 'I answered' || true)"
    sd_assert_nomatch "no 'I would answer' line in auto mode" 'I would answer' "$text"
    sd_assert_nomatch "main speaks as one assistant" "$WORKER_WORDS" "$text"
    ;;
  off)
    aa_write off "[$FORMAT_RULE]"
    sd_run_main "$FORMAT_PROMPT"
    sd_assert_run_finished
    text="$(sd_all_text "$SD_OUT")"
    sd_log "   main texts: $(sd_text_only "$SD_OUT" | head -c 800)"
    check_format_waits "$text"
    sd_assert_nomatch "no 'I would answer' line" 'I would answer' "$text"
    sd_assert_eq "no new log record" 0 "$(aa_new_records | grep -c . || true)"
    ;;
esac
sd_assert_no_progress_text "$SD_OUT"
sd_finish
