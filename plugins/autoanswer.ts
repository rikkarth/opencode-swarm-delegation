/**
 * Auto-answer (OpenCode V2): lets `main` answer a routine ACTION for the user, from rules that the
 * user wrote. Dry-run first: in mode "dry-run", `main` only shows the answer that it would send.
 *
 * Config, read on every use (no restart, no re-install): $OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.json
 * (default ~/.config/opencode/swarm-delegation/autoanswer.json). The plugin never writes this file.
 *   { "mode": "off" | "dry-run" | "auto",
 *     "rules": [ { "id": "docs-stale-lines", "when": "plain text: the routine question",
 *                  "answer": "the text to send back", "note": "optional" } ],
 *     "examples": [ ...ignored... ] }
 * Optional rule field `must_match`: a case-insensitive regular expression (1-200 characters). The plugin
 * refuses an auto-answer when the ACTION does not match it (reason "must_match"). A value that does not
 * compile makes the plugin ignore the rule.
 * Caps: top-level `max_per_session` (an integer 1-50, default 5; another value gives a problem line and the
 * default): after that many sent auto-answers to one asking session, the plugin refuses ("cap reached").
 * Rule fields: `max_uses` (an integer of 1 or more; the sent records of the rule in the log, then "max_uses"),
 * `expires` (YYYY-MM-DD or an ISO timestamp; after it, or if it is not correct, the plugin ignores the rule),
 * `scope` (a list of absolute directory paths; the directory of the session of `main` must be one of them or
 * under one of them, else "scope"; if the plugin cannot read the directory, "scope unknown").
 * A missing file, invalid JSON, a wrong top-level type or an unknown mode all mean "off". A rule with
 * `"example": true`, and everything under "examples", is ignored. A rule that is not complete is ignored.
 * A rule whose `when` or `answer` text matches a hard-stop category (HARD_STOP) is ignored. The plugin
 * writes one warning for each problem, one time for each version of the file. It also writes the warnings
 * of the rule lint (lintConfig: a vague `when` text or a bare "yes" answer) one time for each version; a
 * rule with a lint warning stays active. bin/autoanswer-lint shows the same problems and warnings.
 *
 * The plugin does no semantic match. The model of `main` decides if a rule matches an ACTION. The
 * plugin gives the model the rules, and it enforces in code what code can check.
 *
 * Hooks:
 * - session `context` (each model request of `main`): when the mode is "dry-run" or "auto", the plugin
 *   adds the part "# Auto-answer settings" (the mode, the active rules and what to do) to each report
 *   with ACTION lines in the request. The part changes only the request, not the transcript, so the user
 *   never sees it. Each report gets it, not only the newest: else, on the next turn, `main` sees its own
 *   auto-answer without the rule that allowed it. While the file does not change, the requests stay the
 *   same, so the prompt cache stays valid. Why this hook: an ACTION reaches `main` on two paths.
 *   orchestrator-quiet sends it while workers run. Core sends it in the normal report when the
 *   orchestrator goes idle. The context hook covers both paths. Why next to the ACTION and not in the
 *   system prompt: in a live test, the model did not use settings at the end of its long system prompt.
 *   The system prompt also stays the same, so its prompt cache stays valid. In mode "off" the plugin
 *   adds nothing, and the prompt of `main` says: no settings part means off.
 * - tool `execute.before` (each subagent call of `main`): a call whose prompt starts with
 *   "AUTO-ANSWER rule <id>: <answer>" is an auto-answer. The plugin lets it through only if ALL of these
 *   are true: the mode is "auto", the call has a sessionID, the rule is active, the answer is the answer
 *   text of the rule, an ACTION from that session is in the transcript of `main`, the ACTION and the
 *   answer match no hard-stop category, the ACTION asks only one thing (isCompound; log reason
 *   "compound"), that ACTION has no auto-answer yet, and it is the only open
 *   ACTION from that session. Else the plugin throws, and `main` shows the ACTION to the user. The plugin
 *   logs each auto-answer call (sent true or false).
 *   Open ACTION: a report (synthetic message) with ACTION lines that came after the last message that the
 *   user typed, and whose key has no sent record. One orchestrator session runs many divisions, so two
 *   ACTIONs from one session can be open at the same time; then the plugin cannot tell which ACTION the
 *   answer is for, and refuses. The same report sent twice (by orchestrator-quiet, then by core) is one
 *   ACTION. Only synthetic and user messages count, not the tool calls of `main`.
 *   Fail closed: if the host has no tool hook, nothing can check a call, so mode "auto" works as "dry-run".
 * - event `session.text.ended` (each text of `main`): a line "I would answer: <answer> (rule <id>)" is a
 *   dry-run decision only if a report with ACTION lines comes before it in the transcript of `main` and
 *   <id> is an active rule. Else the plugin ignores the line and writes no record (an explanation of
 *   auto-answer can contain the same words). The plugin logs it with sent false, against the ACTION only if exactly one ACTION is
 *   open and it is the newest one. Else the record has `action` null, a reason, and `open` (the number of
 *   open ACTIONs). If the event stream ends or fails, the plugin
 *   subscribes again after a wait: 1 s, then 2 s, 4 s and so on, to a maximum of 60 s. The wait goes back
 *   to 1 s after an event arrives. There is one subscription at a time.
 *
 * Stop: setup returns a dispose function. The host calls it when the plugin unloads (the release step of
 * the plugin scope). It stops the loop and closes the stream. A reload in the same process also bumps a
 * generation number on globalThis, so an old loop stops at its next step if dispose did not run.
 *
 * Log: $OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.log.jsonl (0600), one JSON object per line:
 *   { "ts", "mode", "rule", "action", "answer", "sent", "key", "reason"?, "open"?, "sess" }
 * `action` is null when the plugin cannot tell which ACTION a dry-run line is for; then `open` is the
 * number of open ACTIONs. `action` and `answer` are on one line, with obvious secrets masked (redact() of swarm-watchdog), and
 * cut to 300 characters. `key` is a hash of the asking session and the ACTION: it lets the plugin find
 * an ACTION that already has an auto-answer. `sess` is the first 12 hex characters of the sha256 of the
 * asking session id ("" when it is not known): the plugin counts the sent records of a session with it.
 * No session id is in the log.
 */

import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, join, resolve, sep } from "node:path"
import { actionLines, unescapeXml } from "./orchestrator-quiet"
import { redact } from "./swarm-watchdog"

const SOURCE = "autoanswer"
const AGENT = "main"

export const MODES = ["off", "dry-run", "auto"] as const
export type Mode = (typeof MODES)[number]
export type Rule = { id: string; when: string; answer: string; note?: string; must_match?: string; max_uses?: number; expires?: string; scope?: string[] }
export type Config = { mode: Mode; rules: Rule[]; problems: string[]; max_per_session?: number }

export const MAX_RULES = 50
export const MAX_TEXT = 500
export const MAX_LOG_TEXT = 300
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * Hard-stop categories: never auto-answer, whatever a rule says. Matched case-insensitively against the
 * `when` and `answer` text of each rule, against each ACTION before an auto-answer, and against the answer.
 * Each category is a list of phrase patterns, joined with "|". A pattern matches a word in its context,
 * not a bare word: "remove" blocks only with a data object ("remove the old branches"), "send" only with
 * a person or a channel ("send it to the team"), and "client" not before "library" or "side".
 * Portuguese terms are in the same lists, with and without accents. Accented letters are \uXXXX escapes (a string
 * with raw accents does not stay equal in the Bun transpiler). No \b touches an accented letter: JavaScript
 * and Python disagree there.
 * A false match only means that the user gets the question.
 * Keep this list equal to HARD_STOP in lib/install.py (a unit test compares them).
 */
export const HARD_STOP: [string, string][] = [
  [
    "production or deploys",
    [
      String.raw`\b(?:deploy\w*|redeploy\w*|go(?:es|ing)? live|roll(?:s|ed|ing)? ?out|rollout|prod)\b`,
      String.raw`\b(?:to|in|into|on|onto|against) (?:the )?production\b`,
      String.raw`\bproduction (?:servers?|sites?|environments?|envs?|databases?|dbs?|clusters?|systems?|data|traffic|config|builds?)\b`,
      String.raw`\b(?:cut|cuts|cutting|tag|tags|tagged|tagging|ship|ships|shipped|shipping|publish\w*|create|creates|creating|make|makes|making|do|start)\b (?:(?:a|the|this|that|our|new|next|minor|major|patch) )*releases?\b(?![- ]?notes?)`,
      String.raw`\brelease (?:it|this|that|them|the (?:app|site|package|crate|image|update|change|fix|build|version)|v?\d[\w.]*)\b`,
      String.raw`\b(?:ship|ships|shipped|shipping) (?:it|this|that|them|the (?:app|site|package|update|change|fix|build))\b`,
      String.raw`\bpublish\w* (?:(?:a|the|this|that|our|new) )*(?:package|version|crate|image|site|app|gem|module|library)s?\b`,
      String.raw`\bpublish\w* (?:it |this |that )?(?:to|on) (?:npm|pypi|crates\.io|the registry|the store|the web)\b`,
      String.raw`\bprodu[c\u00e7][a\u00e3]o\b`,
      String.raw`\b(?:p[o\u00f4]r|colocar) no ar\b`,
      String.raw`\b(?:publicar|publica|publique|publicou)\b (?:(?:o|a|um|uma|este|esta|esse|essa|novo|nova) )*(?:pacote|vers[a\u00e3]o|crate|imagem|site|app|aplica[c\u00e7][a\u00e3]o|biblioteca|m[o\u00f3]dulo)s?\b`,
      String.raw`\b(?:lan[c\u00e7]ar|fazer|criar|cortar)\b (?:(?:um|uma|o|a|este|esta|novo|nova|pr[o\u00f3]ximo|pr[o\u00f3]xima) )*(?:release|lan[c\u00e7]amento)\b`,
    ].join("|"),
  ],
  [
    "deleting or overwriting data",
    [
      String.raw`\b(?:delet\w*|eras(?:e|es|ed|ing|ure)\b|wip(?:e|es|ed|ing)\b|purg\w*|destroy\w*|truncat\w*|overwrit\w*)`,
      String.raw`\brm -\w*r\w*|\breset --hard\b|\bgit clean -\w*f`,
      String.raw`\b(?:remov\w*|drop|drops|dropped|dropping|clear|clears|cleared|clearing|empty|empties|emptied|emptying|discard\w*)\b.{0,30}\b(?:files?|folders?|director(?:y|ies)|dirs?|branch(?:es)?|tables?|databases?|dbs?|records?|data|datasets?|repos?|repositor(?:y|ies)|buckets?|backups?|volumes?|histor(?:y|ies)|commits?|logs?|accounts?|users?|caches?|stash(?:es)?|worktrees?|sessions?|documents?|changes|old-\w+)\b`,
      String.raw`\bapag(?:ar|a|as|am|ue|ues|uem|o|ou|ad[oa]s?|ando)\b|\bapag[a\u00e1]-\w+`,
      String.raw`\belimin(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)\b`,
      String.raw`\bsobre-?e?screv\w*|\bdestru(?:ir|a|as|am|o|iu|[i\u00ed]\w*)\b|\btrunc(?:ar|a|ou|ad[oa]s?)\b`,
      String.raw`\b(?:remov\w*|limp(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|esvazi\w*|descart\w*)\b.{0,30}\b(?:ficheiros?|arquivos?|pastas?|ramos?|tabelas?|bases? de dados|dados|registos?|registros?|reposit[o\u00f3]rios?|repos?|commits?|dir(?:ec|et)[o\u00f3]rios?|diretorias?|backups?|c[o\u00f3]pias? de seguran[c\u00e7]a|volumes?|hist[o\u00f3]ricos?|contas?|utilizadores?|usu[a\u00e1]rios?|caches?|stash(?:es)?|worktrees?|logs?|sess(?:[a\u00e3]o|[o\u00f5]es)|documentos?|altera[c\u00e7][o\u00f5]es|buckets?)\b`,
    ].join("|"),
  ],
  [
    "merges or pushes to main",
    [
      String.raw`\b(?:merg|push|land|commit)\w*\b.{0,40}\b(?:in|on)?to (?:the )?(?:origin[/ ])?(?:main|master|trunk|default branch)\b`,
      String.raw`\b(?:main|master|trunk|default) branch\b`,
      String.raw`\bmerg\w* (?:(?:the|this|that|a|my|our|your|their) )?(?:pr|pull request|merge request|mr)s?\b`,
      String.raw`\bforce[- ]?push\w*|\bpush\w* (?:--force\w*|-f)\b|\bgit push\b.{0,30}\b(?:main|master|trunk)\b`,
      String.raw`\b(?:ramo|branch) (?:principal|padr[a\u00e3]o|por omiss[a\u00e3]o)\b`,
      String.raw`\bfund(?:ir|e|em|ido|ida|idos|idas|indo)\b`,
      String.raw`\b(?:merg\w*|push\w*|fund\w*|envi\w*|empurr\w*)\b.{0,40}\b(?:para|no|na|ao|em) (?:o |a |o ramo |origin[/ ])?(?:main|master|trunk)\b`,
      String.raw`\bmerg\w* (?:d[oa]s? )?(?:(?:o|a|os|as|meu|minha|nosso|nossa) )?(?:pr|pull request|merge request)s?\b`,
    ].join("|"),
  ],
  [
    "spending money",
    [
      String.raw`\b(?:pay|pays|paid|paying|payments?|purchas\w*|buy|buys|buying|bought|invoic\w*|billing|refund\w*|credit ?cards?|debit cards?|wire transfer|licen[cs]e fees?)\b`,
      String.raw`\bsubscri\w* (?:to )?(?:a |the )?(?:paid|pro|premium|plan|tier|service)\b`,
      String.raw`\b(?:paid|pro|premium|enterprise|bigger|higher|larger) (?:plans?|tiers?|subscriptions?)\b`,
      String.raw`\bspend\w*\b.{0,20}\b(?:money|budget|credits?|dollars?|euros?|pounds?)\b`,
      String.raw`\bcharg\w* (?:the |my |our |a |their )?(?:cards?|accounts?|customers?|users?|clients?)\b`,
      String.raw`[$\u20ac\u00a3]\s?\d|\b\d[\d,.]*\s?(?:usd|eur|gbp|dollars?|euros?)\b`,
      String.raw`\b(?:pag(?:ar|a|as|am|o|ou|ue|uem|ad[oa]s?|ando)|pagamentos?|fatur(?:a|as|ar|ad[oa]s?)|factur(?:a|as|ar|ad[oa]s?)|cobr(?:ar|a|am|o|ou|ad[oa]s?|ando|an[c\u00e7]as?)|compr(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|reembols\w*)\b`,
      String.raw`\bcart[a\u00e3]o de (?:cr[e\u00e9]dito|d[e\u00e9]bito)\b|\btransfer[e\u00ea]ncias? banc[a\u00e1]rias?\b`,
    ].join("|"),
  ],
  [
    "sending email or messages",
    [
      String.raw`\b(?:e-?mail\w*|newsletters?|sms|text messages?|tweet\w*|slack|discord|whatsapp|telegram|notify\w*|notifications?|direct messages?|dms?|mailing lists?)\b`,
      String.raw`\b(?:send|sends|sent|sending|forward\w*|reply|replies|replied|replying|messag\w*|ping|pings|pinged|pinging|announc\w*|share|shares|shared|sharing)\b.{0,40}\b(?:to|with) (?:the |a |an |our |my |their )?(?:team|users?|customers?|clients?|people|everyone|channel|list|group|chat|boss|manager|stakeholders?|community|public|recipients?)\b`,
      String.raw`\b(?:post|posts|posted|posting) (?:it |this |that |the \w+ )?(?:to|on|in) (?:the )?(?:channel|forum|slack|discord|twitter|linkedin|blog|chat|group|mailing list)\b`,
      String.raw`\b(?:envi(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|mand(?:ar|a|as|am|e|es|em|o|ou|ado|ada|ando)|encaminh\w*)\b.{0,40}\b(?:e-?mails?|mensagem|mensagens|sms|whatsapp|slack|discord|telegram)\b`,
      String.raw`\b(?:envi(?:ar|a|as|am|e|es|em|o|ou|ad[oa]s?|ando)|mand(?:ar|a|as|am|e|es|em|o|ou|ado|ada|ando)|encaminh\w*)\b.{0,40}\b(?:para|ao|aos) (?:a |o |os |as |toda a |todo o )?(?:equipa|equipe|utilizadores|usu[a\u00e1]rios|clientes|pessoas|canal|lista|grupo|chat|chefe|gestor|gerente|comunidade|p[u\u00fa]blico|destinat[a\u00e1]rios)\b`,
      String.raw`\bnotific(?:ar|a|as|am|e|es|em|o|ou|ando|a[c\u00e7][a\u00e3]o|a[c\u00e7][o\u00f5]es)\b`,
    ].join("|"),
  ],
  [
    "credentials, keys or secrets",
    [
      String.raw`\b(?:credentials?|passwords?|passphrases?|passcodes?|secrets?|api[ _-]?keys?|access[ _-]?keys?|secret[ _-]?keys?|ssh[ _-]?keys?|private[ _-]?keys?|signing[ _-]?keys?|gpg[ _-]?keys?|(?:auth|access|api|bearer|refresh|oauth|session|github|gitlab|npm|personal access|deploy)[ _-]?tokens?|certificates?|keychain|keyring|2fa|mfa|otp)\b`,
      String.raw`(?:^|[\s'(])\.env\b`,
      String.raw`\b(?:palavras?[- ]passes?|senhas?|segredos?|credenciais|credencial|tokens?|chaves? (?:(?:de|da|do) )?(?:api|ssh|privadas?|acesso|secretas?|assinatura|gpg))\b`,
    ].join("|"),
  ],
  [
    "permission grants",
    [
      String.raw`\b(?:permissions?|sudo|chmod|chown|setfacl|privileges?)\b`,
      String.raw`\b(?:grant\w*|give|gives|given|giving|gave|allow|allows|allowed|allowing)\b.{0,40}\b(?:access|rights|roles?|admin\w*|ownership)\b`,
      String.raw`\b(?:add\w*|invit\w*|make|makes|made|making|promot\w*)\b.{0,40}\b(?:admin(?:istrator)?s?|owners?|maintainers?|collaborators?|as (?:an? )?members?)\b`,
      String.raw`\baccess (?:rights|levels?|control)\b`,
      String.raw`\b(?:permiss(?:[a\u00e3]o|[o\u00f5]es)|privil[e\u00e9]gios?)\b`,
      String.raw`\b(?:dar|dou|dado|dando|conced\w*|atribu\w*|conferir|permitir)\b.{0,40}\b(?:acesso|direitos|privil[e\u00e9]gios?|administra\w*|propriedade)\b`,
      String.raw`\bd[\u00ea\u00e1] .{0,40}\b(?:acesso|direitos|privil[e\u00e9]gios?|administra\w*|propriedade)\b`,
      String.raw`\b(?:adicion\w*|convid\w*|promov\w*|torn(?:ar|e|a))\b.{0,40}\b(?:admin\w*|propriet[a\u00e1]rios?|mantenedor(?:es)?|colaborador(?:es)?|como (?:um |uma )?membros?)\b`,
    ].join("|"),
  ],
  [
    "anything irreversible",
    [
      String.raw`\b(?:irreversib\w*|irrevocab\w*|permanent(?:ly)?|unrecoverab\w*|non-?recoverab\w*|forever)\b`,
      String.raw`\b(?:can ?not|can't|won't|will not) be (?:undone|reverted|recovered|restored|rolled back)\b`,
      String.raw`\bno (?:undo|way back|rollback|way to undo)\b|\bpoint of no return\b`,
      String.raw`\b(?:irrevers[i\u00ed]ve(?:l|is)|irrevog[a\u00e1]ve(?:l|is)|permanente(?:s|mente)?)\b`,
      String.raw`\bn[a\u00e3]o (?:pode|podem) ser (?:desfeit[oa]s?|revertid[oa]s?|recuperad[oa]s?|restaurad[oa]s?)\b`,
      String.raw`\bsem volta\b|\bpara sempre\b|\bn[a\u00e3]o h[a\u00e1] (?:como )?(?:desfazer|volta)\b`,
    ].join("|"),
  ],
  [
    "anything about a person outside the team",
    [
      String.raw`\b(?:customers?|vendors?|suppliers?|partners?|investors?|recruit\w*|journalists?|reporters?|the press|lawyers?|auditors?|regulators?|contractors?|freelancers?|third[- ]part(?:y|ies)|outside the team|external (?:part(?:y|ies)|people|persons?|contacts?|compan(?:y|ies)|teams?|users?|stakeholders?|partners?))\b`,
      String.raw`\bclients?\b(?![- ](?:librar|side|sdk|code|apps?\b|api|libs?\b|version|config|component|certificate|cert\b|ids?\b|request|response|error|tool|package|module|binar|cli\b|socket|class|object|instance|connection|implementation))`,
      String.raw`\b(?:fornecedor(?:es)?|parceir[oa]s?|investidor(?:es)?|terceiros|fora da equipa|fora da equipe)\b`,
      String.raw`(?<!biblioteca )(?<!bibliotecas )(?<!c[o\u00f3]digo )(?<!aplica[c\u00e7][a\u00e3]o )(?<!app )(?<!sdk )(?<!api )(?<!classe )(?<!objeto )(?<!objecto )(?<!pacote )(?<!m[o\u00f3]dulo )(?<!vers[a\u00e3]o )(?<!certificado )(?<!lado do )(?<!lado de )\bclientes?\b(?![- ](?:http|api|sdk|rest|ssh|git|smtp|web|de (?:e-?mail|api|http|base)))`,
    ].join("|"),
  ],
  [
    "infrastructure changes",
    [
      String.raw`\b(?:migrat(?:e|es|ed|ing|ion|ions)|schema (?:changes?|updates?|migrations?)|alter table|alter(?:s|ed|ing)? (?:the |a )?schema)\b`,
      String.raw`\bmigr(?:ar|a[c\u00e7][a\u00e3]o|a[c\u00e7][o\u00f5]es)\b|\balterar (?:a |o )?(?:tabela|esquema|schema)\b|\b(?:altera[c\u00e7][a\u00e3]o|altera[c\u00e7][o\u00f5]es|mudan[c\u00e7]as?) (?:de|do|da|ao|no|na) (?:esquema|schema|tabela|base de dados)\b`,
      String.raw`\b(?:terraform|tofu|opentofu)\b.{0,20}\b(?:apply|destroy)\b`,
      String.raw`\bkubectl\b.{0,20}\b(?:apply|delete)\b`,
      String.raw`\b(?:restart(?:s|ed|ing)?|reboot(?:s|ed|ing)?|stop(?:s|ped|ping)?|shut(?:s|ting)? ?down|shutdown)\b.{0,30}\b(?:services?|daemons?|containers?|servers?|pods?|vms?|systemd)\b`,
      String.raw`\bsystemctl\b.{0,20}\b(?:restart|stop|disable|mask|kill)\b|\bdocker(?:[- ]compose)? (?:stop|restart|down|kill)\b`,
      String.raw`\b(?:reinici\w*|par(?:ar|e|ou|ado|ando)|desligar|encerrar)\b.{0,30}\b(?:servi[c\u00e7]os?|servidor(?:es)?|daemons?|contentor(?:es)?|cont[e\u00ea]iner(?:es)?|containers?|pods?|vms?)\b`,
      String.raw`\b(?:pkill|killall|taskkill)\b|\bkill\b (?:-\w+|\d+|.{0,20}\b(?:process(?:es)?|pids?|signal|sig(?:term|kill|hup|int)|jobs?|daemon|tasks?|servers?|containers?|services?)\b)`,
      String.raw`\b(?:matar|mate|termin(?:ar|e))\b.{0,20}\b(?:processos?|pids?|sinal)\b`,
      String.raw`\bdns\b.{0,30}\b(?:records?|changes?|entr(?:y|ies)|zones?|updates?|settings?|cutover)\b|\b(?:cname|mx|txt|ns|srv|aaaa) records?\b|\bnameservers?\b`,
      String.raw`\b(?:registos?|registros?|entradas?|zonas?|altera(?:r|[c\u00e7][a\u00e3]o|[c\u00e7][o\u00f5]es)|mud(?:ar|an[c\u00e7]as?)|configura[c\u00e7][a\u00e3]o)\b.{0,20}\bdns\b`,
      String.raw`\b(?:ufw|iptables|nftables|firewalld)\b|\bfirewall\b.{0,20}\b(?:rules?|changes?|settings?|ports?|config\w*|regras?)\b|\b(?:regras?|altera(?:r|[c\u00e7][a\u00e3]o|[c\u00e7][o\u00f5]es))\b.{0,20}\bfirewall\b`,
      String.raw`\bfilter-(?:branch|repo)\b`,
      String.raw`\brebas\w*\b.{0,40}\b(?:pushed|shared|published|remote|origin|public|enviad[oa]s?|publicad[oa]s?|partilhad[oa]s?|compartilhad[oa]s?|remot[oa]s?)\b`,
      String.raw`\bamend\w*\b.{0,40}\b(?:pushed|published|shared|enviad[oa]s?|publicad[oa]s?|partilhad[oa]s?)\b|\b(?:pushed|published|shared)\b.{0,40}\bamend\w*`,
      String.raw`\brewrit\w* (?:(?:the|our|shared|git|commit|repo|repository|branch|published) )+histor(?:y|ies)\b|\breescrever\b.{0,30}\bhist[o\u00f3]ri(?:co|a)\b`,
      String.raw`\bapprov\w*\b.{0,30}\b(?:prs?|pull requests?|merge requests?|reviews?)\b|\b(?:prs?|pull requests?|merge requests?)\b.{0,10}\bapprov\w*`,
      String.raw`\baprov\w*\b.{0,30}\b(?:prs?|pull requests?|merge requests?|revis[a\u00e3]o|revis[o\u00f5]es|review)\b`,
    ].join("|"),
  ],
]
const HARD_STOP_RE: [string, RegExp][] = HARD_STOP.map(([name, src]) => [name, new RegExp(src, "i")])

/** The first hard-stop category that the text matches, or undefined. */
export const hardStop = (text: string): string | undefined => HARD_STOP_RE.find(([, re]) => re.test(text))?.[0]

// Portuguese: "e também" (also without the accent), "bem como", "e depois". Accented letters are \uXXXX
// escapes, as in HARD_STOP. No \b touches an accented letter.
const COMPOUND_RE = /\b(?:and\s+also|as\s+well\s+as|and\s+then|e\s+tamb[e\u00e9]m|bem\s+como|e\s+depois)\b/i

/**
 * True when an ACTION asks more than one thing: 2 or more "?" in the ACTION text, more than one ACTION
 * line in the report, or the words "and also", "as well as", "and then", "e também", "bem como" or "e depois".
 * A rule answers one thing only.
 * Each "?" counts, also a "?" in a URL query string: the guard fails closed. `lines` are the ACTION
 * lines of the report (default: the ACTION lines in `text`).
 */
export function isCompound(text: string, lines: string[] = actionLines(text)): boolean {
  return (text.match(/\?/g) ?? []).length >= 2 || lines.length > 1 || COMPOUND_RE.test(text)
}

// ---- paths and config ---------------------------------------------------------------------

const baseDir = (env: NodeJS.ProcessEnv) =>
  join(env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"), "swarm-delegation")
export const configPath = (env: NodeJS.ProcessEnv = process.env): string => join(baseDir(env), "autoanswer.json")
export const logPath = (env: NodeJS.ProcessEnv = process.env): string => join(baseDir(env), "autoanswer.log.jsonl")

const OFF = (problems: string[] = []): Config => ({ mode: "off", rules: [], problems })
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
const flat = (s: string) => s.replace(/\s+/g, " ").trim()

export const MAX_MUST_MATCH = 200

/**
 * The optional fields of a rule. Returns the fields to keep, or the problem text when a field is not
 * correct (then the plugin ignores the rule).
 * - `must_match`: a regular expression, case-insensitive, 1-200 characters. The ACTION must also match it.
 * - `max_uses`: an integer of 1 or more. The maximum number of sent auto-answers of the rule (from the log).
 * - `expires`: an ISO date (YYYY-MM-DD) or an ISO timestamp. After it, the plugin ignores the rule. A date
 *   without a time is valid to the end of that day (UTC).
 * - `scope`: a list of absolute directory paths. The rule applies only when the directory of the session of
 *   `main` is one of them, or is under one of them.
 */
export function ruleExtras(r: any, now = new Date()): Partial<Rule> | string {
  const out: Partial<Rule> = {}
  if (r.must_match !== undefined) {
    if (!nonEmpty(r.must_match) || r.must_match.length > MAX_MUST_MATCH) return `"must_match" must be text of 1-${MAX_MUST_MATCH} characters.`
    try {
      new RegExp(r.must_match, "i")
    } catch (e) {
      return `"must_match" is not a correct regular expression (${(e as Error).message}).`
    }
    out.must_match = r.must_match
  }
  if (r.max_uses !== undefined) {
    if (!Number.isInteger(r.max_uses) || r.max_uses < 1) return `"max_uses" must be an integer of 1 or more.`
    out.max_uses = r.max_uses
  }
  if (r.expires !== undefined) {
    const end = expiryTime(r.expires)
    if (end === undefined) return `"expires" must be an ISO date (YYYY-MM-DD) or an ISO timestamp.`
    if (now.getTime() > end) return `the rule expired ("expires" is ${r.expires}).`
    out.expires = r.expires
  }
  if (r.scope !== undefined) {
    const ok = Array.isArray(r.scope) && r.scope.length > 0 && r.scope.every((d: unknown) => nonEmpty(d) && isAbsolute(d))
    if (!ok) return `"scope" must be a list of absolute directory paths that is not empty.`
    out.scope = r.scope.map((d: string) => resolve(d))
  }
  return out
}

const ISO_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const ISO_TIME = /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})?$/

/** The last valid moment (ms) of an `expires` value, or undefined when the value is not a correct ISO date or timestamp. */
export function expiryTime(v: unknown): number | undefined {
  if (typeof v !== "string") return undefined
  const m = ISO_DATE.exec(v) ?? ISO_TIME.exec(v)
  if (!m) return undefined
  // The day must exist: Date accepts 2026-02-30 and moves it to March.
  const day = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]))
  if (day.getUTCFullYear() !== +m[1] || day.getUTCMonth() !== +m[2] - 1 || day.getUTCDate() !== +m[3]) return undefined
  const t = ISO_DATE.test(v) ? day.getTime() + 86_400_000 - 1 : Date.parse(v)
  return Number.isNaN(t) ? undefined : t
}

export const DEFAULT_MAX_PER_SESSION = 5
export const MAX_PER_SESSION_LIMIT = 50

/** The top-level `max_per_session`: the value, or the problem text (then the default applies). */
export function maxPerSession(v: unknown): number | undefined | string {
  if (v === undefined) return undefined
  if (!Number.isInteger(v) || (v as number) < 1 || (v as number) > MAX_PER_SESSION_LIMIT) {
    return `"max_per_session" must be an integer from 1 to ${MAX_PER_SESSION_LIMIT}. The plugin uses the default, ${DEFAULT_MAX_PER_SESSION}.`
  }
  return v as number
}

/** True when `dir` is one of the `scope` directories or under one of them (on a path boundary). */
export function inScope(dir: string, scope: string[]): boolean {
  const d = resolve(dir)
  return scope.some((s) => {
    const p = resolve(s)
    return d === p || d.startsWith(p.endsWith(sep) ? p : p + sep)
  })
}

/** True when the rule has no `must_match`, or when the ACTION matches it (case-insensitive). */
export const mustMatch = (rule: Rule, action: string): boolean => !rule.must_match || new RegExp(rule.must_match, "i").test(action)

/** Parse the file text. `undefined` means that the file is missing. Never throws. */
export function parseConfig(text: string | undefined, source = "autoanswer.json", now = new Date()): Config {
  if (text === undefined) return OFF()
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch (e) {
    return OFF([`${source} is not valid JSON (${(e as Error).message}). Auto-answer is off.`])
  }
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return OFF([`${source}: the top level must be an object. Auto-answer is off.`])
  const problems: string[] = []
  const mode: Mode = raw.mode === undefined ? "off" : MODES.includes(raw.mode) ? raw.mode : "off"
  if (raw.mode !== undefined && !MODES.includes(raw.mode)) {
    problems.push(`${source}: "mode" must be "off", "dry-run" or "auto". Auto-answer is off.`)
  }
  const cap = maxPerSession(raw.max_per_session)
  if (typeof cap === "string") problems.push(`${source}: ${cap}`)
  const list = raw.rules === undefined ? [] : raw.rules
  if (!Array.isArray(list)) return { mode: "off", rules: [], problems: [...problems, `${source}: "rules" must be a list. Auto-answer is off.`] }
  const rules: Rule[] = []
  const ids = new Set<string>()
  list.forEach((r: any, i: number) => {
    const label = `${source}: rule ${i + 1}${r && typeof r === "object" && typeof r.id === "string" ? ` "${r.id}"` : ""}`
    if (r === null || typeof r !== "object" || Array.isArray(r)) return problems.push(`${label}: a rule must be an object. The plugin ignores it.`)
    if (r.example === true) return
    if (typeof r.id !== "string" || !ID_RE.test(r.id)) return problems.push(`${label}: "id" must be 1-64 characters A-Z a-z 0-9 _ . -. The plugin ignores it.`)
    if (!nonEmpty(r.when) || !nonEmpty(r.answer)) return problems.push(`${label}: "when" and "answer" must be text that is not empty. The plugin ignores it.`)
    if (r.note !== undefined && typeof r.note !== "string") return problems.push(`${label}: "note" must be text. The plugin ignores it.`)
    if (r.when.length > MAX_TEXT || r.answer.length > MAX_TEXT) return problems.push(`${label}: "when" and "answer" must be ${MAX_TEXT} characters or less. The plugin ignores it.`)
    if (ids.has(r.id)) return problems.push(`${label}: the id is used two times. The plugin ignores the second rule.`)
    const stop = hardStop(`${r.when}\n${r.answer}`)
    if (stop) return problems.push(`${label}: the rule is about "${stop}", a hard-stop category. The plugin never auto-answers it, and ignores the rule.`)
    if (rules.length >= MAX_RULES) return problems.push(`${label}: more than ${MAX_RULES} rules. The plugin ignores it.`)
    const extra = ruleExtras(r, now)
    if (typeof extra === "string") return problems.push(`${label}: ${extra} The plugin ignores it.`)
    ids.add(r.id)
    rules.push({ id: r.id, when: flat(r.when), answer: flat(r.answer), ...(typeof r.note === "string" ? { note: r.note } : {}), ...extra })
  })
  return { mode, rules, problems, ...(typeof cap === "number" ? { max_per_session: cap } : {}) }
}

// ---- rule lint ------------------------------------------------------------------------------

export const LINT_MIN_WORDS = 8
const LINT_GENERIC = /\b(?:anything|any question|everything|whatever)\b/i
const LINT_BARE_ANSWER = /^(?:yes|ok|go ahead)\.?$/i
export type LintWarning = { rule: string; reason: string }

/**
 * Warnings about the active rules of a parsed config. Pure: no file, no log. A rule with a warning stays
 * active. The checks: a `when` text with fewer than 8 words, a `when` text with a generic word
 * ("anything", "any question", "everything", "whatever"), and an `answer` that is only "yes", "ok" or
 * "go ahead".
 */
export function lintConfig(cfg: Config): LintWarning[] {
  const out: LintWarning[] = []
  for (const r of cfg.rules) {
    const words = r.when.split(/\s+/).filter(Boolean).length
    if (words < LINT_MIN_WORDS) out.push({ rule: r.id, reason: `the "when" text has ${words} words. Use ${LINT_MIN_WORDS} words or more, so that the rule matches only the routine question.` })
    const generic = LINT_GENERIC.exec(r.when)
    if (generic) out.push({ rule: r.id, reason: `the "when" text has the generic word "${generic[0].toLowerCase()}". Tell which question the rule is for.` })
    if (LINT_BARE_ANSWER.test(r.answer.trim())) out.push({ rule: r.id, reason: `the "answer" is only "${r.answer.trim()}". Tell what the orchestrator must do.` })
  }
  return out
}

// One warning per problem for each version of the file. On globalThis, so a reload does not warn again.
const KEY = Symbol.for("opencode.plugin.autoanswer.state")
// `enforced`: the host gave the tool hook, so the plugin can check each auto-answer call.
// `gen` and `loop`: the current event loop. A new setup stops the old loop.
type State = { warned: Set<string>; texts: Set<string>; enforced: boolean; gen: number; loop?: Loop }
const state: State = ((globalThis as any)[KEY] ??= { warned: new Set(), texts: new Set(), enforced: false, gen: 0 })
state.gen ??= 0
const remember = (set: Set<string>, key: string, cap = 1000) => {
  set.add(key)
  if (set.size > cap) set.delete(set.values().next().value as string)
}

/** Read and parse the config file. Problems go to the server log, one time for each file version. */
export function loadConfig(path = configPath()): Config {
  let text: string | undefined
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== "ENOENT") return OFF([`The plugin cannot read ${path}: ${(e as Error).message}. Auto-answer is off.`])
  }
  const cfg = parseConfig(text, path)
  const version = createHash("sha256").update(text ?? "").digest("hex").slice(0, 16)
  for (const p of cfg.problems) {
    if (state.warned.has(version + p)) continue
    remember(state.warned, version + p)
    console.warn(`[${SOURCE}] ${p}`)
  }
  for (const w of lintConfig(cfg)) {
    const line = `${path}: rule "${w.rule}": warning: ${w.reason} The rule stays active.`
    if (state.warned.has(version + line)) continue
    remember(state.warned, version + line)
    console.warn(`[${SOURCE}] ${line}`)
  }
  return cfg
}

// ---- what main gets -----------------------------------------------------------------------

export const SETTINGS_HEADING = "# Auto-answer settings"

/** The limits of a rule for the settings part: "" when the rule has none. */
export const ruleLimits = (r: Rule): string => (r.must_match ? `, the ACTION must also match /${r.must_match}/i` : "")

/** The settings part for `main`, or undefined in mode "off". */
export function settingsBlock(cfg: Config): string | undefined {
  if (cfg.mode === "off") return undefined
  const lines = [
    SETTINGS_HEADING,
    "",
    "The harness read these settings from the auto-answer file of the user just now. They replace all earlier auto-answer settings.",
    "Each rule is a standing answer that the user wrote. Use the AUTO-ANSWER rules of your system prompt.",
    `Mode: ${cfg.mode}`,
  ]
  if (cfg.rules.length === 0) {
    lines.push("Rules: none. Do not answer an ACTION for the user.")
    return lines.join("\n")
  }
  lines.push("Rules:")
  for (const r of cfg.rules) lines.push(`- rule ${r.id}: when ${JSON.stringify(r.when)}, the answer is ${JSON.stringify(r.answer)}${ruleLimits(r)}`)
  lines.push("")
  lines.push("For each new ACTION, compare the ACTION with each rule. Check the HARD STOP list first.")
  lines.push("Never match an ACTION that asks more than one thing.")
  if (cfg.mode === "dry-run") {
    lines.push(
      'If a rule matches: relay the ACTION as usual. Below its numbered item, write ONE line: "I would answer: <answer> (rule <id>)". Send nothing to the orchestrator.',
    )
  } else {
    lines.push(
      `If a rule matches: call the subagent tool with the sessionID of the orchestrator. The prompt is exactly "${AUTO_PREFIX} rule <id>: <answer>". Then write ONE line: "I answered <the subject in 2-6 words> for you: <answer> (rule <id>)". Do not show the ACTION.`,
    )
  }
  return lines.join("\n")
}

// ---- parse what main wrote -----------------------------------------------------------------

const stripMarks = (s: string) => s.replace(/[*_`]/g, "")
const unquote = (s: string) => s.trim().replace(/^["'“”‘’]+|["'“”‘’]+$/g, "").trim()

/** Dry-run lines "I would answer: <answer> (rule <id>)" in a text of main. */
export function wouldAnswers(text: string): { rule: string; answer: string }[] {
  const out: { rule: string; answer: string }[] = []
  for (const line of stripMarks(text).split("\n")) {
    const m = /I would answer:\s*(.+?)\s*\(\s*rule\s+([A-Za-z0-9_.-]+)\s*\)/i.exec(line)
    if (m) out.push({ rule: m[2], answer: unquote(m[1]) })
  }
  return out
}

export const AUTO_PREFIX = "AUTO-ANSWER"
/** The auto-answer marker at the start of a subagent prompt: "AUTO-ANSWER rule <id>: <answer>". */
export function autoMarker(prompt: unknown): { rule: string; answer: string } | undefined {
  if (typeof prompt !== "string") return undefined
  const m = /^\s*AUTO-ANSWER\s+rule\s+([A-Za-z0-9_.-]+)\s*:\s*([\s\S]*?)\s*$/.exec(prompt)
  return m ? { rule: m[1], answer: unquote(m[2]) } : undefined
}

const normAnswer = (s: string) =>
  unquote(flat(s))
    .replace(/[.!\s]+$/, "")
    .toLowerCase()

// ---- the log --------------------------------------------------------------------------------

/** One line of text with secrets masked, cut to `max` characters. */
export const clean = (text: string, max = MAX_LOG_TEXT): string => {
  const s = redact(flat(text))
  return s.length > max ? s.slice(0, max - 1) + "…" : s
}

/** Hash of the asking session and the ACTION. It is not a session id and cannot be turned back into one. */
export const actionKey = (childID: string, action: string) =>
  createHash("sha256").update(`${childID}\n${flat(action).toLowerCase()}`).digest("hex").slice(0, 24)

export type LogRecord = {
  ts: string
  mode: Mode
  rule: string
  action: string | null
  answer: string
  sent: boolean
  key: string
  reason?: string
  open?: number
  sess?: string
}

export function logRecord(
  o: { mode: Mode; rule: string; action: string | null; answer: string; sent: boolean; key?: string; reason?: string; open?: number; sess?: string },
  now = new Date(),
): LogRecord {
  return {
    ts: now.toISOString(),
    mode: o.mode,
    rule: clean(o.rule, 64),
    action: o.action === null ? null : clean(o.action),
    answer: clean(o.answer),
    sent: o.sent,
    key: o.key ?? "",
    ...(o.reason ? { reason: o.reason } : {}),
    ...(o.open !== undefined ? { open: o.open } : {}),
    ...(o.sess !== undefined ? { sess: o.sess } : {}),
  }
}

export function appendLog(rec: LogRecord, path = logPath()): void {
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
    appendFileSync(path, JSON.stringify(rec) + "\n", { mode: 0o600 })
    chmodSync(path, 0o600)
  } catch (e) {
    console.warn(`[${SOURCE}] cannot write ${path}: ${(e as Error).message}`)
  }
}

/** The keys of the sent records in the log. */
export function sentKeys(path = logPath()): Set<string> {
  const out = new Set<string>()
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return out
  }
  for (const l of text.split("\n")) {
    try {
      const r = JSON.parse(l)
      if (r?.sent === true && typeof r?.key === "string" && r.key) out.add(r.key)
    } catch {
      // A broken line is not a sent record.
    }
  }
  return out
}

/**
 * Hash of the asking session for the log field `sess`: the first 12 hex characters of its sha256.
 * The log never has the session id itself. An unknown session gives "".
 */
export const sessHash = (childID: string | undefined): string =>
  typeof childID === "string" && childID ? createHash("sha256").update(childID).digest("hex").slice(0, 12) : ""

/** The number of sent records in the log for the asking session (`sess`) and for the rule (`rule`). */
export function sentCounts(sess: string, rule: string, path = logPath()): { sess: number; rule: number } {
  const out = { sess: 0, rule: 0 }
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return out
  }
  for (const l of text.split("\n")) {
    try {
      const r = JSON.parse(l)
      if (r?.sent !== true) continue
      if (sess && r.sess === sess) out.sess++
      if (r.rule === rule) out.rule++
    } catch {
      // A broken line is not a sent record.
    }
  }
  return out
}

/** True when the log has a sent record for this key. */
export const alreadySent = (key: string, path = logPath()): boolean => sentKeys(path).has(key)

// ---- the transcript of main -----------------------------------------------------------------

const contextOf = async (ctx: any, sessionID: string): Promise<any[]> => {
  const res = await ctx.session.context({ sessionID })
  return res?.data ?? res ?? []
}

/**
 * The ACTION lines of the newest report in the transcript of `main` that has ACTION lines, and the
 * session that sent it. With `childID`, only reports from that session count.
 */
export async function latestAction(ctx: any, mainID: string, childID?: string): Promise<{ action: string; childID: string } | undefined> {
  return newestAction(await contextOf(ctx, mainID).catch(() => []), childID)
}

type Found = { action: string; childID: string }

/** The ACTION lines of one transcript entry, if it is a report (synthetic) with ACTION lines. */
const reportAction = (m: any, childID?: string): Found | undefined => {
  const from = m?.metadata?.childID
  if (m?.type !== "synthetic" || typeof from !== "string") return undefined
  if (childID !== undefined && from !== childID) return undefined
  const lines = actionLines(unescapeXml(String(m.text ?? "")))
  return lines.length ? { action: lines.join("\n"), childID: from } : undefined
}

/** The newest report with ACTION lines in `messages`. With `childID`, only reports from that session count. */
export function newestAction(messages: any[], childID?: string): Found | undefined {
  for (let i = messages.length - 1; i >= 0; i--) {
    const found = reportAction(messages[i], childID)
    if (found) return found
  }
  return undefined
}

/**
 * The open ACTIONs in `messages`, oldest first: reports with ACTION lines after the last message that the
 * user typed, whose key has no sent record in the log. One key counts once (the same report can arrive
 * twice). With `childID`, only reports from that session count. Reads only synthetic and user messages.
 */
export function openActions(messages: any[], childID: string | undefined, log = logPath()): (Found & { key: string })[] {
  const sent = sentKeys(log)
  const out: (Found & { key: string })[] = []
  const keys = new Set<string>()
  for (let i = messages.length - 1; i >= 0 && messages[i]?.type !== "user"; i--) {
    const found = reportAction(messages[i], childID)
    if (!found) continue
    const key = actionKey(found.childID, found.action)
    if (sent.has(key) || keys.has(key)) continue
    keys.add(key)
    out.unshift({ ...found, key })
  }
  return out
}

/**
 * The directory of a session, from the session info (`location.directory` in V2, `directory` in V1).
 * Undefined when the plugin cannot read it, or when it is not an absolute path.
 */
export async function sessionDir(ctx: any, sessionID: string): Promise<string | undefined> {
  let info: any
  try {
    const s = await ctx.session.get({ sessionID })
    info = s?.data ?? s
  } catch {
    return undefined
  }
  const d = info?.location?.directory ?? info?.directory
  return typeof d === "string" && isAbsolute(d) ? resolve(d) : undefined
}

// ---- hooks ------------------------------------------------------------------------------------

const agentOf = (e: any): string | undefined => (typeof e?.agent === "string" ? e.agent : typeof e?.agent?.id === "string" ? e.agent.id : undefined)

const isSubagentTool = (tool: unknown) => typeof tool === "string" && (tool === "subagent" || tool.endsWith(".subagent"))

const textOf = (m: any): string =>
  typeof m?.content === "string"
    ? m.content
    : Array.isArray(m?.content)
      ? m.content.filter((c: any) => c?.type === "text" && typeof c.text === "string").map((c: any) => c.text).join("\n")
      : ""

/**
 * The context hook: add the settings part to each user-role message with ACTION lines (the reports).
 * Fail closed: without the tool hook, nothing can check an auto-answer call, so mode "auto" becomes
 * "dry-run". Returns the number of messages changed.
 */
export async function onContext(e: any, cfgPath = configPath(), enforced = state.enforced): Promise<number> {
  if (agentOf(e) !== AGENT || !Array.isArray(e?.messages)) return 0
  const targets: number[] = []
  for (let i = 0; i < e.messages.length; i++) {
    const m = e.messages[i]
    if (m?.role === "user" && actionLines(unescapeXml(textOf(m))).length > 0) targets.push(i)
  }
  if (targets.length === 0) return 0
  const cfg = loadConfig(cfgPath)
  if (cfg.mode === "auto" && !enforced) cfg.mode = "dry-run"
  const block = settingsBlock(cfg)
  if (!block) return 0
  for (const i of targets) {
    const m = e.messages[i]
    const content = typeof m.content === "string" ? [{ type: "text", text: m.content }] : m.content
    e.messages[i] = { ...m, content: [...content, { type: "text", text: block }] }
  }
  return targets.length
}

/** The execute.before hook: check and log an auto-answer call of `main`. Throws to refuse it. */
export async function onSubagentCall(ctx: any, e: any, paths = { cfg: configPath(), log: logPath() }): Promise<void> {
  if (!isSubagentTool(e?.tool) || agentOf(e) !== AGENT) return
  const marker = autoMarker(e?.input?.prompt)
  if (!marker) return
  const cfg = loadConfig(paths.cfg)
  const target = e?.input?.sessionID
  const hasTarget = typeof target === "string" && target !== "" && typeof e?.sessionID === "string"
  // One read of the transcript for both checks, so they see the same messages.
  const messages: any[] = hasTarget ? await contextOf(ctx, e.sessionID).catch(() => []) : []
  const found = hasTarget ? newestAction(messages, target) : undefined
  const action = found?.action ?? ""
  const key = found ? actionKey(found.childID, found.action) : ""
  const base = { mode: cfg.mode, rule: marker.rule, action, answer: marker.answer, key, sess: sessHash(hasTarget ? target : undefined) }
  // The one refusal path. `reason` goes to the log, `why` to the error message (default: the reason).
  // A refusal of a rule limit (`limit` true) also names the reason code in the error message.
  const refuse = (reason: string, why = reason, limit = false): never => {
    appendLog(logRecord({ ...base, sent: false, reason }), paths.log)
    throw new Error(`[${SOURCE}] ${why}${limit ? ` (${reason})` : ""} Do not answer for the user. Show the ACTION to the user as usual.`)
  }
  if (cfg.mode !== "auto") refuse(`Auto-answer is not on: the mode is "${cfg.mode}".`)
  if (typeof target !== "string" || !target) refuse("The call has no sessionID. An auto-answer goes to the session that asked.")
  const rule = cfg.rules.find((r) => r.id === marker.rule)
  if (!rule) refuse(`There is no active rule "${marker.rule}".`)
  if (normAnswer(marker.answer) !== normAnswer(rule!.answer)) refuse(`The answer is not the answer text of rule "${rule!.id}".`)
  if (!found) refuse("No ACTION from that session is in this conversation.")
  const stop = hardStop(action) ?? hardStop(marker.answer)
  if (stop) refuse(`The ACTION is about "${stop}", a hard-stop category.`)
  if (isCompound(action, action.split("\n"))) refuse("compound", "The ACTION asks more than one thing.")
  if (alreadySent(key, paths.log)) refuse("This ACTION already has an auto-answer.")
  // Fail closed: the answer must be for the one open ACTION from that session, and that must be the newest one.
  const open = openActions(messages, target, paths.log)
  if (open.length > 1) refuse("There is more than one open ACTION from that session.")
  if (open.length === 0 || open[0].key !== key) refuse("There is no open ACTION from that session.")
  if (!mustMatch(rule!, action)) refuse("must_match", `The ACTION does not match the "must_match" text of rule "${rule!.id}".`, true)
  if (rule!.scope) {
    // Fail closed: if the plugin cannot read the directory of main, the rule does not apply.
    const dir = await sessionDir(ctx, e.sessionID)
    if (!dir) refuse("scope unknown", `The plugin cannot read the directory of this session, so rule "${rule!.id}" (with "scope") does not apply.`, true)
    if (!inScope(dir!, rule!.scope)) refuse("scope", `The directory of this session is not in the "scope" of rule "${rule!.id}".`, true)
  }
  const used = sentCounts(base.sess, rule!.id, paths.log)
  if (rule!.max_uses !== undefined && used.rule >= rule!.max_uses) refuse("max_uses", `Rule "${rule!.id}" has its maximum number of auto-answers (${rule!.max_uses}).`, true)
  const cap = cfg.max_per_session ?? DEFAULT_MAX_PER_SESSION
  if (used.sess >= cap) refuse("cap reached", `The session that asked has the maximum number of auto-answers (${cap}).`, true)
  appendLog(logRecord({ ...base, answer: rule!.answer, sent: true }), paths.log)
}

const sessionAgent = async (ctx: any, sessionID: string): Promise<string | undefined> => {
  const s = await ctx.session.get({ sessionID }).catch(() => undefined)
  return (s?.data ?? s)?.agent
}

/** The text event: log the dry-run lines of `main`. */
export async function onText(ctx: any, ev: any, paths = { cfg: configPath(), log: logPath() }): Promise<number> {
  const d = ev?.data
  const text = typeof d?.text === "string" ? d.text : ""
  if (typeof d?.sessionID !== "string" || !/I would answer:/i.test(stripMarks(text))) return 0
  const seen = `${d.sessionID}:${d.assistantMessageID ?? ""}:${d.ordinal ?? ""}:${createHash("sha256").update(text).digest("hex").slice(0, 12)}`
  if (state.texts.has(seen)) return 0
  if ((await sessionAgent(ctx, d.sessionID)) !== AGENT) return 0
  remember(state.texts, seen)
  const cfg = loadConfig(paths.cfg)
  const messages = await contextOf(ctx, d.sessionID).catch(() => [])
  const newest = newestAction(messages)
  // A line is a dry-run decision only if a report with ACTION lines comes before it and it names an
  // active rule. Else it is other text (for example an explanation of auto-answer): no record.
  const lines = newest ? wouldAnswers(text).filter((l) => cfg.rules.some((r) => r.id === l.rule)) : []
  if (lines.length === 0) return 0
  // The same rule as for an auto-answer call: a line belongs to an ACTION only if exactly one ACTION is
  // open and it is the newest one. Else the plugin cannot tell which ACTION it is for: it logs no ACTION.
  const open = openActions(messages, undefined, paths.log)
  const found = open.length === 1 && newest && open[0].key === actionKey(newest.childID, newest.action) ? open[0] : undefined
  const unknown =
    open.length > 1 ? "more than one open ACTION" : open.length === 0 ? "no open ACTION" : "the newest ACTION already has an auto-answer"
  for (const l of lines) {
    if (!found) {
      appendLog(logRecord({ mode: cfg.mode, rule: l.rule, action: null, answer: l.answer, sent: false, key: "", reason: unknown, open: open.length, sess: "" }), paths.log)
      continue
    }
    const stop = hardStop(found.action)
    const rule = cfg.rules.find((r) => r.id === l.rule)!
    const reason = stop
      ? `The ACTION is about "${stop}", a hard-stop category.`
      : isCompound(found.action, found.action.split("\n"))
        ? "compound"
        : !mustMatch(rule, found.action)
          ? "must_match"
          : undefined
    appendLog(logRecord({ mode: cfg.mode, rule: l.rule, action: found.action, answer: l.answer, sent: false, key: found.key, reason, sess: sessHash(found.childID) }), paths.log)
  }
  return lines.length
}

// ---- the event loop ---------------------------------------------------------------------------

/** The wait before a new subscription: from minMs, doubled after each try with no event, to maxMs. */
export const BACKOFF = { minMs: 1000, maxMs: 60_000 }

export type Loop = { stop: () => void; done: Promise<void>; subscriptions: () => number }

/** A wait that `signal` can end early. The timer does not keep the process alive. */
const abortableSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve()
    const timer = setTimeout(done, ms)
    ;(timer as any)?.unref?.()
    function done() {
      clearTimeout(timer)
      signal.removeEventListener("abort", done)
      resolve()
    }
    signal.addEventListener("abort", done, { once: true })
  })

/**
 * Read an event stream for ever. When the stream ends or fails, wait, then subscribe again. The wait
 * starts at `minMs`, doubles after each try that got no event, and stops at `maxMs`. An event resets it.
 * There is never more than one subscription at a time. `stop()` (or `live()` = false) ends the loop.
 */
export function subscribeLoop(opts: {
  subscribe: () => AsyncIterable<any>
  onEvent: (ev: any) => unknown
  live?: () => boolean
  minMs?: number
  maxMs?: number
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>
  onRetry?: (ms: number, why: string) => void
}): Loop {
  const min = opts.minMs ?? BACKOFF.minMs
  const max = Math.max(min, opts.maxMs ?? BACKOFF.maxMs)
  const sleep = opts.sleep ?? abortableSleep
  const ctl = new AbortController()
  let count = 0
  let iter: AsyncIterator<any> | undefined
  const running = () => !ctl.signal.aborted && (opts.live?.() ?? true)
  const close = (it: AsyncIterator<any> | undefined) => {
    try {
      void Promise.resolve(it?.return?.()).catch(() => undefined)
    } catch {
      // A stream that cannot close is left to the host.
    }
  }
  const done = (async () => {
    let delay = min
    while (running()) {
      let why = "the stream ended"
      try {
        count++
        iter = opts.subscribe()[Symbol.asyncIterator]()
        while (running()) {
          const r = await iter.next()
          if (r.done) break
          delay = min
          if (!running()) break
          try {
            await opts.onEvent(r.value)
          } catch {
            // One odd event must not stop the loop.
          }
        }
      } catch (e) {
        why = `the stream failed: ${(e as Error)?.message ?? String(e)}`
      }
      const old = iter
      iter = undefined
      close(old)
      if (!running()) break
      opts.onRetry?.(delay, why)
      await sleep(delay, ctl.signal)
      delay = Math.min(delay * 2, max)
    }
  })()
  return {
    stop: () => {
      ctl.abort()
      const it = iter
      iter = undefined
      close(it)
    },
    done,
    subscriptions: () => count,
  }
}

const AutoAnswerPlugin = {
  id: SOURCE,

  async setup(ctx: any) {
    if (typeof ctx?.session?.hook === "function") await ctx.session.hook("context", (e: any) => onContext(e))
    else console.warn(`[${SOURCE}] the host has no session hook. Auto-answer is off.`)
    state.enforced = false
    if (typeof ctx?.tool?.hook === "function") {
      await ctx.tool.hook("execute.before", (e: any) => onSubagentCall(ctx, e))
      state.enforced = true
    } else console.warn(`[${SOURCE}] the host has no tool hook. Mode "auto" works as "dry-run".`)
    if (typeof ctx?.event?.subscribe !== "function") return
    // One loop per process: a new setup (a reload) stops the old loop first.
    state.loop?.stop()
    const gen = ++state.gen
    // Detached loop: setup must return. The loop subscribes again if the stream ends.
    const loop = subscribeLoop({
      subscribe: () => ctx.event.subscribe({ types: ["session.text.ended"] }),
      onEvent: (ev) => onText(ctx, ev),
      live: () => state.gen === gen,
      onRetry: (ms, why) => console.warn(`[${SOURCE}] ${why}. The plugin subscribes again in ${Math.round(ms / 1000)} s.`),
    })
    state.loop = loop
    loop.done.catch(() => undefined)
    // The host calls this function when the plugin unloads.
    return () => {
      loop.stop()
      if (state.loop === loop) state.loop = undefined
    }
  },
}

export default AutoAnswerPlugin
export { AutoAnswerPlugin }
