# Contributing

Small changes with one purpose are the easiest to review.

## Setup

```sh
bun test tests/unit            # no dependencies to install
bash tests/installer/smoke.sh
bash tests/installer/bin.sh
bash tests/installer/default-agent.sh
shellcheck install.sh tests/installer/*.sh
```

## Rules

- `install.sh` must not destroy data. It must make a backup of `opencode.json`, merge instead of overwrite, and record its changes in the manifest. After each change, check `--dry-run` and `--uninstall`.
- A plugin change must have a unit test. A change of behaviour in an agent prompt or a plugin must also have a manual run on a real OpenCode install. For that run, use `OPENCODE_CONFIG_DIR` with a throwaway dir and `--standalone`. Tell which OpenCode version you used.
- Nothing enforces the prompts. If a change needs the model to obey a prompt, write this in the docs under "Known limits".
- Do not commit secrets, MCP config, tokens, personal paths or hostnames. Use `~` for home paths.
- Give OpenCode source references as `path:line` with the version, because the internals can change.

## Pull requests

- Put one logical change in each commit.
- Tell what you ran and what passed.
- Update `CHANGELOG.md`.
