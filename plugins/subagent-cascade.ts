/**
 * Cascades a user interrupt down to subagent sessions (OpenCode V2).
 *
 * Why: the HTTP/TUI interrupt only stops the one session it names. Interrupting the
 * orchestrator left its worker subagents running (orphans, e.g. a `sleep 240` worker kept
 * going). Source refs (v2.4.5): core/session/execution.ts (interrupt stops one session,
 * settle cancels only its own job). core/session/stop-tree.ts and
 * core/tool/plugin/session-interrupt.ts are recursive but not wired to the interrupt.
 *
 * How: subscribe to `session.execution.interrupted`. When `reason` is "user", walk the
 * session's descendants (`session.list({ parentID })`) and interrupt each one. Other reasons
 * are skipped: "shutdown" must keep sessions for restart, "superseded"/"inactivity" are not
 * the user stopping work. The walk uses a visited set, so it cannot loop. A descendant's own
 * interrupt emits another "user" event, which just repeats an idempotent walk (interrupting
 * an idle session is a no-op). The handler is not awaited by the event stream. After the
 * workers settle (waited for at most ~2 s), the session itself is interrupted once more, but
 * only if its transcript shows a "cancelled" report from one of those workers with no user
 * message after it: those reports wake it and it would otherwise restart and dispatch
 * replacements. A user prompt that arrived after the reports is never interrupted. Residual
 * risk: a prompt sent before the reports land, inside the ~2 s window, looks the same as the
 * orchestrator's own wake and is stopped too (the plugin API has no "is this session busy" call).
 *
 * Resilience: if the event stream ends or fails, the plugin subscribes again (backoff 1 s up to
 * 30 s). A reload bumps a generation number kept on globalThis, and the loop of the old
 * generation stops. Without a reload, nothing stops the loop.
 *
 * Limit: an interrupt of an idle session emits no event (execution.ts `stop` returns early
 * when nothing is active), so a plugin cannot cascade from an idle root.
 */

// How long to wait for cancelled workers to settle before checking whether to re-interrupt.
const SETTLE_WINDOW_MS = 2_000

// Resubscribe delay: 1 s after the first failure, doubling up to 30 s. It restarts at 1 s after
// a stream that delivered an event.
const RESUBSCRIBE_MIN_MS = 1_000
const RESUBSCRIBE_MAX_MS = 30_000

// Generation number on globalThis: a reloaded module instance bumps it and the old loop stops.
const KEY = Symbol.for("opencode.plugin.subagent-cascade.state")
const gstate: { gen: number } = ((globalThis as any)[KEY] ??= { gen: 0 })

const sleepMs = (ms: number) =>
  new Promise<void>((resolve) => {
    const t = setTimeout(resolve, ms)
    ;(t as any)?.unref?.()
  })

/** Runs `onEvent` for each event of `subscribe()` until `live()` is false. Resubscribes with a bounded backoff when the stream ends or throws. */
const eventLoop = async (opts: {
  subscribe: () => AsyncIterable<any>
  onEvent: (event: any) => void
  live: () => boolean
  sleep?: (ms: number) => Promise<void>
  minMs?: number
  maxMs?: number
}): Promise<void> => {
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

const descendants = async (ctx: any, root: string, seen: Set<string>): Promise<string[]> => {
  const out: string[] = []
  const queue = [root]
  seen.add(root)
  while (queue.length > 0) {
    const parentID = queue.shift() as string
    const res = await ctx.session.list({ parentID, limit: 1000 }).catch(() => undefined)
    for (const child of res?.data ?? []) {
      // Trust the filter only as far as the data confirms it.
      if (child?.parentID !== parentID) continue
      if (seen.has(child.id)) continue
      seen.add(child.id)
      out.push(child.id)
      queue.push(child.id)
    }
  }
  return out
}

// True when the session's transcript ends in a "cancelled" report from one of `kids` with no user
// message after it. Reports carry metadata { source: "subagent", childID, state } (core/session/subagent-completion.ts).
const woken = async (ctx: any, sessionID: string, kids: string[]): Promise<boolean> => {
  const res = await ctx.session.context({ sessionID }).catch(() => undefined)
  const messages: any[] = res?.data ?? res ?? []
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i]
    if (m?.type === "user") return false
    if (m?.type === "synthetic" && m.metadata?.state === "cancelled" && kids.includes(m.metadata?.childID)) return true
  }
  return false
}

/** Interrupts the descendants of `sessionID`, then the session itself if a cancelled report woke it. */
const cascade = async (ctx: any, sessionID: string, windowMs = SETTLE_WINDOW_MS) => {
  const kids = await descendants(ctx, sessionID, new Set())
  if (kids.length === 0) return
  await Promise.all(kids.map((id) => ctx.session.interrupt({ sessionID: id }).catch(() => undefined)))
  // Each cancelled worker reports "cancelled" to its parent, which wakes the parent again
  // (live test: the orchestrator restarted and dispatched replacement workers). `wait` resolves
  // after a worker's report is admitted. The wait is capped; the cap is short so a later user
  // prompt is not mistaken for the wake.
  let timer: ReturnType<typeof setTimeout> | undefined
  await Promise.race([
    Promise.all(kids.map((id) => ctx.session.wait({ sessionID: id }).catch(() => undefined))),
    new Promise((resolve) => (timer = setTimeout(resolve, windowMs))),
  ])
  clearTimeout(timer)
  if (!ctx.session.context || !(await woken(ctx, sessionID, kids))) return
  await ctx.session.interrupt({ sessionID }).catch(() => undefined)
}

const SubagentCascadePlugin = {
  id: "subagent-cascade",

  async setup(ctx: any) {
    if (!ctx?.event?.subscribe || !ctx?.session?.list || !ctx?.session?.interrupt) return
    const gen = ++gstate.gen
    // Detached loop: setup must return. It resubscribes if the stream ends; a reload stops it.
    void eventLoop({
      subscribe: () => ctx.event.subscribe({ types: ["session.execution.interrupted"] }),
      onEvent: (event) => {
        if (event?.data?.reason !== "user" || !event.data.sessionID) return
        void cascade(ctx, event.data.sessionID).catch(() => undefined)
      },
      live: () => gstate.gen === gen,
    }).catch(() => undefined)
  },
}

export default SubagentCascadePlugin
export { SubagentCascadePlugin, cascade, descendants, woken, eventLoop, RESUBSCRIBE_MIN_MS, RESUBSCRIBE_MAX_MS }
