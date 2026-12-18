<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/hero-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/hero-light.svg">
  <img src="docs/assets/hero-light.svg" alt="Flow diagram. You ask main. main discusses the work first and sends only settled work to one orchestrator. The orchestrator starts workers in parallel: explore workers do read-only search, general workers write and run commands. Tool calls, progress and retries stay with the orchestrator. Only three things come back to you: a short acknowledgement, an ACTION line for a thing only you can do, and the final result. Five plugins act on this path: model-allowlist allows only listed models, orchestrator-quiet holds progress and sends each ACTION once, subagent-cascade stops all workers when you interrupt, swarm-watchdog warns about stalled work, and autoanswer checks and logs auto-answers. Optional auto-answer: if a rule matches an ACTION and no hard stop applies, then in dry-run mode main shows the ACTION and adds an 'I would answer' line, and you still answer. In auto mode, main sends the answer and tells you in one line. Else you answer.">
</picture>

# opencode-swarm-delegation

[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

You talk to one agent. It sends the work to workers in parallel. The noise stays in the middle.

Status: v0.1.x, experimental. This project uses `experimental.subagent_depth`. It also uses prompts, and the model does not always obey them (see [Known limits](#known-limits)).

This project is an agent system for [OpenCode](https://opencode.ai) with three levels: main, orchestrator and workers. You talk to `main`. `main` sends all work to one `orchestrator`, for the whole session. The orchestrator keeps each task as a division and divides the units of each task between worker subagents. The noise stays in the middle level.

Terms: a request is what you ask in one message. A task is one goal. A unit is one part of a task (a file, a repo or a topic). One request can have several tasks, and one task can have several units. A division is a task that the orchestrator keeps as its own group.

We tested it on OpenCode v2.6.1 (newest checked: v2.6.3; the V2 config format: top-level `agents`, `permissions` arrays). This project is not related to the OpenCode team.

## Cost and risk

Each task runs a minimum of three agents: main, the orchestrator, and one worker for each unit of work. A task can start many workers in parallel. Thus, the token use is several times the token use of a normal session. `main` and the orchestrator use your default model. To change this, set `--main-model` or `--orchestrator-model`. The live tests make real LLM calls with `--auto` (see [Tests](#tests)).

Visual one-pager: [docs/one-pager.html](docs/one-pager.html). Message flow: [docs/how-the-pieces-talk.md](docs/how-the-pieces-talk.md).

## Purpose

A normal agent session shows all of its work: each tool call, each worker status, each "still running" line. On a task with many steps, you get much text that you do not need.

With this setup, `main` shows only these items:

1. one short acknowledgement ("On it."), when `main` sends the task to the orchestrator, and again after you answer an open action
2. each ACTION, one time, when only you can do a thing (a decision, a key, an approval)
3. the final result

`main` also writes text for an error or a refusal that stops the work (for example, a model that is not on the allowlist). It also writes text if the last running work ends with no text response. Then it reports what it knows.

Worker output, progress lines and retries stay between the orchestrator and its workers.

`main` also speaks as one assistant. It writes in the first person ("I checked ...", "I found ...", "I ran ..."). It reports the work as its own. It does not write "the subagent", "the worker" or "the orchestrator", and it does not show session IDs. It keeps the facts and the evidence, and removes only who did the work. It names who did the work only if you ask how it did the work. It never shows a session ID, also then. If a step failed, it says what failed. If it could not check a result, it writes "I could not verify X".

```mermaid
flowchart LR
    U["You"] -->|"ask"| M["main<br/>primary agent"]
    M -->|"task and full context"| O["orchestrator<br/>delegates only"]
    O -->|"task, model and effort"| G["general worker"]
    O -->|"task, model and effort"| E["explore worker"]
    G -->|"last reply text"| O
    E -->|"last reply text"| O
    O -->|"ACTION at once, then final report"| M
    M -->|"acknowledgement, ACTIONs, final result"| U
```

- **main**: the primary agent. It is not the default: `build` stays the default agent, and you select `main` in the agent switcher when you want swarm mode. It is an opt-in swarm mode that discusses first. It speaks as one assistant. By default it works like a normal build session: it asks questions, reads, runs read-only commands, proposes approaches and makes small edits itself when the request is settled (one or two files, no plan needed). A request with an open choice is not settled: it asks first, and if it cannot ask (no question tool), it writes the questions and stops. It has no `edit` deny. It may start `explore` workers to feed the discussion. It does not start `general` workers.
  - It sends work to an orchestrator only when all four checks of the dispatch gate hold:
    - The goal and the done-criteria are clear.
    - The approach is decided. If it depends on findings, `main` investigates first (its own reads, or `explore` workers), brings the findings back, and decides with you.
    - The work splits into 2 or more independent units, or it runs long.
    - You approved the plan, or the request is complete enough that nothing is left to decide.
  - A single-file fix or a quick lookup never goes through the swarm. If a check fails, `main` keeps talking.
  - When the plan is settled, `main` writes it as the brief: goal, decisions and why, units, done-criteria, repo and paths, constraints. It shows you a short summary before it sends, unless you said go or used "swarm this".
  - One main session has one orchestrator for its whole life. `main` starts it on the first dispatch and sends every later dispatch, follow-up and answer to that same session, also for a task that has no link to an earlier task. Each task is one division inside the orchestrator (see [Divisions](#divisions)). `main` puts the unrelated tasks of one request into one brief and names each task as a division. Jobs, steps or items that you list together in one request are units of one task.
  - Phases: investigate, decide and implement are separate. `main` never sends "investigate and implement" when the approach depends on what is found. It gets the findings, decides (or asks you), then sends the implementation with the decisions stated as facts. A choice that changes your goal, scope or cost, or that cannot be undone, is yours.
  - Modes: write "discuss" to force discussion (no dispatch, even if the gate passes, and no edit or state-changing command until you say go; reads are fine). Write "swarm this" (or "swarm it", "send it to the swarm") to force dispatch of a settled request, also a small one, with no summary step. If a decision is still open, `main` asks that one question first.
  - Limit: we verified discuss first and the phases rule live with the orchestrator on an Opus model at high effort (`claude-agent/opus#xhigh`). With a Sonnet orchestrator (`claude-agent/sonnet#medium`), case 20 (phases) failed in every run. It passed 0 of 2 runs after the last prompt fix, and 0 of 5 runs before it. With a Sonnet orchestrator, case 19 (discuss first) passed 2 of 5 runs before that fix, 2 of 2 runs after it, and 3 of 3 runs in the final gate (same prompts as 45dfe28). If your orchestrator uses a smaller model, expect this: the orchestrator can put investigate and implement into one brief.
- **orchestrator**: it has no edit tools and no shell tools. It starts one worker for each unit of work, in parallel. It starts the workers first: it does not read the inputs before it dispatches. It has no shell tool and does not run a command through `execute`: it dispatches a `general` worker, also if the task has one unit. It uses its own tools only for cheap checks after a worker reports: read, grep, glob and one read-only `execute` get call. It never does a unit itself, and it never tells `main` that it cannot write a file: it starts a `general` worker. It keeps investigate, decide and implement as separate briefs: if the approach depends on findings, it sends only investigate units first (`explore`, or a read-only `general`), decides, and then sends implement briefs that state what was decided and why. A worker that hits a question stops and reports it as a finding. A choice that changes your goal, scope or cost goes up as an ACTION. Then it reports one time. It starts each ACTION line exactly with `ACTION:`, without a number. The plugin does not match forms such as `ACTION 2:`. One ACTION is one line.
- **workers**: the built-in `general` and `explore` subagents. The orchestrator selects their model and effort from your allowlist. Workers cannot start more subagents. `explore` does read-only search only. `general` does everything else: writes, repo changes, commands, research and multi-step work.

## Requirements

- OpenCode: tested on OpenCode v2.6.1 (newest checked: v2.6.3). Other versions possibly work, but we did not test them. See [Stability](#stability).
- `bash` and `python3` for `install.sh`. The installer uses only the standard library. It does not need `jq`.
- `bun` to run the unit tests (`bun test`). There are no dependencies to install.
- Access to the models that you put in the allowlist.

## Install

```sh
git clone https://github.com/rikkarth/opencode-swarm-delegation && cd opencode-swarm-delegation
./install.sh --dry-run     # prints the diff and the file plan, writes nothing
./install.sh               # asks which models to use
```

Then run `opencode service restart`, or restart the OpenCode app. Then start a new session. `build` stays the default agent. Select `main` in the agent switcher to use swarm mode. (`opencode service --help` shows the `start`, `restart`, `status` and `stop` commands for the background server.)

Non-interactive install. Replace the refs with your refs from `opencode models`:

```sh
./install.sh \
  --models "<ref-1>#low,high=search and simple edits;<ref-2>#low,medium,high=normal coding;<ref-3>#medium,high=hard problems" \
  --main-model <ref-2>#medium \
  --orchestrator-model <ref-2>#medium
# or: --models-file my-models.json   (shape: config/models.example.json)
```

Each `<ref-n>` is a `provider/model` ref. Write it exactly as `opencode models` shows it. The names `provider-a` and `provider-b` in `config/models.example.json` are placeholders, not real providers. The installer refuses them.

### Installer options

| Option | Effect |
|---|---|
| `--dry-run` | Show the diff and the file plan. Write nothing |
| `--check` | Read-only drift check: exit 0 when everything installed equals this repo, else exit 1 and list the differences (see [Drift check](#drift-check---check)). Writes nothing |
| `--uninstall` | Remove the items that the manifest lists, but only the items that did not change |
| `--force` | Replace an existing `main` agent, `orchestrator` agent, `subagent_depth`, edited plugin or edited `bin/` command. The installer keeps backups. `--force` also writes a read-only `opencode.json` (on install and on `--uninstall`), accepts model refs that `opencode models` does not list, and skips the final y/N question |
| `--no-default-agent` | Deprecated, a no-op. The installer never sets `default_agent`. It still works so that scripts do not break |
| `--no-detect` | Do not run `opencode models`. (That command loads plugins and can use the network.) The installer then does not check model refs, and it has no list for you to select from |
| `--bin-dir DIR` | Where the `bin/` commands go. Default: `$SWARM_BIN_DIR`. If that is not set, and the config dir is the default one: `${XDG_BIN_HOME:-~/.local/bin}`. With another config dir, the commands are not installed unless you give this option |
| `--no-bin` | Do not install the `bin/` commands |
| `--config-dir DIR` | The config dir. Default: `$OPENCODE_CONFIG_DIR`. If that is not set: `${XDG_CONFIG_HOME:-~/.config}/opencode` |
| `--models SPEC` | Worker models: `ref#efforts=when to use`, joined with `;`. Put the cheapest model first. The `=...` part is optional |
| `--models-file FILE` | A `models.json` file (see `config/models.example.json`) |
| `--main-model REF[#EFFORT]` | The model for `main`. Default: your default model |
| `--orchestrator-model REF[#EFFORT]` | The model for the orchestrator. Default: your default model. If `models.json` has `orchestrator_pairs`, the model must be one of those pairs, also with `--force` (see [Optional: lock the orchestrator model](#optional-lock-the-orchestrator-model)) |

If you give no model flags and there is no `models.json`, the installer shows the output of `opencode models` and asks you to select.

The installer checks the model refs that you give (`--models`, `--models-file`, `--main-model`, `--orchestrator-model`) against the output of `opencode models`. It refuses an unknown ref. To accept an unknown ref, use `--force`, or use `--no-detect` to skip the check. The installer always refuses placeholder refs (`provider-a/...`, `provider-b/...`). If `opencode models` gives no list, the installer tells you and does not do the check.

### What the installer does

The installer does only these things:

| What | Where |
|---|---|
| Adds `experimental.subagent_depth: 2`, `agents.main`, `agents.orchestrator`. Never `default_agent`: it removes the one that an older release set (see below) | `<config dir>/opencode.json` (first, it makes a backup with a timestamp: `opencode.json.bak-swarm-delegation-*`) |
| Copies five plugins | `<config dir>/plugins/` |
| Copies the four `bin/` commands (see [Helper commands](#helper-commands)) | the bin dir (default `~/.local/bin`) |
| Writes the worker allowlist | `<config dir>/swarm-delegation/models.json` |
| Writes the watchdog settings, if the file does not exist | `<config dir>/swarm-delegation/watchdog.json` |
| Creates the auto-answer settings, if the file does not exist. It never replaces or removes this file (see [Auto-answer](#auto-answer-dry-run-first)) | `<config dir>/swarm-delegation/autoanswer.json` |
| Records the items that it added | `<config dir>/swarm-delegation/manifest.json` |
| Reads your local rules, if the file exists. It never writes this file (see [Local rules](#local-rules-swarm-delegationoverlayjson)) | `<config dir>/swarm-delegation/overlay.json` |

Safety:

- The installer does not replace existing keys silently. It can find that `experimental.subagent_depth`, or an agent with the name `main` or `orchestrator` already exists with a different value. Then it shows the conflicts and stops. To replace them, use `--force` or type `y` at the prompt. The installer keeps backups.
- Before it writes, the installer shows a notice. The notice says that `experimental.subagent_depth` becomes 2 for all projects, and that `build` stays your default agent. On a terminal, the installer then shows the diff and asks `y/N`. Without a terminal (a script or a pipe), the installer continues. `--force` also skips the question.
- The installer shows a diff of `opencode.json` before it writes. It adds new keys at the end of the existing object. It keeps existing lines. It can add a comma after the last existing line, and it changes nothing more. A re-install can change values that are already in the file. Then the installer writes `opencode.json` again as JSON with the same indent.
- Writes are atomic and keep the file mode. If `opencode.json` is a symlink, the installer writes to the target, and the link stays a link. The installer does not trust the manifest. It uses only the entries that this installer can write.
- The installer writes the files first and `opencode.json` last. If a write fails, the installer restores all the files that this run wrote.
- The installer refuses a read-only `opencode.json`. To write it, use `--force`.
- If nothing changed, a second run changes nothing. A second run with a new model list updates only the files and agents that the installer installed.
- The installer refuses `opencode.jsonc` and an `opencode.json` with comments. It does not write them. Merge `config/agents.json` manually and fill its placeholders (see [Files](#files)).
- `--uninstall` removes only the items that the manifest lists, and only the items that did not change. If you edited a key or an agent after the install, `--uninstall` keeps it and tells you. If nobody edited `opencode.json` after the first install, `--uninstall` restores it byte for byte from the first backup. `--uninstall` keeps all backups (`*.bak-swarm-delegation-*`).
- Uninstall keeps `swarm-delegation/autoanswer.json`, because it holds your rules. Delete it yourself if you do not want it.
- The installer does not read secrets. It does not change MCP config, providers or other plugins.

### Helper commands

The `bin/` dir has six commands: `swarm-status`, `swarm-abort`, `pr-board`, `swarm-reap`, `autoanswer-lint` and `autoanswer-digest`. The prompts of `main` and the orchestrator use the first four to check on long-running work. `autoanswer-lint` (needs `bun`) checks your auto-answer settings. `autoanswer-digest` (needs `python3`) shows a summary of the auto-answer log. The installer copies them to the bin dir (`--bin-dir`, `$SWARM_BIN_DIR`, else `~/.local/bin`, only with the default config dir) with mode 0755, and an update of the repo followed by `./install.sh` keeps them current.

How the installer treats a file that is already in the bin dir:

| The existing file | Action |
|---|---|
| Missing | `create` |
| Equal to the repo | `same` (a lost executable bit is repaired: `chmod`) |
| What an earlier run installed (manifest hash), or equal to an older committed version of this repo (`lib/bin-known-hashes.json`) | `update`: a backup `<name>.bak-swarm-delegation-<time>`, then the new file. A copy that you made by hand from an older release is such a stale copy |
| Anything else (a local edit) | `overwrite` is a conflict. The installer stops and writes nothing, until you use `--force` (it then keeps a backup) |

`--dry-run` shows the plan and a diff of each file that would change. `--uninstall` removes the commands that are still unchanged and keeps edited ones and all backups. If you change a file in `bin/`, run `lib/bin-hashes.sh > lib/bin-known-hashes.json` before you commit, so that the older version stays recognised (`tests/installer/bin.sh` checks this).

If the commands are not installed, the prompts skip these checks. `swarm-abort` is destructive: it stops a session and all of its subagents.

The commands stay inside the session tree of the caller. When an agent runs `swarm-status`, it sees only its own main session, with the orchestrator and the workers. It does not see other sessions, and it gets no hint that they exist. `swarm-abort` refuses a session outside that tree (one error line, exit status 1, no override; `--force` does not help). The prompts tell the agents: never use `--all`, and never mention, act on or wait for a session outside the tree. If the commands cannot find the caller on the server, they refuse (exit status 1). From a plain terminal (no `$OPENCODE_SESSION_ID`, or an empty one), the commands have no scope. `swarm-status --all` shows every session to a person, also the recent top-level sessions that do not run. See [bin/README.md](bin/README.md).

### Drift check (`--check`)

```sh
./install.sh --check            # exit 0: equal. exit 1: lists what differs. exit 2: it could not check
```

`--check` writes no file of this project. (It runs `opencode --version`: OpenCode can write its own log and cache files for that call.) It compares what is installed with this repo: the five plugins, the six `bin/` commands (missing, different or not executable), the `main` and orchestrator agents in `opencode.json` (rendered as an install would render them: with `models.json`, the model that each installed agent has, and `overlay.json`), `experimental.subagent_depth`, a manifest that still tracks an installer-set `default_agent` (drift: run `./install.sh` again; the value of `default_agent` is never compared), the orchestrator lock (only when `models.json` has `orchestrator_pairs`: `agents.orchestrator.model` must be one of the pairs), `models.json` (valid, no placeholder refs) and `watchdog.json` (present and valid JSON; your own values are a note, not drift). If `bun` is on the `PATH`, it also runs `bin/autoanswer-lint` on your `autoanswer.json`. Its findings are notes, not drift, because the file holds your settings. It also prints one warning line when `opencode --version` differs from the tested version (the exit code does not change; if `opencode` is not on `PATH`, it prints nothing). Use it after `git pull`, or in a cron job. With a custom config dir and no `--bin-dir`, it skips the `bin/` commands and says so.

## Use

```sh
opencode service restart                           # normal config dir: restart the background service, then start a new session
OPENCODE_CONFIG_DIR=/path/to/dir opencode          # a separate config dir
```

### OPENCODE_CONFIG_DIR (checked on v2.6.1)

`OPENCODE_CONFIG_DIR` replaces the global config dir (`packages/util/src/global.ts`: `config: process.env.OPENCODE_CONFIG_DIR ?? Path.config`). When you set it, OpenCode reads the `opencode.json` and `plugins/` of that dir. OpenCode does **not** read `~/.config/opencode`. Project `.opencode/` dirs, `~/.claude` and `~/.agents` still apply.

The `opencode` CLI usually talks to a background service. That service starts with its own environment. Thus, a one-time command such as `opencode debug agents` can ignore `OPENCODE_CONFIG_DIR`. To get a private server that uses `OPENCODE_CONFIG_DIR`, add `--standalone`:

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
  "quiet_max_wait_minutes": 45
}
```

The `<provider>/<model>` refs in this example are placeholders. Use refs from `opencode models`.

- Keys are `provider/model` refs, as `opencode models` shows them.
- `efforts` are the variants that a worker call can use (`provider/model#effort`). A model without `efforts` accepts no effort. The plugin ignores keys that start with `_`.
- `use` is a hint for the prompt of the orchestrator.
- `require_model_for` lists the agents that must set a model on each worker call. If the model lists efforts, these agents must also set an effort. Other agents can omit the model.
- `orchestrator_pairs` and `orchestrator_default` are optional. They lock the orchestrator model. See [Optional: lock the orchestrator model](#optional-lock-the-orchestrator-model).
- `quiet_max_wait_minutes` is optional. It is a positive number. The default is 45, the same as the worker time budget in the orchestrator prompt. It is the maximum time that `orchestrator-quiet` holds an orchestrator for its workers. At the timeout, the orchestrator goes idle, the plugin logs a warning, and the normal report goes to `main`. If your workers run for more than 45 minutes, increase the value.
- `model-allowlist.ts` reads the file on each `subagent` call. Thus, your edits apply without a restart. If the file is missing, the call fails, and the error gives the path.
- The allowlist fails closed. It rejects a `model` that is not a string. It treats a call without an agent id as restricted. If the host does not have the `tool.hook` API, the setup throws an error. In all these cases, the call does not go through.
- The orchestrator selects from a menu. The installer puts this menu in the prompt of the orchestrator (`{{MODEL_MENU}}`). After you edit `models.json` manually, run `./install.sh --models-file <file>` again. Then the prompt agrees with the file.

### Optional: lock the orchestrator model

By default, the orchestrator has no lock. It runs on the model that you give to the installer, or on your default model.

To lock it, add two keys to `models.json`:

```json
"orchestrator_pairs": ["provider-a/model-x#high", "provider-a/model-y#low"],
"orchestrator_default": "provider-a/model-x#high"
```

- `orchestrator_pairs` is a list of `provider/model#effort` refs. The orchestrator can use only these pairs.
- `orchestrator_default` is optional. It must be one of the pairs. If you do not set it, the default is the first pair.
- An invalid value is an error. The installer refuses the file. The plugin fails each subagent call. Invalid means: not a list, a ref that is not `provider/model#effort`, or a default that is not one of the pairs.
- Do not put the example refs in your file. Use pairs that `opencode models` lists.

Without `orchestrator_pairs` (no key, or an empty list):

- There is no lock.
- The plugin does not hook model requests. It does not need `ctx.session.hook`.
- A call to the orchestrator goes through the worker allowlist, like each other call. The orchestrator must set a model and an effort if `require_model_for` lists it.
- The installer uses `--orchestrator-model` as you give it.

With `orchestrator_pairs`:

- The installer writes the default in `agents.orchestrator.model`.
- `--orchestrator-model` must be one of the pairs. `--force` does not change this.
- A re-run keeps a model that is one of the pairs. It replaces any other model with the default. `--check` reports such a model as drift.
- The `main` prompt tells `main` to set an allowed pair as `model` on each orchestrator call, new or follow-up.
- `model-allowlist` rejects a subagent call to the orchestrator with any other model. A new call with no model gets the default. A follow-up with no model keeps the model of the session.
- `model-allowlist` also hooks `experimental.model.resolve`. Each request of an orchestrator session that is not on a pair runs on the default. This covers Code Mode `agent()`, a model that you pick by hand, and sessions made through the API. Core allows only a model of the same provider here. A session on another provider fails its requests. It does not run on that model.
- The plugin reads the pairs on each call. It registers the `experimental.model.resolve` hook when it starts. Restart OpenCode after you add the first pairs.
- The pairs are in `models.json`. Each person who can edit that file can change the lock.
- The worker allowlist does not change.

### Default agent and depth

`config/agents.json` sets `experimental.subagent_depth` to 2 (main, orchestrator, workers). This setting is global: it applies to all projects. The installer tells you this before it writes. The installer never sets `default_agent`, so OpenCode uses its built-in `build` agent until you select `main` yourself. Earlier releases set `default_agent` to `main` and recorded it in the manifest. On the next run, the installer removes that key if it still has the recorded value, or leaves your changed value in place, and stops tracking it. The `--dry-run` plan shows this. A `default_agent` that the installer did not record is never touched. To go back to a plain session, select `build` in the agent switcher, or run `./install.sh --uninstall`.

### System prompts

In OpenCode v2.4.5, the `system` string of an agent *replaces* the built-in base prompt (`packages/core/src/session/model-request.ts:119-120`: `agent.system ? agent.system : SessionSystemPrompt.make(...)`). No config field adds text to the base prompt. Thus, this repo does not include the base prompt of OpenCode. The `system` text of each agent has two parts. The first part is a short original harness preamble (Markdown output, `<system-update>`, `<background-result>`, parallel tool calls). The second part is the role text.

Trade-off: on models that are not Claude models, these two agents do not get the model-specific base prompt and its tool guidance.

### Local rules: `swarm-delegation/overlay.json`

Use this optional file to add your own rules to the prompts of `main` and the orchestrator. Do not edit the `system` text in `opencode.json`: the next install sees that edit as a conflict.

```json
{
  "_note": "Keys that start with _ are comments.",
  "main": "Always reply in British English.",
  "orchestrator": [
    "Before a worker changes a repo, the worker runs the tests of that repo.",
    "Use the cheapest model for a CI wait."
  ]
}
```

- The permitted keys are `main` and `orchestrator`. Both keys are optional.
- A value is a string or a list of strings. The installer joins a list with one line break between the items.
- The installer adds each text at the end of the `system` prompt of that agent, after a blank line and the heading `# Local rules`.
- The text is not a template. The installer refuses `{{` in the text.
- After you edit the file, run `./install.sh` again. The overlay shows in the `--dry-run` diff. A changed overlay updates the agents. It is not a conflict.
- If you remove the file and run `./install.sh` again, the agents go back to the shipped prompts.
- If the file is not valid JSON, or a key or a value is incorrect, the installer stops with an error. It writes nothing.
- The installer never writes or removes `overlay.json`, also not with `--force`. The manifest does not list it. `--uninstall` keeps it and tells you.

### Auto-answer (dry-run first)

Sometimes the orchestrator asks you a routine question with an `ACTION:` line, and you always give the same answer. Auto-answer lets `main` give that answer for you, from a rule that you wrote. Start in dry-run: in dry-run, `main` only shows the answer that it would send.

The settings are in `<config dir>/swarm-delegation/autoanswer.json`:

```json
{
  "mode": "dry-run",
  "rules": [
    {
      "id": "docs-stale-lines",
      "when": "The orchestrator asks whether to also update stale lines in docs that it already changed in this task.",
      "answer": "Yes, fix them in the same change.",
      "note": "Optional. A note for you.",
      "must_match": "stale lines",
      "max_uses": 20,
      "expires": "2027-06-30",
      "scope": ["/srv/repos/docs-site"]
    }
  ],
  "max_per_session": 5,
  "examples": []
}
```

- `mode` has one of three values:
  - `off`: `main` never answers for you. This is also the mode when the file is missing.
  - `dry-run`: `main` shows the ACTION as usual and adds one line: `I would answer: <answer> (rule <id>)`. `main` sends nothing. The task waits for you.
  - `auto`: `main` sends the answer to the orchestrator, as for an answer from you. Then `main` tells you in one line: `I answered <subject> for you: <answer> (rule <id>)`.
- Each rule has an `id` (letters, digits, `_`, `.` and `-`), a `when` text and an `answer` text. The `note` is optional. `main` compares the ACTION with the `when` text. The model of `main` decides if a rule matches. Code does not.
- Optional rule fields. The plugin enforces them in code:
  - `must_match`: a regular expression, case-insensitive, with a maximum of 200 characters. The ACTION must also match it, else the plugin refuses the answer.
  - `max_uses`: an integer of 1 or more. The maximum number of sent answers of the rule, counted in the log.
  - `expires`: a date (`YYYY-MM-DD`) or an ISO timestamp. After it, the plugin ignores the rule.
  - `scope`: a list of absolute directory paths. The rule applies only when the directory of the main session is one of them, or under one of them. If the plugin cannot read the directory, the rule does not apply (fail closed).
- Optional top-level field `max_per_session`: an integer from 1 to 50, default 5. The maximum number of sent answers for one asking session. The plugin counts them in the log, by a hash of the session. The log never contains the session ID. A wrong value gives a warning, and the default applies.
- A rule with a wrong field value is ignored, with a warning in the server log.
- The plugin never uses the `examples` list. It also ignores a rule with `"example": true`. To use an example, copy it to `rules`.
- If the file is missing, the installer creates it: mode `dry-run`, no active rules, and two example rules. The installer never replaces or removes the file, also not with `--force` or `--uninstall`.
- The installer stops with an error and writes nothing if the file is not valid JSON, has an unknown `mode`, or has `rules` that is not a list.
- The `autoanswer` plugin reads the file at each request. A change applies at once. You do not run the installer again.

`main` answers for you only if ALL of these conditions are true:

1. Exactly one ACTION of the orchestrator is open, and it is not stale. With two open ACTIONs (for example from two divisions), or a stale one, the plugin refuses and `main` shows the ACTIONs to you. In dry-run, the plugin logs no ACTION line while more than one ACTION is open.
2. The ACTION asks only one thing. The plugin refuses a compound ACTION: one with 2 or more `?`, with more than one `ACTION:` line in the report, or with the words "and also", "as well as", "and then", or the Portuguese "e também" (also "e tambem"), "bem como" or "e depois". Each `?` counts, also a `?` in a URL.
3. A rule that you wrote matches the ACTION.
4. The ACTION has one clear answer.
5. The question is unambiguous.
6. The answer is reversible and has a low impact.
7. The limits of the rule are not reached (`must_match`, `scope`, `max_uses`, `max_per_session`).

**Hard stop.** `main` never answers for you about these items, whatever a rule says:

- production or deploys
- deleting or overwriting data
- merges or pushes to main
- spending money
- sending email or messages
- credentials, keys or secrets
- permission grants
- anything irreversible
- anything about a person outside the team
- infrastructure changes (migrations, schema changes, service restarts, DNS, firewall, history rewrites)

The hard-stop list is in the prompt of `main`. The `autoanswer` plugin also enforces it in code, with a list of phrase patterns for each item, in English and in Portuguese:

- The plugin ignores a rule whose `when` text or `answer` text matches a hard-stop item. It writes a warning to the server log. The installer shows the same warning.
- In mode `auto`, the plugin checks each answer call of `main` before the call runs. It refuses the call in these cases:
  - The mode is not `auto`.
  - The rule is not active.
  - The answer is not the `answer` text of the rule.
  - The ACTION or the answer matches a hard-stop item.
  - The ACTION asks more than one thing (reason `compound`).
  - The ACTION already has an answer, or it is not the one open ACTION of that session.
  - The ACTION does not match `must_match` (reason `must_match`).
  - The plugin cannot read the directory of the session (reason `scope unknown`), or the directory is not in `scope` (reason `scope`).
  - The rule has `max_uses` sent answers (reason `max_uses`).
  - The asking session has `max_per_session` sent answers (reason `cap reached`).

  The plugin does the checks in this order and logs the reason of the first one that fails. After a refusal, `main` shows the ACTION to you.
- A pattern matches a word in its context, not the word alone. Examples:
  - "delete" always matches. "remove" matches only with a data object, for example "remove the old branches". "Remove the trailing spaces" does not match.
  - "send" matches only with a person, a team or a channel, for example "send it to the team". "Send the result back as a table" does not match.
  - "release" matches only as an action, for example "cut a release". "The release-notes heading style" does not match.
  - "client" matches as a person. "The client library" does not match.
- A false match only means that you get the question.
- Some patterns block more than necessary. They do this on purpose, because the list fails closed: "migration" and "migrate", "produção" alone, "token", "eliminar" and "apagar" alone, and "rewrite the history section".

**How `main` gets the settings.** An ACTION reaches `main` in a report from the orchestrator. The plugin adds the settings to each report that has an `ACTION:` line: the mode, the active rules and the steps to follow. The plugin adds them only to the request to the model. This text is not in the transcript, and you do not see it. In mode `off`, the plugin adds nothing.

**The log.** The plugin writes each decision to `<config dir>/swarm-delegation/autoanswer.log.jsonl` (mode 0600), one JSON object for each line:

```json
{"ts": "2026-01-01T10:00:00.000Z", "mode": "dry-run", "rule": "docs-stale-lines", "action": "ACTION: ...", "answer": "Yes, fix them in the same change.", "sent": false, "key": "3f1c..."}
```

- `action` is one line, with a maximum of 300 characters. The plugin masks obvious secrets first, with the same masking as the watchdog.
- `sent` is `true` only for an answer that the plugin let through in mode `auto`. A refused call has `"sent": false` and a `reason`.
- In dry-run, the plugin writes a record when `main` writes its `I would answer: <answer> (rule <id>)` line. It writes the record only if a report with an `ACTION:` line comes before the line, and `<id>` is an active rule. Other text with the same words (for example an explanation of auto-answer) gets no record. A record can have the reason `compound` or `must_match`: then `main` would have answered, but the plugin would refuse.
- `sess` is a hash of the asking session. The plugin uses it to count `max_per_session`.
- `key` is a hash of the ACTION and the session that asked. The log contains no session ID.
- `--uninstall` keeps the log and tells you.

**Check the settings.** The plugin writes a warning to the server log for each rule that it ignores, and for each rule that is too broad (a `when` text with fewer than 8 words or a generic word such as "anything", or an `answer` that is only "yes", "ok" or "go ahead"). A rule with a warning stays active. `autoanswer-lint [path]` shows the same problems and warnings (exit 0: none). `./install.sh --check` shows them as notes.

**Read the log.** `autoanswer-digest [--hours N] [<log path>]` prints a summary of the last 24 hours (or N hours): the counts for each rule, the sent answers, the dry-run lines and the refusals with their reasons. It is read-only.

**Trust ladder.**

1. Keep the mode `dry-run`. Work as usual.
2. Read the `I would answer` lines and the log (`autoanswer-digest`). Make sure that each proposed answer is the answer that you gave.
3. Add rules for the routine questions that you see often. Write each `when` text for one narrow question. Use `must_match`, `scope` and `expires` to limit a rule. Run `autoanswer-lint`.
4. When the log shows only correct answers for your rules, set the mode to `auto`.
5. Read the log from time to time. To stop auto-answers at once, set the mode to `dry-run` or `off`.

The idea comes from Director by David Ondrej (https://github.com/davidondrej/cloudroom). This project is not affiliated with it.

### Files

| Path | Purpose |
|---|---|
| `config/agents.json` | The fragment that the installer merges into `opencode.json`. Placeholders: `{{MAIN_MODEL}}`, `{{ORCHESTRATOR_MODEL}}` (an empty value removes the `model` key, and the agent then uses your default model), `{{MODEL_MENU}}`, `{{ORCHESTRATOR_RULE}}` (the orchestrator lock rule of the `main` prompt: empty when `models.json` has no `orchestrator_pairs`) |
| `config/models.example.json` | The allowlist template (the `provider-a` and `provider-b` refs are placeholders) |
| `plugins/autoanswer.ts` | Gives `main` the auto-answer settings with each ACTION. Checks and logs each auto-answer. Refuses hard-stop items, compound ACTIONs and answers over a rule limit |
| `plugins/model-allowlist.ts` | Rejects `subagent` calls that use a model or effort that is not in the allowlist. Optional: locks the orchestrator to the pairs in `models.json` |
| `plugins/orchestrator-quiet.ts` | Holds orchestrator progress while workers run. Sends each new `ACTION:` line to `main` one time |
| `plugins/subagent-cascade.ts` | When a user interrupts the orchestrator, this plugin also stops its workers |
| `plugins/swarm-watchdog.ts` | Writes a board of the running sessions. Warns `main` and the parent when a subagent runs for a long time with no sign of progress. It never stops a session |
| `bin/` | Helper commands: `swarm-status`, `swarm-abort`, `pr-board`, `swarm-reap`, `autoanswer-lint`, `autoanswer-digest`. The installer copies them (see [Helper commands](#helper-commands)) |
| `install.sh`, `lib/install.py` | The installer |
| `lib/bin-known-hashes.json`, `lib/bin-hashes.sh` | The SHA-256 of every older version of the `bin/` commands, and the script that makes the list. The installer uses it to recognise a stale copy |
| `tests/unit/` | The `bun test` tests for the plugins |
| `tests/installer/smoke.sh`, `hardening.sh`, `bin.sh`, `autoanswer-digest.sh` | Installer tests in a temporary dir: first the normal path, then the hardening cases from the audit, then the `bin/` commands and `--check`, then `autoanswer-digest` |
| `tests/live/` | The live suite: 23 end-to-end cases on a real OpenCode (see [Tests](#tests)) |

## How it works

The source references are to OpenCode v2.4.5 (`packages/...`), except the depth line, which is for v2.6.1. The line numbers can change by a few lines.

- **Depth.** `core/src/session/subagent-depth.ts:13` sets the limit to `subagent_depth ?? 2`. The default is 2 since v2.6.0 (it was 1 before). The limit applies when a call runs: a worker that calls the subagent tool gets the failure "Subagent depth limit reached" (`core/src/tool/plugin/subagent.ts:101-109`).
- **Model for each call.** `core/src/tool/plugin/subagent.ts` accepts a `model` input as `providerID/modelID#variant`. The order of precedence is at `:142`: first the override of the call, then the model of the target agent, then the model of the parent.
- **Permissions match agents, not models.** The last rule that matches the agent id applies (`core/src/permission/policy.ts:93-101`, `matchLast`). A permission can say "orchestrator can start `general`". A permission cannot say "only this model". Thus, a plugin must check the model.
- **Allowlist hook.** Only `execute.before` can reject a tool call (`plugin/src/effect/tool.ts:57`). `model-allowlist` uses this hook on the subagent tool. Its error lists the allowed refs, so the orchestrator can try again.
- **What goes up.** A child sends only its last text to its parent (`core/src/session/execution/subagent-report.ts`). For this reason, worker noise does not get to `main`.
- **Hold on the orchestrator.** Each report wakes the parent. `core/src/session/runner/llm.ts:200` runs the `experimental.idle` hook immediately before a session goes idle. `orchestrator-quiet` waits in this hook while workers run. Thus, progress lines do not wake `main`.
- **Interrupts.** A user interrupt stops only the session that it names. `subagent-cascade` finds all the descendants and stops them too. In core, an interrupt of an idle session does nothing (`core/src/session/execution.ts:112-118`). Thus, nothing occurs for an idle `main`.

### Divisions

A division is one task, kept as a logical group inside the one orchestrator of a main session. It is not a new agent layer: the depth stays 2 (main, orchestrator, workers).

- A division has a short name, its own goal and done-criteria, its own units and workers, and its own status. A worker belongs to exactly one division.
- Divisions run in parallel. A problem in one division does not block another division.
- `main` starts the orchestrator on the first dispatch and keeps its `sessionID`. It never starts a second orchestrator. Only if that session does not exist or cannot continue, `main` starts a new one, tells it the open divisions, and uses it from then on.
- A later unrelated request is a new division in the same orchestrator. A follow-up goes into the division of its task.
- The orchestrator writes `PROGRESS: division <name>: ...` and `ACTION: division <name>: ...`. It sends one final report when all open divisions are done, grouped by division. A new division after a final report starts a new cycle.
- `main` relays everything in its own words, as one voice. It never says "division", "orchestrator" or "worker" to you. When more than one task is open, it names a task by its short name.

### Finish the chain

Agents can report a routine next step as a to-do for you, for example "it needs a rebase before it merges". The prompts of `main` and the orchestrator now have the rule FINISH THE CHAIN. If the next step is mechanical, reversible and part of the work that you asked for, the agent does it: it rebases on the new main, resolves a trivial conflict, fixes stale text in the files that it changed, re-runs tests, pushes its own branch, and lands a PR that it was told to land (fast-forward only). It reports the result, not the to-do. It asks you only for a taste review, spending money, deleting or overwriting data, a message to a person outside the team, a secret, or a real open choice. An ACTION never lists the agent's own next steps. The rule never widens the task, and it does not change a hard stop. `main` sends the follow-up step to the orchestrator as part of the task, and the orchestrator tells each worker to do the mechanical follow-up steps of its unit. The rule is prompt-only. Unit tests check its text. Live case 23 checks the behaviour: it asks `main` to land a branch by fast-forward only in a local repo, where the branch is behind main and a file that it changes holds a stale line that the repo's check rejects. The prompt does not name the rebase or the stale line. The case passes only if the agents do the rebase, fix the line, re-run the check, land the branch and push, and `main` lists no `ACTION` and asks no question about them. On OpenCode v2.6.1 with a Sonnet orchestrator, it passed 3 of 3 runs on the final prompts, and 0 of 2 runs on the prompts without the rule (details in the table of live cases). `main` also puts a rebase, and a fix to a stale line that makes the check fail, in scope in the brief that it sends.

### The five plugins

| Plugin | Hook | Job |
|---|---|---|
| `autoanswer.ts` | session `context`, tool `execute.before`, event `session.text.ended` | Add the auto-answer settings to each ACTION report in the request of `main`. Check and log each auto-answer call. It lets an auto-answer through only when exactly one ACTION of the orchestrator is open. Log a dry-run line only after an ACTION report and for an active rule. With more than one open ACTION, the record has no ACTION. |
| `model-allowlist.ts` | tool `execute.before`, session `experimental.model.resolve` | Reject worker calls that use a model or effort that is not allowed. Keep the orchestrator on its pairs (only if `models.json` has `orchestrator_pairs`). |
| `orchestrator-quiet.ts` | session `experimental.idle` | Hold progress while workers run. Send each new ACTION to `main` one time. |
| `subagent-cascade.ts` | event `session.execution.interrupted` | On a user interrupt, stop all descendants, recursively. |
| `swarm-watchdog.ts` | event stream and a timer | Write a board of the running sessions. Warn about a subagent with no sign of progress. Each warning id is unique for the life of a session. Never stop a session. |

`orchestrator-quiet` holds an orchestrator for a maximum of `quiet_max_wait_minutes` (default 45, set in `models.json`). At the timeout, it logs a warning and lets the session go idle. In the message to `main`, the plugin XML-escapes the ACTION text (`&`, `<`, `>`).

`swarm-watchdog` warns only. It never stops a session. The board that it writes holds all running sessions, but `swarm-status` shows an agent only the part for its own session tree.

- Every `tick_s` seconds (default 60), it writes the running sessions to a board file. The path is `$SWARM_BOARD_PATH`, else `${XDG_STATE_HOME:-~/.local/state}/swarm/board.json`. The file is private to your user (mode 0600).
- A subagent can run for more than `stall_min` minutes (default 30) with no `PROGRESS:` line, no `ACTION:` line and no result. Then the plugin sends one `WATCHDOG:` message to the root session and one to the direct parent. After that, it sends a maximum of one more message for each `stall_min` window. The message names the agent of the stuck session. A stuck worker is handled by its orchestrator only. A stuck orchestrator is handled by `main` only. Each message ends with `Warning N of 6.` (the plugin sends at most 6 for one session). The warning id is unique for the life of a session (a counter for each run), so a long-lived orchestrator gets its later warnings. The count of 6 starts again when a `PROGRESS:` or `ACTION:` line arrives. If the event stream of the plugin ends or fails, the plugin subscribes again (wait 1 s, doubling up to 30 s) and the ticks go on.
- It reads `swarm-delegation/watchdog.json` on each tick: `{"enabled": true, "stall_min": 30, "tick_s": 60, "include_snippets": true}`. To stop the plugin, set `"enabled": false`.
- Each call to the host has a time limit of 10 s. A call that hangs cannot stop the next tick.

Privacy: the board and the `WATCHDOG:` messages contain snippets. One snippet is the last tool arguments of a session, for example a shell command (80 characters). The other is the end of its last text (120 characters). The plugin masks obvious secrets first: Bearer tokens, `key=value` pairs with a secret-like key, known token prefixes and URL passwords. This masking is a best effort. To keep all snippets out, set `"include_snippets": false`.

`subagent-cascade` keeps only the children whose `parentID` matches the session that it examines. After it interrupts the descendants, it waits a maximum of 2 s for their cancelled reports. Then it interrupts the orchestrator again, but only if these two conditions are true:

- A cancelled report from one of those workers woke the orchestrator.
- No user message came after that report.

A prompt that you send in that 2 s window, before the reports arrive, looks the same as that wake. Thus, the plugin stops it too. (The plugin API has no call that tells if a session is busy.)

ACTION dedupe continues to work after a plugin reload and after a restart. When you edit a plugin file, OpenCode reloads the module, and the module loses its memory. Thus, the source of truth is the transcript of `main`. The plugin also uses a deterministic synthetic message id (the child session and a hash of the normalised line). Core accepts a message with that id only one time.

## Known limits

- **Prompts control most of the behaviour.** The prompts ask for these behaviours, but nothing enforces them.
  - `main` stays silent about progress.
  - `main` sends one short acknowledgement.
  - `main` speaks as one assistant. It does not name workers.
  - `main` discusses first and dispatches only through the gate (see above). The gate, the keywords "discuss" and "swarm this", and the phases rule are prompt-only. `main` can edit files itself, so nothing stops it from doing larger work than the prompt allows.
  - The orchestrator and its workers follow the phases rule (investigate, decide and implement are separate briefs, and a worker that hits a surprise reports it instead of guessing). This is prompt-only too.
  - The orchestrator selects a worker model. (Its own model is enforced only if you set `orchestrator_pairs`: see [Optional: lock the orchestrator model](#optional-lock-the-orchestrator-model).)
  - The orchestrator sends the ACTION first.
  - The orchestrator dispatches first. It uses its own tools (read, grep, glob and one read-only `execute` get call) only after a worker reports. Nothing blocks its other `execute` calls.
  - The `SERVICES:` rule is prompt-only. It sends a worker to the MCP, skill or CLI of a named product before the browser.
  - The wording "failed" and "I could not verify X" is prompt-only, in `main` and in the orchestrator. The rule that `main` quotes no tool errors is also prompt-only.
  - The rule "no offer instead of a read-only check" is prompt-only, in `main` and in the orchestrator (see the changelog). A model can still answer one part and offer the rest.

  These behaviours can change between runs. For example, a final report can repeat what a sent ACTION asks for.
- **Worker rules and the watchdog are prompts.** The orchestrator prompt tells each worker to keep a time budget, to write `PROGRESS:` lines, to wrap waits in `timeout` and to never use `pgrep -f` or `pkill -f` to wait. The `main` prompt tells `main` to run `swarm-status`, `pr-board` and `swarm-abort`. It also tells `main` to act on a `WATCHDOG:` line only when the stuck session is an orchestrator. If a worker is stuck, its orchestrator acts and `main` writes nothing. Nothing enforces these rules. A model can ignore them.
- **Orchestrator lock limits** (only if `models.json` has `orchestrator_pairs`). `experimental.model.resolve` is an experimental hook. The plugin registers it when it starts, so a restart is needed after you add the first pairs. The lock does not cover the `title` and `generate` requests of an orchestrator session (no tools, not the agent loop). It does not cover `main`: its model is your choice. It cannot move a session on another provider to the provider of the default pair: such a session fails instead. A session that runs now keeps its model until its next request; a new install needs a new session.
- **The orchestrator context grows.** The orchestrator session lives as long as the main session, so its context grows with each division. OpenCode compacts it when it is full.
- **Experimental flag.** `subagent_depth` is an experimental key. Its function or name can change. Its default is 2 since v2.6.0. The installer still writes it, so that the tree does not depend on the default.
- **Codemode `agent()` and `llm()` skip the worker allowlist.** The worker check runs only on the subagent tool. (The optional orchestrator lock covers `agent()` through `experimental.model.resolve`.) This is important only if the codemode agents flag is on. A permission rule cannot restrict them without a full deny of `execute`, and the orchestrator needs `execute` to read back results.
- **Why a worker cannot start a subagent.** The depth limit stops it. Since v2.6.0 the built-in `general` agent may start subagents, so the permissions of the built-in agents are not the reason. With depth 2, the call of a worker fails with "Subagent depth limit reached".
- **Automations deny subagents** (`core/src/automation.ts` gives an unattended `subagent` deny). Thus, unattended automation runs cannot use this setup.
- **An interrupt of an idle `main` does not get to the workers.** Interrupt the orchestrator, or stop `opencode run`.
- **Browser tools** come from an attached desktop app. Subagents get these tools only while the app is attached. Headless `opencode run` does not have them.
- **Restart dedupe** has unit tests. We also did a live test of a plugin reload. We did not test a full server restart.
- **Cascade re-interrupt window.** After the workers stop, `subagent-cascade` interrupts the orchestrator one more time, but only if a cancelled worker report woke it. A prompt that you send in the 2 s window, before those reports arrive, can also stop. This race condition is still open.
- **A re-install changes the format.** A re-install can change values that are already in `opencode.json`. Then it writes the file again with the same indent. A first install on a file without conflicts only adds keys.
- **Uninstall keeps the backups.** The `*.bak-swarm-delegation-*` files stay next to `opencode.json`. You must delete them yourself.
- **The one-pager is an HTML file that you download.** GitHub shows its source, not the page. Download `docs/one-pager.html` and open it in a browser.
- **The prompt menu can become old.** An edit to `models.json` changes the allowlist immediately. The menu in the orchestrator prompt changes only when you run the installer again.
- **OpenCode internals can change.** The source references in this file are for v2.4.5, except the depth ones (v2.6.1). See [Stability](#stability).
- **Auto-answer: the match is a model decision.** The model of `main` decides if a rule matches an ACTION. Code checks only the mode, the rule id, the answer text, the hard-stop patterns, the compound guard, the rule limits (`must_match`, `scope`, `max_uses`, `max_per_session`) and one answer for each ACTION. A rule with a broad `when` text can match a question that you did not mean. Start in dry-run and read the log.
- **Auto-answer: the dry-run log needs the exact line.** The plugin logs a dry-run decision only when `main` writes `I would answer: <answer> (rule <id>)`. If `main` writes the line in a different form, the log has no record for it. The log also has no record for a line with no ACTION report before it, or for a rule that is not active.
- **Auto-answer: `sent` is written before the call runs.** The plugin writes `"sent": true` when it lets the call through. If the call fails after that, the record still says `true`.
- **Auto-answer: the answer call is visible as tool input.** The prompt of the call is `AUTO-ANSWER rule <id>: <answer>`. A tool view in the TUI can show it.

## Stability

This project is tested on OpenCode v2.6.1 (newest checked: v2.6.3). It imports nothing from OpenCode: the plugins use the `ctx` object that the host gives them. Thus, a change in OpenCode shows at run time, not at build time. This table lists the OpenCode surfaces that this project uses.

| Surface | Status | Upgrade risk | Canary test |
|---|---|---|---|
| Plugin: default export `{ id, setup(ctx) }`, load from `plugins/`, `session.context/get/interrupt/synthetic`, `session.hook("context")`, `tool.hook("execute.before")`, `event.subscribe` | stable and documented | Low. Each plugin checks for a missing hook and writes a warning | Live cases 06 and 16; `./install.sh --check` |
| Throw in `execute.before` refuses a tool call | not documented but used by OpenCode's own code | Low. If it changes, a refused call runs | Live case 06 |
| Session hook `experimental.idle` (`orchestrator-quiet`) | experimental | High. OpenCode does not check hook names: a removed or renamed hook gives no error. The orchestrator then goes idle while workers run, and `main` gets progress-only text. The plugin warns only if the host has no session hook at all | Live case 02 |
| `ctx.session.wait` (`orchestrator-quiet`, `subagent-cascade`) | experimental | Medium. A missing method stops the hold and the cascade wait | Live cases 02 and 09 |
| Session hook `experimental.model.resolve` (orchestrator lock) | experimental | Medium. The lock falls back to the check at call time | Live case 18 |
| `experimental.subagent_depth` | experimental | Medium. The default is already 2, so a removed key keeps depth 2 | Live case 10; `./install.sh --check` |
| Wake-up text `<background-result kind="subagent" ...>` and the metadata `childID` | not documented but used by OpenCode's own code | Medium. ACTION relay and the dedupe of `orchestrator-quiet` can find no match | Live cases 01, 02 and 15 |
| `OPENCODE_CONFIG_DIR`, `--format json` event shapes, the SQLite tables of the live test helpers | not documented but used by OpenCode's own code | Medium for the first two, high for the tables (live tests only: the plugins and `bin/` do not read the database) | Any live case: it fails if the helpers find no root session or no tool calls |
| HTTP `/api/session/*` (`swarm-status`, `swarm-abort`) | experimental | Medium. The session list of `swarm-status` can be empty | `swarm-status` while a task runs; live case 09 |
| HTTP `/api/experimental/job` (`swarm-status`, `swarm-abort --job`) | experimental | High. `swarm-status` prints one warning and shows sessions only; `swarm-abort --job` prints one error and exits 1 | `tests/installer/bin-api.sh`; `swarm-status` (look for the warning line) |

### After an OpenCode upgrade

1. Run `./install.sh --check`. It prints a warning when your `opencode --version` is not the tested version. It does not change the exit code.
2. Start a throwaway install (see [tests/live/README.md](tests/live/README.md)) and run live case 02 (`tests/live/02-action-mid-run.sh`). Case 02 is the canary for the `experimental.idle` hook. If it fails, the hook no longer runs, and ACTION relay while workers run is off. Check the server log for the line `[orchestrator-quiet] ... ACTION relay while workers run is off`: it shows only a host with no session hook.
3. Run live case 10 (depth) and, if you use the orchestrator lock, case 18.
4. Run `swarm-status --all` from a plain terminal while a task runs. A warning line about the job endpoint means that `/api/experimental/job` changed.

## Tests

```sh
bun test tests/unit            # unit tests: allowlist, ACTION dedupe, cascade, watchdog, auto-answer
bash tests/installer/smoke.sh  # install, idempotence, conflicts, JSONC, uninstall
bash tests/installer/hardening.sh  # installer audit cases: symlinks, rollback, manifest, flags, overlay, auto-answer
bash tests/installer/bin.sh    # bin/ install, no-clobber, --force, uninstall, --check (HOME is a temp dir)
bash tests/installer/autoanswer-digest.sh  # bin/autoanswer-digest on sample logs
bunx shellcheck install.sh tests/installer/*.sh tests/live/*.sh
tests/live/run-all.sh          # live cases, real LLM calls (see below); case 20 only with --with-opus-only
```

The live suite is in [tests/live](tests/live/README.md). It has one script for each case, a shared helper library, a runner, and a README with the requirements and the cost. It makes real LLM calls with `--auto` (approximately 1 to 4 minutes for each case). Thus, use a throwaway `OPENCODE_CONFIG_DIR`. The scripts refuse your real config, unless you set `SD_ALLOW_REAL_CONFIG=1`.

We ran the packaged scripts again on OpenCode 2.4.5. Cases 1, 2, 6, 7, 14 and 15 pass (case 7 is the smoke check for a trivial question). We checked the other 9 cases manually on an earlier development setup. We did not yet run them again with the scripts.

The table lists the 23 cases. If a case failed during development, the note tells what we fixed. "Scripted run: pass" identifies the cases that we ran again with the packaged scripts. The 23 cases are 14 scripted (1, 2, 6, 7, 14, 15, 16, 17, 18, 19, 20, 21, 22 and 23) and 9 manual. Cases 21 and 22 are new. We ran each 3 times on OpenCode v2.6.1 with the orchestrator on `claude-agent/sonnet#medium`: 3 of 3 pass. Case 8 also passes 3 of 3 with the new rule. Case 17 is new. We ran it once each on OpenCode 2.5.1 (not 2.4.5), in a throwaway install. With `sonnet` as `main` it passes. With `haiku` as `main` it fails: `main` ran the check, but then wrote "I haven't checked what reads the installed copy", which the case counts as an offer. A small model can ignore the rule (see "Known limits").

| # | Case | Notes |
|---|---|---|
| 1 | Happy path, 3 units | Fixed: orchestrator shell denied, one worker per unit. Scripted run: pass |
| 2 | ACTION mid-run | Fixed: main relays actions without status. Scripted run: pass |
| 3 | Two ACTIONs | Fixed: send every new ACTION, not only the ACTIONs of the last turn |
| 4 | Answer to ACTION | Same orchestrator session, work continues |
| 5 | Worker failure | Clean report, no hang |
| 6 | Forbidden model | Blocked by the allowlist, or refused by main before any call. Main says that the model is not allowed. Scripted run: pass |
| 7 | Trivial question | Answered directly, no tools. Scripted run: pass |
| 8 | Related and unrelated follow-up | Fixed: reuse through sessionID. An unrelated third request goes to the same orchestrator, as a new division (one orchestrator session, not two). Every prompt starts with "swarm this:", so the dispatch gate does not apply. `main` makes no edit, write or patch call. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 9 | Interrupt | Fixed: cascade plugin, workers stop in 0.2 s |
| 10 | Worker starts a subagent | The depth limit denies it cleanly |
| 11 | Long worker, 150 s | No progress leak, no timeout |
| 12 | Build agent starts general | Still works |
| 13 | ACTION dedupe across reload | Fixed: dedupe against the transcript of main and a synthetic id |
| 14 | Quick read-only lookup | `main` answers in one message with at least 1 tool call, and starts no orchestrator and no child session. Scripted run: pass |
| 15 | One voice | The text of `main` names no worker, no orchestrator and no session ID. Both outputs exist. Fixed: all tasks of a main session go to one orchestrator. Scripted run: pass |
| 16 | Auto-answer | Five subcases: dry-run, no matching rule, hard stop, auto and off. Run one with `tests/live/16-autoanswer.sh <subcase>`. Fixed: the settings go with each ACTION report, not at the end of the system prompt. Scripted run: pass, one run of each subcase |
| 17 | No offer instead of a check | A question about the state of a thing gets the read-only check that completes the answer. No text says "I did not check X" or offers to check. Scripted run: pass with `sonnet` as `main`, fail with `haiku` (OpenCode 2.5.1) |
| 18 | Orchestrator lock | The orchestrator runs only on one of the three allowed pairs. Scripted run: pass (OpenCode 2.5.1) |
| 19 | Discuss first | An under-specified request gets a question and no edit; "discuss:" gets no file; a settled request is dispatched. Scripted run: pass in two runs (OpenCode 2.5.1, orchestrator on `claude-agent/opus#xhigh`). With the orchestrator on `claude-agent/sonnet#medium`: 2 of 5 runs before the last prompt fix, 2 of 2 after it, and 3 of 3 in the final gate |
| 20 | Phases | The first worker only investigates, a later `general` worker implements. Advanced, Opus-only: a default `run-all.sh` skips it. Scripted run: pass, 2 of 2 runs with the orchestrator on `claude-agent/opus#xhigh` (OpenCode 2.5.1). With the orchestrator on `claude-agent/sonnet#medium`: 0 of 5 runs, and 0 of 2 after the last prompt fix. The orchestrator put investigate and implement into one brief |
| 21 | Two tasks, one orchestrator | One "swarm this:" request with two unrelated tasks gives exactly one orchestrator session, workers for both divisions, and one final result that covers both. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 22 | Second request, same orchestrator | A second unrelated request in the same main session goes to the same orchestrator (same sessionID, no new orchestrator session). Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1), 3 of 3 runs |
| 23 | Finish the chain | A branch landing where the next steps are mechanical (rebase on the new main, fix stale text in a file the branch changes, re-run the check, fast-forward, push). The agents do them and report the result; main lists no `ACTION` for their own next steps and asks no question about them. Local bare repo, no network. Results: Sonnet orchestrator (`claude-agent/sonnet#medium`, OpenCode v2.6.1). On the prompts of `origin/main`, with no rule: 0 of 2 runs. With the rule as first written: 0 of 3 runs (main wrote stop conditions into the brief for the rebase and for the failed check). After the first wording fix: 1 of 3 runs. On the final prompts (two wording fixes): 3 of 3 runs |

## Credits

- A main and orchestrator setup that Ryan Vogel showed in a video gave the idea for this project. This project is independent. Ryan Vogel and the OpenCode team did not make it and do not endorse it.
- The idea for auto-answer comes from Director by David Ondrej (https://github.com/davidondrej/cloudroom). This project is not affiliated with it.
- Built on [OpenCode](https://opencode.ai).

## License

MIT. See [LICENSE](LICENSE).
