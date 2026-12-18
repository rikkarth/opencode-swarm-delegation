# bin/ (tested on OpenCode v2.6.1, newest checked: v2.6.3)

Optional helper commands for long-running work. Most of them only read. `swarm-abort` and `swarm-reap --kill --yes` stop things.

## Install

`install.sh` (in the repo root) copies these commands to `~/.local/bin` (mode 0755) and keeps them current on each run. See the README, section "Helper commands", for the options (`--bin-dir`, `$SWARM_BIN_DIR`, `--no-bin`) and for what it does with a file that already exists. In short: it replaces a file that it installed, or a stale copy of an older release, and it backs it up first. It does not replace a file that you edited, unless you use `--force`. `./install.sh --check` tells you when the installed commands differ from the repo. `./install.sh --uninstall` removes the unchanged ones.

To install them by hand:

```sh
install -m 0755 bin/swarm-status bin/swarm-abort bin/pr-board bin/swarm-reap bin/autoanswer-lint bin/autoanswer-digest ~/.local/bin/
```

## Requirements

- `opencode`, with its background server running. The commands talk to the server through `opencode api`. That command holds the credentials, so the commands never see a password.
- `python3` for `swarm-status` and `autoanswer-digest`.
- `bun` for `autoanswer-lint`. It also needs the plugin code: the repo copy, or the installed `plugins/autoanswer.ts`.
- `jq` for `swarm-abort` and `pr-board`.
- `gh`, logged in, for `pr-board`.
- Linux for `swarm-reap`. It needs the GNU/procps `ps` (the `etimes` field).

## Commands

| Command | What it does |
|---|---|
| `swarm-status [--all] [--json] [<sessionID>]` | Shows the running sessions of your own session tree: state, elapsed time, idle time, last tool and last text. `!` marks a session that is idle for more than 10 min or that runs for more than 30 min. It also marks shell jobs older than 10 min. With a session ID, it shows the last 10 messages and tool calls. `--all` shows every session, also the sessions outside your tree, and the recent sessions that do not run. `--all` is for humans only. Agents never use it. See [Session scope](#session-scope). |
| `swarm-abort [--dry-run] [--force] <sessionID>` | Sends `POST /api/session/{id}/interrupt`. Destructive: it stops the session and all of its subagents. Without `--force`, it refuses the session in `$OPENCODE_SESSION_ID` and any `main` session. When `$OPENCODE_SESSION_ID` is set, it also refuses a session outside your own tree. `--force` does not change this. See [Session scope](#session-scope). |
| `swarm-abort [--dry-run] --job <jobID>` | Sends `POST /api/experimental/job/{id}/cancel`. When `$OPENCODE_SESSION_ID` is set, it first checks the session of the job. It refuses a job whose session is outside your own tree, and a job whose session it cannot find. |
| `pr-board [owner/repo]` | Shows the open PRs (mergeable, CI pass/fail/wait, review, age) and the workflow runs in progress. Without an argument, it uses the GitHub repo of the current directory (`gh repo view`). |
| `swarm-reap [--kill --yes] [--min N]` | Lists your waiter processes that are older than N minutes (default 30): `gh pr checks --watch`, `gh run watch`, `sleep N` and `until` loops. `--kill` alone prints the PIDs and stops nothing. `--kill --yes` stops them. |
| `autoanswer-lint [path/to/autoanswer.json]` | Checks the auto-answer settings with the parser and the lint of the plugin. It shows each rule that the plugin ignores and each lint warning (a vague `when` text, or an answer that is only "yes", "ok" or "go ahead"), with the rule id and the reason. Default file: `$OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.json`, else `${XDG_CONFIG_HOME:-~/.config}/opencode/swarm-delegation/autoanswer.json`. Exit status 0 when there is no problem and no warning, else 1. It only reads. |
| `autoanswer-digest [--hours N] [<log path>]` | Read-only. Shows a summary of the auto-answer log for the last 24 hours (or N hours): the counts for each rule, the sent answers, the dry-run lines and the refusals with their reasons. The default log is `<config dir>/swarm-delegation/autoanswer.log.jsonl`. |

## Session scope

An agent sees and stops only its own session tree. `$OPENCODE_SESSION_ID` is the session of the caller. The commands follow the parent links up to the main session (the root). The tree is the root session and all of its descendants: the orchestrator and the workers.

- `swarm-status` with `$OPENCODE_SESSION_ID` set shows only the tree of the root of the caller. It does not say that other sessions exist. It prints no count and no hint.
- `swarm-status <sessionID>` for a session outside your tree prints `not in this session tree` and exits with status 1.
- `swarm-abort <sessionID>` for a session outside your tree prints one error line and exits with status 1. There is no override. `swarm-abort --job <jobID>` makes the same check on the session of the job. If it cannot find that session, it refuses (it fails closed).
- When `$OPENCODE_SESSION_ID` is not set (a person at a plain terminal), the commands have no scope. `swarm-status` shows all sessions, and `swarm-abort` works on any session.
- `swarm-status --all` shows every session, also with `$OPENCODE_SESSION_ID` set. It is for humans only. Agents never use it. With `--all`, `swarm-status <sessionID>` also works for a session outside your tree.

## Notes

- `swarm-status` reads the board of the `swarm-watchdog` plugin first, if the board exists. The path is `$SWARM_BOARD_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/swarm/board.json`. Without the board, the server API is enough.
- If `swarm-status` cannot read the server, it prints the reason and exits with status 1. It does not print "no running sessions" in that case.
- Endpoints that the commands use: `/api/session/active`, `/api/session`, `/api/session/{id}`, `/api/session/{id}/message`, `/api/experimental/job`.
