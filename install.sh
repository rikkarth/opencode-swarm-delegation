#!/usr/bin/env bash
# Install the OpenCode main -> orchestrator -> workers system into an OpenCode config dir.
# Safe by default: backs up, never clobbers, shows a diff, supports --dry-run and --uninstall.
set -euo pipefail

ROOT="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)"

usage() {
  cat <<'USAGE'
Usage: ./install.sh [options]

  --dry-run                  Show the diff and the file plan; write nothing.
  --uninstall                Remove what this installer added (tracked in swarm-delegation/manifest.json).
  --force                    Overwrite an existing agent main/orchestrator or edited plugin (backups are kept),
                             write a read-only opencode.json, accept model refs `opencode models` does not
                             list, and skip the final y/N question.
  --no-default-agent         Do not set default_agent: main stays something you pick, not your default.
                             experimental.subagent_depth is still set to 2.
  --no-detect                Never run `opencode models` (it loads plugins and may use the network). Model
                             refs are then not checked and there is no list to pick from.
  --config-dir DIR           Config dir. Default: $OPENCODE_CONFIG_DIR, else ${XDG_CONFIG_HOME:-~/.config}/opencode.
  --models SPEC              Worker model list: "prov/model#low,high=use text;prov2/model2#low".
                             "#..." lists efforts, "=..." (optional) tells the orchestrator when to use it.
                             List cheapest first.
  --models-file FILE         A models.json (see config/models.example.json).
  --main-model REF[#EFFORT]  Model for the main agent. Default: your default model.
  --orchestrator-model REF[#EFFORT]
                             Model for the orchestrator agent. Default: your default model.
  -h, --help                 This help.

With no model flags and no existing models.json, the installer lists `opencode models` and asks.
Model refs you pass (--models, --models-file, --main-model, --orchestrator-model) are checked against
that list; unknown ones are refused without --force. Placeholder providers from
config/models.example.json (provider-a, provider-b) are always refused.
On a terminal it shows the diff and asks y/N before writing; without one it just proceeds.
USAGE
}

dry_run=0
uninstall=0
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
    echo "install.sh: $1 needs a value" >&2
    exit 2
  fi
}

while [ "$#" -gt 0 ]; do
  case "$1" in
    --dry-run) dry_run=1 ;;
    --uninstall) uninstall=1 ;;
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
  echo "install.sh: python3 is required" >&2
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

py_flags=()
if [ "$dry_run" -eq 1 ]; then py_flags+=(--dry-run); fi
if [ "$force" -eq 1 ]; then py_flags+=(--force); fi

if [ "$uninstall" -eq 1 ]; then
  exec python3 -I "$ROOT/lib/install.py" uninstall --cfg "$cfg_dir" ${py_flags[@]+"${py_flags[@]}"}
fi

[ -n "$models_file" ] && [ ! -f "$models_file" ] && { echo "install.sh: --models-file not found: $models_file" >&2; exit 2; }
[ -n "$models" ] && [ -n "$models_file" ] && { echo "install.sh: use --models or --models-file, not both" >&2; exit 2; }

scratch="$(mktemp -d)"
trap 'rm -rf -- "$scratch"' EXIT

args=(install --cfg "$cfg_dir" --src "$ROOT")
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
  echo "Use it: OPENCODE_CONFIG_DIR=\"$cfg_dir\" opencode   (or, for your normal config dir, run 'opencode service restart' or restart the OpenCode app, then start a new session)"
  if [ "$no_default_agent" -eq 1 ]; then
    echo "default_agent was not set: pick the main agent yourself in OpenCode."
  fi
  echo "Edit the worker model list any time: $cfg_dir/swarm-delegation/models.json (no restart; the prompt menu in opencode.json is not regenerated, re-run install.sh --models-file to refresh it)."
fi
exit "$status"
