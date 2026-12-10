# opencode-swarm-delegation

A main, orchestrator and workers agent system for [OpenCode](https://opencode.ai). You talk to `main`. `main` hands every task to one `orchestrator`. The orchestrator splits the work across worker subagents. The noise stays in the middle.

Tested on OpenCode v2.4.5 (the V2 config format: top-level `agents`, `permissions` arrays). Inspired by Ryan Vogel's main/orchestrator video (no affiliation). Not affiliated with the OpenCode team either.

Visual one-pager: [docs/one-pager.html](docs/one-pager.html). Message flow: [docs/how-the-pieces-talk.md](docs/how-the-pieces-talk.md).

## Why

A normal agent session shows everything: every tool call, every worker status, every "still running". On a multi-step task that is a lot of text you did not need.

With this setup, `main` shows only:

1. one short acknowledgement ("On it.")
2. each ACTION, once, when only you can do something (a decision, a key, an approval)
3. the final result

Worker output, progress lines and retries stay between the orchestrator and its workers.

```mermaid
flowchart LR
    U["You"] -->|"ask"| M["main<br/>primary agent"]
    M -->|"task and full context"| O["orchestrator<br/>delegates only"]
    O -->|"task, model and effort"| G["general worker"]
    O -->|"task, model and effort"| E["explore worker"]
    G -->|"last reply text"| O
    E -->|"last reply text"| O
    O -->|"ACTION at once, then final report"| M
    M -->|"ack, ACTIONs, final result"| U
```

- **main**: primary agent and `default_agent`. Answers pure questions itself, sends everything else to an orchestrator.
- **orchestrator**: no edit or shell tools. One worker per unit of work, in parallel, then verifies results and reports once.
- **workers**: the built-in `general` and `explore` subagents. The orchestrator picks their model and effort from your allowlist. Workers cannot spawn further subagents.

## Requirements

- OpenCode v2.4.5. Other versions may work but are untested.
- `bash` and `python3` for `install.sh` (standard library only; no `jq`).
- `bun` to run the unit tests (`bun test`). Nothing to install: there are no dependencies.
- Access to the models you put in the allowlist.

## Install

```sh
git clone <this-repo-url> && cd opencode-swarm-delegation
./install.sh --dry-run     # prints the diff and the file plan, writes nothing
./install.sh               # asks which models to use
```

Restart OpenCode. `main` is now the default agent.

Non-interactive:

```sh
./install.sh \
  --models "provider-a/cheap#low,high=search and simple edits;provider-a/standard#low,medium,high=normal coding;provider-b/strong#medium,high=hard problems" \
  --main-model provider-a/standard#medium \
  --orchestrator-model provider-a/standard#medium
# or: --models-file my-models.json   (shape: config/models.example.json)
```

### Installer options

| Option | Effect |
|---|---|
| `--dry-run` | Print the diff and the file plan, write nothing |
| `--uninstall` | Remove what the manifest lists, and only if unchanged |
| `--force` | Replace an existing `main`/`orchestrator` agent, `default_agent`, `subagent_depth` or edited plugin (backups are kept) |
| `--config-dir DIR` | Config dir. Default: `$OPENCODE_CONFIG_DIR`, else `${XDG_CONFIG_HOME:-~/.config}/opencode` |
| `--models SPEC` | Worker models: `ref#efforts=when to use`, joined with `;`. List them cheapest first. `=...` is optional |
| `--models-file FILE` | A `models.json` (see `config/models.example.json`) |
| `--main-model REF[#EFFORT]` | Model for `main`. Default: your default model |
| `--orchestrator-model REF[#EFFORT]` | Model for the orchestrator. Default: your default model |

With no model flags and no existing `models.json`, the installer lists `opencode models` and asks.

### What the installer does (and only this)

| What | Where |
|---|---|
| Adds `default_agent`, `experimental.subagent_depth: 2`, `agents.main`, `agents.orchestrator` | `<config dir>/opencode.json` (timestamped backup first: `opencode.json.bak-swarm-delegation-*`) |
| Copies three plugins | `<config dir>/plugins/` |
| Writes the worker allowlist | `<config dir>/swarm-delegation/models.json` |
| Records what it added | `<config dir>/swarm-delegation/manifest.json` |

Safety:

- Existing keys are never replaced silently. If `default_agent`, `experimental.subagent_depth`, or an agent named `main`/`orchestrator` already exists and differs, the installer lists the conflicts and stops. `--force`, or a `y` at the prompt, replaces them; backups are kept.
- A diff of `opencode.json` is printed before anything is written. New keys are appended in place, so the rest of the file stays byte-identical.
- Re-running is a no-op when nothing changed. Re-running with a new model list updates only files and agents it installed.
- `opencode.jsonc`, or an `opencode.json` with comments, is refused, not rewritten. Merge `config/agents.json` by hand and fill its placeholders (see [Files](#files)).
- `--uninstall` removes only what the manifest lists, and only if unchanged. If `opencode.json` has not been edited since install, it is restored byte for byte from the first backup.
- The installer never reads secrets and never touches MCP config, providers or other plugins.

## Using it

```sh
opencode                                           # normal config dir: restart opencode
OPENCODE_CONFIG_DIR=/path/to/dir opencode          # a separate config dir
```

### OPENCODE_CONFIG_DIR (verified on v2.4.5)

`OPENCODE_CONFIG_DIR` replaces the global config dir (`packages/util/src/global.ts`: `config: process.env.OPENCODE_CONFIG_DIR ?? Path.config`). With it set, OpenCode reads that dir's `opencode.json` and `plugins/` and **not** `~/.config/opencode`. Project `.opencode/` dirs, `~/.claude` and `~/.agents` still apply.

The `opencode` CLI normally talks to a background service started with its own environment, so `OPENCODE_CONFIG_DIR` on a one-off command such as `opencode debug agents` can be ignored. Add `--standalone` to get a private server that honours it:

```sh
OPENCODE_CONFIG_DIR=/path/to/dir opencode debug agents --standalone
```

## Configuration

### The worker allowlist: `swarm-delegation/models.json`

```json
{
  "models": {
    "provider-a/small-model": { "efforts": ["low", "medium", "high"], "use": "search, reads, summaries" },
    "provider-a/big-model": { "efforts": ["medium", "high"], "use": "hard debugging, design" }
  },
  "require_model_for": ["orchestrator"]
}
```

- Keys are `provider/model` refs, as `opencode models` lists them.
- `efforts` are the variants a worker call may use (`provider/model#effort`). A model with no `efforts` takes none. Keys starting with `_` are ignored.
- `use` is a hint for the orchestrator's prompt.
- `require_model_for` lists agents that must set a model on every worker call, with an effort if the model lists any. Other agents may omit the model.
- `model-allowlist.ts` reads the file on every `subagent` call, so edits apply without a restart. If the file is missing, the call fails with an error that names the path.
- The orchestrator picks from a menu rendered into its prompt at install time (`{{MODEL_MENU}}`). After editing `models.json` by hand, re-run `./install.sh --models-file <file>` so the prompt matches.

Example for a Claude and DeepSeek setup (adjust the ids to your providers; `opencode models` shows them):

```json
{
  "models": {
    "provider-a/haiku": { "efforts": ["low", "medium", "high"], "use": "search, file reads, summaries, simple edits. Use #low." },
    "provider-b/deepseek-flash": { "efforts": ["low", "high", "max"], "use": "cheap alternative for the same jobs." },
    "provider-a/sonnet": { "efforts": ["low", "medium", "high"], "use": "normal coding and multi-step work. Use #medium." },
    "provider-a/opus": { "efforts": ["medium", "high"], "use": "hard debugging or design, or after a cheaper worker failed. Use #high." }
  },
  "require_model_for": ["orchestrator"]
}
```

### Default agent and depth

`config/agents.json` sets `default_agent` to `main` and `experimental.subagent_depth` to 2 (main, orchestrator, workers). To go back to a plain session, pick another agent in OpenCode, or run `./install.sh --uninstall`.

### System prompts

In OpenCode v2.4.5 an agent's `system` string *replaces* the built-in base prompt (`session/model-request.ts`: `agent.system ? agent.system : SessionSystemPrompt.make(...)`). No config field appends to it. So this repo does not ship OpenCode's base prompt. Each agent's `system` is a short original harness preamble (Markdown output, `<system-update>`, `<background-result>`, parallel tool calls) followed by the role text.

Trade-off: on non-Claude models, the model-specific base prompt and its tool guidance are not used for these two agents. With the `claude-agent` provider, the agent's `system` is passed as the role anyway.

### Files

| Path | Purpose |
|---|---|
| `config/agents.json` | Fragment merged into `opencode.json`. Placeholders: `{{MAIN_MODEL}}`, `{{ORCHESTRATOR_MODEL}}` (an empty value drops the `model` key so the agent uses your default), `{{MODEL_MENU}}` |
| `config/models.example.json` | Allowlist template |
| `plugins/model-allowlist.ts` | Rejects `subagent` calls with a model or effort outside the allowlist |
| `plugins/orchestrator-quiet.ts` | Holds orchestrator progress while workers run; sends each new `ACTION:` line to `main` once |
| `plugins/subagent-cascade.ts` | A user interrupt on the orchestrator also stops its workers |
| `install.sh`, `lib/install.py` | The installer |
| `tests/unit/` | `bun test` for the plugins |
| `tests/installer/smoke.sh` | Installer smoke test in a temp dir |
| `tests/live/` | Live suite: 13 end-to-end cases against a real OpenCode |

## How it works

Source references are to OpenCode v2.4.5 (`packages/...`) and may drift by a few lines.

- **Depth.** `core/src/session/subagent-depth.ts:14` sets the limit to `subagent_depth ?? 1`. With 2, workers cannot spawn further; the subagent tool is hidden from them.
- **Model per call.** `core/src/tool/plugin/subagent.ts` accepts a `model` input as `providerID/modelID#variant`. Precedence at `:142`: the call's override, else the target agent's model, else the parent's.
- **Permissions match agents, not models.** The last matching rule wins, on the agent id (`core/src/permission/policy.ts`). Permissions can say "orchestrator may start `general`" but not "only this model". A plugin has to check the model.
- **Allowlist hook.** Only `execute.before` can reject a tool call (`plugin/src/effect/tool.ts:57`). `model-allowlist` uses it on the subagent tool, and its error lists the allowed refs so the orchestrator can retry.
- **What goes up.** A child reports only its last text to its parent (`core/src/session/execution/subagent-report.ts`). That is why worker noise does not reach `main`.
- **Holding the orchestrator.** Every report wakes the parent. `core/src/session/runner/llm.ts:200` runs the `experimental.idle` hook just before a session goes idle. `orchestrator-quiet` waits there while workers run, so progress lines never wake `main`.
- **Interrupts.** A user interrupt only stops the session it names. `subagent-cascade` walks the descendants and stops them too. Interrupting an idle session is a no-op in core (`core/src/session/execution.ts:109-117`), so nothing fires for an idle `main`.

### The three plugins

| Plugin | Hook | Job |
|---|---|---|
| `model-allowlist.ts` | tool `execute.before` | Reject worker calls with a model or effort that is not allowed. |
| `orchestrator-quiet.ts` | session `experimental.idle` | Hold progress while workers run. Send each new ACTION to `main` once. |
| `subagent-cascade.ts` | event `session.execution.interrupted` | On a user interrupt, stop all descendants, recursively. |

ACTION dedupe survives a plugin reload and a restart. A plugin file edit reloads the module and loses its memory, so the source of truth is `main`'s own transcript, plus a deterministic synthetic message id (child session and a hash of the normalised line) that core admits only once.

## Known limits

- **Mostly prompt-driven.** `main`'s silence on progress, the one short ack, the choice of model and "ACTION first" are asked for in prompts, not enforced. They can drift. For example, a final report may restate what a sent ACTION needs.
- **Experimental flag.** `subagent_depth` is an experimental key and may change or be renamed.
- **Codemode `agent()` skips the allowlist.** Only the subagent tool is checked. This matters only if the codemode agents flag is on.
- **Automations deny subagents** (`core/src/automation.ts` provides an unattended `subagent` deny), so unattended automation runs cannot use this setup.
- **Interrupting an idle `main` does not reach the workers.** Interrupt the orchestrator, or stop `opencode run`.
- **Browser tools** come from an attached desktop app. Subagents get them only while it is attached. They are absent in headless `opencode run`.
- **Restart dedupe** is covered by unit tests. A plugin reload was also tested live. A full server restart was not.
- **Cascade re-interrupt window.** After the workers settle, `subagent-cascade` interrupts the orchestrator once more. A prompt sent within about 100 ms of an interrupt would be stopped too.
- **Prompt menu can go stale.** `models.json` edits take effect in the allowlist at once, but the menu in the orchestrator prompt only changes when you re-run the installer.
- **OpenCode internals may change.** The source references above are for v2.4.5.

## Tests

```sh
bun test tests/unit            # 27 tests: allowlist, ACTION dedupe, cascade
bash tests/installer/smoke.sh  # install, idempotence, conflicts, JSONC, uninstall
bunx shellcheck install.sh tests/installer/smoke.sh tests/live/*.sh
tests/live/run-all.sh          # 13 live cases, real LLM calls (see below)
```

The live suite is in [tests/live](tests/live/README.md): one script per case, with a shared helper library, a runner and a README with requirements and cost. It makes real LLM calls (about 1 to 4 minutes per case), so point it at a throwaway `OPENCODE_CONFIG_DIR`.

For v0.1.0, cases 1 (happy path), 2 (ACTION mid-run) and 6 (forbidden model) were run through these scripts on OpenCode 2.4.5 and pass. The other ten were checked by hand on 2.4.5 before the scripts existed and are now scripted, but not yet re-run through the scripts.

Hand-run results on OpenCode v2.4.5 against a real install: 13 of 13 passed. Six failed first and were fixed in the prompts and plugins.

| # | Case | Notes |
|---|---|---|
| 1 | Happy path, 3 units | Fixed: orchestrator shell denied, one worker per unit. Scripted run: pass |
| 2 | ACTION mid-run | Fixed: main relays actions without status. Scripted run: pass |
| 3 | Two ACTIONs | Fixed: send every new ACTION, not only the last turn's |
| 4 | Answer to ACTION | Same orchestrator session, work resumes |
| 5 | Worker failure | Clean report, no hang |
| 6 | Forbidden model | Blocked by the allowlist, reported once. Scripted run: pass |
| 7 | Trivial question | Answered directly, no tools |
| 8 | Related vs unrelated follow-up | Fixed: reuse via sessionID, new orchestrator for unrelated |
| 9 | Interrupt | Fixed: cascade plugin, workers stop within 0.2 s |
| 10 | Worker spawns a subagent | Denied cleanly by the depth limit |
| 11 | Long worker, 150 s | No progress leak, no timeout |
| 12 | Build agent spawns general | Still works |
| 13 | ACTION dedupe across reload | Fixed: dedupe against main's transcript and a synthetic id |

## Credits

- Inspired by Ryan Vogel's main/orchestrator video (no affiliation).
- Built on [OpenCode](https://opencode.ai).

## License

MIT. See [LICENSE](LICENSE).
