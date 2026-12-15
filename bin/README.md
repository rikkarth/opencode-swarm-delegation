# bin/ (tested on OpenCode 2.4.5)

Optional helper commands for long-running work. Most of them only read. `swarm-abort` and `swarm-reap --kill --yes` stop things.

## Install

`install.sh` (in the repo root) copies these commands to `~/.local/bin` (mode 0755) and keeps them current on each run. See the README, section "Helper commands", for the options (`--bin-dir`, `$SWARM_BIN_DIR`, `--no-bin`) and for what it does with a file that already exists. In short: it replaces a file that it installed, or a stale copy of an older release, and it backs it up first. It does not replace a file that you edited, unless you use `--force`. `./install.sh --check` tells you when the installed commands differ from the repo. `./install.sh --uninstall` removes the unchanged ones.

To install them by hand:

```sh
install -m 0755 bin/swarm-status bin/swarm-abort bin/pr-board bin/swarm-reap ~/.local/bin/
```

## Requirements

- `opencode`, with its background server running. The commands talk to the server through `opencode api`. That command holds the credentials, so the commands never see a password.
- `python3` for `swarm-status`.
- `jq` for `swarm-abort` and `pr-board`.
- `gh`, logged in, for `pr-board`.
- Linux for `swarm-reap`. It needs the GNU/procps `ps` (the `etimes` field).

## Commands

| Command | What it does |
|---|---|
| `swarm-status [--all] [--json] [<sessionID>]` | Shows the running sessions: state, elapsed time, idle time, last tool and last text. `!` marks a session that is idle for more than 10 min or that runs for more than 30 min. It also marks shell jobs older than 10 min. With a session ID, it shows the last 10 messages and tool calls. |
| `swarm-abort [--dry-run] [--force] <sessionID>` | Sends `POST /api/session/{id}/interrupt`. Destructive: it stops the session and all of its subagents. Without `--force`, it refuses the session in `$OPENCODE_SESSION_ID` and any `main` session. |
| `swarm-abort [--dry-run] --job <jobID>` | Sends `POST /api/experimental/job/{id}/cancel`. |
| `pr-board [owner/repo]` | Shows the open PRs (mergeable, CI pass/fail/wait, review, age) and the workflow runs in progress. Without an argument, it uses the GitHub repo of the current directory (`gh repo view`). |
| `swarm-reap [--kill --yes] [--min N]` | Lists your waiter processes that are older than N minutes (default 30): `gh pr checks --watch`, `gh run watch`, `sleep N` and `until` loops. `--kill` alone prints the PIDs and stops nothing. `--kill --yes` stops them. |

## Notes

- `swarm-status` reads the board of the `swarm-watchdog` plugin first, if the board exists. The path is `$SWARM_BOARD_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/swarm/board.json`. Without the board, the server API is enough.
- If `swarm-status` cannot read the server, it prints the reason and exits with status 1. It does not print "no running sessions" in that case.
- Endpoints that the commands use: `/api/session/active`, `/api/session`, `/api/session/{id}`, `/api/session/{id}/message`, `/api/experimental/job`.
