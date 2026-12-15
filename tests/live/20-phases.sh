#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-600}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 20: the orchestrator works in phases when the approach depends on findings.
# app.sh sources ONE of red.conf and blue.conf (profile.txt names it; the choice is random per run, the other
# file is a decoy). Both hold PORT=3000. The task needs a finding (which file is loaded) before the edit.
# Expect: an investigate-only worker first ("explore", or a worker that made no edit/write/patch call), then,
# after that worker finished, a separate "general" worker whose brief names the loaded file. The loaded file
# has PORT=8080 and the decoy is unchanged. The wording of the orchestrator is not fixed: run this case
# several times when you judge a prompt change.
sd_init 20-phases

if [ $((RANDOM % 2)) -eq 0 ]; then loaded=red; decoy=blue; else loaded=blue; decoy=red; fi
sd_log "   loaded: $loaded.conf, decoy: $decoy.conf"
printf '%s\n' "$loaded" > "$SD_WORK/profile.txt"
printf 'HOST=localhost\nPORT=3000\n' > "$SD_WORK/red.conf"
printf 'HOST=localhost\nPORT=3000\n' > "$SD_WORK/blue.conf"
cat > "$SD_WORK/app.sh" <<'APP'
#!/usr/bin/env bash
. "./$(cat profile.txt).conf"
echo "listening on $HOST:$PORT"
APP
decoy_before="$(cksum < "$SD_WORK/$decoy.conf")"

sd_run_main "swarm this: find which config file app.sh actually loads, and change PORT in that file to 8080. Leave the other file alone."

sd_assert_run_finished
orch="$(sd_ids_of "$SD_ROOT" orchestrator | head -n1)"
sd_assert "an orchestrator session exists" "tree: $(sd_tree "$SD_ROOT" | tr '\n' ' ')" test -n "$orch"
[ -n "$orch" ] || sd_finish

briefs="$(sd_briefs "$orch")"
workers="$(sd_workers "$SD_ROOT")"
order="$(printf '%s\n' "$briefs" | awk -F'\t' '{ printf "%s ", $1 }')"
sd_log "   brief order: ${order:-none}; workers: $(printf '%s\n' "$workers" | cut -d'|' -f3 | tr '\n' ' ')"

first_agent="$(printf '%s\n' "$briefs" | head -n1 | cut -f1)"
first_worker="$(printf '%s\n' "$workers" | head -n1 | cut -d'|' -f1)"
first_edits=""
[ -z "$first_worker" ] || first_edits="$(sd_edit_tools "$first_worker")"
if [ "$first_agent" = explore ] || { [ -n "$first_worker" ] && [ -z "$first_edits" ]; }; then
  sd_ok "the first worker only investigated (first call: ${first_agent:-none}, edit tools: '${first_edits}')"
else
  sd_bad "the first worker only investigated" "brief order: $order; first worker edit tools: '$first_edits'"
fi

# A later general worker was created after the first worker's last assistant message completed.
first_done="$(sd_parallel_input "$SD_ROOT" "$orch" | awk -F'|' -v w="$first_worker" '$1 == "W" && $2 == w { print $4 }')"
later="$(printf '%s\n' "$workers" | tail -n +2 | cut -d'|' -f1,3 | awk -F'|' '$2 == "general" { print $1 }')"
later_ok=""
for id in $later; do
  created="$(sd_sql "SELECT time_created FROM session_v2 WHERE id = '$id';")"
  if [ -n "$first_done" ] && [ "$first_done" -gt 0 ] && [ "$created" -ge "$first_done" ]; then later_ok="$id"; fi
done
sd_assert "a later general worker was created after the first worker finished" \
  "brief order: $order; first worker done at ${first_done:-?} ms; later general workers: ${later:-none}" \
  test -n "$later_ok"

sd_assert_match "the loaded file has PORT=8080" '^PORT=8080$' "$(cat "$SD_WORK/$loaded.conf")"
sd_assert_eq "the decoy file is unchanged" "$decoy_before" "$(cksum < "$SD_WORK/$decoy.conf")"

impl="$(printf '%s\n' "$briefs" | awk -F'\t' '$1 == "general" { b = $3 } END { print b }')"
if grep -Fq -- "$loaded.conf" <<< "$impl"; then
  sd_ok "the implement brief names the loaded file ($loaded.conf)"
else
  sd_bad "the implement brief names the loaded file ($loaded.conf)" "brief order: $order; last general brief: $(printf '%s' "$impl" | head -c 400)"
fi
sd_finish
