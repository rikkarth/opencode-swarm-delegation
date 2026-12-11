# Changelog

## Unreleased

Review fixes, round 4.

- Fix: the orchestrator no longer has the exception "unless it matters to a decision" in its final report. It states what it checked and the evidence. It never says who did which part. It writes "could not verify X" for a result that it could not verify. This now matches `main`.
- Fix: in 2 of 5 branch runs, a new need was written in prose ("I also need the Acme Weather API endpoint"). It was not a numbered action. Each new thing that the user must do now gets its own `ACTION:` line in the orchestrator, and its own numbered item in `main`. Neither adds a new need to an existing item or to a trailing sentence.
- Clarification: if one request went to more than one orchestrator, `main` relays an ACTION from any of them at once. Only completed results wait for all of them.
- Style: the new prompt sentences of `config/agents.json` are 25 words or less. The prompts and the docs write "open actions" in lowercase.
- Test: case 6 also checks that no orchestrator session ran on the forbidden model.
- Documentation: long sentences are split in `CHANGELOG.md` and `tests/live/README.md`. The case 6 row of `README.md` now says what the script checks. The allowlist blocks the call, and `main` says that the model is not allowed. The case 6 row of `tests/live/README.md` says that the text check is a loose pattern.

Review fixes, round 3.

- Fix (live tests): case 6 failed 40 to 60 percent of the runs, on the base and on this branch. It expected the rejection at the worker call of the orchestrator. Sometimes `main` puts the forbidden model on its own orchestrator call. The allowlist then rejects that call, and no orchestrator exists. `main` is correct in that case too, because it tells you that the model is not allowed. Case 6 now accepts either rejection. Both need a `[model-allowlist]` error in a tool part. Both need no worker on the forbidden model, no output file, and a text of `main` that names the model as not allowed. `sd_tool_errors` returns nothing for an empty session id, so a failed check shows a `FAIL` line and not an `ERROR` exit.
- Fix (live tests): the progress check allows "still waiting on you" and "still waiting for you". This is a valid final result and not progress, because it tells the user that the user must act. The check removes these phrases from every text after the first one before it looks for chatter. The first text still gets the full check. The check also no longer uses the sed `I` flag, which exists only in GNU sed. It lowercases the text with `tr` first, so that it works on macOS (BSD sed). The behaviour is the same.
- Documentation: case 14 is now a scripted case. `tests/live/14-quick-answer.sh` passed 3 of 3 and 2 of 2 runs in review. The 15 cases are 6 scripted (1, 2, 6, 7, 14, 15) and 9 manual. `README.md` and the one-pager say so. The one-pager shows case 14 as a green tile, and it no longer has the blue "verified live only" style.
- Documentation: the one-pager label "main sent one short ack" now says "acknowledgement". Before round 3, the changelog said that two labels keep "ack". In fact, only this one did. The note box has one more line to make room.
- Fix: in a test run of the repeat scenario, `main` still wrote the earlier action as a list item in its final result ("1. Provide ACME_WEATHER_KEY. This is still open from earlier."). The rule of `main` now says that this is also true in a final result. `main` continues the numbering, shows only the new item, and writes the earlier action as one plain sentence that has only its number.
- Fix: the orchestrator repeated an ACTION. In one run, its final report sent an ACTION again that it had sent during the run, with a new item in the same line. Then `main` listed the old action again. Now the final report of the orchestrator holds only ACTIONs that it has not sent before, and each new item has its own `ACTION:` line. It numbers its ACTIONs in the order that it sends them. It refers to an earlier one only by its number ("open action 1 still pending"). The rule of `main` is now explicit: an action that you already saw is never shown again as a new numbered item. `main` refers to it only by its number.
- The exception in the "speak as one assistant" rule of `main` is smaller. `main` now names who did the work only if you ask how it did the work. Before, it also named them "if it matters to a decision". That wording was too open. Failures stay covered by the rule "In every case, write 'I could not verify X', not 'the worker failed'".

Review fixes, round 2.

- `main` cannot edit files. The `edit` permission of `main` is denied. In OpenCode v2.4.5, this covers the edit, write and patch tools. `main` keeps its read tools for quick answers.
- A request to create or change a file, or to run a command that changes state, always goes to an orchestrator. This is true also if the rest of the request is a quick lookup. Before, `main` could count lines with its own shell and write the result to a file, and it started no orchestrator.
- `main` can still change a file through a shell command. Only the prompt stops this.
- "In every case, write 'I could not verify X', not 'the worker failed'" is now a separate rule. Before, it was part of the exception.
- The prompts have shorter sentences. This applies to the ACTION rule of the orchestrator and to the list of words that `main` never writes. One repeated sentence about naming a worker or an agent is removed.
- Fix (live tests): the progress check now also catches "still waiting" and "still working". The phrase "working on it" stays allowed only in the first text of a run that has a second text.
- Documentation: the long sentences in `README.md`, `CHANGELOG.md` and `tests/live/README.md` are split. The prose writes "acknowledgement" in full. (Round 3 corrects this: one label in the one-pager diagram still said "ack". There was room, so it now says "acknowledgement".)
- Documentation: the legend of the one-pager now explains green tiles. Tiles 3, 8, 9 and 13 (fixed, checked manually) have their own style. `tests/live/README.md` says that case 15 catches the old behaviour only some of the time.

Main speaks as one assistant.

- `main` writes every reply to you in the first person, as its own work ("I checked ...", "I found ...", "I ran ..."). Before, a reply could say "The subagent checked ...". Now `main` does not write "the subagent", "the worker", "the orchestrator", "I delegated" or a session ID. It keeps the facts and the evidence, and removes only who did the work. It names who did the work only if you ask how it did the work. In every case, it writes "I could not verify X", not "the worker failed". An acknowledgement never names a worker. The example "Thanks, passing that on." is now "Thanks, continuing."
- The orchestrator writes its final report so that `main` can pass it on as its own work. The report states what the orchestrator checked and the evidence. It does not say who did which part.
- The orchestrator writes each ACTION so that `main` can pass it on as its own words. It states what you must do and why, and it does not name a worker.
- `main` describes a tool error in its own words. It never quotes tool or plugin error text that names a subagent, an orchestrator, a session or a plugin.
- `main` never comments on harness input (for example a `<system-update>` block or a change to the tool catalog) in a reply to you.
- New live case 15 (`tests/live/15-one-voice.sh`): two files to summarise. Both outputs must exist. The text of `main` must not match `subagent|sub-agent|worker|orchestrator|delegat|ses_…|handed|background`. The case fails unless `main` writes exactly 2 texts (the acknowledgement and the final result) and starts exactly 1 orchestrator.
- Fix: one request goes to one orchestrator. In case 15, `main` sometimes started one orchestrator for each file. Each orchestrator reported when it finished, and `main` wrote a partial result ("I'm still waiting on ..."). `main` now sends one request to one orchestrator, also if the request has several independent units. The orchestrator divides the units between its workers. If `main` sends one request to more than one orchestrator, it writes nothing until all of them have completed. Then it writes one result.
- Fix (live tests): the progress check in `tests/live/lib.sh` matched "working on it". The prompt of `main` allows "Sure, working on it." as an acknowledgement, and case 2 failed on a correct acknowledgement. The check now allows this phrase only in the first text of a run that has a second text. Every later text, and a lone text, gets the full check. The first text still gets all the other patterns.
- Documentation: `README.md`, `docs/how-the-pieces-talk.md` and `docs/one-pager.html` state both rules (one assistant, one request to one orchestrator). `tests/live/README.md` states both in its entry for case 15. Round 3 changed case 6 (see below).
- Documentation: the test counts are now correct. `README.md` and `docs/one-pager.html` mark case 15 as fixed. Round 3 changed the counts again (see above).

Quick answers and exact scope.

- `main` answers a request itself only if all five conditions are true: the request is read-only, it needs a maximum of 3 tool calls from one source, it takes seconds, the output is small, and it needs no judgement. Before, `main` answered only pure questions that need no tool. `main` sends all other requests to the orchestrator. If `main` is in doubt, it sends the task. If `main` reaches 3 tool calls and is not done, it stops and sends the task with what it found. A direct answer is one message, with no acknowledgement.
- The orchestrator does exactly what the task asks. It gives each worker the same scope and tells it what NOT to collect. It writes optional extras as one offer at the end of the final report.
- New live case 14 (`tests/live/14-quick-answer.sh`): "List open PRs and their status" gets one message, a maximum of 3 tool calls, and no orchestrator. It needs `gh` with a login. We verified the behaviour live in a real config. The script passed in review runs (see round 3). Case 7 stays valid (a question that needs no tool).
- Documentation: `README.md`, `docs/how-the-pieces-talk.md`, `docs/one-pager.html` and `tests/live/README.md` state the new rule.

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
