# opencode-swarm-delegation

Status: v0.1.x, experimental. Relies on `experimental.subagent_depth` and on prompts the model may not always follow (see [Known limits](#known-limits)).

A main, orchestrator and workers agent system for [OpenCode](https://opencode.ai). You talk to `main`. `main` hands every task to one `orchestrator`. The orchestrator splits the work across worker subagents. The noise stays in the middle.

Tested on OpenCode v2.4.5 (the V2 config format: top-level `agents`, `permissions` arrays). Not affiliated with the OpenCode team.

## Cost and risk

Every task runs at least three agents (main, orchestrator, and one worker per unit of work) and can start many workers in parallel, so expect several times the token use of a normal session. `main` and the orchestrator use your default model unless you set `--main-model` / `--orchestrator-model`. The live tests make real LLM calls, with `--auto` (see [Tests](#tests)).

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
git clone https://github.com/rikkarth/opencode-swarm-delegation && cd opencode-swarm-delegation
./install.sh --dry-run     # prints the diff and the file plan, writes nothing
./install.sh               # asks which models to use
```

Then run `opencode service restart` (or restart the OpenCode app) and start a new session. `main` is now the default agent. (`opencode service --help` lists `start`, `restart`, `status` and `stop` for the background server.)

Non-interactive. Replace the refs with your own, from `opencode models`:

```sh
./install.sh \
  --models "<ref-1>#low,high=search and simple edits;<ref-2>#low,medium,high=normal coding;<ref-3>#medium,high=hard problems" \
  --main-model <ref-2>#medium \
  --orchestrator-model <ref-2>#medium
# or: --models-file my-models.json   (shape: config/models.example.json)
```

Each `<ref-n>` is a `provider/model` ref exactly as `opencode models` prints it. The `provider-a` and `provider-b` names in `config/models.example.json` are placeholders, not real providers: the installer refuses them.

### Installer options

| Option | Effect |
|---|---|
| `--dry-run` | Print the diff and the file plan, write nothing |
| `--uninstall` | Remove what the manifest lists, and only if unchanged |
| `--force` | Replace an existing `main`/`orchestrator` agent, `default_agent`, `subagent_depth` or edited plugin (backups are kept). Also: write a read-only `opencode.json` (on install and on `--uninstall`), accept model refs that `opencode models` does not list, and skip the final y/N question |
| `--no-default-agent` | Do not set `default_agent`. `main` stays something you pick. `experimental.subagent_depth` is still set to 2 |
| `--no-detect` | Never run `opencode models` (it loads plugins and may use the network). Model refs are then not checked and there is no list to pick from |
| `--config-dir DIR` | Config dir. Default: `$OPENCODE_CONFIG_DIR`, else `${XDG_CONFIG_HOME:-~/.config}/opencode` |
| `--models SPEC` | Worker models: `ref#efforts=when to use`, joined with `;`. List them cheapest first. `=...` is optional |
| `--models-file FILE` | A `models.json` (see `config/models.example.json`) |
| `--main-model REF[#EFFORT]` | Model for `main`. Default: your default model |
| `--orchestrator-model REF[#EFFORT]` | Model for the orchestrator. Default: your default model |

With no model flags and no existing `models.json`, the installer lists `opencode models` and asks.

Model refs you pass (`--models`, `--models-file`, `--main-model`, `--orchestrator-model`) are checked against the output of `opencode models`. An unknown ref is refused unless you pass `--force` (or `--no-detect`, which skips the check). Placeholder refs (`provider-a/...`, `provider-b/...`) are always refused. If `opencode models` gives no list, the installer says so and does not check.

### What the installer does (and only this)

| What | Where |
|---|---|
| Adds `default_agent`, `experimental.subagent_depth: 2`, `agents.main`, `agents.orchestrator` | `<config dir>/opencode.json` (timestamped backup first: `opencode.json.bak-swarm-delegation-*`) |
| Copies three plugins | `<config dir>/plugins/` |
| Writes the worker allowlist | `<config dir>/swarm-delegation/models.json` |
| Records what it added | `<config dir>/swarm-delegation/manifest.json` |

Safety:

- Existing keys are never replaced silently. If `default_agent`, `experimental.subagent_depth`, or an agent named `main`/`orchestrator` already exists and differs, the installer lists the conflicts and stops. `--force`, or a `y` at the prompt, replaces them; backups are kept.
- Before it writes, the installer prints a notice: `main` becomes your default agent (unless `--no-default-agent`) and `experimental.subagent_depth` is set to 2 for every project. On a terminal it then asks `y/N` after the diff. Without a terminal (a script or a pipe) it proceeds; `--force` also skips the question.
- A diff of `opencode.json` is printed before anything is written. New keys are appended in place: existing lines are kept, and only a trailing comma may be added before the new keys. A re-install that changes values already in the file re-writes `opencode.json` as JSON with the same indent.
- Writes are atomic and keep the file mode. A symlinked `opencode.json` is written through, and the link stays a link. The manifest is treated as untrusted: only entries this installer could have written are used.
- Files are written first and `opencode.json` last. If a write fails part way, everything that run wrote is restored.
- A read-only `opencode.json` is refused unless you pass `--force`.
- Re-running is a no-op when nothing changed. Re-running with a new model list updates only files and agents it installed.
- `opencode.jsonc`, or an `opencode.json` with comments, is refused, not rewritten. Merge `config/agents.json` by hand and fill its placeholders (see [Files](#files)).
- `--uninstall` removes only what the manifest lists, and only if unchanged. Keys or agents you edited after install are left in place and reported. If `opencode.json` has not been edited since the first install, it is restored byte for byte from the first backup. Uninstall leaves all backups (`*.bak-swarm-delegation-*`) in place.
- The installer never reads secrets and never touches MCP config, providers or other plugins.

## Using it

```sh
opencode service restart                           # normal config dir: restart the background service, then start a new session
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
    "<provider>/<small-model>": { "efforts": ["low", "medium", "high"], "use": "search, reads, summaries" },
    "<provider>/<big-model>": { "efforts": ["medium", "high"], "use": "hard debugging, design" }
  },
  "require_model_for": ["orchestrator"],
  "quiet_max_wait_minutes": 30
}
```

The `<provider>/<model>` refs here are placeholders. Use refs from `opencode models`.

- Keys are `provider/model` refs, as `opencode models` lists them.
- `efforts` are the variants a worker call may use (`provider/model#effort`). A model with no `efforts` takes none. Keys starting with `_` are ignored.
- `use` is a hint for the orchestrator's prompt.
- `require_model_for` lists agents that must set a model on every worker call, with an effort if the model lists any. Other agents may omit the model.
- `quiet_max_wait_minutes` is optional, a positive number, default 30. It caps how long `orchestrator-quiet` holds an orchestrator for its workers. On timeout the orchestrator goes idle, a warning is logged, and the normal report reaches `main`. Raise it for workers that run longer than 30 minutes.
- `model-allowlist.ts` reads the file on every `subagent` call, so edits apply without a restart. If the file is missing, the call fails with an error that names the path.
- The allowlist fails closed: a `model` that is not a string is rejected, a call with a missing agent id is treated as restricted, and a host without the `tool.hook` API makes setup throw. None of these lets a call through.
- The orchestrator picks from a menu rendered into its prompt at install time (`{{MODEL_MENU}}`). After editing `models.json` by hand, re-run `./install.sh --models-file <file>` so the prompt matches.

### Default agent and depth

`config/agents.json` sets `default_agent` to `main` and `experimental.subagent_depth` to 2 (main, orchestrator, workers). Both are global: they apply to every project, and the installer says so before it writes. Use `--no-default-agent` to keep your current default agent (depth is still set to 2). To go back to a plain session, pick another agent in OpenCode, or run `./install.sh --uninstall`.

### System prompts

In OpenCode v2.4.5 an agent's `system` string *replaces* the built-in base prompt (`packages/core/src/session/model-request.ts:119-120`: `agent.system ? agent.system : SessionSystemPrompt.make(...)`). No config field appends to it. So this repo does not ship OpenCode's base prompt. Each agent's `system` is a short original harness preamble (Markdown output, `<system-update>`, `<background-result>`, parallel tool calls) followed by the role text.

Trade-off: on non-Claude models, the model-specific base prompt and its tool guidance are not used for these two agents.

### Files

| Path | Purpose |
|---|---|
| `config/agents.json` | Fragment merged into `opencode.json`. Placeholders: `{{MAIN_MODEL}}`, `{{ORCHESTRATOR_MODEL}}` (an empty value drops the `model` key so the agent uses your default), `{{MODEL_MENU}}` |
| `config/models.example.json` | Allowlist template (the `provider-a`/`provider-b` refs are placeholders) |
| `plugins/model-allowlist.ts` | Rejects `subagent` calls with a model or effort outside the allowlist |
| `plugins/orchestrator-quiet.ts` | Holds orchestrator progress while workers run; sends each new `ACTION:` line to `main` once |
| `plugins/subagent-cascade.ts` | A user interrupt on the orchestrator also stops its workers |
| `install.sh`, `lib/install.py` | The installer |
| `tests/unit/` | `bun test` for the plugins |
| `tests/installer/smoke.sh`, `hardening.sh` | Installer tests in a temp dir: the happy path, then the audit hardening cases |
| `tests/live/` | Live suite: 13 end-to-end cases against a real OpenCode (see [Tests](#tests)) |

## How it works

Source references are to OpenCode v2.4.5 (`packages/...`) and may drift by a few lines.

- **Depth.** `core/src/session/subagent-depth.ts:14` sets the limit to `subagent_depth ?? 1`. With 2, workers cannot spawn further; the subagent tool is hidden from them.
- **Model per call.** `core/src/tool/plugin/subagent.ts` accepts a `model` input as `providerID/modelID#variant`. Precedence at `:142`: the call's override, else the target agent's model, else the parent's.
- **Permissions match agents, not models.** The last matching rule wins, on the agent id (`core/src/permission/policy.ts:93-101`, `matchLast`). Permissions can say "orchestrator may start `general`" but not "only this model". A plugin has to check the model.
- **Allowlist hook.** Only `execute.before` can reject a tool call (`plugin/src/effect/tool.ts:57`). `model-allowlist` uses it on the subagent tool, and its error lists the allowed refs so the orchestrator can retry.
- **What goes up.** A child reports only its last text to its parent (`core/src/session/execution/subagent-report.ts`). That is why worker noise does not reach `main`.
- **Holding the orchestrator.** Every report wakes the parent. `core/src/session/runner/llm.ts:200` runs the `experimental.idle` hook just before a session goes idle. `orchestrator-quiet` waits there while workers run, so progress lines never wake `main`.
- **Interrupts.** A user interrupt only stops the session it names. `subagent-cascade` walks the descendants and stops them too. Interrupting an idle session is a no-op in core (`core/src/session/execution.ts:112-118`), so nothing fires for an idle `main`.

### The three plugins

| Plugin | Hook | Job |
|---|---|---|
| `model-allowlist.ts` | tool `execute.before` | Reject worker calls with a model or effort that is not allowed. |
| `orchestrator-quiet.ts` | session `experimental.idle` | Hold progress while workers run. Send each new ACTION to `main` once. |
| `subagent-cascade.ts` | event `session.execution.interrupted` | On a user interrupt, stop all descendants, recursively. |

`orchestrator-quiet` holds an orchestrator for at most `quiet_max_wait_minutes` (default 30, set in `models.json`). On timeout it logs a warning and lets the session go idle. ACTION text is XML-escaped (`&`, `<`, `>`) inside the message sent to `main`.

`subagent-cascade` keeps only children whose `parentID` matches the session it is walking. After it interrupts the descendants it waits up to 2 s for their cancelled reports to settle, then interrupts the orchestrator again only if a cancelled report from one of those workers woke it and no user message came after. A prompt sent inside that 2 s window, before the reports land, is indistinguishable from that wake and is stopped too (the plugin API has no "is this session busy" call).

ACTION dedupe survives a plugin reload and a restart. A plugin file edit reloads the module and loses its memory, so the source of truth is `main`'s own transcript, plus a deterministic synthetic message id (child session and a hash of the normalised line) that core admits only once.

## Known limits

- **Mostly prompt-driven.** `main`'s silence on progress, the one short ack, the choice of model and "ACTION first" are asked for in prompts, not enforced. They can drift. For example, a final report may restate what a sent ACTION needs.
- **Experimental flag.** `subagent_depth` is an experimental key and may change or be renamed.
- **Codemode `agent()` and `llm()` skip the allowlist.** Only the subagent tool is checked. This matters only if the codemode agents flag is on. A permission rule cannot restrict them without denying `execute` entirely, and the orchestrator relies on `execute` for its read-backs.
- **Why a worker cannot spawn.** Two things stop it: the built-in agents' own permissions, and the depth limit.
- **Automations deny subagents** (`core/src/automation.ts` provides an unattended `subagent` deny), so unattended automation runs cannot use this setup.
- **Interrupting an idle `main` does not reach the workers.** Interrupt the orchestrator, or stop `opencode run`.
- **Browser tools** come from an attached desktop app. Subagents get them only while it is attached. They are absent in headless `opencode run`.
- **Restart dedupe** is covered by unit tests. A plugin reload was also tested live. A full server restart was not.
- **Cascade re-interrupt window.** After the workers settle, `subagent-cascade` interrupts the orchestrator once more, only if a cancelled worker report woke it. A prompt sent within the 2 s settle window, before those reports land, can still be stopped too. That race is not closed.
- **Re-install re-formats.** A re-install that changes values already in `opencode.json` re-formats the file (same indent). A first install on a file without conflicts only appends keys.
- **Uninstall leaves the backups.** `*.bak-swarm-delegation-*` files stay next to `opencode.json`; delete them yourself.
- **The one-pager is a downloadable HTML file.** GitHub shows its source, not the page: download `docs/one-pager.html` and open it in a browser.
- **Prompt menu can go stale.** `models.json` edits take effect in the allowlist at once, but the menu in the orchestrator prompt only changes when you re-run the installer.
- **OpenCode internals may change.** The source references above are for v2.4.5.

## Tests

```sh
bun test tests/unit            # unit tests: allowlist, ACTION dedupe, cascade
bash tests/installer/smoke.sh  # install, idempotence, conflicts, JSONC, uninstall
bash tests/installer/hardening.sh  # installer audit cases: symlinks, rollback, manifest, flags
bunx shellcheck install.sh tests/installer/*.sh tests/live/*.sh
tests/live/run-all.sh          # 13 live cases, real LLM calls (see below)
```

The live suite is in [tests/live](tests/live/README.md): one script per case, with a shared helper library, a runner and a README with requirements and cost. It makes real LLM calls with `--auto` (about 1 to 4 minutes per case), so point it at a throwaway `OPENCODE_CONFIG_DIR`. The scripts refuse your real config unless you set `SD_ALLOW_REAL_CONFIG=1`.

Re-run through the packaged scripts on OpenCode 2.4.5: cases 1, 2, 6 and 7 pass (7 is the trivial-question smoke check). The other 9 were checked by hand on an earlier development setup and have not yet been re-run through the scripts.

The table lists the 13 cases. Where a case failed during development, the note says what was fixed. "Scripted run: pass" marks the four cases re-run through the packaged scripts.

| # | Case | Notes |
|---|---|---|
| 1 | Happy path, 3 units | Fixed: orchestrator shell denied, one worker per unit. Scripted run: pass |
| 2 | ACTION mid-run | Fixed: main relays actions without status. Scripted run: pass |
| 3 | Two ACTIONs | Fixed: send every new ACTION, not only the last turn's |
| 4 | Answer to ACTION | Same orchestrator session, work resumes |
| 5 | Worker failure | Clean report, no hang |
| 6 | Forbidden model | Blocked by the allowlist, reported once. Scripted run: pass |
| 7 | Trivial question | Answered directly, no tools. Scripted run: pass |
| 8 | Related vs unrelated follow-up | Fixed: reuse via sessionID, new orchestrator for unrelated |
| 9 | Interrupt | Fixed: cascade plugin, workers stop within 0.2 s |
| 10 | Worker spawns a subagent | Denied cleanly by the depth limit |
| 11 | Long worker, 150 s | No progress leak, no timeout |
| 12 | Build agent spawns general | Still works |
| 13 | ACTION dedupe across reload | Fixed: dedupe against main's transcript and a synthetic id |

## Credits

- Inspired by a main/orchestrator setup Ryan Vogel showed in a video. This is an independent project, not made or endorsed by him or by the OpenCode team.
- Built on [OpenCode](https://opencode.ai).

## License

MIT. See [LICENSE](LICENSE).
