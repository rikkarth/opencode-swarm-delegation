# How the pieces talk

This page tells who sends which message to whom, and where each plugin acts. The source references are to OpenCode v2.4.5. The project is tested on OpenCode v2.6.1 (newest checked: v2.6.3). See the README, section "Stability".

```mermaid
sequenceDiagram
    participant U as You
    participant M as main
    participant O as orchestrator
    participant W as workers
    U->>M: ask
    M->>O: task and full context
    M-->>U: short acknowledgement
    O->>W: one worker per unit, in parallel
    W-->>O: last reply text
    O-->>M: ACTION at once, if the user must act
    M-->>U: ACTION, shown once
    Note over O,W: orchestrator-quiet holds PROGRESS lines
    W-->>O: last worker done
    O-->>M: final report
    M-->>U: final result
    U->>M: answer to an ACTION
    M->>O: forward with the same sessionID
    O->>W: follow-up with the worker sessionID
```

With auto-answer in mode `auto`, a rule answers a routine ACTION, and `main` does not wait for you:

```mermaid
sequenceDiagram
    participant U as You
    participant M as main
    participant A as autoanswer plugin
    participant O as orchestrator
    O-->>M: report with an ACTION
    A-->>M: settings added to the report (request only)
    M->>A: AUTO-ANSWER rule id: answer
    A->>A: check mode, rule, answer, hard stop, compound, one answer per ACTION, rule limits, then log
    A->>O: the call goes through, same sessionID
    M-->>U: I answered ... for you: ... (rule id)
```

## Steps

1. **Acknowledgement.** `main` sends the task to the ONE orchestrator of the main session, also if the task has several independent units. The orchestrator divides the units between workers. `main` starts this orchestrator on the first dispatch and keeps its `sessionID`. It never starts a second one. Each task is a DIVISION: a logical group inside the orchestrator with a short name, its own goal and done-criteria, its own units and workers, and its own status. A worker belongs to exactly one division. If one request has unrelated tasks, `main` puts them into ONE brief and names each task as a division. Jobs, steps or items that you list together in one request are units of one task. Then `main` sends you one short line ("On it."). It sends the same kind of line after you answer an open action. It does not repeat the task, the plan or the models, and it does not name a worker.

   **Discuss first.** `main` is an opt-in swarm mode. By default it works like a normal build session: it asks questions, reads, runs read-only commands and makes small edits itself (one or two files, no plan needed). It may start `explore` workers for read-only findings, and it answers you itself from them. It starts an orchestrator only when the goal and done-criteria are clear, the approach is decided, the work has 2 or more independent units or runs long, and you approved the plan (or the request is complete enough that nothing is left to decide). A single-file fix or a quick lookup never goes through the swarm.

   **Brief and keywords.** When the plan is settled, `main` writes it as the brief (goal, decisions and why, units, done-criteria, repo and paths, constraints) and shows you a short summary before it sends. Write "discuss" to stop it from dispatching. Write "swarm this" to dispatch a settled request at once, with no summary.

   **Phases.** Investigate, decide and implement are separate briefs. If the approach depends on findings, `main` (or the orchestrator, one level down) sends only the investigate brief first, then decides, then sends the implement brief with the decisions stated as facts. A worker that hits a question stops and reports it as a finding. A choice that changes your goal, scope or cost, or that cannot be undone, is yours.
2. **Dispatch.** The orchestrator has no edit tools and no shell tools. It starts one worker for each unit of work, all in the same turn. Each worker gets a model and an effort from the allowlist. The orchestrator does exactly what the task asks. It tells each worker the scope of the task and what NOT to collect. It dispatches first: it does not read the inputs before it starts the workers. It does no unit itself. Its own tools are only for cheap checks after a worker reports: read, grep, glob and one read-only `execute` get call. It has no write tool and no shell tool, so it never writes a file or runs a command itself, also not through `execute`. It dispatches a `general` worker, also if the task has one unit. `explore` does read-only search only. `general` does everything else. The orchestrator writes optional extras as one offer at the end of the final report.
3. **ACTION early, and one time.** Sometimes only you can do a thing. Then the orchestrator writes `ACTION: ...` in its next reply, also while workers run. Each ACTION line starts exactly with `ACTION:`, with no number. The plugin does not match forms such as `ACTION 2:`. One ACTION is one line. `orchestrator-quiet` sends the ACTION to `main` immediately. `main` relays only the numbered ACTIONs. The plugin sends each ACTION one time. It finds duplicates in the transcript of `main` and through a deterministic synthetic message id. Thus, a plugin reload or a restart does not send the ACTION again. The orchestrator also never writes an earlier ACTION again, also not in the final report. The final report holds only new ACTIONs, each on its own `ACTION:` line. The orchestrator refers to an earlier ACTION only by its subject ("the ACME key is still needed"), not by a number. An ACTION never lists the orchestrator's own next steps: it does the mechanical follow-up steps (for example a rebase or a re-run of tests) through its workers, and it reports the result, not the to-do.

   **Relay by `main`.** `main` never shows an ACTION that you already saw as a new numbered item. It refers to it only by its number. Each new action gets its own `ACTION:` line and its own numbered item. `main` numbers the actions for you itself, in one sequence. Nobody adds a new action to an existing item or to a trailing sentence. The orchestrator writes each ACTION as `ACTION: division <name>: ...`, so `main` knows which task it belongs to. `main` still relays an ACTION from any division at once. It does not say "division" to you: with more than one open task, it names the task by its short name.
4. **Held progress.** Usually, each worker report wakes the orchestrator. Also, an orchestrator that goes idle wakes `main` with a progress line. To prevent this, `orchestrator-quiet` waits in the idle hook until a worker stops. The maximum wait is `quiet_max_wait_minutes` (default 45). At the timeout, the plugin logs a warning and the orchestrator goes idle. Thus, the orchestrator continues its work in the same run, and progress does not wake `main`. If a progress line arrives, `main` replies with no text.

   **When `main` writes text.** `main` writes text only for these items:
   - a final result
   - a new ACTION
   - a direct question from you
   - an acknowledgement (after it sends a task, or after you answer an open action)
   - an error or a refusal that stops the work. With several open divisions, `main` reports an error of one of them in the final result.
   - the last running work, if it ended with no text response. "Last" means that no other work is listed as still running. `main` reports what it knows (for example "I could not verify the result").

   For all other wakeups, `main` replies with no text.
5. **Final report.** When all workers are done, the orchestrator checks their claims with cheap reads. Then it sends one short report. `main` makes a brief summary from it: what was done, where, and if it is committed or pushed. `main` writes it as its own work, in the first person ("I checked ..."). It does not name the orchestrator, a worker or a session ID. The orchestrator writes the report so that `main` can do this: it states what it checked and the evidence, and not who did which part. `main` names who did the work only if you ask how it did the work. It never writes a session ID, also then. If a step failed, `main` says what failed (for example "missing.txt does not exist"). If it could not check a result, it writes "I could not verify X". It never says who failed, unless you ask how it did the work.

   **More than one division.** Only completed results wait. The orchestrator sends ONE final report per cycle, when all open divisions are done, grouped by division. `main` writes no result before that report. Then it writes ONE result for all divisions, in its own words. An ACTION from any division is still relayed at once (step 3). A new division after a final report starts a new cycle, with its own final report.

   **Progress by division.** While work runs, the orchestrator writes `PROGRESS: division <name>: ...`. These lines stay quiet like all progress lines: they do not wake `main`.

   **What the plugin fixes mean here.** `swarm-watchdog` gives each stall warning an id that is unique for the life of a session. The orchestrator lives as long as the main session, so it still gets its later warnings. The cap of 6 warnings starts again when a `PROGRESS:` or `ACTION:` line arrives. `autoanswer` answers only when exactly one ACTION of the orchestrator is open. With two open ACTIONs (from two divisions), or a stale one, it refuses, and `main` shows the ACTIONs to you. In dry-run, it logs no ACTION for a line while more than one ACTION is open. The hard-stop list does not change.
6. **Auto-answer.** This step is optional. The file `swarm-delegation/autoanswer.json` sets the mode (`off`, `dry-run` or `auto`) and the rules that you wrote. A missing file means `off`. In each request of `main`, the `autoanswer` plugin adds the mode and the active rules to each report that has an `ACTION:` line. This text is not in the transcript. The model of `main` decides if a rule matches the ACTION. It never answers an ACTION that is about a hard-stop item (production or deploys, deleting or overwriting data, merges or pushes to main, spending money, sending email or messages, credentials, keys or secrets, permission grants, anything irreversible, anything about a person outside the team, infrastructure changes). The plugin also checks the ten items in code, with English and Portuguese patterns.
   - In `dry-run`, `main` relays the ACTION as usual and adds one line: `I would answer: <answer> (rule <id>)`. It sends nothing. The plugin reads that line and writes a log record with `"sent": false`, but only if a report with an `ACTION:` line comes before it and the rule is active.
   - In `auto`, `main` calls the subagent tool with the sessionID of the orchestrator. The prompt is `AUTO-ANSWER rule <id>: <answer>`. The plugin checks the call before it runs, and refuses it if a check fails. If the call goes through, the plugin writes a log record with `"sent": true`. `main` then writes one line: `I answered <subject> for you: <answer> (rule <id>)`. The orchestrator uses the answer as an answer from you.
   - The log is `swarm-delegation/autoanswer.log.jsonl`. It contains no session ID.
7. **Follow-ups.** `main` keeps the `sessionID` of the orchestrator. It sends every dispatch, follow-up and ACTION answer to the same session. The orchestrator does the same with the `sessionID` of each worker. A follow-up goes into the division of its task. An unrelated request goes to the same orchestrator, as a new division. `main` starts a new orchestrator only if the old session does not exist or cannot continue. Then it tells the new orchestrator the open divisions and uses it from then on.
8. **Interrupt.** In core, when you stop the orchestrator, only that session stops. `subagent-cascade` listens for `session.execution.interrupted` with the reason `user`. Then it does these steps:
   1. It stops each descendant (only the children whose `parentID` matches).
   2. It waits a maximum of 2 s for their cancelled reports.
   3. It interrupts the orchestrator one more time, but only if one of those reports woke the orchestrator and no user message came after it.

   A prompt that you send in that 2 s window can also stop. An interrupt of an idle `main` sends no event (`packages/core/src/session/execution.ts:112-118`). Thus, it cannot cascade.

## The hook of each plugin

| Plugin | Hook | When it fires | Effect |
|---|---|---|---|
| `autoanswer` | session `context`, tool `execute.before`, event `session.text.ended` | Before each request of `main`; before each subagent call of `main`; after each text of `main` | Adds the auto-answer settings to each ACTION report in the request. Refuses an `AUTO-ANSWER` call that fails a check (hard stop, compound ACTION, more than one open ACTION, rule limits), and logs each call. Logs an `I would answer` line that follows an ACTION report and names an active rule. Ignores rules that match a hard-stop item. |
| `model-allowlist` | tool `execute.before` | Before each subagent tool call | Throws an error if the model or effort is not allowed, or if a required model is missing. Fails closed: a model that is not a string, a missing agent id, or a host without the hook API does not let a call through. The error lists the allowed refs. |
| `orchestrator-quiet` | session `experimental.idle` | When an orchestrator session is about to go idle | Waits while its workers run. Sends new ACTION lines to `main` as a synthetic message, with the text XML-escaped. |
| `subagent-cascade` | event `session.execution.interrupted` | When a user interrupt stops a session | Interrupts all descendants, recursively. |
| `swarm-watchdog` | event stream and a timer | Every `tick_s` seconds (default 60) | Writes a board of the running sessions. A subagent can show no sign of progress for `stall_min` minutes (default 30). Then it sends one `WATCHDOG:` message to the root session and one to the parent. It never stops a session. |

## Watchdog messages

A `WATCHDOG:` message is a synthetic message, like a held ACTION. It names a subagent that runs for a long time with no `PROGRESS:` line, no `ACTION:` line and no result.

The text after `WATCHDOG:` gives the agent name of the stuck session. One stuck session has one handler.

- A worker is stuck: only its orchestrator acts. It asks a worker to run `swarm-status`. If the worker is stuck, a worker runs `swarm-abort`, and the orchestrator dispatches the unit again. `main` also gets the message, because it is the root session. `main` does nothing and writes nothing.
- An orchestrator is stuck: only `main` acts. `main` gets the message as the parent and as the root session. It runs `swarm-status` itself and writes no text. Only if it stops the stuck orchestrator does it tell you, in one line ("I stopped a stuck step and restarted it.").

`swarm-status` and `swarm-abort` are optional commands in `bin/`. `install.sh` copies them to `~/.local/bin`. Without them, the prompts skip these checks.

Both commands stay inside the session tree of the caller. `swarm-status` shows only the main session of the caller with its orchestrator and workers. `swarm-abort` refuses a session outside that tree. The prompts also say: never use `--all`, and never mention, act on or wait for a session outside the tree. A person at a plain terminal (no `$OPENCODE_SESSION_ID`) has no scope. `swarm-status --all` shows a person every session, also outside the tree.

## What goes up

A child sends only its last reply text to its parent (`packages/core/src/session/execution/subagent-report.ts:66,72`). Tool calls, logs and earlier turns do not go up. This is the base of the quiet middle level. The prompts control what the orchestrator writes as its last text. The plugins prevent the orchestrator from writing that text too early.
