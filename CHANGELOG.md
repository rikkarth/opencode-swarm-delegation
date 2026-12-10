# Changelog

## 0.1.0 - 2026-12-10

First version. Tested on OpenCode 2.4.5.

- `config/agents.json`: `main` (primary, default agent) and `orchestrator` (subagent, delegates only), `experimental.subagent_depth` 2.
- `config/models.example.json`: allowlist of `provider/model` refs with allowed efforts, plus `require_model_for`.
- Plugin `model-allowlist`: rejects worker calls with a model or effort that is not allowed.
- Plugin `orchestrator-quiet`: holds orchestrator progress while workers run, sends each new ACTION to main once, deduped against main's transcript and a deterministic synthetic id.
- Plugin `subagent-cascade`: a user interrupt stops all descendant sessions.
- `install.sh` with `--dry-run`, `--uninstall`, `--force`, `--config-dir`, `--models`, `--models-file`, `--main-model`, `--orchestrator-model`. Backs up `opencode.json`, merges non-destructively, keeps a manifest in `<config dir>/swarm-delegation/`.
- `tests/unit` (bun) and `tests/installer/smoke.sh`.
- `tests/live`: 13 scripted live cases with a runner. Cases 1, 2 and 6 were run through the scripts on OpenCode 2.4.5 and pass; all 13 passed in earlier manual runs.
