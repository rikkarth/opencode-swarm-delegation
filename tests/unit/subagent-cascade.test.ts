import { describe, expect, test } from "bun:test"
import SubagentCascade, { cascade, descendants, woken } from "../../plugins/subagent-cascade"

// Tree: root -> a -> c ; root -> b
const children: Record<string, string[]> = { root: ["a", "b"], a: ["c"], b: [], c: [] }

const report = (childID: string, state = "cancelled") => ({ type: "synthetic", metadata: { source: "subagent", childID, state } })

// `log` is the transcript of root, returned by session.context.
function fakeCtx(log: any[] = [report("a"), report("b")]) {
  const interrupted: string[] = []
  let push: (e: any) => void = () => {}
  const queue: any[] = []
  let wake: (() => void) | undefined
  push = (e) => {
    queue.push(e)
    wake?.()
  }
  const ctx = {
    event: {
      subscribe: async function* () {
        for (;;) {
          while (queue.length) yield queue.shift()
          await new Promise<void>((r) => (wake = r))
        }
      },
    },
    session: {
      list: async ({ parentID }: any) => ({ data: (children[parentID] ?? []).map((id) => ({ id, parentID })) }),
      context: async ({ sessionID }: any) => ({ data: sessionID === "root" ? log : [] }),
      interrupt: async ({ sessionID }: any) => {
        interrupted.push(sessionID)
      },
      wait: async () => {},
    },
  }
  return { ctx, interrupted, push }
}

const settle = () => new Promise((r) => setTimeout(r, 60))

describe("subagent-cascade", () => {
  test("descendants walks the whole tree once, without loops", async () => {
    const ctx = { session: { list: async ({ parentID }: any) => ({ data: (children[parentID] ?? []).map((id) => ({ id, parentID })).concat(parentID === "c" ? [{ id: "root", parentID }] : []) }) } }
    const ids = await descendants(ctx, "root", new Set())
    expect(ids.sort()).toEqual(["a", "b", "c"])
  })

  test("descendants ignores sessions whose parentID is not the one asked for (filter not trusted)", async () => {
    // A host that ignores the parentID filter returns every session for every query.
    const all = [
      { id: "a", parentID: "root" },
      { id: "c", parentID: "a" },
      { id: "x", parentID: "other" },
      { id: "y" },
    ]
    const ctx = { session: { list: async () => ({ data: all }) } }
    expect((await descendants(ctx, "root", new Set())).sort()).toEqual(["a", "c"])
  })

  test("a user interrupt interrupts every descendant, then the session once more", async () => {
    const { ctx, interrupted, push } = fakeCtx()
    await SubagentCascade.setup(ctx)
    push({ data: { reason: "user", sessionID: "root" } })
    await settle()
    expect(interrupted.slice(0, 3).sort()).toEqual(["a", "b", "c"])
    expect(interrupted.at(-1)).toBe("root")
    expect(interrupted).toHaveLength(4)
  })

  test("no re-interrupt when a user message came after the cancelled reports", async () => {
    const { ctx, interrupted } = fakeCtx([report("a"), report("b"), { type: "user" }, { type: "assistant" }])
    await cascade(ctx, "root", 10)
    expect(interrupted.sort()).toEqual(["a", "b", "c"]) // workers only
  })

  test("no re-interrupt when the transcript has no cancelled report from these workers", async () => {
    const { ctx, interrupted } = fakeCtx([report("a", "completed"), report("zzz")])
    await cascade(ctx, "root", 10)
    expect(interrupted).not.toContain("root")
  })

  test("re-interrupt looks past the woken orchestrator's own assistant output", async () => {
    const { ctx, interrupted } = fakeCtx([{ type: "user" }, report("a"), { type: "assistant" }])
    await cascade(ctx, "root", 10)
    expect(interrupted.at(-1)).toBe("root")
  })

  test("the settle wait is capped by the window", async () => {
    const { ctx, interrupted } = fakeCtx()
    ctx.session.wait = () => new Promise(() => {}) // never settles
    const t = Date.now()
    await cascade(ctx, "root", 50)
    expect(Date.now() - t).toBeLessThan(1000)
    expect(interrupted.at(-1)).toBe("root")
  })

  test("woken() is false when the transcript cannot be read", async () => {
    const ctx = { session: { context: async () => { throw new Error("x") } } }
    expect(await woken(ctx, "root", ["a"])).toBe(false)
  })

  test("a shutdown interrupt is ignored", async () => {
    const { ctx, interrupted, push } = fakeCtx()
    await SubagentCascade.setup(ctx)
    push({ data: { reason: "shutdown", sessionID: "root" } })
    push({ data: { reason: "superseded", sessionID: "root" } })
    await settle()
    expect(interrupted).toEqual([])
  })

  test("a session with no children is left alone", async () => {
    const { ctx, interrupted, push } = fakeCtx()
    await SubagentCascade.setup(ctx)
    push({ data: { reason: "user", sessionID: "c" } })
    await settle()
    expect(interrupted).toEqual([])
  })

  test("setup is a no-op when the host lacks the APIs", async () => {
    await expect(SubagentCascade.setup({})).resolves.toBeUndefined()
  })
})
