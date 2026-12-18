/**
 * Swarm watchdog (OpenCode V2): a live board of running sessions, and a warning when a
 * subagent session runs for a long time without a sign of progress. Warn-only: the plugin
 * never interrupts a session.
 *
 * Event payloads (captured from GET /api/event on v2.4.5, plus the OpenAPI schemas at
 * /openapi.json). Every event is { id, created (ms), type, location?, data, durable? }.
 *   session.created             { sessionID, projectID, location, parentID?, slug?, title?, agent?, model?, ... }
 *   session.execution.started   { sessionID }
 *   session.execution.succeeded { sessionID }
 *   session.execution.failed    { sessionID, error }
 *   session.execution.interrupted { sessionID, reason: "user"|"shutdown"|"superseded"|"inactivity" }
 *   session.idle                { sessionID }
 *   session.step.started        { sessionID, agent, model, assistantMessageID, started (ms), snapshot? }
 *   session.step.ended          { sessionID, assistantMessageID, finish, tokens, cost, ... }
 *   session.tool.input.started  { sessionID, assistantMessageID, id (tool call id), name }
 *   session.tool.called         { sessionID, assistantMessageID, id, input, executed }   <- no tool name here
 *   session.tool.success        { sessionID, assistantMessageID, id, content, metadata }
 *   session.tool.failed         (same family; not captured, handled like success)
 *   session.text.ended          { sessionID, assistantMessageID, ordinal, text }          <- full text of the part
 * The tool name only comes with `tool.input.started`, so the plugin keeps a call id -> name map.
 * The plugin context has no `session.active` and no scope/close hook (checked with a probe
 * plugin: keys of ctx are agent, event, session, tool, ... ). Execution state therefore comes
 * from the events: a session with a `step.started` or `tool.called` event counts as running
 * until an execution end event or `session.idle` arrives. A session that waits in a long tool
 * call sends no events, so every tick also reads `ctx.session.list({ limit: 200 })`: an item runs
 * when `time.busy > time.idle` (`time.idle` may be missing). That covers sessions that were
 * running when the plugin loaded; their silence clock starts at the first tick that sees them.
 *
 * Per-session record: { agent, parentID, startedAt, lastEventAt, lastTool, lastToolArgs (80),
 * toolCount, lastText (120), lastSignalAt }. `lastSignalAt` moves when a text part has a line
 * that starts with `PROGRESS:` or `ACTION:` (prefixes like "- " or "**" are ignored), when
 * an execution succeeds, and when an execution starts.
 *
 * Every `tick_s` seconds the plugin (1) writes the board atomically to $SWARM_BOARD_PATH, else
 * ${XDG_STATE_HOME:-~/.local/state}/swarm/board.json (the same rule as bin/swarm-status), with the sessions that run
 * now, plus their ancestors, and (2) sends warnings. A child session (one with a parentID)
 * that is running, with elapsed > stall_min and no signal for more than stall_min, gets one
 * `WATCHDOG:` synthetic message to its root session and one to its direct parent (when that
 * is a different session). A warning goes out at most once per stall_min window
 * (bucket = floor(elapsed / stall_min)). The message id is `msg_wd_<child>_<boot>_<run>_<seq>`:
 * `boot` is a token made once per server process (the first plugin setup; a reload keeps it), so
 * the counters that start again after a restart cannot repeat an id of the process before; `run`
 * counts the executions of the child (one session can run many times, for example an
 * orchestrator that keeps one session for its whole life), and `seq` counts the warnings of
 * that execution and never goes back. So every warning of a session has its own id, and core
 * admits an id once, so a reload with the same state cannot send the same warning twice. The
 * root copy takes the suffix `_root`: the two messages go to different sessions. The plugin
 * stops after MAX_WARNINGS warnings since the later of the execution start and the last
 * PROGRESS:/ACTION: signal, so a session whose end event was lost does not warn for ever, and a
 * new signal (for example from a new division) starts the count again. The main session (no
 * parentID) and idle sessions never get a warning.
 *
 * Config, read on every tick: $OPENCODE_CONFIG_DIR/swarm-delegation/watchdog.json
 * (default ~/.config/opencode/swarm-delegation/watchdog.json), created with the defaults when
 * missing:  { "enabled": true, "stall_min": 30, "tick_s": 60, "include_snippets": true }
 * `enabled: false` is the kill switch (no board, no warnings). Invalid JSON means defaults.
 * `include_snippets: false` keeps the tool arguments and the text out of the board and the warnings.
 * orchestrator-quiet reads `quiet_max_wait_minutes` from the same file.
 *
 * Reload: a plugin file edit loads a new module instance. The state lives on globalThis
 * (Symbol.for key) and keeps one timer handle and a generation number: setup clears the old
 * timer and bumps the generation, so an old loop stops. If the event stream ends or fails, the
 * loop subscribes again (backoff 1 s up to 30 s) and the tick timer keeps running; only a new
 * generation stops it.
 *
 * Privacy: the board and the warnings carry the last tool arguments (80 chars) and the last
 * text (120 chars), unless `include_snippets` is false. Before it keeps a snippet, the plugin
 * masks obvious secrets (`redact`: Bearer tokens, key=value pairs with a secret-like key, and
 * well-known token prefixes). This is a best effort, not a guarantee. The board file and its
 * directory are private (0600, 0700).
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const SOURCE = "swarm-watchdog"
const TYPES = [
  "session.created",
  "session.execution.started",
  "session.execution.succeeded",
  "session.execution.failed",
  "session.execution.interrupted",
  "session.idle",
  "session.step.started",
  "session.step.ended",
  "session.tool.input.started",
  "session.tool.called",
  "session.tool.success",
  "session.tool.failed",
  "session.text.ended",
]

export const DEFAULTS = { enabled: true, stall_min: 30, tick_s: 60, include_snippets: true }
export type Config = typeof DEFAULTS

const MAX_WARNINGS = 6
const MAX_TOOL_NAMES = 2000
const MAX_RESOLVE_PER_TICK = 40
const LIST_LIMIT = 200
const FIRST_TICK_MS = 3000
// Longest wait for one host call (session.list/get/synthetic). A hung call must not stall the ticks.
const HOST_TIMEOUT_MS = 10_000

export type Sess = {
  id: string
  agent?: string
  parentID?: string | null // undefined: not resolved yet. null: no parent (a main session).
  title?: string
  resolved: boolean
  executing: boolean
  startedAt: number
  lastEventAt: number
  lastSignalAt: number
  lastTool?: string
  lastToolArgs: string
  toolCount: number
  lastText: string
  warned: number // highest bucket already warned in this execution
  warnings: number // warnings since the later of the execution start and the last signal
  run: number // executions seen for this session; part of the warning id
  seq: number // warnings sent in this execution; never goes back within it; part of the warning id
}
export type State = {
  sessions: Map<string, Sess>
  toolNames: Map<string, string>
  timer?: ReturnType<typeof setTimeout>
  gen: number
  boot?: string // per-process token in the warning ids; made once, kept by a reload (the state is on globalThis)
}

// On globalThis, so a reloaded module instance shares it with the old one.
const KEY = Symbol.for("opencode.plugin.swarm-watchdog.state")
export const makeState = (): State => ({ sessions: new Map(), toolNames: new Map(), gen: 0 })
const globalState = (): State => ((globalThis as any)[KEY] ??= makeState())

/** The per-process token of the warning ids: made on first use (plugin setup), then stable. Short ASCII. */
export const bootOf = (st: State): string => (st.boot ??= Date.now().toString(36))

// ---- paths and config ---------------------------------------------------------------------

export const configPath = (env: NodeJS.ProcessEnv = process.env): string => {
  const dir = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  return join(dir, "swarm-delegation", "watchdog.json")
}
export const boardPath = (env: NodeJS.ProcessEnv = process.env): string =>
  env.SWARM_BOARD_PATH || join(env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "swarm", "board.json")

const positive = (v: unknown, fallback: number) => (typeof v === "number" && Number.isFinite(v) && v > 0 ? v : fallback)

/** Read the config. Missing file: write the defaults. Invalid JSON: defaults, file untouched. */
export const readConfig = (path = configPath()): Config => {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      try {
        mkdirSync(dirname(path), { recursive: true })
        writeFileSync(path, JSON.stringify(DEFAULTS, null, 2) + "\n", { flag: "wx" })
      } catch {
        // Read-only dir or a race with another writer: the defaults still apply.
      }
    }
    return { ...DEFAULTS }
  }
  try {
    const raw = JSON.parse(text)
    if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return { ...DEFAULTS }
    return {
      enabled: raw.enabled !== false,
      stall_min: positive(raw.stall_min, DEFAULTS.stall_min),
      tick_s: positive(raw.tick_s, DEFAULTS.tick_s),
      include_snippets: raw.include_snippets !== false,
    }
  } catch {
    return { ...DEFAULTS }
  }
}

// ---- events -------------------------------------------------------------------------------

const clip = (s: string, n: number) => (s.length > n ? s.slice(0, n - 1) + "…" : s)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

const MASK = "[redacted]"
const SECRET_KEY = "[A-Za-z0-9_.-]*(?:api[_-]?key|apikey|token|secret|passw(?:or)?d|pwd|auth|credential|private[_-]?key|access[_-]?key)[A-Za-z0-9_.-]*"
const REDACTIONS: [RegExp, string][] = [
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/gi, `$1 ${MASK}`],
  [new RegExp(`(${SECRET_KEY}["']?\\s*[=:]\\s*["']?)(?!(?:Bearer|Basic|Token)\\b|\\[redacted\\])[^\\s"'&,;]+`, "gi"), `$1${MASK}`],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|glpat-[A-Za-z0-9_-]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{30,})\b/g, MASK],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, MASK],
  [/(:\/\/[^\s:/@]+:)[^\s@/]+@/g, `$1${MASK}@`],
]

/** Mask obvious secrets in a snippet: Bearer tokens, key=value with a secret-like key, known token prefixes, URL passwords. */
export const redact = (s: string): string => REDACTIONS.reduce((acc, [re, to]) => acc.replace(re, to), s)

/** True when a line of the text starts with PROGRESS: or ACTION: (list, quote and emphasis prefixes ignored). */
export const hasSignal = (text: string): boolean =>
  text
    .split("\n")
    .map((l) => l.replace(/^[\s>*_`#-]*(\d+[.)]\s*)?[*_`]*/, ""))
    .some((l) => /^(PROGRESS|ACTION):/i.test(l))

const toolArgs = (input: any): string => {
  if (input === null || input === undefined) return ""
  if (typeof input === "string") return clip(redact(oneLine(input)), 80)
  const first = input.command ?? input.filePath ?? input.path ?? input.pattern ?? input.url ?? input.query
  return clip(redact(oneLine(typeof first === "string" ? first : JSON.stringify(input) ?? "")), 80)
}

const blank = (id: string, now: number): Sess => ({
  id,
  resolved: false,
  executing: false,
  startedAt: now,
  lastEventAt: now,
  lastSignalAt: now,
  lastToolArgs: "",
  toolCount: 0,
  lastText: "",
  warned: 0,
  warnings: 0,
  run: 0,
  seq: 0,
})

const get = (st: State, id: string, now: number): Sess => {
  let s = st.sessions.get(id)
  if (!s) st.sessions.set(id, (s = blank(id, now)))
  return s
}

const startRun = (s: Sess, now: number) => {
  s.executing = true
  s.startedAt = s.lastEventAt = s.lastSignalAt = now
  s.toolCount = 0
  s.warned = 0
  s.warnings = 0
  s.run++
  s.seq = 0
}

/** Fold one event into the state. Never throws on odd payloads. */
export function applyEvent(st: State, event: any, fallbackNow = Date.now()): void {
  const type = event?.type
  const d = event?.data
  const id = d?.sessionID
  if (typeof type !== "string" || typeof id !== "string") return
  const now = typeof event.created === "number" ? event.created : fallbackNow
  const s = get(st, id, now)
  // A session that already ran before the plugin loaded shows up through its first working event.
  const touch = () => {
    if (!s.executing) startRun(s, now)
    s.lastEventAt = now
  }
  switch (type) {
    case "session.created":
      s.parentID = typeof d.parentID === "string" ? d.parentID : null
      if (typeof d.agent === "string") s.agent = d.agent
      if (typeof d.title === "string") s.title = d.title
      s.resolved = true
      break
    case "session.execution.started":
      startRun(s, now)
      break
    case "session.execution.succeeded":
      s.lastSignalAt = now
      s.lastEventAt = now
      s.executing = false
      break
    case "session.execution.failed":
    case "session.execution.interrupted":
    case "session.idle":
      s.lastEventAt = now
      s.executing = false
      break
    case "session.step.started":
      if (typeof d.agent === "string") s.agent = d.agent
      touch()
      break
    case "session.tool.input.started":
      if (typeof d.id === "string" && typeof d.name === "string") {
        st.toolNames.set(d.id, d.name)
        if (st.toolNames.size > MAX_TOOL_NAMES) st.toolNames.delete(st.toolNames.keys().next().value as string)
      }
      touch()
      break
    case "session.tool.called":
      touch()
      s.lastTool = (typeof d.id === "string" && st.toolNames.get(d.id)) || s.lastTool || "tool"
      s.lastToolArgs = toolArgs(d.input)
      s.toolCount++
      break
    case "session.text.ended": {
      s.lastEventAt = now
      const text = typeof d.text === "string" ? d.text : ""
      if (text) {
        s.lastText = clip(redact(oneLine(text)).slice(-120), 120)
        if (hasSignal(text)) {
          s.lastSignalAt = now
          s.warnings = 0 // a new signal starts the MAX_WARNINGS count again
        }
      }
      break
    }
    default:
      // step.ended, tool.success, tool.failed: activity only. They never start or end a run.
      s.lastEventAt = now
  }
}

// ---- tree, board, stalls --------------------------------------------------------------------

/** Chain from a session up to its topmost known ancestor: [self, parent, ..., root]. Cycle-safe. */
export function chainOf(st: State, id: string): Sess[] {
  const out: Sess[] = []
  const seen = new Set<string>()
  for (let cur = st.sessions.get(id); cur && !seen.has(cur.id) && out.length < 16; ) {
    seen.add(cur.id)
    out.push(cur)
    cur = cur.parentID ? st.sessions.get(cur.parentID) : undefined
  }
  return out
}

export type BoardRow = {
  id: string
  agent: string | null
  parentID: string | null
  title: string | null
  startedAt: number
  lastEventAt: number
  lastSignalAt: number
  lastTool: string | null
  lastToolArgs: string
  lastText: string
  state: "running" | "idle"
}

/** Sessions that run now, plus every ancestor of those (so the tree reads from the top). */
export function buildBoard(st: State, now: number, includeSnippets = true): { updatedAt: number; sessions: BoardRow[] } {
  const keep = new Set<string>()
  for (const s of st.sessions.values()) if (s.executing) for (const c of chainOf(st, s.id)) keep.add(c.id)
  const sessions = [...keep]
    .map((id) => st.sessions.get(id) as Sess)
    .sort((a, b) => a.startedAt - b.startedAt)
    .map((s) => ({
      id: s.id,
      agent: s.agent ?? null,
      parentID: s.parentID ?? null,
      title: s.title ?? null,
      startedAt: s.startedAt,
      lastEventAt: s.lastEventAt,
      lastSignalAt: s.lastSignalAt,
      lastTool: s.lastTool ?? null,
      lastToolArgs: includeSnippets ? s.lastToolArgs : "",
      lastText: includeSnippets ? s.lastText : "",
      state: s.executing ? ("running" as const) : ("idle" as const),
    }))
  return { updatedAt: now, sessions }
}

/** Atomic write: tmp file in the same dir, then rename. */
export function writeBoard(path: string, board: unknown): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const tmp = `${path}.${process.pid}.tmp`
  writeFileSync(tmp, JSON.stringify(board, null, 1) + "\n", { mode: 0o600 })
  renameSync(tmp, path)
}

export type Stall = { child: Sess; bucket: number; elapsedMin: number; silentMin: number; idleMin: number; root: Sess; parent: Sess }

/** Running child sessions that are over stall_min in both elapsed time and time since the last signal. */
export function findStalls(st: State, cfg: Config, now: number): Stall[] {
  const stallMs = cfg.stall_min * 60_000
  const out: Stall[] = []
  for (const s of st.sessions.values()) {
    if (!s.executing || !s.parentID) continue // idle, or the main session itself
    const elapsed = now - s.startedAt
    const silent = now - s.lastSignalAt
    if (elapsed <= stallMs || silent <= stallMs) continue
    const bucket = Math.floor(elapsed / stallMs)
    if (bucket <= s.warned || s.warnings >= MAX_WARNINGS) continue
    const chain = chainOf(st, s.id)
    const parent = chain[1]
    const root = chain[chain.length - 1]
    if (!parent || !root || root.id === s.id) continue
    out.push({
      child: s,
      bucket,
      elapsedMin: Math.floor(elapsed / 60_000),
      silentMin: Math.floor(silent / 60_000),
      idleMin: Math.floor((now - s.lastEventAt) / 60_000),
      root,
      parent,
    })
  }
  return out
}

export const escapeXml = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;")

const idPart = (id: string) => id.replace(/[^A-Za-z0-9]/g, "")

/**
 * Message id for one warning: child, process token, execution number and warning number of that execution.
 * Unique for the life of a session, also across a server restart. `target` "root" is the copy for a root
 * that is not the parent.
 */
export const stallID = (childID: string, boot: string, run: number, seq: number, target: "parent" | "root" = "parent") =>
  `msg_wd_${idPart(childID)}_${idPart(boot)}_${run}_${seq}${target === "root" ? "_root" : ""}`

export const stallText = (x: Stall, includeSnippets = true): string => {
  const c = x.child
  const args = includeSnippets ? c.lastToolArgs : ""
  const tool = c.lastTool ? `${c.lastTool}${args ? " " + args : ""}` : "none"
  const body =
    `WATCHDOG: ${c.agent ?? "agent"} ${c.id} running ${x.elapsedMin} min, no PROGRESS/ACTION/result for ${x.silentMin} min, ` +
    `idle ${x.idleMin} min, last tool ${tool}. Run swarm-status ${c.id}. ` +
    // `warnings` counts the messages already sent since the run start or the last signal; this one is the next.
    `Warning ${Math.min(c.warnings + 1, MAX_WARNINGS)} of ${MAX_WARNINGS}.`
  return `<background-result kind="subagent" sessionID="${escapeXml(c.id)}" state="running" description="Watchdog">\n${escapeXml(body)}\n</background-result>`
}

// ---- tick -----------------------------------------------------------------------------------

const unwrap = (r: any) => r?.data ?? r

/** Settle with the call's result, or with `undefined` after `ms` or on a rejection. Never throws. */
export async function withTimeout<T>(call: () => Promise<T>, ms: number): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<undefined>((r) => {
    timer = setTimeout(() => r(undefined), ms)
    ;(timer as any)?.unref?.()
  })
  try {
    return await Promise.race([Promise.resolve().then(call).catch(() => undefined), late])
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Align the state with the session list of the server. A session that waits in a long tool call, or
 * for its workers, sends no events, so events alone would hide it. The list has `time.busy` (set when
 * a run starts) and `time.idle` (set when it ends): a session runs when busy > idle. A running session
 * that the plugin has not seen working starts here, with its real start time (`busy`) but a fresh
 * signal clock (the text it wrote earlier is not known). A session that the plugin thinks is running,
 * but that the list shows as idle since after its start, is closed (a lost end event).
 */
export function reconcile(st: State, items: any[], now: number): void {
  for (const it of items) {
    if (typeof it?.id !== "string") continue
    const busy = it.time?.busy
    const idle = typeof it.time?.idle === "number" ? it.time.idle : 0
    const running = typeof busy === "number" && busy > idle
    const s = st.sessions.get(it.id)
    if (!s && !running) continue
    const sess = s ?? get(st, it.id, now)
    if (!sess.resolved && "parentID" in it) {
      sess.parentID = typeof it.parentID === "string" ? it.parentID : null
      if (typeof it.agent === "string") sess.agent = it.agent
      if (typeof it.title === "string") sess.title = it.title
      sess.resolved = true
    }
    if (running && !sess.executing) {
      sess.executing = true
      sess.startedAt = busy
      sess.lastEventAt = Math.max(typeof it.time?.updated === "number" ? it.time.updated : busy, busy)
      sess.lastSignalAt = now
      sess.toolCount = 0
      sess.warned = 0
      sess.warnings = 0
      sess.run++ // a run start, like startRun: a new id range
      sess.seq = 0
    } else if (!running && sess.executing && idle >= sess.startedAt) {
      sess.executing = false
    }
  }
}

/** Look up agent, parentID and title of running sessions and their ancestors that are not resolved yet. */
async function resolve(ctx: any, st: State, now: number, hostMs: number): Promise<void> {
  let budget = MAX_RESOLVE_PER_TICK
  // All lookups of one tick share one time limit, so slow calls cannot add up. The rest waits for the next tick.
  const deadline = Date.now() + hostMs
  for (let pass = 0; pass < 8 && budget > 0; pass++) {
    const need = new Set<string>()
    for (const s of [...st.sessions.values()].filter((x) => x.executing)) {
      const seen = new Set<string>()
      for (let cur: Sess | undefined = s; cur && !seen.has(cur.id); cur = cur.parentID ? get(st, cur.parentID, now) : undefined) {
        seen.add(cur.id)
        if (!cur.resolved) {
          need.add(cur.id)
          break
        }
      }
    }
    if (need.size === 0) return
    for (const id of need) {
      if (budget-- <= 0 || Date.now() > deadline) return
      const info = unwrap(await withTimeout(() => ctx.session.get({ sessionID: id }), hostMs))
      const s = st.sessions.get(id)
      if (!s || !info || typeof info !== "object") continue
      s.parentID = typeof info.parentID === "string" ? info.parentID : null
      if (typeof info.agent === "string") s.agent = info.agent
      if (typeof info.title === "string") s.title = info.title
      s.resolved = true
    }
  }
}

export type TickResult = { enabled: boolean; sent: number; board?: string }

/** One watchdog pass: config, resolve, board, warnings. Exported with an explicit `now` for tests. */
export async function tick(
  ctx: any,
  st: State,
  opts: { now?: number; cfgPath?: string; board?: string; hostTimeoutMs?: number } = {},
): Promise<TickResult & { cfg: Config }> {
  const now = opts.now ?? Date.now()
  const hostMs = opts.hostTimeoutMs ?? HOST_TIMEOUT_MS
  const cfg = readConfig(opts.cfgPath)
  if (!cfg.enabled) return { enabled: false, sent: 0, cfg }
  if (typeof ctx?.session?.list === "function") {
    const list = unwrap(await withTimeout(() => ctx.session.list({ limit: LIST_LIMIT }), hostMs))
    if (Array.isArray(list)) reconcile(st, list, now)
  }
  await resolve(ctx, st, now, hostMs)
  const board = opts.board ?? boardPath()
  try {
    writeBoard(board, buildBoard(st, now, cfg.include_snippets))
  } catch (e) {
    console.warn(`[${SOURCE}] cannot write ${board}: ${(e as Error).message}`)
  }
  let sent = 0
  for (const x of findStalls(st, cfg, now)) {
    const text = stallText(x, cfg.include_snippets)
    // The next warning number of this execution. It moves only when a warning went out, so a retry keeps the id.
    const seq = x.child.seq + 1
    const boot = bootOf(st)
    const targets = [{ to: x.parent, id: stallID(x.child.id, boot, x.child.run, seq) }]
    if (x.root.id !== x.parent.id) targets.push({ to: x.root, id: stallID(x.child.id, boot, x.child.run, seq, "root") })
    const results = await Promise.all(
      targets.map(async (t) => {
        const ok = await withTimeout(
          () =>
            ctx.session
              .synthetic({
                id: t.id,
                sessionID: t.to.id,
                description: "Watchdog",
                text,
                metadata: { source: SOURCE, watchdogChildID: x.child.id, bucket: x.bucket },
                delivery: "steer",
              })
              .then(() => true),
          hostMs,
        )
        return ok === true
      }),
    )
    sent += results.filter(Boolean).length
    // Retry next tick only if nothing went out. The ids make a repeat of a delivered one harmless.
    if (results.some(Boolean)) {
      x.child.warned = x.bucket
      x.child.warnings++
      x.child.seq = seq
    }
  }
  return { enabled: true, sent, cfg, board }
}

// ---- plugin ---------------------------------------------------------------------------------

// Resubscribe delay: 1 s after the first failure, doubling up to 30 s. It restarts at 1 s after
// a stream that delivered an event.
export const RESUBSCRIBE_MIN_MS = 1_000
export const RESUBSCRIBE_MAX_MS = 30_000

const sleepMs = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    ;(t as any)?.unref?.()
  })

/**
 * Runs `onEvent` for every event of `subscribe()` until `live()` is false. If the stream ends or
 * throws (the host dropped it), it waits with a bounded backoff and subscribes again. It never
 * throws and never stops by itself.
 */
export async function eventLoop(opts: {
  subscribe: () => AsyncIterable<any>
  onEvent: (event: any) => void
  live: () => boolean
  sleep?: (ms: number) => Promise<void>
  minMs?: number
  maxMs?: number
}): Promise<void> {
  const sleep = opts.sleep ?? sleepMs
  const minMs = opts.minMs ?? RESUBSCRIBE_MIN_MS
  const maxMs = opts.maxMs ?? RESUBSCRIBE_MAX_MS
  let delay = minMs
  while (opts.live()) {
    let got = false
    try {
      for await (const event of opts.subscribe()) {
        if (!opts.live()) return
        got = true
        try {
          opts.onEvent(event)
        } catch {
          // One odd event must not stop the loop.
        }
      }
    } catch {
      // The stream failed: subscribe again below.
    }
    if (!opts.live()) return
    if (got) delay = minMs
    await sleep(delay)
    delay = Math.min(delay * 2, maxMs)
  }
}

const SwarmWatchdogPlugin = {
  id: SOURCE,

  async setup(ctx: any) {
    try {
      if (!ctx?.event?.subscribe || !ctx?.session?.get || !ctx?.session?.synthetic) return
      const st = globalState()
      bootOf(st) // the process token: made at the first setup, kept by a reload
      const gen = ++st.gen
      if (st.timer) clearTimeout(st.timer)
      st.timer = undefined
      const live = () => st.gen === gen

      const schedule = (ms: number) => {
        if (!live()) return
        st.timer = setTimeout(async () => {
          if (!live()) return
          let next = DEFAULTS.tick_s * 1000
          try {
            const r = await tick(ctx, st)
            next = r.cfg.tick_s * 1000
          } catch (e) {
            console.warn(`[${SOURCE}] tick failed: ${(e as Error).message}`)
          }
          schedule(next)
        }, ms)
        ;(st.timer as any)?.unref?.()
      }
      schedule(Math.min(FIRST_TICK_MS, readConfig().tick_s * 1000))

      // Detached loop: setup must return. If the event stream ends or fails, the loop subscribes
      // again and the tick timer keeps running. Only a reload (new generation) stops it.
      void eventLoop({
        subscribe: () => ctx.event.subscribe({ types: TYPES }),
        onEvent: (event) => applyEvent(st, event),
        live,
      }).catch(() => undefined)
    } catch (e) {
      console.warn(`[${SOURCE}] setup failed, plugin inactive: ${(e as Error).message}`)
    }
  },
}

export default SwarmWatchdogPlugin
export { SwarmWatchdogPlugin, MAX_WARNINGS }
