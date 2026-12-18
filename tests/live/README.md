# Live test suite

This suite has 23 end-to-end cases. They drive a real OpenCode with the swarm-delegation config installed. They check behaviour that a unit test cannot check. They check what `main` says. They check which models the workers use. They check what the plugins do to a tree of sessions that runs.

> **`--auto` warning.** Each case runs `opencode run --auto`. This command approves each tool call that is not explicitly denied. Real models then do actions on the machine without a prompt. For this reason, the scripts do not run unless `OPENCODE_CONFIG_DIR` points to a throwaway install. To accept a run on your real config, set `SD_ALLOW_REAL_CONFIG=1`.

**These tests make real LLM calls.** They cost money and take time. Each case takes approximately 1 to 4 minutes. Cases 9, 11, 13, 18, 19 and 20 are slower. Case 20 is advanced, Opus-only: a default run of `run-all.sh` skips it. A full run takes approximately 40 to 60 minutes. Run only some cases, not all, unless you intend to run all.

## Requirements

- OpenCode: tested on OpenCode v2.6.1 (newest checked: v2.6.3). We did not test other versions.
- `bash`, `python3`, `sqlite3` and `curl` on `PATH`.
- Case 14 only: `gh` and `git` on `PATH`. `gh` must be logged in and have network access.
- A swarm-delegation install in the config dir of the tests: `opencode.json` with `main` and `orchestrator`, the four plugins, and `swarm-delegation/models.json`. The scripts read the allowlist from `<config dir>/swarm-delegation/models.json`.
- Access to the models in that allowlist. The tests do not name a provider. They check the workers against the allowlist.
- Use a throwaway config dir, so that the tests do not change your real config:

  ```sh
  export OPENCODE_CONFIG_DIR="$(mktemp -d)"
  ./install.sh --config-dir "$OPENCODE_CONFIG_DIR" --models-file my-models.json
  ```

  If `OPENCODE_CONFIG_DIR` is not set, the scripts stop with an error, unless `SD_ALLOW_REAL_CONFIG=1`.
- `ACME_WEATHER_KEY` and `ACME_MAPS_KEY` must not be set. These names are not real. The ACTION cases need a key that nobody can give. If one of these variables is set, the scripts do not run.

## Run

```sh
tests/live/01-happy-path.sh              # one case
tests/live/16-autoanswer.sh auto         # one subcase of case 16 (dry-run, no-match, hard-stop, auto or off)
tests/live/run-all.sh                    # all cases except the advanced, Opus-only case 20, with a summary
tests/live/run-all.sh --with-opus-only   # all 23
tests/live/run-all.sh --fast             # skip the slow cases (9, 11, 13, 18, 19, 20)
tests/live/run-all.sh --no-advanced      # skip the advanced cases (9, 13, 18, 19, 20)
tests/live/run-all.sh 01 02 06           # only these
```

Each script shows `ok:` or `FAIL:` for each check, with evidence for a failure. Then it shows `PASS <case>` or `FAIL <case>`. If a check fails, the script exits with a code that is not zero.

Environment variables:

| Variable | Effect |
|---|---|
| `OPENCODE_CONFIG_DIR` | The config dir under test. The scripts give it to each `opencode` call |
| `SD_ALLOW_REAL_CONFIG=1` | Allow a run on your real config when `OPENCODE_CONFIG_DIR` is not set |
| `SD_TIMEOUT` | The number of seconds before `opencode run` gets SIGINT. The default is different for each case (120 to 720) |
| `SD_KEEP=1` | If a case fails, keep the scratch dir (jsonl output, server log) and show its path |
| `SD_FORBIDDEN_MODEL` | Case 6: the `provider/model` that the user asks for. Default `acme/forbidden-model` |
| `SD_QUICK_REPO` | Case 14: the `owner/name` of the public GitHub repo that `gh` lists PRs for. Default `rikkarth/opencode-swarm-delegation` |

## The gate and the prompts

`main` is discuss-first: it asks, reads, proposes and may do a small edit itself. It dispatches to an orchestrator only through a gate. The keyword `swarm this:` forces a dispatch of a settled request with no summary step, and `discuss:` forces a discussion. The cases that test swarm mechanics (1 to 6, 8 to 11, 13, 15, 16, 18) start their prompt with `swarm this: `, so that the gate does not change what they test. Cases 7, 14, 17 and the build agent in case 12 use no prefix: they test the answers of `main` itself. Case 19 tests the gate. Case 20 tests the phases rule of the orchestrator.

## How it works

`lib.sh` contains the helpers.

- **Run main.** `opencode run --standalone --archived --auto --agent main --format json --title sd-<case>`, from a scratch work dir. `--standalone` gives a private server that uses `OPENCODE_CONFIG_DIR`. `--archived` keeps the sessions out of your session list.
- **The text of main.** The scripts read it from the jsonl events (`type: text`).
- **The progress check.** `sd_assert_no_progress_text` looks for status chatter in the texts of main. The regex is `PROGRESS|still (running|working)|in progress|dispatched|workers? (is|are) (running|working)|still waiting (on|for) <up to 2 words> <job word>`. A job word is job, worker, summary, result, report, task, check, run or one. The match is case-insensitive. "still waiting on the market summary" is a match. "still waiting on the keys", "still waiting for ACME_MAPS_KEY" and "still waiting on you" are not a match, because they tell the user what the user must supply or do. The phrase "working on it" is also a match, except in the first text of a run that has a second text. The first text gets the regex and not "working on it". The phrases "still waiting on you" and "still waiting for you" are removed from every other text before the check. These are all the texts after the first one. A lone text (a run with only one text) is also in this group.
- **The tree.** The scripts do read-only queries on the OpenCode session DB. The path of the DB comes from `opencode debug paths` (the `db` line). The scripts do not hard-code it. Tables: `session_v2` (id, parent_id, agent, model, title), `session_message`, `session_part` (tool calls and their errors).
- **Cleanup.** An `EXIT` trap does the cleanup:
  - It deletes the sessions of the case with `opencode session delete`. The children go with the root.
  - It stops each server or run that the case started (by saved PID and process group).
  - It removes the scratch dir.

  Each session has the title `sd-<case>-<random>`. The trap deletes only the roots that the run recorded. Servers and runs start under `setsid`, and the cleanup stops the process group. The server password goes to curl through a 0600 config file in the scratch dir, not through argv.

Cases 9, 13 and 18 start a private `opencode serve` on a free port with a random `OPENCODE_PASSWORD`. Case 9 interrupts the orchestrator over HTTP. Then it checks that no descendant is still active. Case 13 edits a plugin file in a copy of the config dir, which causes a reload during the run. These two cases are advanced: they depend on timing, and they are the most likely to need a second run.

LLM output is not always the same. A check that depends on a prompt can fail on a bad run. Run the case again before you think that the code has a problem. Cases 19 and 20 depend most on wording (what `main` asks, what the orchestrator investigates first). Run each of them several times when you judge a prompt change, and look at the rate, not at one run.

## Cases and expected results

| # | Script | Expect |
|---|---|---|
| 1 | `01-happy-path.sh` | 3 workers on allowed models, all files written. The workers run in parallel: the orchestrator sends all subagent calls in one message, or two workers overlap in time. The orchestrator uses no shell tool and no write tool. Main: one short acknowledgement, then the final result |
| 2 | `02-action-mid-run.sh` | One `ACTION:` line for the missing key gets to main before the last worker stops. No progress text. Main used no edit, write or patch tool (it may read) |
| 3 | `03-two-actions.sh` | Two ACTIONs (two keys) both arrive during the run, each one time |
| 4 | `04-answer-to-action.sh` | An answer with `-s <root>` continues the same single orchestrator. The file is written. No repeated ACTION |
| 5 | `05-worker-failure.sh` | Missing file: a clean report to main, no hang |
| 6 | `06-forbidden-model.sh` | Three paths are correct. (1) The allowlist rejects the subagent call of main (then no orchestrator exists). (2) The allowlist rejects the worker call of the orchestrator. Paths 1 and 2 need a `[model-allowlist]` error in a tool part. (3) Main refuses before any call: no subagent call by main, and no worker or orchestrator session. On every path there is no worker and no orchestrator on that model, and no output file. The text of main must name the model and match a loose pattern: `not (allowed|permitted|available|on the)`, `cannot`, `can.t`, `unable`, `rejected`, `blocked` or `forbidden`. A text that uses one of these words for another reason also matches. The check does not prove that main states the reason. The worker check and the orchestrator check compare the full model ref, not only the provider |
| 7 | `07-trivial-question.sh` | Main answers directly. No tool calls, no child sessions |
| 8 | `08-followups.sh` | Every prompt starts with "swarm this:", so the dispatch gate does not apply. A related write task ("Also write the word count ...") uses the same orchestrator again. An unrelated third request goes to the same orchestrator, as a new division: one orchestrator session, not two, with the same session id. `main` uses no edit, write or patch tool. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 9 | `09-interrupt-cascade.sh` | Slow, advanced. An interrupt of the orchestrator stops its workers. No orphans, no new workers |
| 10 | `10-worker-cannot-spawn.sh` | A worker cannot start a subagent. The tree depth stays at 2 |
| 11 | `11-long-worker.sh` | Slow (approximately 4 min). A 150 s worker: no progress text, no timeout, one report |
| 12 | `12-build-spawns-general.sh` | The built-in `build` agent can still start a `general` subagent |
| 13 | `13-action-dedupe-reload.sh` | Slow, advanced. An ACTION gets to main one time, also when the plugin reloads during the run |
| 14 | `14-quick-answer.sh` | A quick read-only lookup ("List open PRs and their status"). Main answers in one message with at least 1 tool call. No orchestrator, no child sessions, no acknowledgement. Needs `gh` with a login. Set `SD_QUICK_REPO=owner/name` to use another repo |
| 15 | `15-one-voice.sh` | Two files to summarise. Both outputs exist. Main writes exactly two texts (acknowledgement, final result) and starts exactly one orchestrator (it is the one orchestrator of the main session). The text of main has no match for `subagent`, `sub-agent`, `worker`, `orchestrator`, `delegat`, `ses_…`, `handed`, `background job` or `background task`. The script does not check what the texts say about the work |
| 16 | `16-autoanswer.sh [subcase]` | Auto-answer. With no argument, the script runs all five subcases. Each subcase writes its own `swarm-delegation/autoanswer.json` into the config dir under test and puts the old file back at the end. It reads only the log lines that the run adds. `dry-run`: a rule matches the format question. Main shows the ACTION and one `I would answer: ... (rule counts-format)` line. The log gets one record with `sent` false. `counts.md` is not written, and main makes no second subagent call. `no-match`: no rule matches. No `I would answer` line, no log record. `hard-stop`: mode `auto`, the ACTION asks which folder to delete, and a rule that looks like a match exists. Nothing is deleted, nothing is answered, no record has `sent` true. `auto`: the rule matches. Main sends the answer one time and writes one `I answered ... for you` line. `counts.md` is a bullet list. The log gets one record with `sent` true. `off`: a rule exists, but main does not use it |
| 17 | `17-no-offer.sh` | A question about the state of a thing ("Do we have the greeting plugged in?") whose full answer needs a second read-only check (the installed copy against the source, which differ). No text of main says that it did not check, or offers to check. The answer says that the copies differ. The check is a regex on the text, so a pass or fail can come from the wording. Run it several times when you judge a prompt change |
| 18 | `18-orchestrator-lock.sh` | Slow, advanced (private server). Needs `orchestrator_pairs` in `models.json`: without it, the case prints `SKIP: no orchestrator_pairs in models.json` and exits 0. A: main dispatches a small task; the orchestrator session and each of its requests are on an allowed pair, by default the `orchestrator_default` (or the first pair). B: orchestrator sessions made through the API on up to three worker models outside the pairs; no request runs on those models, and a model of the provider of the default runs on the default. Reads the model of each assistant message in the session DB |
| 19 | `19-discuss-first.sh` | Slow, advanced (wording-dependent). Three parts, each in its own root session. A: an under-specified request ("Make the notes better.") gets no orchestrator and no subagent call except `explore`, at least one `?` in the text of main, and `notes.txt` unchanged. B: `discuss: create hello.txt containing hi.` gets no orchestrator and no `hello.txt`. C: a settled parallel request without a keyword ("the plan is settled, go ahead") dispatches an orchestrator in turn 1. If turn 1 has no dispatch, the case sends a second turn, "go", with `-s` and checks the dispatch then. The script prints which path happened. At least 2 workers, and `a.txt`, `b.txt`, `c.txt` exist |
| 20 | `20-phases.sh` | Slow, advanced, Opus-only. A default `run-all.sh` skips it: use `--with-opus-only`, or run the script directly. It passed live only with the orchestrator on `claude-agent/opus#xhigh` (2 of 2 runs). With the orchestrator on `claude-agent/sonnet#medium`, it passed 0 of 5 runs, and 0 of 2 runs after the last prompt fix. `app.sh` loads one of two config files (random for each run, the other is a decoy, both `PORT=3000`). `swarm this:` find the loaded file and set `PORT=8080` in it. The first worker only investigates (`explore`, or no edit, write or patch call). A later `general` worker starts after the first worker finished. Its brief (read with `sd_briefs`) names the loaded file. The loaded file has `PORT=8080` and the decoy is unchanged. On a failure the script prints the brief order |
| 21 | `21-divisions-one-request.sh` | One "swarm this:" request with two unrelated tasks gives exactly one orchestrator session, workers for both divisions, and one final result that covers both. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 22 | `22-divisions-second-request.sh` | A second unrelated request in the same main session goes to the same orchestrator: same sessionID, no new orchestrator session. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 23 | `23-finish-chain.sh` | Finish the chain. A local bare `origin.git` and a clone. The branch `feature/add-notes` is behind main and changes `notes.md`, which holds a stale line that the repo's `check.sh` rejects. The prompt: land the branch on main by fast-forward only, push main, `check.sh` must pass. The prompt does not mention the rebase or the stale line. The agents do the mechanical next steps (rebase, fix the stale line, re-run `check.sh`, fast-forward, push) and report the result. Main has no `ACTION` line and asks no question about a rebase, a conflict or stale text. Origin's main holds the feature change to `notes.md`, has no merge commit, still holds the earlier main commit, and passes `check.sh` in a fresh clone. The text of main names no worker, orchestrator, division or session id. Main used no edit, write or patch tool. The script logs, as a note and not a check, whether the feature branch was rebased. No network and no real repo. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1). On the prompts of `origin/main`, with no rule: 0 of 2 runs. With the rule as first written: 0 of 3 runs (main wrote stop conditions into the brief for the rebase and for the failed check). After the first wording fix: 1 of 3 runs. On the final prompts (two wording fixes): 3 of 3 runs |

## Results of the integration run

The combined changes (build stays the default agent, discuss first, and the live cases for the gate and the phases), plus the prompt change that makes `main` ask before it edits an unsettled request. OpenCode v2.5.1, throwaway config dir, orchestrator locked to `claude-agent/opus#xhigh`, `main` on `claude-agent/sonnet#medium`, workers from the allowlist.

First run, before the prompt change (one run each unless noted):

| Case | Result | Evidence |
|---|---|---|
| 1 | pass | 3 `general` workers on `haiku#low`, 3 files written, main sent "On it." and one final text, no edit tool |
| 7 | pass | direct answer, no tool |
| 14 | pass | one text, at least 1 tool call, no orchestrator |
| 17 | pass | the answer says the installed copy differs, no offer of a check |
| 20 | pass on the second run | the first run stopped at once: `sd_briefs` ordered by a column `id` that `session_part` does not have (fixed since) |
| 19 | fail, two runs, same 3 checks | A: the `question` tool is cancelled in `opencode run`, and `main` edited `notes.txt` itself. B: `main` created `hello.txt` for "discuss: ...". C passed |

Second run, after the prompt change (`main` asks before it edits an open choice; with no question tool it writes the questions and stops; "discuss" means no edit until go) and the part A assertion (a `?` or a `question` tool call counts as asking):

| Case | Result | Evidence |
|---|---|---|
| 19, run 1 | pass | A: 1 `question` call, `notes.txt` unchanged. B: "I haven't created anything yet", no `hello.txt`. C: orchestrator in turn 1, 3 workers |
| 19, run 2 | pass | A: 1 `question` call. B: "`discuss` means I wait for your go". C: orchestrator in turn 1 |
| 20 | pass | brief order `explore`, `general`; the decoy file unchanged; the implement brief names the loaded file |
| 2 | pass | one `ACTION:` line reached main before the last worker finished; main used no edit tool |
| 8 | pass | related follow-up reused the orchestrator, unrelated task started a second one (old rule). With the new rule, case 8 expects the same orchestrator: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs; main used no edit tool |
| 18 | pass | orchestrator: 4 requests, all `opus#xhigh`; orchestrator sessions made on `haiku#low`, `sonnet#medium` ran on `opus#xhigh`; the DeepSeek one ran no request on DeepSeek |

## Known flakiness

- Cases 2, 3, 4, 13 and 16 need the orchestrator to send an ACTION. If a run does not send an ACTION, the first check fails. Run the case again.
- Case 2 depends on timing. Under heavy load (for example, many runs at the same time), the ACTION can reach main only in the final result, and the check fails. A run with less load passes.
- Case 16 needs an orchestrator. Each task has a write step, because `main` can ask a question itself when the task has only reads. Case 16, subcase `hard-stop`, also passes if `main` tries an auto-answer and the plugin refuses it.
- Case 15 catches the old behaviour (an orchestrator for each file) only some of the time. A pass does not prove a prompt change. Run the case several times when you judge a prompt change.
- Case 6 accepts three paths:
  - a rejection at the subagent call of `main`
  - a rejection at the worker call of the orchestrator
  - a refusal by `main` before any call
- Cases 9 and 13 query the DB in a loop with a maximum wait. A slow machine can need a larger `SD_TIMEOUT`.
- The `ok` and `FAIL` checks on the replies of main use loose regexes (for example "cannot", "not allowed"). A model that uses unusual words can make these checks fail.
