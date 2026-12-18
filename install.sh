#!/usr/bin/env bash
# Install the OpenCode main -> orchestrator -> workers system into an OpenCode config dir.
# Safe by default: backs up, never clobbers, shows a diff, supports --dry-run and --uninstall.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'USAGE'
Usage: ./install.sh [options]

  --dry-run                  Show the diff and the file plan. Write nothing.
  --check                    Read-only drift check. Compare the plugins, the bin commands, the main and
                             orchestrator agents (with overlay.json), models.json and watchdog.json with this
                             repo. Exit 0 when equal. Exit 1 and list the differences when not. Writes nothing.
                             When bun is on PATH, it also runs bin/autoanswer-lint on autoanswer.json. Its
                             findings are notes, not drift: they do not change the exit status.
                             Also prints a warning when `opencode --version` is not the tested version (the exit
                             code does not change; no message when opencode is not on PATH).
  --uninstall                Remove the items that this installer added (see swarm-delegation/manifest.json).
  --force                    Replace an existing main agent, orchestrator agent, edited plugin or edited bin
                             command. The installer keeps backups. --force also writes a read-only opencode.json, accepts model refs
                             that `opencode models` does not list, and skips the final y/N question.
  --no-default-agent         Deprecated, a no-op. The installer never sets default_agent. "build" stays the
                             default agent. Select "main" in the agent switcher to use swarm mode.
  --no-detect                Do not run `opencode models`. (That command loads plugins and can use the network.)
                             The installer then does not check model refs, and it has no list to select from.
  --bin-dir DIR              Where the bin/ commands go. Default: $SWARM_BIN_DIR. If that is not set and the
                             config dir is the default one: ${XDG_BIN_HOME:-~/.local/bin}. With another config
                             dir, the installer does not install the commands, unless you give this option.
  --no-bin                   Do not install the bin/ commands.
  --config-dir DIR           The config dir. Default: $OPENCODE_CONFIG_DIR. If that is not set:
                             ${XDG_CONFIG_HOME:-~/.config}/opencode.
  --models SPEC              The worker model list: "prov/model#low,high=use text;prov2/model2#low".
                             "#..." lists the efforts. "=..." (optional) tells the orchestrator when to use
                             the model. Put the cheapest model first.
  --models-file FILE         A models.json file (see config/models.example.json).
  --main-model REF[#EFFORT]  The model for the main agent. Default: your default model.
  --orchestrator-model REF[#EFFORT]
                             The model for the orchestrator agent. Default: your default model.
                             If models.json has "orchestrator_pairs", only one of those pairs is
                             allowed (also with --force) and the default is "orchestrator_default",
                             or the first pair.
  -h, --help                 Show this help.

Bin commands: the installer copies bin/* (swarm-status, swarm-abort, swarm-reap, pr-board) to the bin dir.
It replaces a file that an earlier run installed, or that equals an older release of this repo (a stale
copy). It never replaces another file (a local edit) without --force. Each replaced file gets a backup
(<name>.bak-swarm-delegation-<time>). --uninstall removes the commands that are still unchanged.

If you give no model flags and there is no models.json, the installer shows `opencode models` and asks.
The installer checks the model refs that you give (--models, --models-file, --main-model,
--orchestrator-model) against that list. It refuses unknown refs, unless you use --force.
It always refuses the placeholder providers from config/models.example.json (provider-a, provider-b).
On a terminal, the installer shows the diff and asks y/N before it writes. Without a terminal, it continues.

Local overlay (optional): put your own rules in <config dir>/swarm-delegation/overlay.json:
  {"main": "text", "orchestrator": "text"}
A value can also be a list of lines. The installer adds each text at the end of the system prompt of
that agent, under the heading "# Local rules". The overlay shows in the --dry-run diff. The installer
never writes or removes overlay.json, also not with --force or --uninstall. After you edit the file,
run install.sh again.

Auto-answer: <config dir>/swarm-delegation/autoanswer.json holds the rules that let main answer a
routine ACTION for you. If the file is missing, the installer creates it with mode "dry-run", no
active rules and two example rules that are not active. The installer never replaces or removes the
file, also not with --force or --uninstall. It also keeps the log, autoanswer.log.jsonl. The
installer refuses a file that is not valid JSON, that has an unknown "mode", or whose "rules" is not
a list. It warns about a rule that the plugin ignores. The plugin reads the file at each request:
after an edit, you do not run install.sh again.
USAGE
}

dry_run=0
uninstall=0
check=0
no_bin=0
bin_dir=""
force=0
detect=1
no_default_agent=0
cfg_dir=""
models=""
models_file=""
main_model=""
orch_model=""
have_main=0
have_orch=0

need_value() {
  if [ "$#" -lt 2 ] || [ -z "${2:-}" ]; then
    echo "install.sh: $1 must have a value" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --uninstall) uninstall=1 ;;
    --check) check=1 ;;
    --no-bin) no_bin=1 ;;
    --bin-dir) need_value "$@"; bin_dir="$2"; shift ;;
    --force) force=1 ;;
    --no-detect) detect=0 ;;
    --no-default-agent) no_default_agent=1 ;;
    --config-dir) need_value "$@"; cfg_dir="$2"; shift ;;
    --models) need_value "$@"; models="$2"; shift ;;
    --models-file) need_value "$@"; models_file="$2"; shift ;;
    --main-model) main_model="${2:-}"; have_main=1; shift ;;
    --orchestrator-model) orch_model="${2:-}"; have_orch=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) echo "install.sh: unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
  shift
done

if ! command -v python3 > /dev/null 2>&1; then
  echo "install.sh: python3 is necessary. Install python3, then run again." >&2
  exit 1
fi

if [ -z "$cfg_dir" ]; then
  if [ -n "${OPENCODE_CONFIG_DIR:-}" ]; then
    cfg_dir="$OPENCODE_CONFIG_DIR"
  else
    cfg_dir="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
  fi
fi
# Resolve to an absolute path without creating anything: --dry-run must leave no trace.
if [ -d "$cfg_dir" ]; then
  cfg_dir="$(cd -- "$cfg_dir" && pwd)"
else
  case "$cfg_dir" in
    /*) ;;
    *) cfg_dir="$PWD/$cfg_dir" ;;
  esac
fi

# The bin dir. With a custom config dir (tests, throwaway dirs) the commands are not installed unless a
# bin dir is given, so a throwaway install never writes to the real ~/.local/bin.
bin_note=""
if [ "$no_bin" -eq 1 ]; then
  bin_dir=""
  bin_note="not installed: --no-bin"
else
  [ -n "$bin_dir" ] || bin_dir="${SWARM_BIN_DIR:-}"
  if [ -z "$bin_dir" ]; then
    default_cfg="${XDG_CONFIG_HOME:-$HOME/.config}/opencode"
    if [ -d "$default_cfg" ] && [ "$(cd -- "$default_cfg" && pwd -P)" = "$(if [ -d "$cfg_dir" ]; then cd -- "$cfg_dir" && pwd -P; else echo "$cfg_dir"; fi)" ]; then
      bin_dir="${XDG_BIN_HOME:-$HOME/.local/bin}"
    else
      bin_note="not installed: the config dir is not the default one. Use --bin-dir DIR to install them."
    fi
  fi
  case "$bin_dir" in
    "" | /*) ;;
    *) bin_dir="$PWD/$bin_dir" ;;
  esac
fi
bin_args=()
[ -n "$bin_dir" ] && bin_args+=(--bin-dir "$bin_dir")
[ -n "$bin_note" ] && bin_args+=(--bin-note "$bin_note")

py_flags=()
if [ "$dry_run" -eq 1 ]; then py_flags+=(--dry-run); fi
if [ "$force" -eq 1 ]; then py_flags+=(--force); fi

if [ "$check" -eq 1 ]; then
  if [ "$uninstall" -eq 1 ] || [ "$force" -eq 1 ] || [ -n "$models$models_file$main_model$orch_model" ]; then
    echo "install.sh: --check only reads. Do not use it with --uninstall, --force or the model flags." >&2
    exit 2
  fi
  exec python3 -I "$ROOT/lib/install.py" check --cfg "$cfg_dir" --src "$ROOT" ${bin_args[@]+"${bin_args[@]}"}
fi

if [ "$uninstall" -eq 1 ]; then
  exec python3 -I "$ROOT/lib/install.py" uninstall --cfg "$cfg_dir" ${py_flags[@]+"${py_flags[@]}"}
fi

[ -n "$models_file" ] && [ ! -f "$models_file" ] && { echo "install.sh: --models-file: the file does not exist: $models_file" >&2; exit 2; }
[ -n "$models" ] && [ -n "$models_file" ] && { echo "install.sh: use --models or --models-file. Do not use the two flags together." >&2; exit 2; }

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

args=(install --cfg "$cfg_dir" --src "$ROOT" ${bin_args[@]+"${bin_args[@]}"})
[ -n "$models" ] && args+=(--models "$models")
[ -n "$models_file" ] && args+=(--models-file "$models_file")
[ "$no_default_agent" -eq 1 ] && args+=(--no-default-agent)
[ "$have_main" -eq 1 ] && args+=(--main-model "$main_model")
[ "$have_orch" -eq 1 ] && args+=(--orchestrator-model "$orch_model")

# `opencode models` loads plugins and may hit the network, so it only runs when its list is used:
# for the interactive picker, or to check model refs given on the command line. Never with --no-detect.
needs_list=0
if [ -n "$models" ] || [ -n "$models_file" ] || [ "$have_main" -eq 1 ] || [ "$have_orch" -eq 1 ]; then needs_list=1; fi
if [ -z "$models" ] && [ -z "$models_file" ] && [ ! -f "$cfg_dir/swarm-delegation/models.json" ]; then needs_list=1; fi
if [ "$detect" -eq 1 ] && [ "$needs_list" -eq 1 ]; then
  if command -v opencode > /dev/null 2>&1; then
    OPENCODE_CONFIG_DIR="$cfg_dir" opencode models > "$scratch/models.txt" 2> /dev/null || : > "$scratch/models.txt"
  else
    : > "$scratch/models.txt"
  fi
  args+=(--models-list "$scratch/models.txt")
fi

[ "$dry_run" -eq 1 ] || mkdir -p -- "$cfg_dir"

status=0
python3 -I "$ROOT/lib/install.py" "${args[@]}" ${py_flags[@]+"${py_flags[@]}"} || status=$?
if [ "$status" -eq 0 ] && [ "$dry_run" -eq 0 ]; then
  echo
  echo "To use it: OPENCODE_CONFIG_DIR=\"$cfg_dir\" opencode"
  echo "For your normal config dir: run 'opencode service restart' or restart the OpenCode app. Then start a new session."
  echo "build stays your default agent. Pick \"main\" in the agent switcher to use swarm mode."
  echo "You can edit the worker model list at any time: $cfg_dir/swarm-delegation/models.json (no restart is necessary)."
  echo "An edit does not change the prompt menu in opencode.json. To update the menu, run install.sh --models-file again."
fi
exit "$status"
