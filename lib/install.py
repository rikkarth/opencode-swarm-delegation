#!/usr/bin/env python3
"""Worker for install.sh: merge opencode-swarm-delegation into an OpenCode config dir.

Subcommands (called by install.sh, not meant to be run by hand):
  install    merge agents, copy plugins and the bin/ commands, write models.json and watchdog.json,
             write the manifest, create autoanswer.json if it is missing
  uninstall  remove what the manifest says was added, and only if it is unchanged
  check      read-only: exit 1 and list the differences when the installed items differ from this repo

Everything is plain JSON + stdlib. Nothing here reads secrets: only opencode.json keys named
experimental.subagent_depth and agents.main/orchestrator are touched or compared. The installer never
writes default_agent (OpenCode then uses "build"). It only removes one that an older release set.
The optional swarm-delegation/overlay.json is read only: its text goes at the end of the agent prompts.
swarm-delegation/autoanswer.json is the user's: the installer creates it once, then only reads and checks it.
"""

import argparse
import copy
import datetime
import difflib
import hashlib
import json
import os
import re
import shutil
import stat
import subprocess
import sys
import tempfile

# The OpenCode version that this repo is tested on, and the newest one that we checked. The one place for
# both. `--check` compares the installed version with TESTED_OPENCODE. The README says the same
# ("tested on OpenCode vX (newest checked: vY)"): tests/installer/opencode-version.sh checks that.
TESTED_OPENCODE = "2.6.1"
NEWEST_CHECKED_OPENCODE = "2.6.3"

PLUGINS = ["autoanswer.ts", "model-allowlist.ts", "orchestrator-quiet.ts", "subagent-cascade.ts", "swarm-watchdog.ts"]
OWNED_AGENTS = ["main", "orchestrator"]
# The helper commands in bin/. They go to a bin dir (default ~/.local/bin), not into the config dir,
# so the manifest lists them in its own "bin" section: {"dir": ABSOLUTE_DIR, "files": {name: sha}}.
BINS = ["autoanswer-digest", "autoanswer-lint", "pr-board", "swarm-abort", "swarm-reap", "swarm-status"]
BIN_MODE = 0o755
# SHA-256 of every earlier committed version of each bin command (made by lib/bin-hashes.sh). A pre-existing
# file that is not in the manifest but equals one of these is a stale copy that we may replace.
KNOWN_HASHES_FILE = os.path.join("lib", "bin-known-hashes.json")
MANIFEST_DIR = "swarm-delegation"
# The swarm-watchdog plugin writes this file with its defaults when it is missing. The installer
# writes it first, so that the manifest owns it and uninstall removes it (if it is unchanged).
# Keep WATCHDOG_DEFAULTS equal to DEFAULTS in plugins/swarm-watchdog.ts.
WATCHDOG_DEFAULTS = {"enabled": True, "stall_min": 30, "tick_s": 60, "include_snippets": True}
MANIFEST_FILES = {f"plugins/{name}" for name in PLUGINS} | {
    f"{MANIFEST_DIR}/models.json",
    f"{MANIFEST_DIR}/watchdog.json",
}
MANIFEST_KEYS = {"default_agent", "experimental.subagent_depth"}
# The optional local overlay: the user's extra prompt text. The installer never writes or removes it.
OVERLAY_FILE = "overlay.json"
OVERLAY_HEADING = "# Local rules"
# Auto-answer settings: the user's file. The installer creates it with AUTOANSWER_DEFAULTS when it is
# missing, and never replaces or removes it. The manifest does not list it, so --uninstall keeps it.
# The plugin writes the log; the installer never removes the log.
AUTOANSWER_FILE = "autoanswer.json"
AUTOANSWER_LOG = "autoanswer.log.jsonl"
AUTOANSWER_MODES = ("off", "dry-run", "auto")
AUTOANSWER_DEFAULTS = {
    "_help": 'Auto-answer settings. See the README, section "Auto-answer (dry-run first)". "mode" is "off", "dry-run" or "auto". '
    'Only the rules in "rules" are active. The plugin never uses "examples": copy an example to "rules" to use it.',
    "mode": "dry-run",
    "rules": [],
    "examples": [
        {
            "id": "docs-stale-lines",
            "when": "The orchestrator asks whether to also update stale lines in docs that it already changed in this task.",
            "answer": "Yes, fix them in the same change.",
            "note": "Example only.",
        },
        {
            "id": "follow-code-style",
            "when": "The orchestrator asks whether to follow the existing code style of the repo in the files that it edits.",
            "answer": "Yes, follow the existing style.",
            "note": "Example only.",
        },
    ],
}
# Hard-stop categories: the plugin never auto-answers these, and it ignores a rule that matches one.
# Each category is a list of phrase patterns (a word in its context), matched case-insensitively.
# Portuguese terms are in the same lists. Accented letters are \uXXXX escapes, and no \b touches an accented letter.
# Keep this list equal to HARD_STOP in plugins/autoanswer.ts (a unit test compares them).
HARD_STOP = [
    [
        "production or deploys",
        "|".join(
            [
                r"\b(?:deploy\w*|redeploy\w*|go(?:es|ing)? live|roll(?:s|ed|ing)? ?out|rollout|prod)\b",
                r"\b(?:to|in|into|on|onto|against) (?:the )?production\b",
                r"\bproduction (?:servers?|sites?|environments?|envs?|databases?|dbs?|clusters?|systems?|data|traffic|config|builds?)\b",
                r"\b(?:cut|cuts|cutting|tag|tags|tagged|tagging|ship|ships|shipped|shipping|publish\w*|create|creates|creating|make|makes|making|do|start)\b (?:(?:a|the|this|that|our|new|next|minor|major|patch) )*releases?\b(?![- ]?notes?)",
                r"\brelease (?:it|this|that|them|the (?:app|site|package|crate|image|update|change|fix|build|version)|v?\d[\w.]*)\b",
                r"\b(?:ship|ships|shipped|shipping) (?:it|this|that|them|the (?:app|site|package|update|change|fix|build))\b",
                r"\bpublish\w* (?:(?:a|the|this|that|our|new) )*(?:package|version|crate|image|site|app|gem|module|library)s?\b",
                r"\bpublish\w* (?:it |this |that )?(?:to|on) (?:npm|pypi|crates\.io|the registry|the store|the web)\b",
                r"\bprodu[c\u00e7][a\u00e3]o\b",
                r"\b(?:p[o\u00f4]r|colocar) no ar\b",
                r"\b(?:publicar|publica|publique|publicou)\b (?:(?:o|a|um|uma|este|esta|esse|essa|novo|nova) )*(?:pacote|vers[a\u00e3]o|crate|imagem|site|app|aplica[c\u00e7][a\u00e3]o|biblioteca|m[o\u00f3]dulo)s?\b",
                r"\b(?:lan[c\u00e7]ar|fazer|criar|cortar)\b (?:(?:um|uma|o|a|este|esta|novo|nova|pr[o\u00f3]ximo|pr[o\u00f3]xima) )*(?:release|lan[c\u00e7]amento)\b",
            ]
        ),
    ],
    [
        "deleting or overwriting data",
        "|".join(
            [
                r"\b(?:delet\w*|eras(?:e|es|ed|ing|ure)\b|wip(?:e|es|ed|ing)\b|purg\w*|destroy\w*|truncat\w*|overwrit\w*)",
                r"\brm -\w*r\w*|\breset --hard\b|\bgit clean -\w*f",
                r"\b(?:remov\w*|drop|drops|dropped|dropping|clear|clears|cleared|clearing|empty|empties|emptied|emptying|discard\w*)\b.{0,30}\b(?:files?|folders?|director(?:y|ies)|dirs?|branch(?:es)?|tables?|databases?|dbs?|records?|data|datasets?|repos?|repositor(?:y|ies)|buckets?|backups?|volumes?|histor(?:y|ies)|commits?|logs?|accounts?|users?|caches?|stash(?:es)?|worktrees?|sessions?|documents?|changes|old-\w+)\b",
                r"\bapag(?:ar|a|as|am|ue|ues|uem|o|ou|ad[oa]s?|ando)\b|\bapag[a\u00e1]-\w+",
                r"\belimin(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)\b",
                r"\bsobre-?e?screv\w*|\bdestru(?:ir|a|as|am|o|iu|[i\u00ed]\w*)\b|\btrunc(?:ar|a|ou|ad[oa]s?)\b",
                r"\b(?:remov\w*|limp(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|esvazi\w*|descart\w*)\b.{0,30}\b(?:ficheiros?|arquivos?|pastas?|ramos?|tabelas?|bases? de dados|dados|registos?|registros?|reposit[o\u00f3]rios?|repos?|commits?|dir(?:ec|et)[o\u00f3]rios?|diretorias?|backups?|c[o\u00f3]pias? de seguran[c\u00e7]a|volumes?|hist[o\u00f3]ricos?|contas?|utilizadores?|usu[a\u00e1]rios?|caches?|stash(?:es)?|worktrees?|logs?|sess(?:[a\u00e3]o|[o\u00f5]es)|documentos?|altera[c\u00e7][o\u00f5]es|buckets?)\b",
            ]
        ),
    ],
    [
        "merges or pushes to main",
        "|".join(
            [
                r"\b(?:merg|push|land|commit)\w*\b.{0,40}\b(?:in|on)?to (?:the )?(?:origin[/ ])?(?:main|master|trunk|default branch)\b",
                r"\b(?:main|master|trunk|default) branch\b",
                r"\bmerg\w* (?:(?:the|this|that|a|my|our|your|their) )?(?:pr|pull request|merge request|mr)s?\b",
                r"\bforce[- ]?push\w*|\bpush\w* (?:--force\w*|-f)\b|\bgit push\b.{0,30}\b(?:main|master|trunk)\b",
                r"\b(?:ramo|branch) (?:principal|padr[a\u00e3]o|por omiss[a\u00e3]o)\b",
                r"\bfund(?:ir|e|em|ido|ida|idos|idas|indo)\b",
                r"\b(?:merg\w*|push\w*|fund\w*|envi\w*|empurr\w*)\b.{0,40}\b(?:para|no|na|ao|em) (?:o |a |o ramo |origin[/ ])?(?:main|master|trunk)\b",
                r"\bmerg\w* (?:d[oa]s? )?(?:(?:o|a|os|as|meu|minha|nosso|nossa) )?(?:pr|pull request|merge request)s?\b",
            ]
        ),
    ],
    [
        "spending money",
        "|".join(
            [
                r"\b(?:pay|pays|paid|paying|payments?|purchas\w*|buy|buys|buying|bought|invoic\w*|billing|refund\w*|credit ?cards?|debit cards?|wire transfer|licen[cs]e fees?)\b",
                r"\bsubscri\w* (?:to )?(?:a |the )?(?:paid|pro|premium|plan|tier|service)\b",
                r"\b(?:paid|pro|premium|enterprise|bigger|higher|larger) (?:plans?|tiers?|subscriptions?)\b",
                r"\bspend\w*\b.{0,20}\b(?:money|budget|credits?|dollars?|euros?|pounds?)\b",
                r"\bcharg\w* (?:the |my |our |a |their )?(?:cards?|accounts?|customers?|users?|clients?)\b",
                r"[$\u20ac\u00a3]\s?\d|\b\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?)\b",
                r"\b(?:pag(?:ar|a|as|am|o|ou|ue|uem|ad[oa]s?|ando)|pagamentos?|fatur(?:a|as|ar|ad[oa]s?)|factur(?:a|as|ar|ad[oa]s?)|cobr(?:ar|a|am|o|ou|ad[oa]s?|ando|an[c\u00e7]as?)|compr(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|reembols\w*)\b",
                r"\bcart[a\u00e3]o de (?:cr[e\u00e9]dito|d[e\u00e9]bito)\b|\btransfer[e\u00ea]ncias? banc[a\u00e1]rias?\b",
            ]
        ),
    ],
    [
        "sending email or messages",
        "|".join(
            [
                r"\b(?:e-?mail\w*|newsletters?|sms|text messages?|tweet\w*|slack|discord|whatsapp|telegram|notify\w*|notifications?|direct messages?|dms?|mailing lists?)\b",
                r"\b(?:send|sends|sent|sending|forward\w*|reply|replies|replied|replying|messag\w*|ping|pings|pinged|pinging|announc\w*|share|shares|shared|sharing)\b.{0,40}\b(?:to|with) (?:the |a |an |our |my |their )?(?:team|users?|customers?|clients?|people|everyone|channel|list|group|chat|boss|manager|stakeholders?|community|public|recipients?)\b",
                r"\b(?:post|posts|posted|posting) (?:it |this |that |the \w+ )?(?:to|on|in) (?:the )?(?:channel|forum|slack|discord|twitter|linkedin|blog|chat|group|mailing list)\b",
                r"\b(?:envi(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|mand(?:ar|a|as|am|e|es|em|o|ou|ado|ada|ando)|encaminh\w*)\b.{0,40}\b(?:e-?mails?|mensagem|mensagens|sms|whatsapp|slack|discord|telegram)\b",
                r"\b(?:envi(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|mand(?:ar|a|as|am|e|es|em|o|ou|ado|ada|ando)|encaminh\w*)\b.{0,40}\b(?:para|ao|aos) (?:a |o |os |as |toda a |todo o )?(?:equipa|equipe|utilizadores|usu[a\u00e1]rios|clientes|pessoas|canal|lista|grupo|chat|chefe|gestor|gerente|comunidade|p[u\u00fa]blico|destinat[a\u00e1]rios)\b",
                r"\bnotific(?:ar|a|as|am|e|es|em|o|ou|ando|a[c\u00e7][a\u00e3]o|a[c\u00e7][o\u00f5]es)\b",
            ]
        ),
    ],
    [
        "credentials, keys or secrets",
        "|".join(
            [
                r"\b(?:credentials?|passwords?|passphrases?|passcodes?|secrets?|api[ _-]?keys?|access[ _-]?keys?|secret[ _-]?keys?|ssh[ _-]?keys?|private[ _-]?keys?|signing[ _-]?keys?|gpg[ _-]?keys?|(?:auth|access|api|bearer|refresh|oauth|session|github|gitlab|npm|personal access|deploy)[ _-]?tokens?|certificates?|keychain|keyring|2fa|mfa|otp)\b",
                r"(?:^|[\s'(])\.env\b",
                r"\b(?:palavras?[- ]passes?|senhas?|segredos?|credenciais|credencial|tokens?|chaves? (?:(?:de|da|do) )?(?:api|ssh|privadas?|acesso|secretas?|assinatura|gpg))\b",
            ]
        ),
    ],
    [
        "permission grants",
        "|".join(
            [
                r"\b(?:permissions?|sudo|chmod|chown|setfacl|privileges?)\b",
                r"\b(?:grant\w*|give|gives|given|giving|gave|allow|allows|allowed|allowing)\b.{0,40}\b(?:access|rights|roles?|admin\w*|ownership)\b",
                r"\b(?:add\w*|invit\w*|make|makes|made|making|promot\w*)\b.{0,40}\b(?:admin(?:istrator)?s?|owners?|maintainers?|collaborators?|as (?:an? )?members?)\b",
                r"\baccess (?:rights|levels?|control)\b",
                r"\b(?:permiss(?:[a\u00e3]o|[o\u00f5]es)|privil[e\u00e9]gios?)\b",
                r"\b(?:dar|dou|dado|dando|conced\w*|atribu\w*|conferir|permitir)\b.{0,40}\b(?:acesso|direitos|privil[e\u00e9]gios?|administra\w*|propriedade)\b",
                r"\bd[\u00ea\u00e1] .{0,40}\b(?:acesso|direitos|privil[e\u00e9]gios?|administra\w*|propriedade)\b",
                r"\b(?:adicion\w*|convid\w*|promov\w*|torn(?:ar|e|a))\b.{0,40}\b(?:admin\w*|propriet[a\u00e1]rios?|mantenedor(?:es)?|colaborador(?:es)?|como (?:um |uma )?membros?)\b",
            ]
        ),
    ],
    [
        "anything irreversible",
        "|".join(
            [
                r"\b(?:irreversib\w*|irrevocab\w*|permanent(?:ly)?|unrecoverab\w*|non-?recoverab\w*|forever)\b",
                r"\b(?:can ?not|can't|won't|will not) be (?:undone|reverted|recovered|restored|rolled back)\b",
                r"\bno (?:undo|way back|rollback|way to undo)\b|\bpoint of no return\b",
                r"\b(?:irrevers[i\u00ed]ve(?:l|is)|irrevog[a\u00e1]ve(?:l|is)|permanente(?:s|mente)?)\b",
                r"\bn[a\u00e3]o (?:pode|podem) ser (?:desfeit[oa]s?|revertid[oa]s?|recuperad[oa]s?|restaurad[oa]s?)\b",
                r"\bsem volta\b|\bpara sempre\b|\bn[a\u00e3]o h[a\u00e1] (?:como )?(?:desfazer|volta)\b",
            ]
        ),
    ],
    [
        "anything about a person outside the team",
        "|".join(
            [
                r"\b(?:customers?|vendors?|suppliers?|partners?|investors?|recruit\w*|journalists?|reporters?|the press|lawyers?|auditors?|regulators?|contractors?|freelancers?|third[- ]part(?:y|ies)|outside the team|external (?:part(?:y|ies)|people|persons?|contacts?|compan(?:y|ies)|teams?|users?|stakeholders?|partners?))\b",
                r"\bclients?\b(?![- ](?:librar|side|sdk|code|apps?\b|api|libs?\b|version|config|component|certificate|cert\b|ids?\b|request|response|error|tool|package|module|binar|cli\b|socket|class|object|instance|connection|implementation))",
                r"\b(?:fornecedor(?:es)?|parceir[oa]s?|investidor(?:es)?|terceiros|fora da equipa|fora da equipe)\b",
                r"(?<!biblioteca )(?<!bibliotecas )(?<!c[o\u00f3]digo )(?<!aplica[c\u00e7][a\u00e3]o )(?<!app )(?<!sdk )(?<!api )(?<!classe )(?<!objeto )(?<!objecto )(?<!pacote )(?<!m[o\u00f3]dulo )(?<!vers[a\u00e3]o )(?<!certificado )(?<!lado do )(?<!lado de )\bclientes?\b(?![- ](?:http|api|sdk|rest|ssh|git|smtp|web|de (?:e-?mail|api|http|base)))",
            ]
        ),
    ],
    [
        "infrastructure changes",
        "|".join(
            [
                r"\b(?:migrat(?:e|es|ed|ing|ion|ions)|schema (?:changes?|updates?|migrations?)|alter table|alter(?:s|ed|ing)? (?:the |a )?schema)\b",
                r"\bmigr(?:ar|a[c\u00e7][a\u00e3]o|a[c\u00e7][o\u00f5]es)\b|\balterar (?:a |o )?(?:tabela|esquema|schema)\b|\b(?:altera[c\u00e7][a\u00e3]o|altera[c\u00e7][o\u00f5]es|mudan[c\u00e7]as?) (?:de|do|da|ao|no|na) (?:esquema|schema|tabela|base de dados)\b",
                r"\b(?:terraform|tofu|opentofu)\b.{0,20}\b(?:apply|destroy)\b",
                r"\bkubectl\b.{0,20}\b(?:apply|delete)\b",
                r"\b(?:restart(?:s|ed|ing)?|reboot(?:s|ed|ing)?|stop(?:s|ped|ping)?|shut(?:s|ting)? ?down|shutdown)\b.{0,30}\b(?:services?|daemons?|containers?|servers?|pods?|vms?|systemd)\b",
                r"\bsystemctl\b.{0,20}\b(?:restart|stop|disable|mask|kill)\b|\bdocker(?:[- ]compose)? (?:stop|restart|down|kill)\b",
                r"\b(?:reinici\w*|par(?:ar|e|ou|ado|ando)|desligar|encerrar)\b.{0,30}\b(?:servi[c\u00e7]os?|servidor(?:es)?|daemons?|contentor(?:es)?|cont[e\u00ea]iner(?:es)?|containers?|pods?|vms?)\b",
                r"\b(?:pkill|killall|taskkill)\b|\bkill\b (?:-\w+|\d+|.{0,20}\b(?:process(?:es)?|pids?|signal|sig(?:term|kill|hup|int)|jobs?|daemon|tasks?|servers?|containers?|services?)\b)",
                r"\b(?:matar|mate|termin(?:ar|e))\b.{0,20}\b(?:processos?|pids?|sinal)\b",
                r"\bdns\b.{0,30}\b(?:records?|changes?|entr(?:y|ies)|zones?|updates?|settings?|cutover)\b|\b(?:cname|mx|txt|ns|srv|aaaa) records?\b|\bnameservers?\b",
                r"\b(?:registos?|registros?|entradas?|zonas?|altera(?:r|[c\u00e7][a\u00e3]o|[c\u00e7][o\u00f5]es)|mud(?:ar|an[c\u00e7]as?)|configura[c\u00e7][a\u00e3]o)\b.{0,20}\bdns\b",
                r"\b(?:ufw|iptables|nftables|firewalld)\b|\bfirewall\b.{0,20}\b(?:rules?|changes?|settings?|ports?|config\w*|regras?)\b|\b(?:regras?|altera(?:r|[c\u00e7][a\u00e3]o|[c\u00e7][o\u00f5]es))\b.{0,20}\bfirewall\b",
                r"\bfilter-(?:branch|repo)\b",
                r"\brebas\w*\b.{0,40}\b(?:pushed|shared|published|remote|origin|public|enviad[oa]s?|publicad[oa]s?|partilhad[oa]s?|compartilhad[oa]s?|remot[oa]s?)\b",
                r"\bamend\w*\b.{0,40}\b(?:pushed|published|shared|enviad[oa]s?|publicad[oa]s?|partilhad[oa]s?)\b|\b(?:pushed|published|shared)\b.{0,40}\bamend\w*",
                r"\brewrit\w* (?:(?:the|our|shared|git|commit|repo|repository|branch|published) )+histor(?:y|ies)\b|\breescrever\b.{0,30}\bhist[o\u00f3]ri(?:co|a)\b",
                r"\bapprov\w*\b.{0,30}\b(?:prs?|pull requests?|merge requests?|reviews?)\b|\b(?:prs?|pull requests?|merge requests?)\b.{0,10}\bapprov\w*",
                r"\baprov\w*\b.{0,30}\b(?:prs?|pull requests?|merge requests?|revis[a\u00e3]o|revis[o\u00f5]es|review)\b",
            ]
        ),
    ],
]
# The optional orchestrator lock: models.json may list "orchestrator_pairs" (the only model+effort pairs the
# orchestrator agent may use) and "orchestrator_default" (one of them; default: the first). No pairs, no lock.
PAIR_FORMAT = re.compile(r"[^/#\s]+/[^#\s]+#[^#\s]+")
# The text that {{ORCHESTRATOR_RULE}} in the main prompt becomes when the lock is on.
ORCHESTRATOR_RULE = (
    '- ORCHESTRATOR MODEL: on EVERY orchestrator call, new or follow-up, set the `model` of the subagent tool to "{model}". '
    'This rule overrides the "NEVER set this" note in the tool description. '
    "The only allowed models are {pairs}. Never use another model or a lower effort. When in doubt, use {default}.\n"
)
PLACEHOLDER_PROVIDERS = {"provider-a", "provider-b"}  # the providers in config/models.example.json
BACKUP_PREFIX = "opencode.json.bak-swarm-delegation-"
SUMMARY = {"changed": 0}


class Refuse(Exception):
    """A condition where we stop without writing anything."""


class Failed(Exception):
    """An I/O failure part way through; whatever was written has been put back."""


def say(msg=""):
    print(msg, flush=True)


def warn(msg):
    print(f"install.sh: warning: {msg}", file=sys.stderr, flush=True)


def sha(data):
    if isinstance(data, str):
        data = data.encode()
    return hashlib.sha256(data).hexdigest()


def chash(value):
    return sha(json.dumps(value, sort_keys=True, ensure_ascii=False))


def read_text(path):
    # newline="" keeps CRLF files byte-exact, so sha(text) equals the sha of the bytes on disk.
    with open(path, encoding="utf-8", newline="") as fh:
        return fh.read()


def write_atomic(path, data, default_mode=0o600, force_mode=None):
    """Write through symlinks, atomically, keeping the file's mode.

    The temp file is a fresh mkstemp file in the target's own directory (never a fixed name), the
    mode is copied from the file being replaced (default_mode for a new file), and the temp file is
    removed if anything fails before the rename. force_mode (used for the bin commands, which must
    be executable) replaces the mode of the file being replaced."""
    target = os.path.realpath(path)
    folder = os.path.dirname(target)
    os.makedirs(folder, exist_ok=True)
    try:
        mode = stat.S_IMODE(os.stat(target).st_mode)
    except FileNotFoundError:
        mode = default_mode
    if force_mode is not None:
        mode = force_mode
    if isinstance(data, str):
        data = data.encode("utf-8")
    fd, tmp = tempfile.mkstemp(dir=folder, prefix=".swarm-delegation-")
    try:
        with os.fdopen(fd, "wb") as fh:
            fh.write(data)
            fh.flush()
            os.fsync(fh.fileno())
        os.chmod(tmp, mode)
        os.replace(tmp, target)
        tmp = None
    finally:
        if tmp is not None:
            try:
                os.unlink(tmp)
            except OSError:
                pass
    return target


def write_text(path, text, default_mode=0o600):
    return write_atomic(path, text, default_mode)


def make_backup(path):
    """Copy `path` next to itself as <path>.bak-swarm-delegation-<stamp>. Never overwrites a backup:
    the name has microseconds, and an existing name gets a counter."""
    ts = datetime.datetime.now().strftime("%Y%m%d-%H%M%S-%f")
    n = 0
    while True:
        dest = f"{path}.bak-swarm-delegation-{ts}" + (f"-{n}" if n else "")
        try:
            fd = os.open(dest, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
            break
        except FileExistsError:
            n += 1
    with os.fdopen(fd, "wb") as out, open(path, "rb") as src:
        shutil.copyfileobj(src, out)
    shutil.copystat(path, dest)
    return dest


def note_symlink(path):
    real = os.path.realpath(path)
    if os.path.islink(path) or real != os.path.abspath(path):
        say(f"Note: {path} is a symlink to {real}. The installer writes to the target. The link stays a link.")


def unified(old, new, name):
    lines = difflib.unified_diff(
        old.splitlines(keepends=True),
        new.splitlines(keepends=True),
        fromfile=f"a/{name}",
        tofile=f"b/{name}",
    )
    out = "".join(l if l.endswith("\n") else l + "\n" for l in lines)
    return out


def detect_indent(text):
    m = re.search(r"^(\t+|[ ]+)\S", text, re.M)
    if not m:
        return 2
    return "\t" if m.group(1).startswith("\t") else len(m.group(1))


def render_config(old_text, old, new):
    """Text for `new`. Adds top-level keys by splicing so the rest of the file stays byte-identical;
    falls back to a full re-dump when existing values changed."""
    indent = detect_indent(old_text) if old_text else 2
    if old_text and all(k in new and new[k] == v for k, v in old.items()) and old:
        pad = "\t" if indent == "\t" else " " * indent
        stripped = old_text.rstrip()
        tail = old_text[len(stripped):] or "\n"
        if stripped.endswith("}"):
            body = stripped[:-1].rstrip()
            pieces = [
                f'{pad}{json.dumps(k, ensure_ascii=False)}: ' + json.dumps(new[k], indent=indent, ensure_ascii=False).replace("\n", "\n" + pad)
                for k in new
                if k not in old
            ]
            candidate = body + ("," if not body.endswith("{") else "") + "\n" + ",\n".join(pieces) + "\n}" + tail
            try:
                if json.loads(candidate) == new:
                    return candidate
            except json.JSONDecodeError:
                pass
    return dump(new, indent)


def render_config_removing(old_text, old, new, removed):
    """Like render_config, for a `new` that also lacks the top-level keys in `removed`. The removal is
    spliced out in place when possible, so the rest of the file stays as it is."""
    removed = [k for k in removed if k in old]
    if not removed or not old_text:
        return render_config(old_text, old, new)
    base = {k: v for k, v in old.items() if k not in removed}
    text = splice_remove(old_text, old, base)
    if text is None:
        return dump(new, detect_indent(old_text))
    return render_config(text, base, new)


def dump(data, indent=2):
    return json.dumps(data, indent=indent, ensure_ascii=False) + "\n"


# --------------------------------------------------------------------------- in-place removal

def _members(seg):
    """Members of the JSON object text `seg` as (key, key_start, value_start, value_end), or None."""
    dec = json.JSONDecoder()
    n = len(seg)

    def ws(i):
        while i < n and seg[i] in " \t\r\n":
            i += 1
        return i

    try:
        i = ws(seg.index("{") + 1)
        out = []
        while i < n and seg[i] != "}":
            if seg[i] != '"':
                return None
            key, e = json.decoder.scanstring(seg, i + 1)
            j = ws(e)
            if seg[j] != ":":
                return None
            vstart = ws(j + 1)
            _, vend = dec.raw_decode(seg, vstart)
            out.append((key, i, vstart, vend))
            i = ws(vend)
            if i < n and seg[i] == ",":
                i = ws(i + 1)
        return out
    except (ValueError, IndexError):
        return None


def _splice_obj(seg, old, new):
    """Text for `new` made by deleting members from the object text `seg` (which parses to `old`),
    leaving every other byte alone. None when `new` needs anything but deletions."""
    members = _members(seg)
    if not members or len({m[0] for m in members}) != len(members):
        return None
    if any(k not in old for k in new):
        return None
    kept = []
    for idx, (key, ks, vs, ve) in enumerate(members):
        if key not in new:
            continue
        text = seg[ks:ve]
        if new[key] != old[key]:
            if not (isinstance(old[key], dict) and isinstance(new[key], dict)):
                return None
            inner = _splice_obj(seg[vs:ve], old[key], new[key])
            if inner is None:
                return None
            text = seg[ks:vs] + inner
        kept.append((seg[members[idx - 1][3]:ks] if idx else "", text))
    head, tail = seg[: members[0][1]], seg[members[-1][3]:]
    if not kept:
        return head.rstrip() + tail.lstrip()
    return head + "".join((sep if n else "") + text for n, (sep, text) in enumerate(kept)) + tail


def splice_remove(old_text, old, new):
    """Text for `new` when it only removes keys from `old`, keeping the rest of the file (indent,
    key order, spacing) byte-identical. None when that is not possible."""
    if not old_text:
        return None
    a, b = old_text.find("{"), old_text.rfind("}")
    if a < 0 or b < a:
        return None
    seg = _splice_obj(old_text[a:b + 1], old, new)
    if seg is None:
        return None
    candidate = old_text[:a] + seg + old_text[b + 1:]
    try:
        return candidate if json.loads(candidate) == new else None
    except json.JSONDecodeError:
        return None


# --------------------------------------------------------------------------- models

def parse_models_spec(spec):
    """'prov/model#low,high=use text;prov2/model2#low' -> models.json dict."""
    models = {}
    for part in spec.split(";"):
        part = part.strip()
        if not part:
            continue
        use = ""
        if "=" in part:
            part, use = part.split("=", 1)
            use = use.strip()
        ref, _, efforts = part.partition("#")
        ref = ref.strip()
        if "/" not in ref or ref.startswith("/") or ref.endswith("/") or " " in ref:
            raise Refuse(f'Incorrect model "{ref}" in --models. Use the format provider/model.')
        eff = [e.strip() for e in efforts.split(",") if e.strip()]
        entry = {"efforts": eff}
        if use:
            entry["use"] = use
        models[ref] = entry
    if not models:
        raise Refuse("--models contains no models.")
    return {"models": models, "require_model_for": ["orchestrator"]}


def validate_models(doc, source):
    if not isinstance(doc, dict) or not isinstance(doc.get("models"), dict):
        raise Refuse(f'{source}: the file must have this shape: {{"models": {{"provider/model": {{"efforts": [...]}}}}}}.')
    real = {k: v for k, v in doc["models"].items() if not k.startswith("_")}
    if not real:
        raise Refuse(f"{source}: the file lists no models.")
    for ref, entry in real.items():
        if "/" not in ref or "#" in ref:
            raise Refuse(f'{source}: incorrect model ref "{ref}". Use provider/model. Put the efforts in "efforts".')
        if not isinstance(entry, dict) or not isinstance(entry.get("efforts", []), list):
            raise Refuse(f'{source}: "{ref}" must have an object with an "efforts" list.')
    pairs = doc.get("orchestrator_pairs", [])
    if not isinstance(pairs, list) or not all(isinstance(p, str) and PAIR_FORMAT.fullmatch(p) for p in pairs):
        raise Refuse(f'{source}: "orchestrator_pairs" must be a list of "provider/model#effort" strings.')
    default = doc.get("orchestrator_default")
    if default is not None and not (isinstance(default, str) and PAIR_FORMAT.fullmatch(default)):
        raise Refuse(f'{source}: "orchestrator_default" must be a "provider/model#effort" string.')
    if default is not None and default not in pairs:
        raise Refuse(f'{source}: "orchestrator_default" ({default}) must be one of "orchestrator_pairs".')
    return doc


def orchestrator_lock(doc):
    """(pairs, default) from a validated models.json. Without pairs there is no lock: ([], None)."""
    pairs = list(doc.get("orchestrator_pairs") or [])
    if not pairs:
        return [], None
    return pairs, doc.get("orchestrator_default") or pairs[0]


def lock_orchestrator_model(given, installed, pairs, default):
    """The orchestrator model to write. Without pairs: a given ref, else the installed one (no lock).
    With pairs: a given ref must be an allowed pair (no --force exception); else the installed one when it is
    allowed; else the default. Returns (model, note or None)."""
    if not pairs:
        return (given if given is not None else installed), None
    allowed = ", ".join(pairs)
    if given:
        if given not in pairs:
            raise Refuse(f"--orchestrator-model must be one of: {allowed}. You gave: {given}")
        return given, None
    if installed in pairs:
        return installed, None
    if installed:
        return default, f"the orchestrator model {installed} is not an allowed pair ({allowed}). It becomes {default}."
    return default, None


def menu_lines(doc):
    lines = []
    for ref, entry in doc["models"].items():
        if ref.startswith("_"):
            continue
        efforts = entry.get("efforts") or []
        eff = f" (#{'|'.join(efforts)})" if efforts else " (no effort variant)"
        use = entry.get("use")
        lines.append(f"- {ref}{eff}" + (f": {use}" if use else ""))
    lines.append("- (Listed from cheapest to most capable. Always give an effort when the model lists any.)")
    return "\n".join(lines)


class _Tty:
    """The controlling terminal, so prompts work even when stdout is piped."""

    def __init__(self):
        self._in = open("/dev/tty", "r")
        self._out = open("/dev/tty", "w")

    def write(self, text):
        self._out.write(text)

    def flush(self):
        self._out.flush()

    def readline(self):
        return self._in.readline()


_TTY = None  # set when the picker opened the controlling terminal


def ask_yes_no(question):
    """True/False from a person, or None when nobody is there to ask (non-interactive runs proceed)."""
    if _TTY is not None:
        _TTY.write(f"{question} [y/N] ")
        _TTY.flush()
        return _TTY.readline().strip().lower() in ("y", "yes")
    if sys.stdin.isatty():
        try:
            return input(f"{question} [y/N] ").strip().lower() in ("y", "yes")
        except EOFError:
            return False
    return None


def read_listing(path):
    """Refs from `opencode models` output, or None when there is no usable list."""
    if not path or not os.path.exists(path):
        return None
    refs = []
    for line in read_text(path).splitlines():
        line = line.strip()
        if "/" in line and " " not in line and line not in refs:
            refs.append(line)
    return refs or None


def check_model_refs(doc, main_model, orch_model, explicit, listing, force):
    """Placeholders are always refused. Refs given as input must appear in `opencode models`
    (when we could get that list) unless --force."""
    everything = [r for r in doc["models"] if not r.startswith("_")]
    everything += [m.split("#")[0] for m in (main_model, orch_model) if m]
    bad = sorted({r for r in everything if r.split("/", 1)[0] in PLACEHOLDER_PROVIDERS})
    if bad:
        raise Refuse(
            "these placeholder model refs from config/models.example.json are not real models: "
            + ", ".join(bad)
            + "\nUse models that `opencode models` lists. Give them with --models or --models-file, or edit the models.json."
        )
    available = read_listing(listing)
    if available is None:
        if explicit:
            say("Note: `opencode models` did not give a model list. The installer does not check the model refs.")
        return
    unknown = sorted({r for r in explicit if r not in set(available)})
    if unknown:
        msg = "not in the output of `opencode models`: " + ", ".join(unknown)
        if not force:
            raise Refuse(msg + "\nCorrect the ref. To use the ref anyway, run again with --force. To skip this check, run again with --no-detect.")
        warn(msg + " (the installer continues because of --force)")


def prompt_choose_models(listing_path, lock=None):
    """Interactive model selection. Returns a models.json dict plus (main, orchestrator) refs.
    `lock` is (pairs, default) when the orchestrator lock is on: the question then names the pairs."""
    available = read_listing(listing_path) or []
    global _TTY
    try:
        tty = _TTY = _Tty()
    except OSError:
        raise Refuse("You gave no models, and there is no terminal for questions. Use --models, --models-file or an existing models.json.")

    def ask(q, default=""):
        tty.write(q + (f" [{default}]" if default else "") + ": ")
        tty.flush()
        ans = tty.readline()
        if ans == "":
            raise Refuse("The input stream closed.")
        return ans.strip() or default

    if available:
        tty.write("\nModels that `opencode models` shows:\n")
        for i, ref in enumerate(available, 1):
            tty.write(f"  {i:3}) {ref}\n")
    else:
        tty.write("\n`opencode models` gave no list. Type the model refs manually.\n")
    tty.write("\nSelect the worker models. Put the cheapest model first. Type numbers or provider/model refs, with commas between them.\n")
    picks = []
    while not picks:
        raw = ask("Worker models")
        for tok in [t.strip() for t in raw.split(",") if t.strip()]:
            if tok.isdigit() and 1 <= int(tok) <= len(available):
                picks.append(available[int(tok) - 1])
            elif "/" in tok:
                picks.append(tok)
            else:
                tty.write(f'  ignored "{tok}"\n')
    models = {}
    for ref in picks:
        eff = ask(f"Efforts for {ref} (example: low,high. Leave empty for no effort)")
        use = ask(f"Tell when the orchestrator must use {ref} (one line)")
        entry = {"efforts": [e.strip() for e in eff.split(",") if e.strip()]}
        if use:
            entry["use"] = use
        models[ref] = entry
    doc = {"models": models, "require_model_for": ["orchestrator"]}
    if lock and lock[0]:
        tty.write("\nMain model: type a provider/model[#effort]. Leave empty to use your default model.\n")
        main = ask("Main model", "")
        tty.write(f"Orchestrator model: one of {', '.join(lock[0])}.\n")
        orch = ask("Orchestrator model", lock[1])
    else:
        tty.write("\nMain and orchestrator models: type a provider/model[#effort]. Leave empty to use your default model.\n")
        main = ask("Main model", "")
        orch = ask("Orchestrator model", "")
    return doc, main, orch


# --------------------------------------------------------------------------- config

def load_config(cfg_dir):
    """Return (path, text or None, data). Refuses JSONC and invalid JSON."""
    jsonc = os.path.join(cfg_dir, "opencode.jsonc")
    path = os.path.join(cfg_dir, "opencode.json")
    if os.path.exists(jsonc):
        raise Refuse(
            f"{jsonc} exists. OpenCode reads JSONC (comments). If the installer writes this file, it can damage it.\n"
            f"Merge config/agents.json into it manually (see README). Or move the file to a different location and run the installer again."
        )
    if not os.path.exists(path):
        return path, None, {}
    text = read_text(path)
    try:
        data = json.loads(text)
    except json.JSONDecodeError as exc:
        stripped = re.sub(r"(?m)^[ \t]*//[^\n]*$|/\*[\s\S]*?\*/", "", text)
        stripped = re.sub(r",(\s*[}\]])", r"\1", stripped)
        try:
            json.loads(stripped)
            why = "it contains comments or trailing commas (JSONC)"
        except json.JSONDecodeError:
            why = f"it is not valid JSON ({exc.msg}, line {exc.lineno})"
        raise Refuse(f"{path}: the installer does not edit this file, because {why}.\nMerge config/agents.json into it manually (see README).")
    if not isinstance(data, dict):
        raise Refuse(f"{path}: the top level is not an object.")
    return path, text, data


def load_overlay(cfg_dir):
    """The local overlay: extra prompt text per agent, from <cfg>/swarm-delegation/overlay.json.

    Returns {agent: text} ({} when the file is missing). The file is the user's own: the installer
    reads it, never writes or removes it, and the manifest does not list it. Keys that start with
    "_" are comments. A value is a string or a list of strings (one line each)."""
    path = os.path.join(cfg_dir, MANIFEST_DIR, OVERLAY_FILE)
    if not os.path.exists(path):
        return {}
    try:
        raw = json.loads(read_text(path))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise Refuse(f"{path} is not valid JSON ({exc}). Correct the file or remove it, then run again.")
    shape = 'Use this shape: {"main": "text", "orchestrator": "text"}. A value can also be a list of lines.'
    if not isinstance(raw, dict):
        raise Refuse(f"{path}: the top level must be an object. {shape}")
    out = {}
    for key, value in raw.items():
        if key.startswith("_"):
            continue
        if key not in OWNED_AGENTS:
            raise Refuse(f'{path}: unknown key "{key}". The permitted keys are: {", ".join(OWNED_AGENTS)}. {shape}')
        if isinstance(value, list) and all(isinstance(v, str) for v in value):
            value = "\n".join(value)
        if not isinstance(value, str):
            raise Refuse(f'{path}: the value of "{key}" must be a string or a list of strings. {shape}')
        if "{{" in value:
            raise Refuse(f'{path}: the value of "{key}" contains "{{{{". The installer does not fill placeholders in the overlay.')
        value = value.strip("\n")
        if value.strip():
            out[key] = value
    return out


def hard_stop(text):
    """The first hard-stop category that `text` matches, or None."""
    for name, pattern in HARD_STOP:
        if re.search(pattern, text, re.I):
            return name
    return None


def load_autoanswer(cfg_dir):
    """Check <cfg>/swarm-delegation/autoanswer.json. Returns None when the file is missing, else
    (mode, number of active rules). Refuses a file that the plugin would read as "off" by mistake:
    invalid JSON, a top level that is not an object, an unknown mode, or "rules" that is not a list.
    A single bad rule only gives a warning: the plugin ignores that rule."""
    path = os.path.join(cfg_dir, MANIFEST_DIR, AUTOANSWER_FILE)
    if not os.path.lexists(path):
        return None
    try:
        raw = json.loads(read_text(path))
    except (json.JSONDecodeError, UnicodeDecodeError) as exc:
        raise Refuse(f"{path} is not valid JSON ({exc}). Correct the file or remove it, then run again.")
    shape = 'Use this shape: {"mode": "dry-run", "rules": [{"id": "...", "when": "...", "answer": "..."}]}.'
    if not isinstance(raw, dict):
        raise Refuse(f"{path}: the top level must be an object. {shape}")
    mode = raw.get("mode", "off")
    if mode not in AUTOANSWER_MODES:
        raise Refuse(f'{path}: "mode" must be "off", "dry-run" or "auto". {shape}')
    rules = raw.get("rules", [])
    if not isinstance(rules, list):
        raise Refuse(f'{path}: "rules" must be a list. {shape}')
    active, ids = 0, set()
    for i, rule in enumerate(rules, 1):
        if isinstance(rule, dict) and rule.get("example") is True:
            continue
        label = f"{path}: rule {i}" + (f' "{rule["id"]}"' if isinstance(rule, dict) and isinstance(rule.get("id"), str) else "")
        ok = (
            isinstance(rule, dict)
            and isinstance(rule.get("id"), str)
            and re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", rule["id"])
            and all(isinstance(rule.get(k), str) and rule[k].strip() and len(rule[k]) <= 500 for k in ("when", "answer"))
            and isinstance(rule.get("note", ""), str)
            and rule["id"] not in ids
        )
        if not ok:
            warn(f"{label} is not complete or not correct. The plugin ignores it.")
            continue
        stop = hard_stop(rule["when"] + "\n" + rule["answer"])
        if stop:
            warn(f'{label} is about "{stop}", a hard-stop category. The plugin never auto-answers it, and ignores the rule.')
            continue
        ids.add(rule["id"])
        active += 1
    return mode, active


def apply_overlay(system, text):
    """`system` with the overlay text at the end, under OVERLAY_HEADING."""
    return system.rstrip("\n") + f"\n\n{OVERLAY_HEADING}\n\n{text}\n"


def render_agents(fragment, doc, main_model, orch_model, overlay=None):
    frag = copy.deepcopy(fragment)
    menu = menu_lines(doc)
    overlay = overlay or {}
    pairs, default = orchestrator_lock(doc)
    rule = ORCHESTRATOR_RULE.format(model=orch_model or default, pairs=", ".join(pairs), default=default) if pairs else ""
    for name, model in (("main", main_model), ("orchestrator", orch_model)):
        agent = frag["agents"][name]
        if model:
            agent["model"] = model
        else:
            agent.pop("model", None)
        if isinstance(agent.get("system"), str):
            agent["system"] = agent["system"].replace("{{MODEL_MENU}}", menu).replace("{{ORCHESTRATOR_RULE}}", rule)
            if "{{" in agent["system"]:
                raise Refuse(f"The {name} prompt still contains a placeholder that has no value.")
            if name in overlay:
                agent["system"] = apply_overlay(agent["system"], overlay[name])
    return frag


def under(path, root):
    root = os.path.realpath(root)
    try:
        return os.path.commonpath([os.path.realpath(path), root]) == root
    except ValueError:
        return False


def valid_backup(path, cfg):
    """A backup we may read back: absolute, in the config dir, named like ours."""
    return (
        isinstance(path, str)
        and os.path.isabs(path)
        and os.path.basename(path).startswith(BACKUP_PREFIX)
        and os.path.realpath(os.path.dirname(path)) == os.path.realpath(cfg)
        and under(path, cfg)
    )


def sanitize_manifest(raw, cfg):
    """The manifest is on disk and so untrusted: keep only entries this installer could have written.
    Anything else is ignored with a warning."""
    if not isinstance(raw, dict):
        raise Refuse("manifest.json is not a JSON object. Repair or delete it, then run again.")
    c = raw.get("config")
    if c is not None and not isinstance(c, dict):
        warn("manifest: the config section is not correct. The installer ignores it")
    c = c if isinstance(c, dict) else {}
    meta = {}
    for flag in ("created_file", "created_experimental", "created_agents", "backup_restorable"):
        if isinstance(c.get(flag), bool):
            meta[flag] = c[flag]
    for field in ("written_sha", "backup_sha"):
        if isinstance(c.get(field), str):
            meta[field] = c[field]
    keys = c.get("keys") if isinstance(c.get("keys"), dict) else {}
    meta["keys"] = {}
    for k, v in keys.items():
        if k in MANIFEST_KEYS:
            meta["keys"][k] = v
        else:
            warn(f"manifest: the installer ignores the unknown key entry {k!r}")
    agents = c.get("agents") if isinstance(c.get("agents"), dict) else {}
    meta["agents"] = {}
    for name, digest in agents.items():
        if name in OWNED_AGENTS and isinstance(digest, str):
            meta["agents"][name] = digest
        else:
            warn(f"manifest: the installer ignores the unknown agent entry {name!r}")
    if c.get("backup") is not None:
        if valid_backup(c["backup"], cfg):
            meta["backup"] = c["backup"]
        else:
            warn(f"manifest: the installer ignores the backup path {c['backup']!r} (it is not an opencode.json backup in {cfg})")
    files = raw.get("files") if isinstance(raw.get("files"), dict) else {}
    clean_files = {}
    for rel, digest in files.items():
        if rel in MANIFEST_FILES and isinstance(digest, str) and under(os.path.join(cfg, rel), cfg):
            clean_files[rel] = digest
        else:
            warn(f"manifest: the installer ignores the file entry {rel!r} (this installer does not write that file, or the file is not in {cfg})")
    clean_bin = {"dir": None, "files": {}}
    b = raw.get("bin")
    if b is not None and not isinstance(b, dict):
        warn("manifest: the bin section is not correct. The installer ignores it")
        b = None
    bfiles = (b or {}).get("files")
    for name, digest in (bfiles.items() if isinstance(bfiles, dict) else []):
        if name in BINS and isinstance(digest, str):
            clean_bin["files"][name] = digest
        else:
            warn(f"manifest: the installer ignores the bin entry {name!r} (this installer does not write that command)")
    bdir = (b or {}).get("dir")
    if isinstance(bdir, str) and os.path.isabs(bdir):
        clean_bin["dir"] = bdir
    elif clean_bin["files"]:
        warn("manifest: the bin dir is not an absolute path. The installer ignores the bin entries")
        clean_bin["files"] = {}
    return {"config": meta, "files": clean_files, "bin": clean_bin}


def load_manifest(cfg_dir):
    path = os.path.join(cfg_dir, MANIFEST_DIR, "manifest.json")
    if not os.path.exists(path):
        return path, None
    try:
        raw = json.loads(read_text(path))
    except json.JSONDecodeError:
        raise Refuse(f"{path} is not valid JSON. Repair or delete it, then run again.")
    return path, sanitize_manifest(raw, cfg_dir)


def confirm(question, args):
    if args.force:
        return True
    if args.dry_run:
        return False
    if os.access("/dev/tty", os.R_OK | os.W_OK) and sys.stdin.isatty():
        ans = input(f"{question} [y/N] ").strip().lower()
        return ans in ("y", "yes")
    return False


# --------------------------------------------------------------------------- install

class Txn:
    """Every write and backup of a run, so a failure part way can put the old state back."""

    def __init__(self):
        self.entries = []  # (target, old bytes or None, mode or None)
        self.backups = []
        self.new_dirs = set()

    def backup(self, path):
        dest = make_backup(path)
        self.backups.append(dest)
        return dest

    def write(self, path, data, default_mode, force_mode=None):
        target = os.path.realpath(path)
        folder = os.path.dirname(target)
        while not os.path.isdir(folder):
            self.new_dirs.add(folder)
            folder = os.path.dirname(folder)
        old, mode = None, None
        try:
            with open(target, "rb") as fh:
                old = fh.read()
            mode = stat.S_IMODE(os.stat(target).st_mode)
        except FileNotFoundError:
            pass
        write_atomic(target, data, default_mode, force_mode)
        # Recorded only once the rename happened: a write that fails leaves the target as it was.
        self.entries.append((target, old, mode))

    def rollback(self):
        """Undo everything. Returns a list of things that could not be undone."""
        left = []
        for target, old, mode in reversed(self.entries):
            try:
                if old is None:
                    os.unlink(target)
                else:
                    write_atomic(target, old, mode or 0o600)
            except FileNotFoundError:
                pass
            except OSError as exc:
                left.append(f"{target}: {exc}")
        for path in self.backups:
            try:
                os.unlink(path)
            except OSError:
                pass
        for folder in sorted(self.new_dirs, key=len, reverse=True):
            try:
                os.rmdir(folder)
            except OSError:
                pass
        return left


def check_writable(path, args):
    """Refuse to replace a read-only file unless --force."""
    target = os.path.realpath(path)
    if os.path.exists(target) and not os.access(target, os.W_OK) and not args.force:
        raise Refuse(f"{target} is read-only. Make it writable, or run again with --force to replace it. The installer keeps its mode.")


# --------------------------------------------------------------------------- bin commands

def load_known_hashes(src):
    """{command: set of sha256} of earlier committed versions. A missing or bad file means no stale
    copy is recognised, so a differing file is then a conflict (the safe side)."""
    try:
        raw = json.loads(read_text(os.path.join(src, KNOWN_HASHES_FILE)))
    except (OSError, ValueError):
        return {}
    if not isinstance(raw, dict):
        return {}
    return {k: {h for h in v if isinstance(h, str)} for k, v in raw.items() if k in BINS and isinstance(v, list)}


def is_exec(path):
    return bool(stat.S_IMODE(os.stat(path).st_mode) & 0o111)


def classify_bin(name, dest, content, tracked, known):
    """One bin command -> (action, reason). Actions: create, same, chmod, update, overwrite. Refuses when `dest` is a directory.

    update    : the file is what an earlier install wrote (manifest hash), or equals an earlier
                committed version of this repo (a stale copy, for example one copied by hand).
    overwrite : the file differs, and we do not know it. Likely a local edit: a conflict."""
    if not os.path.lexists(dest):
        return "create", ""
    if os.path.isdir(dest):
        raise Refuse(f"{dest} is a directory. Move it away, then run again.")
    cur = open(dest, "rb").read()
    if cur == content:
        return ("same", "") if is_exec(dest) else ("chmod", "not executable")
    digest = sha(cur)
    if tracked.get(name) == digest:
        return "update", "installed by an earlier run"
    if digest in known.get(name, ()):
        return "update", "stale copy of an older release"
    return "overwrite", "it differs from this repo, and it is not an older release (a local edit?)"


def plan_bins(src, bin_dir, prev_bin, known):
    """The plan for the bin commands: a list of (name, dest, content, action, reason)."""
    tracked = prev_bin.get("files", {}) if prev_bin.get("dir") == bin_dir else {}
    plan = []
    for name in BINS:
        dest = os.path.join(bin_dir, name)
        content = open(os.path.join(src, "bin", name), "rb").read()
        action, reason = classify_bin(name, dest, content, tracked, known)
        plan.append((name, dest, content, action, reason))
    return plan


def show_bin_plan(plan, bin_dir):
    say(f"\nBin dir: {bin_dir}")
    for name, dest, content, action, reason in plan:
        say(f"  {action:9} {dest}" + (f" ({reason})" if reason else ""))
    for name, dest, content, action, reason in plan:
        if action in ("update", "overwrite") and os.path.isfile(dest):
            sys.stdout.write("\n" + unified(read_text(dest), content.decode("utf-8", "replace"), f"bin/{name}"))


def path_has(directory):
    return os.path.realpath(directory) in {os.path.realpath(p) for p in os.environ.get("PATH", "").split(os.pathsep) if p}


def cmd_install(args):
    cfg = os.path.abspath(args.cfg)
    src = os.path.abspath(args.src)
    fragment = json.loads(read_text(os.path.join(src, "config", "agents.json")))
    mpath, manifest = load_manifest(cfg)
    prev = manifest or {}
    cfg_path, cfg_text, data = load_config(cfg)

    # ---- models.json: explicit input wins; else reuse the installed file; else ask.
    models_path = os.path.join(cfg, MANIFEST_DIR, "models.json")
    existing_models = read_text(models_path) if os.path.exists(models_path) else None
    main_model, orch_model = args.main_model, args.orchestrator_model
    explicit = [m.split("#")[0] for m in (args.main_model, args.orchestrator_model) if m]
    if args.models_file:
        try:
            doc = validate_models(json.loads(read_text(args.models_file)), args.models_file)
        except json.JSONDecodeError as exc:
            raise Refuse(f"{args.models_file} is not valid JSON: {exc}")
    elif args.models:
        doc = validate_models(parse_models_spec(args.models), "--models")
    elif existing_models is not None:
        try:
            doc = validate_models(json.loads(existing_models), models_path)
        except json.JSONDecodeError as exc:
            raise Refuse(f"{models_path} is not valid JSON: {exc}")
        say(f"Using the existing {models_path}")
    else:
        doc, m, o = prompt_choose_models(args.models_list)
        main_model = main_model if main_model is not None else m
        orch_model = orch_model if orch_model is not None else o
        explicit += [r for r in doc["models"]] + [x.split("#")[0] for x in (m, o) if x]
    if args.models_file or args.models:
        explicit += [r for r in doc["models"] if not r.startswith("_")]
    new_models_text = dump(doc)

    # ---- agent models on re-run: keep what we installed unless a flag says otherwise.
    current_agents = data.get("agents") if isinstance(data.get("agents"), dict) else {}
    owned_prev = (prev.get("config") or {}).get("agents", {})
    if main_model is None:
        main_model = (current_agents.get("main") or {}).get("model", "") if "main" in owned_prev else ""
    installed_orch = (current_agents.get("orchestrator") or {}).get("model", "") if "orchestrator" in owned_prev else ""
    pairs, default = orchestrator_lock(doc)
    orch_model, orch_note = lock_orchestrator_model(orch_model, installed_orch, pairs, default)
    if orch_note:
        say(f"Note: {orch_note}")
    for label, val in (("--main-model", main_model), ("--orchestrator-model", orch_model)):
        if val and not re.fullmatch(r"[^/#\s]+/[^#\s]+(#[^#\s]+)?", val):
            raise Refuse(f"{label} must have the format provider/model or provider/model#effort. You gave: {val}")

    check_model_refs(doc, main_model, orch_model, explicit, args.models_list, args.force)
    overlay = load_overlay(cfg)
    autoanswer = load_autoanswer(cfg)
    rendered = render_agents(fragment, doc, main_model, orch_model, overlay)

    # ---- plan the config merge
    new = copy.deepcopy(data)
    conflicts = []
    added = {}  # what we own now: dotted key -> value
    notes = []

    # default_agent: the installer never writes it. An older release did, and recorded the value in the
    # manifest. Migrate that: remove the key when it still has the recorded value, else keep the user's
    # value. Either way it is no longer tracked. A default_agent that was never recorded is not ours.
    prev_keys = (prev.get("config") or {}).get("keys", {})
    da_migration, da_note = None, ""  # da_migration: None, "remove" or "untrack"
    if "default_agent" in prev_keys:
        recorded = prev_keys["default_agent"]
        if "default_agent" in new and new["default_agent"] == recorded:
            del new["default_agent"]
            da_migration = "remove"
            da_note = f"default_agent: remove installer-set {recorded}, OpenCode falls back to build"
        else:
            da_migration = "untrack"
            da_note = "default_agent: yours, no longer tracked"

    exp = new.setdefault("experimental", {}) if isinstance(new.get("experimental", {}), dict) else None
    if exp is None:
        conflicts.append("experimental is not an object")
    else:
        want = rendered["experimental"]["subagent_depth"]
        have = exp.get("subagent_depth")
        prev_val = (prev.get("config") or {}).get("keys", {}).get("experimental.subagent_depth")
        if have is None:
            exp["subagent_depth"] = want
            added["experimental.subagent_depth"] = want
        elif have == want:
            if prev_val is not None:
                added["experimental.subagent_depth"] = want
        elif have == prev_val:
            exp["subagent_depth"] = want
            added["experimental.subagent_depth"] = want
        else:
            conflicts.append(f"experimental.subagent_depth is {have!r} (the tree needs {want}, because workers are at depth 2)")
        if not exp and "experimental" not in data:
            new.pop("experimental")

    if not isinstance(new.get("agents", {}), dict):
        conflicts.append("agents is not an object")
        agents = {}
    else:
        agents = new.setdefault("agents", {})
    for name in OWNED_AGENTS:
        want = rendered["agents"][name]
        have = agents.get(name)
        if have is None:
            agents[name] = want
            added[f"agents.{name}"] = want
        elif have == want:
            if name in owned_prev:
                added[f"agents.{name}"] = want
        elif name in owned_prev and chash(have) == owned_prev[name]:
            agents[name] = want  # our own earlier version: upgrade in place
            added[f"agents.{name}"] = want
        else:
            conflicts.append(f'an agent with the name "{name}" exists, and it is different from the agent in this package')

    # ---- plan file copies
    file_ops = []  # (dest, new_bytes, kind)
    prev_files = prev.get("files", {})
    for fname in PLUGINS:
        dest = os.path.join(cfg, "plugins", fname)
        data_bytes = open(os.path.join(src, "plugins", fname), "rb").read()
        file_ops.append((dest, data_bytes, "plugin"))
    file_ops.append((models_path, new_models_text.encode(), "models"))
    watchdog_path = os.path.join(cfg, MANIFEST_DIR, "watchdog.json")
    file_ops.append((watchdog_path, (json.dumps(WATCHDOG_DEFAULTS, indent=2) + "\n").encode(), "watchdog"))

    autoanswer_path = os.path.join(cfg, MANIFEST_DIR, AUTOANSWER_FILE)
    file_ops.append((autoanswer_path, (json.dumps(AUTOANSWER_DEFAULTS, indent=2, ensure_ascii=False) + "\n").encode(), "autoanswer"))

    plan_files = []
    for dest, content, kind in file_ops:
        if kind == "autoanswer":
            # The user's file: create it when it is missing, else never touch it (also not with --force).
            plan_files.append((dest, content, "keep" if os.path.lexists(dest) else "create"))
            continue
        rel = os.path.relpath(dest, cfg)
        if not os.path.exists(dest):
            plan_files.append((dest, content, "create"))
        else:
            cur = open(dest, "rb").read()
            if cur == content:
                plan_files.append((dest, content, "same"))
            elif prev_files.get(rel) == sha(cur):
                plan_files.append((dest, content, "update"))
            elif kind == "models" and not (args.models or args.models_file):
                plan_files.append((dest, cur, "same"))  # user-edited, no new input: leave it
            elif kind == "watchdog":
                # The user's own settings: never replace them. The manifest keeps its old digest, so
                # uninstall leaves an edited file in place.
                plan_files.append((dest, cur, "keep"))
            else:
                conflicts.append(f"{dest} exists and is different (this installer did not install it, or somebody edited it after the install)")
                plan_files.append((dest, content, "overwrite"))

    # ---- plan the bin commands (separate conflicts: they never touch opencode.json)
    bin_dir = os.path.abspath(args.bin_dir) if args.bin_dir else None
    prev_bin = prev.get("bin") or {"dir": None, "files": {}}
    bin_plan, bin_conflicts = [], []
    if bin_dir:
        bin_plan = plan_bins(src, bin_dir, prev_bin, load_known_hashes(src))
        bin_conflicts = [
            f"{dest} exists and is different ({reason})" for _, dest, _, action, reason in bin_plan if action == "overwrite"
        ]

    # ---- show the plan
    new_text = render_config_removing(cfg_text, data, new, ["default_agent"] if da_migration == "remove" else [])
    config_changed = new_text != (cfg_text or "") and new != data
    say(f"Config dir: {cfg}")
    say(f"Config file: {cfg_path}" + ("" if cfg_text is not None else " (will be created)"))
    if args.no_default_agent:
        say("Note: --no-default-agent is no longer needed: the installer never sets default_agent. It is ignored.")
    if da_note:
        say(da_note)
    if overlay:
        say(f"Local overlay: {os.path.join(cfg, MANIFEST_DIR, OVERLAY_FILE)} (adds \"{OVERLAY_HEADING}\" to: {', '.join(overlay)})")
    if autoanswer is None:
        say(f"Auto-answer: {autoanswer_path} (will be created: mode dry-run, active rules: 0)")
    else:
        say(f"Auto-answer: {autoanswer_path} (mode {autoanswer[0]}, active rules: {autoanswer[1]})")
    if config_changed or conflicts:
        say('\nNote: This sets experimental.subagent_depth to 2 for all projects. `build` stays your default agent. Pick "main" in the agent switcher to use swarm mode.')
    if config_changed:
        say("\n--- opencode.json diff ---")
        sys.stdout.write(unified(cfg_text or "", new_text, "opencode.json"))
    else:
        say("opencode.json: already up to date")
    say("\nFiles:")
    for dest, _, action in plan_files:
        say(f"  {action:9} {dest}")

    if bin_dir:
        show_bin_plan(bin_plan, bin_dir)
        if not path_has(bin_dir):
            say(f"Note: {bin_dir} is not on your PATH.")
    elif args.bin_note:
        say(f"\nBin commands: {args.bin_note}")

    if conflicts or bin_conflicts:
        say("\nConflicts:")
        for c in conflicts + bin_conflicts:
            say(f"  - {c}")
        if args.dry_run:
            say("\n(dry run) On a real run, these conflicts need --force or your confirmation.")
        elif not confirm("Replace these items? (The installer keeps a backup with a timestamp.)", args):
            raise Refuse("Stopped: the install must replace existing files or config. To replace them, run again with --force.")

    # An accepted conflict is a change: the apply step below replaces the conflicting keys.
    changes = (
        config_changed
        or bool(conflicts)
        or da_migration is not None
        or any(a not in ("same", "keep") for _, _, a in plan_files)
        or any(a != "same" for _, _, _, a, _ in bin_plan)
    )
    if config_changed or conflicts:
        check_writable(cfg_path, args)
    if args.dry_run:
        say("\nDry run: nothing written." if changes else "\nDry run: nothing to do.")
        return 0
    if not changes:
        say("\nNothing to do (already installed).")
        return 0
    # A person at a terminal gets a last y/N after the diff; scripts and pipes proceed. --force
    # means "don't ask", and a yes to the conflict question above already was the confirmation.
    if not args.force and not conflicts and not bin_conflicts and ask_yes_no("\nApply these changes?") is False:
        say("Cancelled: nothing written.")
        return 1

    # ---- apply: conflicts accepted -> overwrite our owned keys
    if conflicts:
        new.setdefault("experimental", {})["subagent_depth"] = rendered["experimental"]["subagent_depth"]
        added["experimental.subagent_depth"] = rendered["experimental"]["subagent_depth"]
        new.setdefault("agents", {})
        for name in OWNED_AGENTS:
            new["agents"][name] = rendered["agents"][name]
            added[f"agents.{name}"] = rendered["agents"][name]
        new_text = render_config_removing(cfg_text, data, new, ["default_agent"] if da_migration == "remove" else [])

    # Order: plugins and models.json, then the manifest, then opencode.json last, so a failure never
    # leaves a config that points at files that are not there. A failure puts everything back.
    pc = prev.get("config", {})
    backup, backup_sha = pc.get("backup"), pc.get("backup_sha")
    restorable, written_sha = pc.get("backup_restorable", False), pc.get("written_sha")
    write_cfg = bool(config_changed or conflicts)
    txn = Txn()
    try:
        if write_cfg:
            if cfg_text is not None:
                this_backup = txn.backup(cfg_path)
                say(f"\nBackup: {this_backup}")
                # The manifest follows this run's backup. It only holds the pre-install original (so
                # uninstall may restore it byte for byte) when this is the first install: on a
                # re-install it holds our own earlier output, and uninstall must remove keys instead.
                backup, backup_sha, restorable = this_backup, sha(cfg_text), manifest is None
            else:
                backup, backup_sha, restorable = None, None, False
            written_sha = sha(new_text)

        files_rec = dict(prev_files)
        for dest, content, action in plan_files:
            rel = os.path.relpath(dest, cfg)
            if action == "keep":
                continue
            if dest == autoanswer_path:
                txn.write(dest, content, 0o600)  # not in the manifest: uninstall keeps it
                continue
            if action == "same":
                if os.path.exists(dest) and rel in prev_files:
                    files_rec[rel] = sha(open(dest, "rb").read())
                elif os.path.exists(dest) and rel not in prev_files and open(dest, "rb").read() == content:
                    files_rec[rel] = sha(content)
                continue
            if action in ("update", "overwrite") and os.path.exists(dest):
                txn.backup(dest)
            txn.write(dest, content, 0o644)
            files_rec[rel] = sha(content)

        bin_rec = dict(prev_bin["files"]) if (not bin_dir or prev_bin.get("dir") == bin_dir) else {}
        for name, dest, content, action, _ in bin_plan:
            if action == "same":
                # Track an identical file only if it is a plain file: never a link the user made.
                if not os.path.islink(dest):
                    bin_rec[name] = sha(content)
                continue
            if action in ("update", "overwrite") and os.path.lexists(dest):
                say(f"Backup: {txn.backup(dest)}")
            txn.write(dest, content, BIN_MODE, BIN_MODE)
            bin_rec[name] = sha(content)
        if bin_dir and prev_bin.get("dir") not in (None, bin_dir) and prev_bin["files"]:
            say(f"Note: the bin commands that an earlier run put in {prev_bin['dir']} stay there. Remove them yourself.")

        created_cfg = prev.get("config", {}).get("created_file", False) or cfg_text is None
        keys_rec = {k: v for k, v in added.items() if not k.startswith("agents.")}
        agents_rec = {k.split(".", 1)[1]: chash(v) for k, v in added.items() if k.startswith("agents.")}
        manifest_new = {
            "version": 1,
            "installed_at": datetime.datetime.now().isoformat(timespec="seconds"),
            "config": {
                "file": os.path.basename(cfg_path),
                "created_file": created_cfg,
                "created_experimental": prev.get("config", {}).get("created_experimental", "experimental" not in data),
                "created_agents": prev.get("config", {}).get("created_agents", "agents" not in data),
                "keys": keys_rec,
                "agents": agents_rec,
                "backup": backup,
                "backup_sha": backup_sha,
                "backup_restorable": restorable,
                "written_sha": written_sha,
            },
            "files": files_rec,
        }
        if bin_dir:
            manifest_new["bin"] = {"dir": bin_dir, "files": bin_rec}
        elif prev_bin["files"]:
            manifest_new["bin"] = prev_bin
        txn.write(mpath, dump(manifest_new), 0o644)
        if write_cfg:
            note_symlink(cfg_path)
            txn.write(cfg_path, new_text, 0o600)
    except (Exception, KeyboardInterrupt) as exc:
        left = txn.rollback()
        msg = f"the install failed ({type(exc).__name__}: {exc}). The installer restored all files that this run wrote."
        if left:
            msg += "\nThe installer could not restore: " + "; ".join(left)
        raise Failed(msg)
    say(f"Manifest: {mpath}")
    say("\nInstalled.")
    return 0


# --------------------------------------------------------------------------- uninstall

def cmd_uninstall(args):
    cfg = os.path.abspath(args.cfg)
    mpath, manifest = load_manifest(cfg)
    if manifest is None:
        say(f"There is no manifest at {mpath}, so this installer installed nothing. Nothing to do.")
        return 0
    cfg_path, cfg_text, data = load_config(cfg)
    meta = manifest["config"]
    new = copy.deepcopy(data)
    kept = []

    for name, digest in meta.get("agents", {}).items():
        agents = new.get("agents")
        if isinstance(agents, dict) and name in agents:
            if chash(agents[name]) == digest:
                del agents[name]
            else:
                kept.append(f'agents.{name} changed after the install: left in place')
    if isinstance(new.get("agents"), dict) and not new["agents"] and meta.get("created_agents"):
        del new["agents"]
    for dotted, value in meta.get("keys", {}).items():
        if dotted == "default_agent":
            if new.get("default_agent") == value:
                del new["default_agent"]
            elif "default_agent" in new:
                kept.append("default_agent changed after the install: left in place")
        elif dotted == "experimental.subagent_depth":
            exp = new.get("experimental")
            if isinstance(exp, dict) and exp.get("subagent_depth") == value:
                del exp["subagent_depth"]
            elif isinstance(exp, dict) and "subagent_depth" in exp:
                kept.append("experimental.subagent_depth changed after the install: left in place")
            if isinstance(exp, dict) and not exp and meta.get("created_experimental"):
                del new["experimental"]

    remove_cfg_file = bool(meta.get("created_file")) and new == {} and cfg_text is not None
    # Restore the pre-install backup byte for byte only when it is certain to be the pre-install
    # original (first install: backup_restorable), unchanged since, and the file is still exactly
    # what we wrote. In every other case remove our keys and leave the user's edits alone.
    backup = meta.get("backup")
    restore = bool(
        cfg_text is not None
        and not remove_cfg_file
        and meta.get("backup_restorable")
        and backup
        and os.path.isfile(backup)
        and meta.get("backup_sha") == sha(open(backup, "rb").read())
        and meta.get("written_sha") == sha(cfg_text)
    )
    how = ""
    if restore:
        new_text = read_text(backup)
        new = json.loads(new_text)
        how = " (the installer restores the backup from before the install)"
    elif new != data:
        new_text = splice_remove(cfg_text, data, new)
        if new_text is None:
            new_text = dump(new, detect_indent(cfg_text) if cfg_text else 2)
            how = " (the installer writes the file again as JSON with the same indent. It does not keep comments and spacing)"
        else:
            how = " (the installer removes the keys in place. The rest of the file does not change)"
    else:
        new_text = cfg_text
    say(f"Config dir: {cfg}")
    if cfg_text is None:
        say(f"\n{cfg_path} does not exist: nothing to remove from it")
    elif remove_cfg_file:
        say(f"\n{cfg_path}: the installer created this file, and it is now empty. The installer will remove it.")
    elif new != data:
        say("\n--- opencode.json diff ---" + how)
        sys.stdout.write(unified(cfg_text or "", new_text, "opencode.json"))
    else:
        say("opencode.json: nothing to remove")

    remove_files = []
    for rel, digest in manifest.get("files", {}).items():
        dest = os.path.join(cfg, rel)
        if not os.path.exists(dest):
            continue
        if sha(open(dest, "rb").read()) == digest:
            remove_files.append(dest)
        else:
            kept.append(f"{rel} changed after the install: left in place")
    bin_meta = manifest.get("bin") or {"dir": None, "files": {}}
    for name, digest in bin_meta["files"].items():
        dest = os.path.join(bin_meta["dir"], name)
        if not os.path.lexists(dest):
            continue
        if os.path.isfile(dest) and sha(open(dest, "rb").read()) == digest:
            remove_files.append(dest)
        else:
            kept.append(f"{dest} changed after the install: left in place")
    say("\nFiles to remove:")
    for f in remove_files:
        say(f"  {f}")
    if not remove_files:
        say("  (none)")
    for k in kept:
        say(f"  kept: {k}")
    overlay_path = os.path.join(cfg, MANIFEST_DIR, OVERLAY_FILE)
    if os.path.lexists(overlay_path):
        say(f"  kept: {MANIFEST_DIR}/{OVERLAY_FILE} is your local overlay. The installer does not remove it.")
    if os.path.lexists(os.path.join(cfg, MANIFEST_DIR, AUTOANSWER_FILE)):
        say(f"  kept: {MANIFEST_DIR}/{AUTOANSWER_FILE}, because it holds your rules. Delete it yourself if you do not want it.")
    if os.path.lexists(os.path.join(cfg, MANIFEST_DIR, AUTOANSWER_LOG)):
        say(f"  kept: {MANIFEST_DIR}/{AUTOANSWER_LOG} is the auto-answer log. The installer does not remove it.")

    if cfg_text is not None and not remove_cfg_file and new != data:
        check_writable(cfg_path, args)
    if args.dry_run:
        say("\nDry run: nothing written.")
        return 0
    if remove_cfg_file:
        if os.path.lexists(cfg_path):
            os.remove(cfg_path)
    elif cfg_text is not None and new != data:
        backup = make_backup(cfg_path)
        say(f"\nBackup: {backup}")
        note_symlink(cfg_path)
        write_text(cfg_path, new_text)
    for f in remove_files:
        os.remove(f)
    os.remove(mpath)
    for d in (os.path.join(cfg, MANIFEST_DIR), os.path.join(cfg, "plugins")):
        try:
            os.rmdir(d)  # only if empty
        except OSError:
            pass
    say("\nUninstalled.")
    return 0


# --------------------------------------------------------------------------- check

def diff_head(old, new, name, limit=16):
    lines = unified(old, new, name).splitlines()
    out = ["      " + l for l in lines[:limit]]
    if len(lines) > limit:
        out.append(f"      ... ({len(lines) - limit} more diff lines)")
    return "\n".join(out)


AUTOANSWER_LINT_TIMEOUT_S = 30


def autoanswer_lint_notes(src, cfg):
    """Run bin/autoanswer-lint of this repo on the installed autoanswer.json, when bun is on PATH. Returns
    its output lines as notes: the file holds the settings of the user, so a lint finding is not drift.
    No bun, or no file: no note (a silent skip). The parser and the lint stay in the plugin: the lint
    command imports plugins/autoanswer.ts. Bun gets no transpiler cache, so --check still writes nothing."""
    path = os.path.join(cfg, MANIFEST_DIR, AUTOANSWER_FILE)
    bun = shutil.which("bun")
    if bun is None or not os.path.isfile(path):
        return []
    env = dict(os.environ, OPENCODE_CONFIG_DIR=cfg, BUN_RUNTIME_TRANSPILER_CACHE_PATH="0")
    cmd = [bun, os.path.join(src, "bin", "autoanswer-lint"), path]
    try:
        out = subprocess.run(cmd, capture_output=True, text=True, timeout=AUTOANSWER_LINT_TIMEOUT_S, env=env, stdin=subprocess.DEVNULL)
    except (OSError, subprocess.TimeoutExpired) as exc:
        return [f"auto-answer lint: it did not run ({exc})"]
    if out.returncode == 0:
        return []
    lines = [line.strip() for line in (out.stdout + out.stderr).splitlines() if line.strip()]
    return [f"auto-answer lint: {line}" for line in lines] or [f"auto-answer lint: exit status {out.returncode}"]


def installed_opencode_version():
    """The version that `opencode --version` prints, or None: no opencode on PATH, no answer, no version."""
    try:
        out = subprocess.run(["opencode", "--version"], capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.SubprocessError):
        return None
    m = re.search(r"\d+\.\d+\.\d+\S*", out.stdout if out.returncode == 0 else "")
    return m.group(0) if m else None


def cmd_check(args):
    """Read-only drift check. Returns 0 when everything installed equals this repo, 1 when not.
    Compares: the plugins, the bin commands, the main and orchestrator agents in opencode.json
    (rendered like an install would: models.json, the model of each installed agent, overlay.json),
    experimental.subagent_depth, a manifest that still tracks default_agent, models.json and watchdog.json. It writes nothing."""
    cfg = os.path.abspath(args.cfg)
    src = os.path.abspath(args.src)
    fragment = json.loads(read_text(os.path.join(src, "config", "agents.json")))
    mpath, manifest = load_manifest(cfg)
    cfg_path, cfg_text, data = load_config(cfg)
    drift, notes = [], []
    say(f"Config dir: {cfg}")
    if manifest is None:
        drift.append(f"not installed: there is no manifest at {mpath}")

    # plugins
    for fname in PLUGINS:
        dest = os.path.join(cfg, "plugins", fname)
        want = open(os.path.join(src, "plugins", fname), "rb").read()
        if not os.path.exists(dest):
            drift.append(f"plugins/{fname}: missing")
        elif open(dest, "rb").read() != want:
            drift.append(f"plugins/{fname}: differs from the repo")

    # bin commands
    if args.bin_dir:
        bin_dir = os.path.abspath(args.bin_dir)
        known = load_known_hashes(src)
        for name in BINS:
            dest = os.path.join(bin_dir, name)
            want = open(os.path.join(src, "bin", name), "rb").read()
            if not os.path.exists(dest):
                drift.append(f"bin/{name}: missing in {bin_dir}")
            elif open(dest, "rb").read() != want:
                kind = "an older release" if sha(open(dest, "rb").read()) in known.get(name, ()) else "a local edit or an unknown version"
                drift.append(f"bin/{name}: differs from the repo ({kind}) in {bin_dir}")
            elif not is_exec(dest):
                drift.append(f"bin/{name}: not executable in {bin_dir}")
    else:
        notes.append(f"bin commands: not checked ({args.bin_note or 'no bin dir'})")

    # models.json
    models_path = os.path.join(cfg, MANIFEST_DIR, "models.json")
    doc = None
    if not os.path.exists(models_path):
        drift.append(f"{MANIFEST_DIR}/models.json: missing")
    else:
        try:
            doc = validate_models(json.loads(read_text(models_path)), models_path)
            bad = sorted(r for r in doc["models"] if not r.startswith("_") and r.split("/", 1)[0] in PLACEHOLDER_PROVIDERS)
            if bad:
                drift.append(f"{MANIFEST_DIR}/models.json: placeholder model refs: " + ", ".join(bad))
        except (json.JSONDecodeError, Refuse) as exc:
            drift.append(f"{MANIFEST_DIR}/models.json: not usable ({exc})")
            doc = None

    # watchdog.json: the user's own settings. Missing or broken is drift. Other values are a note.
    wd_path = os.path.join(cfg, MANIFEST_DIR, "watchdog.json")
    if not os.path.exists(wd_path):
        drift.append(f"{MANIFEST_DIR}/watchdog.json: missing")
    else:
        try:
            wd = json.loads(read_text(wd_path))
            if not isinstance(wd, dict):
                raise ValueError("the top level is not an object")
            if wd != WATCHDOG_DEFAULTS:
                notes.append(f"{MANIFEST_DIR}/watchdog.json differs from the defaults (your settings: not drift)")
        except ValueError as exc:
            drift.append(f"{MANIFEST_DIR}/watchdog.json: not valid ({exc})")

    # autoanswer.json: the settings of the user. The lint findings are notes, not drift.
    notes.extend(autoanswer_lint_notes(src, cfg))

    # opencode.json: the agents, default_agent and the depth
    if cfg_text is None:
        drift.append(f"{cfg_path}: missing")
    else:
        agents = data.get("agents") if isinstance(data.get("agents"), dict) else {}
        overlay = load_overlay(cfg)
        orch_have = (agents.get("orchestrator") or {}).get("model", "")
        if doc is not None:
            pairs, default = orchestrator_lock(doc)
            if pairs and orch_have not in pairs:
                drift.append(
                    f"opencode.json: agents.orchestrator.model is {orch_have or '(not set)'!s}, not an allowed pair "
                    f"({', '.join(pairs)}). ./install.sh sets {default}"
                )
            elif pairs:
                notes.append(f"orchestrator lock: {orch_have} (allowed: {', '.join(pairs)})")
            models = {n: (agents.get(n) or {}).get("model", "") for n in OWNED_AGENTS}
            models["orchestrator"] = lock_orchestrator_model(None, orch_have, pairs, default)[0]
            rendered = render_agents(fragment, doc, models["main"], models["orchestrator"], overlay)
            for name in OWNED_AGENTS:
                have, want = agents.get(name), rendered["agents"][name]
                if have is None:
                    drift.append(f"opencode.json: agents.{name} is missing")
                    continue
                if have == want:
                    continue
                fields = sorted(k for k in set(have) | set(want) if have.get(k) != want.get(k))
                detail = f"opencode.json: agents.{name} differs from the repo (" + ", ".join(fields) + ")"
                if "system" in fields and isinstance(have.get("system"), str):
                    detail += "\n" + diff_head(have["system"], want["system"], f"agents.{name}.system")
                drift.append(detail)
        else:
            notes.append("opencode.json agents: not compared (models.json is missing or not usable)")
        # default_agent is never compared with the repo. Only an old manifest that still tracks it is drift.
        owned_keys = ((manifest or {}).get("config") or {}).get("keys", {})
        if "default_agent" in owned_keys:
            drift.append("manifest: installer-set default_agent still tracked; re-run install.sh")
        want_depth = fragment["experimental"]["subagent_depth"]
        exp = data.get("experimental") if isinstance(data.get("experimental"), dict) else {}
        if exp.get("subagent_depth") != want_depth:
            drift.append(f"opencode.json: experimental.subagent_depth is {exp.get('subagent_depth')!r} (the repo needs {want_depth})")

    for n in notes:
        say(f"Note: {n}")
    have = installed_opencode_version()
    if have is not None and have != TESTED_OPENCODE:
        say(
            f"Warning: OpenCode v{have} is installed. This repo is tested on OpenCode v{TESTED_OPENCODE} "
            f"(newest checked: v{NEWEST_CHECKED_OPENCODE}). See the README, section \"After an OpenCode upgrade\"."
        )
    if drift:
        say(f"\nDRIFT: {len(drift)} difference(s) between the installed items and this repo:")
        for d in drift:
            say(f"  - {d}")
        say("\nTo see the plan: ./install.sh --dry-run. To update: ./install.sh")
        return 1
    say("\nOK: everything installed equals this repo. No drift.")
    return 0


def main():
    ap = argparse.ArgumentParser()
    sub = ap.add_subparsers(dest="cmd", required=True)
    pi = sub.add_parser("install")
    pu = sub.add_parser("uninstall")
    pc = sub.add_parser("check")
    pc.add_argument("--cfg", required=True)
    for p in (pi, pu):
        p.add_argument("--cfg", required=True)
        p.add_argument("--dry-run", action="store_true")
        p.add_argument("--force", action="store_true")
    pi.add_argument("--src", required=True)
    pi.add_argument("--models")
    pi.add_argument("--models-file")
    pi.add_argument("--models-list", help="file with `opencode models` output, for the interactive picker")
    pi.add_argument("--main-model")
    pi.add_argument("--orchestrator-model")
    pi.add_argument("--no-default-agent", action="store_true")
    for p in (pi, pc):
        p.add_argument("--bin-dir", help="where the bin/ commands go (an absolute path). Not given: the commands are not installed")
    pi.add_argument("--bin-note", help="text for the plan when --bin-dir is not given")
    pc.add_argument("--src", required=True)
    pc.add_argument("--bin-note")
    args = ap.parse_args()
    try:
        return {"install": cmd_install, "uninstall": cmd_uninstall, "check": cmd_check}[args.cmd](args)
    except Refuse as exc:
        print(f"install.sh: {exc}", file=sys.stderr)
        return 2
    except Failed as exc:
        print(f"install.sh: {exc}", file=sys.stderr)
        return 1


if __name__ == "__main__":
    sys.exit(main())
