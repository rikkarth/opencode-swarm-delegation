# How the pieces talk

Who says what to whom, and which plugin acts where. Source references are OpenCode v2.4.5.

```mermaid
sequenceDiagram
    participant U as You
    participant M as main
    participant O as orchestrator
    participant W as workers
    U->>M: ask
    M->>O: task and full context
    M-->>U: short ack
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

## Steps

1. **Ack.** `main` sends the task to the orchestrator and tells you one short line ("On it."). It does not restate the task, plan or models.
2. **Dispatch.** The orchestrator has no edit or shell tools. It starts one worker per unit of work, all in the same turn, each with a model and an effort from the allowlist.
3. **ACTION early, and once.** If only you can do something, the orchestrator writes `ACTION: ...` in its very next reply, even while workers run. `orchestrator-quiet` sends it to `main` at once. `main` relays only the numbered ACTIONs. Each ACTION is sent once, deduped against `main`'s transcript and a deterministic synthetic message id, so a plugin reload or a restart does not repeat it.
4. **Held progress.** Normally every worker report wakes the orchestrator, and an orchestrator that goes idle wakes `main` with a progress line. `orchestrator-quiet` waits in the idle hook until a worker settles (at most `quiet_max_wait_minutes`, default 30; on timeout it logs a warning and the orchestrator goes idle), so the orchestrator keeps working in the same run and `main` is not woken by progress. If a progress line still arrives, `main` replies with nothing.
5. **Final.** When all workers are done, the orchestrator checks their claims with cheap reads, then sends one concise report. `main` turns it into a brief summary: what was done, where, committed or pushed.
6. **Follow-ups.** `main` keeps the orchestrator's `sessionID` and sends related follow-ups and ACTION answers to the same session. The orchestrator does the same with each worker's `sessionID`. An unrelated task starts a new orchestrator.
7. **Interrupt.** Stopping the orchestrator only stops that session in core. `subagent-cascade` listens for `session.execution.interrupted` with reason `user`, stops every descendant (only children whose `parentID` matches), waits up to 2 s for their cancelled reports to settle, then interrupts the orchestrator once more, but only if one of those reports woke it and no user message came after. A prompt sent inside that 2 s window can still be stopped too. Interrupting an idle `main` emits no event (`packages/core/src/session/execution.ts:112-118`), so it cannot cascade.

## What each plugin hooks

| Plugin | Hook | When it fires | Effect |
|---|---|---|---|
| `model-allowlist` | tool `execute.before` | Before any subagent tool call | Throws if the model or effort is not allowed, or a required model is missing. Fails closed: a non-string model, a missing agent id or a host without the hook API never lets a call through. The error lists the allowed refs. |
| `orchestrator-quiet` | session `experimental.idle` | When an orchestrator session is about to go idle | Waits while its workers run. Sends new ACTION lines to `main` as a synthetic message, with the text XML-escaped. |
| `subagent-cascade` | event `session.execution.interrupted` | When a user interrupt stops a session | Interrupts all descendants, recursively. |

## What goes up

A child reports only its last reply text to its parent (`packages/core/src/session/execution/subagent-report.ts:66,72`). Tool calls, logs and earlier turns never travel up. That is the base of the quiet middle: the prompts decide what the orchestrator writes as its last text, and the plugins keep it from writing it too early.
