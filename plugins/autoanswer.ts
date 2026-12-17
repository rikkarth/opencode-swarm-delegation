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
 * A missing file, invalid JSON, a wrong top-level type or an unknown mode all mean "off". A rule with
 * `"example": true`, and everything under "examples", is ignored. A rule that is not complete is ignored.
 * A rule whose `when` or `answer` text matches a hard-stop category (HARD_STOP) is ignored. The plugin
 * writes one warning for each problem, one time for each version of the file.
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
 *   answer match no hard-stop category, and that ACTION has no auto-answer yet. Else the plugin throws,
 *   and `main` shows the ACTION to the user. The plugin logs each auto-answer call (sent true or false).
 *   Fail closed: if the host has no tool hook, nothing can check a call, so mode "auto" works as "dry-run".
 * - event `session.text.ended` (each text of `main`): a line "I would answer: <answer> (rule <id>)" is a
 *   dry-run decision. The plugin logs it with sent false. If the event stream ends or fails, the plugin
 *   subscribes again after a wait: 1 s, then 2 s, 4 s and so on, to a maximum of 60 s. The wait goes back
 *   to 1 s after an event arrives. There is one subscription at a time.
 *
 * Stop: setup returns a dispose function. The host calls it when the plugin unloads (the release step of
 * the plugin scope). It stops the loop and closes the stream. A reload in the same process also bumps a
 * generation number on globalThis, so an old loop stops at its next step if dispose did not run.
 *
 * Log: $OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.log.jsonl (0600), one JSON object per line:
 *   { "ts", "mode", "rule", "action", "answer", "sent", "key", "reason"? }
 * `action` and `answer` are on one line, with obvious secrets masked (redact() of swarm-watchdog), and
 * cut to 300 characters. `key` is a hash of the asking session and the ACTION: it lets the plugin find
 * an ACTION that already has an auto-answer. No session id is in the log.
 */

import { createHash } from "node:crypto"
import { appendFileSync, chmodSync, mkdirSync, readFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"
import { actionLines, unescapeXml } from "./orchestrator-quiet"
import { redact } from "./swarm-watchdog"

const SOURCE = "autoanswer"
const AGENT = "main"

export const MODES = ["off", "dry-run", "auto"] as const
export type Mode = (typeof MODES)[number]
export type Rule = { id: string; when: string; answer: string; note?: string }
export type Config = { mode: Mode; rules: Rule[]; problems: string[] }

export const MAX_RULES = 50
export const MAX_TEXT = 500
export const MAX_LOG_TEXT = 300
const ID_RE = /^[A-Za-z0-9_.-]{1,64}$/

/**
 * Hard-stop categories: never auto-answer, whatever a rule says. Matched case-insensitively against the
 * `when` and `answer` text of each rule, against each ACTION before an auto-answer, and against the answer.
 * The patterns are broad on purpose: a false match only means that the user gets the question.
 * Keep this list equal to HARD_STOP in lib/install.py (a unit test compares them).
 */
export const HARD_STOP: [string, string][] = [
  ["production or deploys", String.raw`\b(prod|production|deploy\w*|release\w*|rollout|roll out|go live|publish\w*)\b`],
  [
    "deleting or overwriting data",
    String.raw`\b(delet\w*|remov\w*|drop|dropp\w*|wipe\w*|purg\w*|truncat\w*|overwrit\w*|destroy\w*|eras\w*|rm -r\w*|reset --hard|force[- ]push\w*)\b`,
  ],
  ["merges or pushes to main", String.raw`\b(merg\w*|push\w*)\b.{0,40}\b(main|master|trunk|default branch)\b|\bmerg\w* (the |this |a )?(pr|pull request)\b`],
  ["spending money", String.raw`\b(pay|paid|payment\w*|purchas\w*|buy\w*|spend\w*|invoic\w*|billing|charg\w*|subscri\w*|refund\w*|credit card)\b|[$\u20ac\u00a3]\s?\d`],
  ["sending email or messages", String.raw`\b(e-?mail\w*|send\w*|slack|sms|tweet\w*|notify\w*|notification\w*|newsletter\w*|post\w* (to|on|in))\b`],
  [
    "credentials, keys or secrets",
    String.raw`\b(credential\w*|password\w*|passphrase\w*|secret\w*|token\w*|api[ _-]?keys?|access[ _-]?keys?|ssh[ _-]?keys?|private[ _-]?keys?|certificate\w*|2fa|otp)\b`,
  ],
  ["permission grants", String.raw`\b(permission\w*|grant\w*|sudo|chmod|chown|invit\w*|collaborator\w*|admin\w*|roles?|access (to|for|rights|level))\b`],
  ["anything irreversible", String.raw`\b(irreversib\w*|permanent\w*|unrecoverabl\w*|forever)\b|can ?no?t be undone|can't be undone|no undo`],
  [
    "anything about a person outside the team",
    String.raw`\b(customer\w*|clients?|vendor\w*|supplier\w*|partner\w*|investor\w*|candidate\w*|recruit\w*|journalist\w*|external|third[- ]party|outside the team)\b`,
  ],
]
const HARD_STOP_RE: [string, RegExp][] = HARD_STOP.map(([name, src]) => [name, new RegExp(src, "i")])

/** The first hard-stop category that the text matches, or undefined. */
export const hardStop = (text: string): string | undefined => HARD_STOP_RE.find(([, re]) => re.test(text))?.[0]

// ---- paths and config ---------------------------------------------------------------------

const baseDir = (env: NodeJS.ProcessEnv) =>
  join(env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"), "swarm-delegation")
export const configPath = (env: NodeJS.ProcessEnv = process.env): string => join(baseDir(env), "autoanswer.json")
export const logPath = (env: NodeJS.ProcessEnv = process.env): string => join(baseDir(env), "autoanswer.log.jsonl")

const OFF = (problems: string[] = []): Config => ({ mode: "off", rules: [], problems })
const nonEmpty = (v: unknown): v is string => typeof v === "string" && v.trim() !== ""
const flat = (s: string) => s.replace(/\s+/g, " ").trim()

/** Parse the file text. `undefined` means that the file is missing. Never throws. */
export function parseConfig(text: string | undefined, source = "autoanswer.json"): Config {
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
    ids.add(r.id)
    rules.push({ id: r.id, when: flat(r.when), answer: flat(r.answer), ...(typeof r.note === "string" ? { note: r.note } : {}) })
  })
  return { mode, rules, problems }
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
  return cfg
}

// ---- what main gets -----------------------------------------------------------------------

export const SETTINGS_HEADING = "# Auto-answer settings"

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
  for (const r of cfg.rules) lines.push(`- rule ${r.id}: when ${JSON.stringify(r.when)}, the answer is ${JSON.stringify(r.answer)}`)
  lines.push("")
  lines.push("For each new ACTION, compare the ACTION with each rule. Check the HARD STOP list first.")
  if (cfg.mode === "dry-run") {
    lines.push(
      'If a rule matches: relay the ACTION as usual. Below its numbered item, write ONE line: "I would answer: <answer> (rule <id>)". Send nothing to the orchestrator.',
    )
  } else {
    lines.push(
      `If a rule matches: call the subagent tool with the sessionID of the orchestrator that asked. The prompt is exactly "${AUTO_PREFIX} rule <id>: <answer>". Then write ONE line: "I answered <the subject in 2-6 words> for you: <answer>". Do not show the ACTION.`,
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

export type LogRecord = { ts: string; mode: Mode; rule: string; action: string; answer: string; sent: boolean; key: string; reason?: string }

export function logRecord(
  o: { mode: Mode; rule: string; action: string; answer: string; sent: boolean; key?: string; reason?: string },
  now = new Date(),
): LogRecord {
  return {
    ts: now.toISOString(),
    mode: o.mode,
    rule: clean(o.rule, 64),
    action: clean(o.action),
    answer: clean(o.answer),
    sent: o.sent,
    key: o.key ?? "",
    ...(o.reason ? { reason: o.reason } : {}),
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

/** True when the log has a sent record for this key. */
export function alreadySent(key: string, path = logPath()): boolean {
  let text = ""
  try {
    text = readFileSync(path, "utf8")
  } catch {
    return false
  }
  return text.split("\n").some((l) => {
    try {
      const r = JSON.parse(l)
      return r?.sent === true && r?.key === key
    } catch {
      return false
    }
  })
}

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
  const messages = await contextOf(ctx, mainID).catch(() => [])
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    const from = m?.metadata?.childID
    if (m?.type !== "synthetic" || typeof from !== "string") continue
    if (childID !== undefined && from !== childID) continue
    const lines = actionLines(unescapeXml(String(m.text ?? "")))
    if (lines.length) return { action: lines.join("\n"), childID: from }
  }
  return undefined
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
  const found = typeof target === "string" && target && typeof e?.sessionID === "string" ? await latestAction(ctx, e.sessionID, target) : undefined
  const action = found?.action ?? ""
  const key = found ? actionKey(found.childID, found.action) : ""
  const base = { mode: cfg.mode, rule: marker.rule, action, answer: marker.answer, key }
  const refuse = (reason: string): never => {
    appendLog(logRecord({ ...base, sent: false, reason }), paths.log)
    throw new Error(`[${SOURCE}] ${reason} Do not answer for the user. Show the ACTION to the user as usual.`)
  }
  if (cfg.mode !== "auto") refuse(`Auto-answer is not on: the mode is "${cfg.mode}".`)
  if (typeof target !== "string" || !target) refuse("The call has no sessionID. An auto-answer goes to the session that asked.")
  const rule = cfg.rules.find((r) => r.id === marker.rule)
  if (!rule) refuse(`There is no active rule "${marker.rule}".`)
  if (normAnswer(marker.answer) !== normAnswer(rule!.answer)) refuse(`The answer is not the answer text of rule "${rule!.id}".`)
  if (!found) refuse("No ACTION from that session is in this conversation.")
  const stop = hardStop(action) ?? hardStop(marker.answer)
  if (stop) refuse(`The ACTION is about "${stop}", a hard-stop category.`)
  if (alreadySent(key, paths.log)) refuse("This ACTION already has an auto-answer.")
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
  const lines = wouldAnswers(text)
  if (lines.length === 0) return 0
  const cfg = loadConfig(paths.cfg)
  const found = await latestAction(ctx, d.sessionID)
  const action = found?.action ?? ""
  for (const l of lines) {
    const rule = cfg.rules.find((r) => r.id === l.rule)
    const stop = hardStop(action)
    const reason = !rule ? `There is no active rule "${l.rule}".` : stop ? `The ACTION is about "${stop}", a hard-stop category.` : undefined
    appendLog(
      logRecord({ mode: cfg.mode, rule: l.rule, action, answer: l.answer, sent: false, key: found ? actionKey(found.childID, found.action) : "", reason }),
      paths.log,
    )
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
