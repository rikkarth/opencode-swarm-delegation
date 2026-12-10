# opencode-orchestrator-tree

An OpenCode agent system in three layers, plus the plugins that keep it quiet and safe.

```
user ─ main ─ orchestrator ─ workers (general / explore)
```

- **main** is the session you talk to. It hands every real task to one orchestrator and only shows final results and open actions.
- **orchestrator** splits the task, dispatches one worker per unit in parallel, verifies the results and reports once.
- **workers** are normal OpenCode subagents. The orchestrator picks their model and effort from your allowlist.

Tested with OpenCode v2.4.5 (the V2 config format: top-level `agents`, `permissions` arrays).

## Install

```sh
git clone <this repo> && cd opencode-orchestrator-tree
./install.sh --dry-run            # shows the diff, writes nothing
./install.sh                      # asks which models to use
```

Non-interactive:

```sh
./install.sh \
  --models "provider-a/cheap#low,high=search and simple edits;provider-a/standard#low,medium,high=normal coding;provider-b/strong#medium,high=hard problems" \
  --main-model provider-a/standard#medium \
  --orchestrator-model provider-a/standard#medium
# or: --models-file my-models.json   (shape: config/models.example.json)
```

`--models` is `ref#efforts=when to use`, joined with `;`. List models cheapest first. `--main-model` and `--orchestrator-model` are optional; without them the agents use your default model.

Options: `--dry-run`, `--uninstall`, `--force`, `--config-dir DIR`. The config dir is `--config-dir`, else `$OPENCODE_CONFIG_DIR`, else `${XDG_CONFIG_HOME:-~/.config}/opencode`.

What the installer does (and only this):

| What | Where |
|---|---|
| Adds `default_agent`, `experimental.subagent_depth: 2`, `agents.main`, `agents.orchestrator` | `<config dir>/opencode.json` (timestamped backup first) |
| Copies three plugins | `<config dir>/plugins/` |
| Writes the worker allowlist | `<config dir>/orchestrator-tree/models.json` |
| Records what it added | `<config dir>/orchestrator-tree/manifest.json` |

Safety:

- Existing keys are never replaced. If `default_agent`, `experimental.subagent_depth`, or an agent named `main`/`orchestrator` already exists and differs, the installer lists the conflicts and stops. `--force` (or a `y` at the prompt) replaces them; backups are kept.
- A diff of `opencode.json` is printed before anything is written. New keys are appended in place, so the rest of the file stays byte-identical.
- Re-running is a no-op when nothing changed. Re-running with a new model list updates only files it installed.
- `opencode.jsonc` or a `opencode.json` with comments is refused, not rewritten. Merge `config/agents.json` by hand, then fill the placeholders (below).
- `--uninstall` removes only what the manifest lists, and only if unchanged. If `opencode.json` has not been edited since install it is restored byte for byte from the first backup.
- The installer never reads secrets and never touches MCP config, providers or other plugins.

## Using it

```sh
opencode                                              # normal config dir: restart opencode
OPENCODE_CONFIG_DIR=/path/to/dir opencode             # a separate config dir
```

`default_agent` is `main`, so a new session starts in the tree.

### OPENCODE_CONFIG_DIR (verified on v2.4.5)

`OPENCODE_CONFIG_DIR` replaces the global config dir (`util/global.ts`: `config: process.env.OPENCODE_CONFIG_DIR ?? Path.config`). With it set, OpenCode reads that dir's `opencode.json` and `plugins/` and **not** `~/.config/opencode`. Project `.opencode/` dirs and `~/.claude`, `~/.agents` still apply.

The `opencode` CLI normally talks to a background service that was started with its own environment, so `OPENCODE_CONFIG_DIR` on a one-off command such as `opencode debug agents` may be ignored. Add `--standalone` to get a private server that honours it:

```sh
OPENCODE_CONFIG_DIR=/path/to/dir opencode debug agents --standalone
```

## The worker allowlist: `orchestrator-tree/models.json`

```json
{
  "models": {
    "provider/model": { "efforts": ["low", "high"], "use": "when the orchestrator should pick it" }
  },
  "require_model_for": ["orchestrator"]
}
```

- `model-allowlist.ts` reads this file on every `subagent` call, so edits apply without a restart. If the file is missing the call fails with an error that names the path.
- Agents in `require_model_for` must pass `model` as `provider/model#effort` on every worker call. If the model lists efforts, the effort is required. Other agents may omit the model.
- A model with no `efforts` takes no effort. Keys starting with `_` are ignored.
- The orchestrator's prompt shows the same list, rendered at install time from `{{MODEL_MENU}}`. After editing `models.json` by hand, update the menu in `opencode.json` too, or re-run `./install.sh --models-file <file>`.

### Example: a Claude + DeepSeek setup (docs only, adjust to your providers)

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

Run `opencode models` to see the exact provider and model ids on your install.

## Files

| Path | Purpose |
|---|---|
| `config/agents.json` | Fragment merged into `opencode.json`. Placeholders: `{{MAIN_MODEL}}`, `{{ORCHESTRATOR_MODEL}}` (an empty value drops the `model` key, so the agent uses your default), `{{MODEL_MENU}}` |
| `config/models.example.json` | Allowlist template |
| `plugins/model-allowlist.ts` | Rejects `subagent` calls with a model or effort outside the allowlist |
| `plugins/orchestrator-quiet.ts` | Keeps the orchestrator from waking main with progress text while workers run; sends each new `ACTION:` line to main once, even across plugin reloads |
| `plugins/subagent-cascade.ts` | A user interrupt on the orchestrator also stops its workers |
| `install.sh`, `lib/install.py` | The installer |
| `tests/unit/` | `bun test` for the plugins |
| `tests/installer/smoke.sh` | Installer smoke test in a temp dir |

## Design notes

- **System prompts.** In OpenCode V2 an agent's `system` string *replaces* the built-in base prompt (`session/model-request.ts`: `agent.system ? agent.system : SessionSystemPrompt.make(...)`). There is no config field that appends to it; `instructions` exists only on built-in agents set in code. So this repo does not ship OpenCode's own base prompt. Each agent's `system` is a short original harness preamble (Markdown output, `<system-update>`, `<background-result>`, parallel tool calls) followed by the role text. Trade-offs: on non-Claude models the model-specific base prompt and its tool guidance are not used for these two agents; with the `claude-agent` provider the agent's `system` is passed as the role anyway.
- **Why plugins.** Permissions match the agent id, not the model, and an interrupt only stops one session; the three plugins close those gaps. Source references are in each file's header.
- **Limits.** Interrupting an idle root session cannot cascade. `orchestrator-quiet` keeps its fast-path memory in the process, but falls back to main's transcript after a restart.

## Tests

```sh
bun test tests/unit
bash tests/installer/smoke.sh
shellcheck install.sh
```

## License

MIT.
