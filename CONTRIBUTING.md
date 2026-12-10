# Contributing

Small, focused changes are easiest to review.

## Setup

```sh
bun test tests/unit            # no dependencies to install
bash tests/installer/smoke.sh
shellcheck install.sh tests/installer/smoke.sh
```

## Rules

- Keep `install.sh` non-destructive: it must back up `opencode.json`, merge instead of overwrite, and record what it did in the manifest. Check `--dry-run` and `--uninstall` after any change.
- A plugin change needs a unit test. A behaviour change in an agent prompt or a plugin also needs a manual run on a real OpenCode install (use `OPENCODE_CONFIG_DIR` with a throwaway dir and `--standalone`). Say which OpenCode version you used.
- Prompts are not enforced. If you rely on the model obeying a prompt, say so in the docs under "Known limits".
- Never commit secrets, MCP config, tokens, personal paths or hostnames. Use `~` for home paths.
- Cite OpenCode source as `path:line` with the version, since internals may change.

## Pull requests

- One logical change per commit.
- Describe what you ran and what passed.
- Update `CHANGELOG.md`.
