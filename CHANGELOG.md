# Changelog

## 0.1.1 - 2026-12-10

Security and robustness fixes from a public audit, plus documentation corrections.

Installer:

- Writes are atomic and keep the file mode. A symlinked `opencode.json` is written through.
- The manifest is treated as untrusted: only entries the installer could have written are used.
- Files are written first and `opencode.json` last; a failure part way rolls back everything that run wrote.
- A read-only `opencode.json` is refused unless `--force`.
- Uninstall keeps keys and agents you edited after install, and keeps all backups.
- Model refs are checked against `opencode models`. Unknown refs are refused unless `--force`. Placeholder refs (`provider-a`, `provider-b`) are always refused.
- New flags: `--no-detect` (never run `opencode models`), `--no-default-agent` (leave `default_agent` alone). `--force` now also covers read-only files, unlisted refs and the final y/N question.
- A notice says that `main` becomes the default agent and `experimental.subagent_depth` is set to 2 for every project. On a terminal the installer asks y/N after the diff.
- The final message says how to restart OpenCode (`opencode service restart`).

Plugins:

- `model-allowlist` fails closed: a non-string model, a missing agent id or a missing hook API never lets a call through. Models are looked up by own property only.
- `subagent-cascade` keeps only children whose `parentID` matches, and re-interrupts the orchestrator only when a cancelled worker report woke it. A residual race inside the 2 s settle window remains.
- `orchestrator-quiet` caps its hold at `quiet_max_wait_minutes` (default 30, set in `models.json`), XML-escapes ACTION text, and prunes its delivered map when a session goes idle.

Live tests:

- Refuse a real config unless `SD_ALLOW_REAL_CONFIG=1`, use per-run session titles, keep the server password out of argv, and clean up whole process groups.

Documentation:

- One test claim everywhere: re-run through the packaged scripts on OpenCode 2.4.5, cases 1, 2, 6 and 7 pass; the other 9 were checked by hand on an earlier setup and have not yet been re-run. The earlier "13/13" claim is removed.
- Added a status line, a cost and risk warning, the new flags, `quiet_max_wait_minutes`, and more known limits.
- Replaced placeholder `--models` examples, fixed the clone URL, the restart instruction, the credits and several source citations.

## 0.1.0 - 2026-12-10

First version. Tested on OpenCode 2.4.5.

- `config/agents.json`: `main` (primary, default agent) and `orchestrator` (subagent, delegates only), `experimental.subagent_depth` 2.
- `config/models.example.json`: allowlist of `provider/model` refs with allowed efforts, plus `require_model_for`.
- Plugin `model-allowlist`: rejects worker calls with a model or effort that is not allowed.
- Plugin `orchestrator-quiet`: holds orchestrator progress while workers run, sends each new ACTION to main once, deduped against main's transcript and a deterministic synthetic id.
- Plugin `subagent-cascade`: a user interrupt stops all descendant sessions.
- `install.sh` with `--dry-run`, `--uninstall`, `--force`, `--config-dir`, `--models`, `--models-file`, `--main-model`, `--orchestrator-model`. Backs up `opencode.json`, merges non-destructively, keeps a manifest in `<config dir>/swarm-delegation/`.
- `tests/unit` (bun) and `tests/installer/smoke.sh`.
- `tests/live`: 13 scripted live cases with a runner. Cases 1, 2 and 6 were run through the scripts on OpenCode 2.4.5 and pass. The other ten were checked by hand earlier. (The "all 13 passed" claim was corrected in 0.1.1.)
