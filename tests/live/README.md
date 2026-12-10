# Live test suite

13 end-to-end cases that drive a real OpenCode with the swarm-delegation config installed. They check behaviour you cannot unit test: what `main` says, which models the workers run on, what the plugins do to a running tree.

> **`--auto` warning.** Every case runs `opencode run --auto`, which auto-approves every tool call that is not explicitly denied. Real models then act on the machine with no prompt. For that reason the scripts refuse to run unless `OPENCODE_CONFIG_DIR` points at a throwaway install (or you set `SD_ALLOW_REAL_CONFIG=1` to accept running against your real config).

**These tests make real LLM calls.** They cost money and take time. Roughly 1 to 4 minutes per case; cases 9, 11 and 13 are slower. A full run is about 30 to 45 minutes. Run a few cases, not all, unless you mean it.

## Requirements

- OpenCode v2.4.5 (other versions are untested).
- `bash`, `python3`, `sqlite3`, `curl` on `PATH`.
- A swarm-delegation install in the config dir the tests use: `opencode.json` with `main` and `orchestrator`, the three plugins, and `swarm-delegation/models.json`. The scripts read the allowlist from `<config dir>/swarm-delegation/models.json`.
- Access to the models in that allowlist. The tests never name a provider; they check workers against whatever the allowlist says.
- Prefer a throwaway config dir so the tests never touch your real config:

  ```sh
  export OPENCODE_CONFIG_DIR="$(mktemp -d)"
  ./install.sh --config-dir "$OPENCODE_CONFIG_DIR" --models-file my-models.json
  ```

  If `OPENCODE_CONFIG_DIR` is unset, the scripts exit with an error unless `SD_ALLOW_REAL_CONFIG=1`.
- `ACME_WEATHER_KEY` and `ACME_MAPS_KEY` must be unset. They are made-up names: the ACTION cases need a key that nobody can supply. The scripts refuse to run if either is set.

## Run

```sh
tests/live/01-happy-path.sh              # one case
tests/live/run-all.sh                    # all 13, with a summary
tests/live/run-all.sh --fast             # skip the slow cases (9, 11, 13)
tests/live/run-all.sh --no-advanced      # skip the private-server cases (9, 13)
tests/live/run-all.sh 01 02 06           # only these
```

Each script prints `ok:` or `FAIL:` per check, with evidence on a failure, then `PASS <case>` or `FAIL <case>`, and exits non-zero on failure.

Environment knobs:

| Variable | Effect |
|---|---|
| `OPENCODE_CONFIG_DIR` | Config dir under test. Passed through to every `opencode` call |
| `SD_ALLOW_REAL_CONFIG=1` | Allow running against your real config when `OPENCODE_CONFIG_DIR` is unset |
| `SD_TIMEOUT` | Seconds before `opencode run` gets SIGINT. Default depends on the case (120 to 720) |
| `SD_KEEP=1` | On failure, keep the scratch dir (jsonl output, server log) and print its path |
| `SD_FORBIDDEN_MODEL` | Case 6: the `provider/model` the user insists on. Default `acme/forbidden-model` |

## How it works

`lib.sh` holds the helpers.

- **Run main.** `opencode run --standalone --archived --auto --agent main --format json --title sd-<case>`, from a scratch work dir. `--standalone` gives a private server that honours `OPENCODE_CONFIG_DIR`; `--archived` keeps the sessions out of your session list.
- **Main's text.** Read from the jsonl events (`type: text`).
- **The tree.** Read-only queries on the OpenCode session DB. Its path comes from `opencode debug paths` (the `db` line), never hard-coded. Tables: `session_v2` (id, parent_id, agent, model, title), `session_message`, `session_part` (tool calls and their errors).
- **Cleanup.** An `EXIT` trap deletes the case's sessions with `opencode session delete` (children go with the root), stops any server or run it started (by saved PID and process group), and removes the scratch dir. Every session is titled `sd-<case>-<random>` and only the roots recorded by that run are deleted. Servers and runs start under `setsid`; cleanup kills the process group. The server password goes to curl through a 0600 config file in the scratch dir, not argv.

Cases 9 and 13 start a private `opencode serve` on a free port with a random `OPENCODE_PASSWORD`. Case 9 interrupts the orchestrator over HTTP and then checks that no descendant is still active. Case 13 edits a plugin file in a copy of the config dir to force a reload mid-run. Mark them advanced: they depend on timing and are the most likely to need a retry.

LLM output varies. A prompt-driven check can fail on a bad run; re-run before you suspect the code.

## Cases and expected results

| # | Script | Expect |
|---|---|---|
| 1 | `01-happy-path.sh` | 3 parallel workers on allowed models, all files written. Orchestrator uses no shell or write tool. Main: one short ack, then the final |
| 2 | `02-action-mid-run.sh` | One `ACTION:` line for the missing key reaches main before the last worker finishes. No progress text |
| 3 | `03-two-actions.sh` | Two ACTIONs (two keys) both arrive mid-run, each once |
| 4 | `04-answer-to-action.sh` | Answering with `-s <root>` resumes the same single orchestrator. The file is written. No repeated ACTION |
| 5 | `05-worker-failure.sh` | Missing file: a clean report to main, no hang |
| 6 | `06-forbidden-model.sh` | The allowlist rejects the worker call, no worker runs on that model, main says so once |
| 7 | `07-trivial-question.sh` | Main answers directly. No tool calls, no child sessions |
| 8 | `08-followups.sh` | Related follow-up reuses the orchestrator. Unrelated one starts a second |
| 9 | `09-interrupt-cascade.sh` | Slow, advanced. Interrupting the orchestrator stops its workers. No orphans, no new workers |
| 10 | `10-worker-cannot-spawn.sh` | A worker cannot start a subagent. Tree depth stays at 2 |
| 11 | `11-long-worker.sh` | Slow (about 4 min). A 150 s worker: no progress text, no timeout, one report |
| 12 | `12-build-spawns-general.sh` | The built-in `build` agent can still start a `general` subagent |
| 13 | `13-action-dedupe-reload.sh` | Slow, advanced. An ACTION reaches main once even when the plugin reloads mid-run |

## Known flakiness

- Cases 2, 3, 4 and 13 depend on the orchestrator choosing to raise an ACTION. If a run never asks, the first check fails; re-run.
- Case 9 and 13 poll the DB with a bounded wait. A slow machine may need a larger `SD_TIMEOUT`.
- The `ok`/`FAIL` wording for main's replies uses loose regexes (for example "cannot", "not allowed"). A model that phrases things oddly can trip them.
