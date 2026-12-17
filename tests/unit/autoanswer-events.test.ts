import { afterAll, afterEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupTmp, makeTmp } from "./helpers"
import AutoAnswer, { BACKOFF, subscribeLoop } from "../../plugins/autoanswer"

// A stream that the test feeds. end() and fail() finish it. `returned` is true after the reader closed it.
function feed() {
  const queue: any[] = []
  let wake: (() => void) | undefined
  let ended = false
  let error: unknown
  const s = {
    returned: false,
    push: (v: any) => (queue.push(v), poke()),
    end: () => ((ended = true), poke()),
    fail: (e: unknown) => ((error = e), poke()),
    [Symbol.asyncIterator]() {
      return {
        next: async (): Promise<IteratorResult<any>> => {
          while (!queue.length && !ended && error === undefined && !s.returned) await new Promise<void>((r) => (wake = r))
          if (error !== undefined) throw error
          if (queue.length) return { value: queue.shift(), done: false }
          return { value: undefined, done: true }
        },
        return: async (): Promise<IteratorResult<any>> => {
          s.returned = true
          poke()
          return { value: undefined, done: true }
        },
      }
    },
  }
  function poke() {
    const w = wake
    wake = undefined
    w?.()
  }
  return s
}

// Wait until `cond` is true (max 2 s). Fails the test with `what` on a timeout.
async function until(cond: () => boolean, what: string) {
  for (let i = 0; i < 400; i++) {
    if (cond()) return
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error(`timeout: ${what}`)
}

const quietWarn = () => spyOn(console, "warn").mockImplementation(() => {})

describe("event loop: subscribe again when the stream ends", () => {
  test("a stream that ends gets a new subscription, and events after it are handled", async () => {
    const streams = [feed(), feed()]
    const seen: any[] = []
    const sleeps: number[] = []
    let n = 0
    const loop = subscribeLoop({
      subscribe: () => streams[n++],
      onEvent: (ev) => void seen.push(ev),
      sleep: async (ms) => void sleeps.push(ms),
    })
    streams[0].push(1)
    await until(() => seen.length === 1, "first event")
    streams[0].end()
    await until(() => loop.subscriptions() === 2, "second subscription")
    streams[1].push(2)
    await until(() => seen.length === 2, "event after the new subscription")
    loop.stop()
    await loop.done
    expect(seen).toEqual([1, 2])
    expect(sleeps).toEqual([1000])
  })

  test("a stream that fails also gets a new subscription", async () => {
    const streams = [feed(), feed()]
    let n = 0
    const why: string[] = []
    const loop = subscribeLoop({ subscribe: () => streams[n++], onEvent: () => {}, sleep: async () => {}, onRetry: (_ms, w) => void why.push(w) })
    streams[0].fail(new Error("socket closed"))
    await until(() => loop.subscriptions() === 2, "second subscription")
    loop.stop()
    await loop.done
    expect(why).toEqual(["the stream failed: socket closed"])
  })

  test("repeated failures back off: 1 s doubling to 60 s, with no tight loop", async () => {
    const sleeps: number[] = []
    let loop: ReturnType<typeof subscribeLoop>
    loop = subscribeLoop({
      subscribe: () => {
        throw new Error("no stream")
      },
      onEvent: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
        if (sleeps.length >= 9) loop.stop()
      },
    })
    await loop.done
    expect(sleeps).toEqual([1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000, 60000])
    expect(loop.subscriptions()).toBe(9) // one subscription for each wait, never more
  })

  test("streams that end at once with no event also back off", async () => {
    const sleeps: number[] = []
    let loop: ReturnType<typeof subscribeLoop>
    loop = subscribeLoop({
      subscribe: () => (async function* () {})(),
      onEvent: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
        if (sleeps.length >= 4) loop.stop()
      },
    })
    await loop.done
    expect(sleeps).toEqual([1000, 2000, 4000, 8000])
  })

  test("an event resets the wait to 1 s", async () => {
    const sleeps: number[] = []
    let n = 0
    let loop: ReturnType<typeof subscribeLoop>
    loop = subscribeLoop({
      subscribe: () => {
        n++
        if (n === 3)
          return (async function* () {
            yield "ok"
          })()
        throw new Error("no stream")
      },
      onEvent: () => {},
      sleep: async (ms) => {
        sleeps.push(ms)
        if (sleeps.length >= 4) loop.stop()
      },
    })
    await loop.done
    expect(sleeps).toEqual([1000, 2000, 1000, 2000])
  })

  test("an event handler that throws does not stop the loop", async () => {
    const s = feed()
    const seen: any[] = []
    const loop = subscribeLoop({
      subscribe: () => s,
      onEvent: (ev) => {
        seen.push(ev)
        if (ev === 1) throw new Error("bad event")
      },
      sleep: async () => {},
    })
    s.push(1)
    s.push(2)
    await until(() => seen.length === 2, "both events")
    loop.stop()
    await loop.done
    expect(loop.subscriptions()).toBe(1)
  })

  test("stop() ends a wait at once and closes the stream", async () => {
    const s = feed()
    const loop = subscribeLoop({ subscribe: () => s, onEvent: () => {}, minMs: 60_000 })
    loop.stop()
    await loop.done
    expect(s.returned).toBe(true)
    // Stop during the 60 s wait: the real sleep ends at once.
    const t = feed()
    const loop2 = subscribeLoop({ subscribe: () => t, onEvent: () => {}, minMs: 60_000, onRetry: () => {} })
    t.end()
    await new Promise((r) => setTimeout(r, 20))
    const start = Date.now()
    loop2.stop()
    await loop2.done
    expect(Date.now() - start).toBeLessThan(1000)
    expect(loop2.subscriptions()).toBe(1)
  })
})

afterAll(cleanupTmp)

describe("plugin setup and the event loop", () => {
  const env = process.env.OPENCODE_CONFIG_DIR
  const min = BACKOFF.minMs
  afterEach(() => {
    if (env === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = env
    BACKOFF.minMs = min
  })

  const fakeCtx = (subscribe: () => any) => ({
    session: {
      hook: async () => {},
      get: async ({ sessionID }: any) => ({ agent: sessionID === "main" ? "main" : "orchestrator" }),
      context: async () => ({
        data: [{ type: "synthetic", text: "<background-result>\nACTION: Choose the format: A or B.\n</background-result>", metadata: { childID: "orch" } }],
      }),
    },
    tool: { hook: async () => {} },
    event: { subscribe },
  })

  test("a reload stops the old loop: one subscription at a time", async () => {
    const streams: ReturnType<typeof feed>[] = []
    const ctx = fakeCtx(() => {
      const s = feed()
      streams.push(s)
      return s
    })
    const dispose1 = await AutoAnswer.setup(ctx)
    const dispose2 = await AutoAnswer.setup(ctx) // a reload in the same process, with no dispose of the first
    expect(streams).toHaveLength(2)
    expect(streams[0].returned).toBe(true)
    expect(streams.filter((s) => !s.returned)).toHaveLength(1)
    ;(dispose2 as () => void)()
    ;(dispose1 as () => void)() // an old dispose must not touch the new state
    expect(streams.every((s) => s.returned)).toBe(true)
  })

  test("dispose stops the loop: no new subscription after the stream ends", async () => {
    BACKOFF.minMs = 1
    const streams: ReturnType<typeof feed>[] = []
    const dispose = (await AutoAnswer.setup(
      fakeCtx(() => {
        const s = feed()
        streams.push(s)
        return s
      }),
    )) as () => void
    dispose()
    streams[0].end()
    await new Promise((r) => setTimeout(r, 30))
    expect(streams).toHaveLength(1)
  })

  test("a dry-run log record is still written after a new subscription", async () => {
    const warn = quietWarn()
    const dir = makeTmp("oct-aa-ev-")
    mkdirSync(join(dir, "swarm-delegation"))
    writeFileSync(
      join(dir, "swarm-delegation", "autoanswer.json"),
      JSON.stringify({ mode: "dry-run", rules: [{ id: "format-b", when: "asks which format, A or B", answer: "Use format B." }] }),
    )
    process.env.OPENCODE_CONFIG_DIR = dir
    BACKOFF.minMs = 1
    const streams: ReturnType<typeof feed>[] = []
    const dispose = (await AutoAnswer.setup(
      fakeCtx(() => {
        const s = feed()
        streams.push(s)
        return s
      }),
    )) as () => void
    streams[0].end() // the first stream ends with no event
    await until(() => streams.length === 2, "a new subscription")
    streams[1].push({
      type: "session.text.ended",
      data: { sessionID: "main", assistantMessageID: "msg_ev", ordinal: 0, text: "1. Choose the format: A or B.\nI would answer: Use format B. (rule format-b)" },
    })
    const log = join(dir, "swarm-delegation", "autoanswer.log.jsonl")
    await until(() => existsSync(log), "the log record")
    dispose()
    const recs = readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l))
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ mode: "dry-run", rule: "format-b", answer: "Use format B.", sent: false })
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("the stream ended. The plugin subscribes again in 0 s."))
    warn.mockRestore()
  })
})
