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
 * Limit: an interrupt of an idle session emits no event (execution.ts `stop` returns early
 * when nothing is active), so a plugin cannot cascade from an idle root.
 */

// How long to wait for cancelled workers to settle before checking whether to re-interrupt.
const SETTLE_WINDOW_MS = 2_000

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
    // Detached loop: setup must return. The stream closes when the plugin unloads.
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.execution.interrupted"] })) {
        if (event?.data?.reason !== "user" || !event.data.sessionID) continue
        void cascade(ctx, event.data.sessionID).catch(() => undefined)
      }
    })().catch(() => undefined)
  },
}

export default SubagentCascadePlugin
export { SubagentCascadePlugin, cascade, descendants, woken }
