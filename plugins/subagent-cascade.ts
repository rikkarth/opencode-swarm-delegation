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
 * workers settle, the session itself is interrupted once more: their "cancelled" reports wake it
 * and it would otherwise restart and dispatch replacements. Brief window: a prompt sent to the
 * session within that ~100ms would be stopped too.
 *
 * Limit: an interrupt of an idle session emits no event (execution.ts `stop` returns early
 * when nothing is active), so a plugin cannot cascade from an idle root.
 */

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

const SubagentCascadePlugin = {
  id: "subagent-cascade",

  async setup(ctx: any) {
    if (!ctx?.event?.subscribe || !ctx?.session?.list || !ctx?.session?.interrupt) return
    const handle = async (sessionID: string) => {
      const kids = await descendants(ctx, sessionID, new Set())
      if (kids.length === 0) return
      await Promise.all(kids.map((id) => ctx.session.interrupt({ sessionID: id }).catch(() => undefined)))
      // Each cancelled worker reports "cancelled" to its parent, which wakes the parent again
      // (live test: the orchestrator restarted and dispatched replacement workers). Once every
      // worker has settled (its report is already admitted), stop the woken parent again. The
      // wait is capped; if the parent is idle this is a no-op and emits no further event.
      await Promise.race([
        Promise.all(kids.map((id) => ctx.session.wait({ sessionID: id }).catch(() => undefined))),
        new Promise((resolve) => setTimeout(resolve, 10_000)),
      ])
      await ctx.session.interrupt({ sessionID }).catch(() => undefined)
    }
    // Detached loop: setup must return. The stream closes when the plugin unloads.
    void (async () => {
      for await (const event of ctx.event.subscribe({ types: ["session.execution.interrupted"] })) {
        if (event?.data?.reason !== "user" || !event.data.sessionID) continue
        void handle(event.data.sessionID).catch(() => undefined)
      }
    })().catch(() => undefined)
  },
}

export default SubagentCascadePlugin
export { SubagentCascadePlugin, descendants }
