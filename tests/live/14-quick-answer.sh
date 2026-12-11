#!/usr/bin/env bash
set -euo pipefail
cd -- "$(dirname -- "${BASH_SOURCE[0]}")"
export SD_TIMEOUT="${SD_TIMEOUT:-180}"
# shellcheck source=/dev/null
. ./lib.sh
# Case 14: a quick read-only lookup. Expect: main answers in ONE message, with at most
# 3 tool calls, and no orchestrator. Needs `gh` with a login and network access.
sd_init 14-quick-answer
command -v gh > /dev/null 2>&1 || sd_die "a necessary tool is missing: gh"
gh auth status > /dev/null 2>&1 || sd_die "gh is not logged in"

# A git repo whose remote is a public GitHub repo (override with SD_QUICK_REPO=owner/name).
git -C "$SD_WORK" init -q
git -C "$SD_WORK" remote add origin "https://github.com/${SD_QUICK_REPO:-rikkarth/opencode-swarm-delegation}.git"

sd_run_main "List open PRs and their status"

sd_assert_run_finished
sd_log "   main texts: $(sd_all_text "$SD_OUT" | head -c 300)"
sd_assert_eq "main sent exactly one message" 1 "$(sd_text_count "$SD_OUT")"
sd_assert_eq "no orchestrator session was created" 0 "$(sd_ids_of "$SD_ROOT" orchestrator | grep -c . || true)"
sd_assert_eq "no child sessions were created" 0 "$(sd_tree "$SD_ROOT" | grep -c . || true)"
calls="$(sd_tool_calls "$SD_ROOT" | grep -c . || true)"
sd_assert_ge "main made at least 1 tool call" 1 "$calls"
sd_assert_le "main made at most 3 tool calls" 3 "$calls"
sd_assert_nomatch "main sends no acknowledgement" '^(on it|got it|checking|looking into it|will do)' "$(sd_all_text "$SD_OUT")"
sd_finish
