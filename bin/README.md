# bin/

Read-mostly helper commands for a running swarm. Tested on OpenCode 2.4.5. Copy them to `~/.local/bin/`. They talk to the OpenCode background server through `opencode api` (it holds the credentials), so they need `opencode`, `jq`, `python3` and, for `pr-board`, `gh`.

| Command | What it does |
|---|---|
| `swarm-status [--all] [--json] [<sessionID>]` | Running sessions: state, elapsed, idle time, last tool, last text. `!` marks idle over 10 min or elapsed over 30 min, and shell jobs older than 10 min. With an id: the last 10 messages and tool calls. Uses the board of the swarm-watchdog plugin first, if it exists: `$SWARM_BOARD_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/swarm/board.json`. If it cannot read the server, it prints the reason and exits 1. |
| `swarm-abort [--dry-run] [--force] <sessionID>` | `POST /api/session/{id}/interrupt`. Stops the session and its subagents. Refuses `$OPENCODE_SESSION_ID` and `main` sessions without `--force`. |
| `swarm-abort [--dry-run] --job <jobID>` | `POST /api/experimental/job/{id}/cancel`. |
| `pr-board [owner/repo]` | Open PRs (mergeable, CI pass/fail/wait, review, age) and runs in progress. Without an argument, it uses the GitHub repo of the current directory (`gh repo view`). |
| `swarm-reap [--kill --yes] [--min N]` | Lists your waiter processes (`gh pr checks --watch`, `gh run watch`, `sleep N`, `until` loops) older than N minutes (default 30). `--kill` alone prints the PIDs and stops nothing. `--kill --yes` stops them. Linux only: it needs the GNU/procps `ps` (`etimes`). |

Checked on OpenCode 2.4.5. Endpoints: `/api/session/active`, `/api/session`, `/api/session/{id}/message`, `/api/experimental/job`.
