/**
 * Keeps the orchestrator from going idle while its own workers still run (OpenCode V2),
 * except to deliver a new ACTION line to MAIN right away.
 *
 * Why: every time a subagent goes idle, its parent gets a <background-result> with the
 * child's last reply and is woken. An orchestrator that ends a turn while workers run
 * therefore wakes MAIN with progress-only text, and prompts alone don't stop MAIN
 * from relaying it.
 *
 * How: the `experimental.idle` hook runs just before a session would go idle, and the
 * runner keeps the same execution going if input arrived meanwhile. For orchestrator
 * sessions with running worker subagents, this hook waits until the first of them is
 * done. `session.wait` resolves only after that worker's settlement, which has already
 * admitted its report to the orchestrator's inbox, so the orchestrator processes it in
 * the same execution instead of going idle. MAIN is woken once, with the final report.
 *
 * ACTION lines: a new "ACTION:" line in the orchestrator's reply is sent to MAIN at once
 * as a synthetic <background-result> (session.synthetic), while workers keep running and
 * the session stays held. Each ACTION is sent at most once, even across plugin reloads and
 * server restarts:
 * - A plugin file edit reloads the plugin as a fresh module (plugin/source.bun.ts bumps the
 *   import generation; plugin.ts closes the old activation scope and loads the new one), so
 *   module state is lost. Server restarts lose it too. The scan covers all assistant
 *   messages, so a fresh instance finds old ACTIONs again.
 * - So the source of truth is MAIN's own transcript: an ACTION already present in any
 *   synthetic MAIN received from this orchestrator (metadata.childID, from this plugin or
 *   the normal subagent report) is skipped.
 * - Backstop: each ACTION is sent with a deterministic message id (child session + hash of
 *   the normalised line). Core admits a synthetic id once ("Sending the same ID again
 *   returns the original item"), so a race or a compacted MAIN context cannot duplicate it.
 * - State shared through globalThis (fast-path set, per-session lock) survives reloads in
 *   the same process; the lock serialises concurrent hook runs for one session.
 *
 * Cap: the hold lasts at most `quiet_max_wait_minutes` (models.json, default 45). On timeout it
 * logs a warning and returns, so the session goes idle and the normal report reaches MAIN.
 * ACTION text is XML-escaped (& < >) inside the <background-result> body.
 *
 * Interruption still works: the hook runs interruptibly. Source refs (v2.4.5):
 * session/runner/llm.ts (idle hook + inbox check), session/run-coordinator.ts
 * (awaitIdle after settled), session/execution/subagent-report.ts (delivery),
 * session/inbox.ts (admit/reconcile: id idempotency), session/subagent-completion.ts
 * (report metadata.childID).
 */

import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { modelsPath } from "./model-allowlist"

const SOURCE = "orchestrator-quiet"
const AGENTS = new Set(["orchestrator"])

type State = {
  // sessionID -> normalised ACTION lines known to be at MAIN. Fast path only.
  delivered: Map<string, Set<string>>
  // sessionID -> tail of the delivery chain, so two hook runs never check-then-send at once.
  locks: Map<string, Promise<unknown>>
  // True after the plugin warned that the host has no experimental.idle hook. One warning for each process.
  warned?: boolean
}
// On globalThis, so a reloaded module instance shares it with the old one.
const KEY = Symbol.for("opencode.plugin.orchestrator-quiet.state")
const state: State = ((globalThis as any)[KEY] ??= { delivered: new Map(), locks: new Map() })

// Longest time the hook holds a session for its workers. Read from models.json
// ("quiet_max_wait_minutes", a positive number) on every run; default 45 minutes.
const DEFAULT_MAX_WAIT_MINUTES = 45
const MAX_TIMER_MS = 2_147_483_647
const maxWaitMs = (path = modelsPath()): number => {
  let minutes = DEFAULT_MAX_WAIT_MINUTES
  try {
    const v = JSON.parse(readFileSync(path, "utf8"))?.quiet_max_wait_minutes
    if (typeof v === "number" && Number.isFinite(v) && v > 0) minutes = v
  } catch {
    // Missing or unreadable file: the default applies. model-allowlist reports file problems.
  }
  return Math.min(Math.round(minutes * 60_000), MAX_TIMER_MS)
}

const normalise = (line: string) => line.replace(/[*_`]/g, "").replace(/\s+/g, " ").trim().toLowerCase()

// ACTION lines in a block of text, with list/quote/emphasis prefixes stripped.
const actionLines = (text: string): string[] =>
  text
    .split("\n")
    .map((l) => l.replace(/^[\s>*_`#-]*(\d+[.)]\s*)?[*_`]*/, ""))
    .filter((l) => /^ACTION:/i.test(l))

// Text the model wrote itself: top-level text parts only, not tool outputs quoting a worker.
const texts = (messages: any[]): string[] =>
  messages.flatMap((m) => (m?.content ?? []).filter((c: any) => c?.type === "text").map((c: any) => String(c.text)))

const contextOf = async (ctx: any, sessionID: string): Promise<any[]> => {
  const res = await ctx.session.context({ sessionID })
  return res?.data ?? res ?? []
}

// ACTION lines in all assistant replies of the session. Not only the last turn: a worker report landing
// between two replies would otherwise hide the earlier reply's ACTION. Sent ones are filtered by the caller.
async function currentActions(ctx: any, sessionID: string): Promise<string[]> {
  const messages = await contextOf(ctx, sessionID).catch(() => [])
  return texts(messages.filter((m) => m?.type === "assistant")).flatMap(actionLines)
}

// Normalised ACTION lines MAIN already received from this child: this plugin's synthetics and the
// child's normal background-result reports both carry metadata.childID. Throws if MAIN can't be read.
async function deliveredToParent(ctx: any, parentID: string, childID: string): Promise<Set<string>> {
  const messages = await contextOf(ctx, parentID)
  return new Set(
    messages
      .filter((m) => m?.type === "synthetic" && m?.metadata?.childID === childID)
      .flatMap((m) => actionLines(unescapeXml(String(m.text ?? ""))))
      .map(normalise),
  )
}

// The ACTION text sits inside an XML-like block: keep it from closing or forging tags.
const escapeXml = (text: string) => text.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
const unescapeXml = (text: string) => text.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&")

// Deterministic id: the same ACTION from the same child is admitted once by core, whoever sends it.
const actionID = (childID: string, action: string) =>
  `msg_oq_${childID.replace(/[^A-Za-z0-9]/g, "")}_${createHash("sha256").update(normalise(action)).digest("hex").slice(0, 24)}`

// Serialise `fn` per key, across module instances.
const withLock = <T>(key: string, fn: () => Promise<T>): Promise<T> => {
  const run = (state.locks.get(key) ?? Promise.resolve()).then(fn, fn)
  const tail = run.catch(() => undefined)
  state.locks.set(key, tail)
  void tail.then(() => {
    if (state.locks.get(key) === tail) state.locks.delete(key)
  })
  return run
}

async function deliver(ctx: any, sessionID: string, parentID: string) {
  const seen = state.delivered.get(sessionID) ?? new Set<string>()
  state.delivered.set(sessionID, seen)
  const unique = new Map<string, string>()
  for (const a of await currentActions(ctx, sessionID)) if (!seen.has(normalise(a))) unique.set(normalise(a), a)
  if (unique.size === 0) return
  // MAIN's transcript is the durable record. If it can't be read, the deterministic id still dedupes.
  const atParent = await deliveredToParent(ctx, parentID, sessionID).catch(() => new Set<string>())
  for (const [key, action] of unique) {
    if (atParent.has(key)) {
      seen.add(key)
      continue
    }
    const running = "running"
    const sent = await ctx.session
      .synthetic({
        id: actionID(sessionID, action),
        sessionID: parentID,
        description: "Orchestrator action",
        text: `<background-result kind="subagent" sessionID="${sessionID}" state="${running}" description="Orchestrator action">\n${escapeXml(action)}\n</background-result>`,
        metadata: { source: SOURCE, childID: sessionID },
        delivery: "steer",
      })
      .then(
        () => true,
        () => false,
      )
    if (sent) seen.add(key)
  }
}

// The hook is experimental, and OpenCode does not check hook names: a host that dropped or renamed it
// accepts the call and never runs the function. Setup can only see a host with no `session.hook` at all,
// or one that refuses the name. A silent rename shows only in live case 02 (see "After an OpenCode upgrade").
function warnNoHook(why: string) {
  if (state.warned) return
  state.warned = true
  console.warn(`[${SOURCE}] ${why}. ACTION relay while workers run is off: the orchestrator can go idle while workers run, and main gets progress-only text.`)
}

// The hook function. It runs just before the session would go idle.
const idleHook = (ctx: any) => async (e: any) => {
  const sessionID = e?.sessionID
  const workers: string[] = (e?.background ?? [])
    .filter((b: any) => b?.kind === "subagent" && b.sessionID === sessionID && b.childSessionID)
    .map((b: any) => b.childSessionID)
  if (!sessionID) return
  // No workers left: the session goes idle and its normal report carries any ACTION.
  // Drop its fast-path set so the global map does not grow for ever. Dedupe stays correct:
  // MAIN's transcript and the deterministic message id are the record, not this set.
  if (workers.length === 0) {
    state.delivered.delete(sessionID)
    return
  }
  const session = await ctx.session.get({ sessionID }).catch(() => undefined)
  if (!AGENTS.has(session?.agent)) return

  // A new ACTION goes to the parent now, as its own background-result. Releasing the session
  // to go idle is not enough: a worker report landing in the same instant keeps it busy.
  if (session?.parentID) await withLock(sessionID, () => deliver(ctx, sessionID, session.parentID))
  // First finished worker wins; the hook runs again on the next turn end for the rest.
  // Capped: a worker that never settles must not hold the session for ever.
  const limit = maxWaitMs()
  let timer: ReturnType<typeof setTimeout> | undefined
  const timedOut = Symbol("timeout")
  const first = await Promise.race([
    ...workers.map((id) => ctx.session.wait({ sessionID: id }).catch(() => undefined)),
    new Promise((resolve) => (timer = setTimeout(() => resolve(timedOut), limit))),
  ])
  clearTimeout(timer)
  if (first === timedOut) {
    console.warn(
      `[${SOURCE}] session ${sessionID}: no worker finished in ${Math.round(limit / 60_000)} min. The plugin lets the session go idle. ` +
        `For longer workers, increase "quiet_max_wait_minutes" in models.json.`,
    )
  }
}

const OrchestratorQuietPlugin = {
  id: SOURCE,

  async setup(ctx: any) {
    if (typeof ctx?.session?.hook !== "function") return warnNoHook("the host has no session hook")
    try {
      await ctx.session.hook("experimental.idle", idleHook(ctx))
    } catch (e) {
      warnNoHook(`the host refused the experimental.idle hook (${(e as Error).message})`)
    }
  },
}

export default OrchestratorQuietPlugin
export { OrchestratorQuietPlugin, actionID, escapeXml, maxWaitMs, unescapeXml, actionLines, currentActions, deliveredToParent, normalise, texts }
