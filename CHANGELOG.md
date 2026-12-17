# Changelog

## Unreleased

- **Auto-answer (dry-run first).** `main` can answer a routine ACTION for you, from a rule that you wrote. It answers only if a rule matches, the ACTION has one clear answer, the question is unambiguous, and the answer is reversible and has a low impact. It never answers about a hard-stop item: production or deploys, deleting or overwriting data, merges or pushes to main, spending money, sending email or messages, credentials, keys or secrets, permission grants, anything irreversible, or anything about a person outside the team.
  - The settings are in the new file `swarm-delegation/autoanswer.json`: `mode` (`off`, `dry-run` or `auto`) and `rules` (`id`, `when`, `answer`, `note`). A missing file means `off`. If the file is missing, the installer creates it with mode `dry-run`, no active rules and two example rules that are not active. The installer never replaces or removes the file, also not with `--force` or `--uninstall`. The manifest does not list it. `--uninstall` keeps the file and the log, and tells you. The `--dry-run` output shows the file, its mode and the number of active rules. The installer stops before any write if the file is not valid JSON, has an unknown `mode`, or has `rules` that is not a list. It warns about a rule that matches a hard-stop item.
  - In `dry-run`, `main` relays the ACTION as usual and adds one line: `I would answer: <answer> (rule <id>)`. It sends nothing. In `auto`, `main` sends the answer to the orchestrator that asked, and tells you in one line: `I answered <subject> for you: <answer>`.
  - The new plugin `autoanswer.ts` reads the file at each request, so a change applies at once. It adds the mode and the active rules to each report with an `ACTION:` line, in the request only. It ignores a rule that matches a hard-stop item. It checks each `AUTO-ANSWER` call of `main` before the call runs: the mode, the rule, the answer text, the hard-stop items and one answer for each ACTION. It refuses the call if a check fails. If the host has no tool hook, mode `auto` works as `dry-run`.
  - The plugin writes each decision to `swarm-delegation/autoanswer.log.jsonl` (mode 0600): the time, the mode, the rule id, the ACTION text (one line, a maximum of 300 characters, secrets masked), the answer and `sent`. The log contains no session ID.
  - New tests: `tests/unit/autoanswer.test.ts`, `tests/unit/autoanswer-prompts.test.ts`, installer cases in `tests/installer/hardening.sh` and `smoke.sh`, and the live case `tests/live/16-autoanswer.sh` with five subcases (dry-run, no-match, hard-stop, auto, off).
  - Uninstall change: after `--uninstall`, `swarm-delegation/` keeps `autoanswer.json`, so the directory stays.
  - The idea comes from Director by David Ondrej (https://github.com/davidondrej/cloudroom). This project is not affiliated with it.
- **Live test, case 1, parallel check.** Before, the check failed if the first worker ended before the last worker started. The runtime starts the subagent calls of one message about 1 second apart. A fast worker could end first, and the case failed with no fault in the dispatch. Now the workers are parallel if the orchestrator sent all its subagent calls in one message, or if two workers overlap in time. The check still fails if the calls are in different messages and the workers run one after the other. New unit tests in `tests/unit/live-parallel-check.test.ts` check the decision with sample data.
- **Local rules.** The new optional file `swarm-delegation/overlay.json` holds your own rules for `main` and the orchestrator. The installer adds each text at the end of the `system` prompt of that agent, under the heading `# Local rules`. The overlay shows in the `--dry-run` diff. A second run with the same overlay changes nothing. The manifest hash of each agent includes the overlay. Thus, a changed overlay updates the agents and is not a conflict. The installer never writes or removes `overlay.json`, also not with `--force`. `--uninstall` keeps the file and tells you. An overlay that is not valid JSON, or that has an unknown key or a value of the wrong type, stops the install before any write. See the README, section "Local rules".
- **`--force` and an edited agent.** Before, `--force` wrote "Nothing to do" when a hand-edited `main` or `orchestrator` agent was the only difference. The edited agent stayed. Now `--force` replaces the agent and keeps a backup.
- **One handler for a stuck session.** Before, `main` and the orchestrator both got a `WATCHDOG:` wakeup for a stuck worker, and both could check, stop and restart it. Now `main` acts on a `WATCHDOG:` wakeup only when the stuck session is an orchestrator. If a worker is stuck, its orchestrator acts, and `main` writes nothing. The orchestrator prompt says that it handles its own stuck workers. The `main` rule is: "Act on a WATCHDOG wakeup only when the stuck session is an orchestrator. If a worker is stuck, its orchestrator acts. Write nothing." `main` runs `swarm-abort` only on an orchestrator session. The plugin is unchanged: the `WATCHDOG:` text already names the agent of the stuck session. New unit tests in `tests/unit/watchdog-prompts.test.ts` check the rule in `config/agents.json` and the agent name in the message. The rule is prompt-only.
- **One voice.** `main` writes every reply to you in the first person, as its own work ("I checked ...", "I found ..."). It never writes "the subagent", "the worker", "the orchestrator", "I delegated", "background job", "background task" or a session ID. It keeps the facts and the evidence. It names who did the work only if you ask how it did the work. It never writes a session ID, also then. The ban list also has the plurals ("the subagents", "the workers") and "I dispatched".
- **Failed step and unverified result.** If a step failed, `main` says what failed (for example "missing.txt does not exist"). If it could not check a result, it writes "I could not verify X". It never says who failed, unless you ask how it did the work. The orchestrator uses the same two cases in its report. The report of the orchestrator names no worker.
- **One rule for workers.** `explore` does read-only search only. `general` does everything else: writes, repo changes, commands, research and multi-step work.
- **One task, one orchestrator.** `main` sends all units of one task to one orchestrator, also if the task has several independent units. The orchestrator divides the units between its workers. If one request has unrelated tasks, `main` must send each task to its own orchestrator. Jobs, steps or items that you list together in one request are units of one task, also if they are independent. The terms are fixed. A request is what you ask in one message. A task is one goal. A unit is one part of a task.
- **Orchestrator tools.** The orchestrator uses its own tools only for cheap checks after a worker reports. These are read, grep, glob and one read-only `execute` get call. It never uses them to do a unit of the task. It dispatches first: it does not read the inputs or call `execute` before it starts the workers. It has no write tool and no shell tool, and it does not run a command through `execute`. To get a file written or a command run, it calls the subagent tool with the agent `general`, also if the task has one unit. If one of its tools is denied, it does the same. It never searches for a write tool and never tells `main` that it cannot write a file or run a command.
- **Several orchestrators.** If `main` started more than one orchestrator, it writes no result until each one has completed, failed or been stopped. Then it writes one result. It relays an ACTION from any of them at once.
- **Actions are shown once.** The orchestrator sends each ACTION when it knows about it, also while workers run. Each new thing that you must do gets its own `ACTION:` line. It never repeats an ACTION that it sent. Each ACTION line starts exactly with `ACTION:`, with no number. The plugin does not match forms such as `ACTION 2:`. One ACTION is one line. The orchestrator refers to an earlier action by its subject ("the ACME key is still needed"), not by a number. It writes each ACTION so that `main` can pass it on to you as its own words.
- **Relay of actions.** `main` replies with only the new actions, each as a numbered item. It numbers the actions itself, in one sequence for all orchestrators.
- **Seen actions.** `main` never shows an action that you already saw as a new item. It refers to it only by its number ("action 1 is still waiting for you"). This is also true in a final result.
- **No quoted tool errors.** `main` describes a tool error in its own words. It never quotes error text that names a subagent, an orchestrator, a session or a plugin.
- **No harness comments.** `main` never comments on harness input, for example a `<system-update>` block or a change to the tool catalog.
- **Acknowledgement.** `main` writes one short acknowledgement after it dispatches a task, and after you answer an open action.
- **One list for text.** `main` writes text only for the items in one list. The first four items are a final result, a new ACTION, a direct question from you, and an acknowledgement. The fifth item is an error or a refusal that stops the work. The sixth item is the last running work, if it ended with no text response. "Last" means that no other work is listed as still running. Then `main` reports what it knows (for example "I could not verify the result"). With several orchestrators, `main` reports an error of one of them in the final result. The silent-wakeup rule refers to this list.
- **Quick answers.** `main` answers itself only if all five conditions are true. The request is read-only. It needs a maximum of 3 tool calls from one source. It takes seconds. The output is small. It needs no judgement. All other requests go to an orchestrator. A pure question that needs no tool and has a short answer is also a direct answer. A direct answer is one message, with no acknowledgement.
- **Exact scope.** The orchestrator does exactly what the task asks. It tells each worker what not to collect. It writes optional extras as one offer at the end of its report.
- **No file work in `main`.** The `edit` permission of `main` is denied. In OpenCode v2.4.5, this covers the edit, write and patch tools. A request to create or change a file, or to run a command that changes state, goes to an orchestrator. A shell command of `main` can still change a file. Only the prompt stops this.
- **Live test, case 6.** The test accepts three paths. First, a rejection at the subagent call of `main`. Second, a rejection at the worker call of the orchestrator. Both need a `[model-allowlist]` error in a tool part. Third, `main` refuses before any call. It makes no subagent call, and no worker or orchestrator session exists. Its text names the model and refuses it.
  On all paths, no worker and no orchestrator runs on the forbidden model, and the output file does not exist. The checks for the workers and for the orchestrator compare the full model ref.
- **Live test, case 14.** This case is new in this release. The test is scripted: a quick lookup gets one message, a maximum of 3 tool calls and no orchestrator. The suite has 6 scripted cases (1, 2, 6, 7, 14, 15) and 9 manual cases.
- **Live test, case 15.** This case is new in this release. Two files must be summarised. Both outputs must exist. `main` must write exactly two texts and start exactly one orchestrator. The texts must not match the worker words.
- **Live tests, progress check.** The check also finds "still waiting" and "still working". It allows "working on it" only in the first text of a run that has a second text. It allows "still waiting on you" and "still waiting for you" in the other texts, because they are a correct final result. It lowercases the text with `tr`, so that it works on macOS.
- **Live test, case 8 rewritten.** Every prompt now writes a file, because `main` may answer a read-only lookup itself. The first task writes `lines.txt`. A related task writes `words.txt` and must use the same orchestrator. An unrelated task writes `haiku.txt` and must start a second orchestrator. The check that `main` uses only the subagent tool stays, because delegation is now always expected.
- **Live tests, progress check.** "still waiting on" and "still waiting for" now match only when a job word follows (job, worker, summary, result, report, task, check, run, one). "still waiting on the keys" and "still waiting for ACME_MAPS_KEY" are a correct final result, so they no longer match.
- **Documentation.** `README.md`, `docs/how-the-pieces-talk.md`, `docs/one-pager.html` and `tests/live/README.md` state these rules and the correct test counts. The known limits also list three prompt-only rules. They are the tool limit of the orchestrator, the wording for a failed or unverified result, and the rule on tool errors. Long sentences are split.
- **Service routing.** The `main` and `orchestrator` prompts have a new `SERVICES:` rule. The task states the goal, not the tool, unless the user named the tool. For a named product or URL, the worker checks its MCP, skill or CLI before any browser. If it finds no tool, or gets a 401, the orchestrator sends an `ACTION:` line. The orchestrator does not switch to the browser. Nothing enforces this rule.
- **Long-running work.** The orchestrator prompt has a new section, "Long-running work". Each worker brief must include these rules:
  - a time budget,
  - a `PROGRESS:` line at least every 10 minutes,
  - `timeout` on every command that can wait,
  - no `pgrep -f` or `pkill -f` to wait or to stop.

  A worker records each background process by PID and stops it before it reports. The orchestrator splits a unit that can take more than 15 minutes. CI waits go to a worker on the cheapest model in the allowlist. Only the landing step runs one PR at a time.
- **Generic orchestrator text.** The new section names no model, no script and no file of one repo. The landing step uses the landing script of the repo, if the repo has one.
- **Watchdog lines in the orchestrator.** The orchestrator handles a `WATCHDOG:` line. A worker checks the stuck worker with `swarm-status`. If it is stuck, a worker stops it with `swarm-abort`, and the orchestrator dispatches the unit again with a smaller scope.
- **Status in `main`.** When you ask for status, `main` runs `swarm-status` and `pr-board` itself. It answers in the first person. It names no worker, no agent and no session ID.
- **Watchdog lines in `main`.** A `WATCHDOG:` wakeup lets `main` make tool calls, but it still writes no text. `main` checks the step with `swarm-status`. If the step is stuck, `main` stops it with `swarm-abort`. Then it tells you in one line, for example "I stopped a stuck step and restarted it." If the step is only slow, `main` writes nothing.
- **`swarm-abort` is destructive.** It stops a session and all of its subagents. `main` uses it only on the session that a `WATCHDOG:` wakeup names, and never with `--force`.
- **Watchdog plugin.** The new plugin `plugins/swarm-watchdog.ts` follows the session events. It warns only. It never stops a session.
  - Every `tick_s` seconds, it writes a board of the running sessions. The path is `$SWARM_BOARD_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/swarm/board.json`.
  - A subagent can run for more than `stall_min` minutes with no `PROGRESS:` line, no `ACTION:` line and no result. Then the plugin sends a `WATCHDOG:` message to the root session and to the parent. It sends a maximum of one message per `stall_min` window, and 6 per run.
  - The settings are in `swarm-delegation/watchdog.json`: `enabled`, `stall_min`, `tick_s` and `include_snippets`. If the file is missing, the plugin writes the defaults.
  - Each call to the host has a time limit of 10 s. A call that hangs cannot stop the next tick.
- **Snippets on the board.** The board and the `WATCHDOG:` messages contain snippets: the last tool arguments and the end of the last text. The plugin masks obvious secrets first. This masking is a best effort. `"include_snippets": false` keeps all snippets out.
- **Installer.** The installer copies four plugins. It also writes `swarm-delegation/watchdog.json` with the defaults, if the file does not exist. It never replaces an existing `watchdog.json`. The manifest lists both files. `--uninstall` removes them if they did not change.
- **Helper commands in `bin/`.** `swarm-status`, `swarm-abort`, `pr-board` and `swarm-reap` are new. The installer does not copy them. Copy them to a directory on your `PATH` yourself (see `bin/README.md`).
  - `swarm-status` reads the board of the plugin and the server API. If it cannot read the server, it prints the reason and exits 1.
  - `pr-board` uses the GitHub repo of the current directory when you give no repo.
  - `swarm-reap --kill` only prints the PIDs. It stops them only with `--kill --yes`. `swarm-reap` runs only on Linux.
- **Lint.** `npm run lint:sh` (or `bun run lint:sh`) runs `shellcheck` on all shell scripts and `shfmt -d` on the `bin/` scripts. `.editorconfig` holds the `shfmt` settings.

## 0.1.1 - 2026-12-10

Security and robustness fixes from a public audit, and corrections to the documentation.

Installer:

- Writes are atomic and keep the file mode. If `opencode.json` is a symlink, the installer writes to the target.
- The installer does not trust the manifest. It uses only the entries that the installer can write.
- The installer writes the files first and `opencode.json` last. If a write fails, the installer restores all the files that this run wrote.
- The installer refuses a read-only `opencode.json`, unless you use `--force`.
- Uninstall keeps the keys and agents that you edited after the install. It also keeps all backups.
- The installer checks model refs against `opencode models`. It refuses unknown refs, unless you use `--force`. It always refuses placeholder refs (`provider-a`, `provider-b`).
- New flags: `--no-detect` (do not run `opencode models`) and `--no-default-agent` (do not change `default_agent`). `--force` now also applies to read-only files, refs that are not listed, and the final y/N question.
- A notice tells you that `main` becomes the default agent. It also tells you that `experimental.subagent_depth` becomes 2 for all projects. On a terminal, the installer shows the diff and then asks y/N.
- The final message tells how to restart OpenCode (`opencode service restart`).

Plugins:

- `model-allowlist` fails closed. A model that is not a string, a missing agent id, or a missing hook API does not let a call through. The plugin finds models only by own property.
- `subagent-cascade` keeps only the children whose `parentID` matches. It interrupts the orchestrator again only when a cancelled worker report woke it. A small race condition in the 2 s settle window is still open.
- `orchestrator-quiet` holds an orchestrator for a maximum of `quiet_max_wait_minutes` (default 30, set in `models.json`). It XML-escapes the ACTION text. It removes old entries from its delivered map when a session goes idle.

Live tests:

- The tests refuse a real config, unless `SD_ALLOW_REAL_CONFIG=1`. They use a different session title for each run. They keep the server password out of argv. They stop all processes in each process group at cleanup.

Documentation:

- All files now make the same test claim. We ran the packaged scripts again on OpenCode 2.4.5, and cases 1, 2, 6 and 7 pass. We checked the other 9 cases manually on an earlier setup, and we did not yet run them again. We removed the earlier "13/13" claim.
- Added a status line, a warning about cost and risk, the new flags, `quiet_max_wait_minutes`, and more known limits.
- Replaced the placeholder `--models` examples. Fixed the clone URL, the restart instruction, the credits and some source references.

## 0.1.0 - 2026-12-10

First version. Tested on OpenCode 2.4.5.

- `config/agents.json`: `main` (primary, default agent) and `orchestrator` (subagent, delegates only), `experimental.subagent_depth` 2.
- `config/models.example.json`: an allowlist of `provider/model` refs with the allowed efforts, and `require_model_for`.
- Plugin `model-allowlist`: rejects worker calls that use a model or effort that is not allowed.
- Plugin `orchestrator-quiet`: holds orchestrator progress while workers run. It sends each new ACTION to main one time. It finds duplicates in the transcript of main and through a deterministic synthetic id.
- Plugin `subagent-cascade`: a user interrupt stops all descendant sessions.
- `install.sh` with `--dry-run`, `--uninstall`, `--force`, `--config-dir`, `--models`, `--models-file`, `--main-model`, `--orchestrator-model`. It makes a backup of `opencode.json`, merges without data loss, and keeps a manifest in `<config dir>/swarm-delegation/`.
- `tests/unit` (bun) and `tests/installer/smoke.sh`.
- `tests/live`: 13 scripted live cases with a runner. We ran cases 1, 2 and 6 with the scripts on OpenCode 2.4.5, and they pass. We checked the other ten cases manually before. (Version 0.1.1 corrected the "all 13 passed" claim.)
