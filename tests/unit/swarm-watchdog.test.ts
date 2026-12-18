import { afterAll, describe, expect, test } from "bun:test"
import { existsSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { cleanupTmp, makeTmp } from "./helpers"
import SwarmWatchdog, {
  DEFAULTS,
  applyEvent,
  boardPath,
  eventLoop,
  RESUBSCRIBE_MAX_MS,
  RESUBSCRIBE_MIN_MS,
  redact,
  buildBoard,
  findStalls,
  hasSignal,
  makeState,
  readConfig,
  reconcile,
  stallID,
  stallText,
  tick,
  withTimeout,
} from "../../plugins/swarm-watchdog"

const MIN = 60_000
const T0 = 1_800_000_000_000
const tmp = () => makeTmp("oct-wd-")
afterAll(cleanupTmp)
const cfg = { enabled: true, stall_min: 30, tick_s: 60, include_snippets: true }

// Event builders with the payload shapes of v2.4.5 (see the comment at the top of the plugin).
const ev = (type: string, data: any, at: number) => ({ id: "evt_x", created: at, type, data })
const created = (sessionID: string, parentID: string | undefined, agent: string, at = T0) =>
  ev("session.created", { sessionID, parentID, agent, title: `t-${sessionID}` }, at)
const started = (sessionID: string, at: number) => ev("session.execution.started", { sessionID }, at)
const tool = (sessionID: string, name: string, input: any, at: number, callID = `toolu_${at}`) => [
  ev("session.tool.input.started", { sessionID, id: callID, name }, at),
  ev("session.tool.called", { sessionID, id: callID, input }, at),
]
const text = (sessionID: string, t: string, at: number) => ev("session.text.ended", { sessionID, ordinal: 0, text: t }, at)

// main -> orch -> worker, with worker and orch running since T0.
function tree() {
  const st = makeState()
  st.boot = "b1" // a fixed process token, so the ids in the tests are known
  for (const e of [created("main", undefined, "main"), created("orch", "main", "orchestrator"), created("wrk", "orch", "general")]) applyEvent(st, e)
  for (const id of ["orch", "wrk"]) applyEvent(st, started(id, T0))
  return st
}

// Fake plugin context: session.get from a table, synthetic records what core would admit (an id once).
function fakeCtx(table: Record<string, any> = {}) {
  const sent: any[] = []
  const admitted = new Set<string>()
  const ctx = {
    session: {
      get: async ({ sessionID }: any) => {
        if (!table[sessionID]) throw new Error("not found")
        return table[sessionID]
      },
      synthetic: async (m: any) => {
        if (admitted.has(m.id)) return
        admitted.add(m.id)
        sent.push(m)
      },
    },
  }
  return { ctx, sent }
}

describe("swarm-watchdog events", () => {
  test("tool name comes from tool.input.started, args are cut to 80 chars", () => {
    const st = tree()
    const long = "x".repeat(200)
    for (const e of tool("wrk", "shell", { command: `echo   ${long}` }, T0 + 1000)) applyEvent(st, e)
    const s = st.sessions.get("wrk")!
    expect(s.lastTool).toBe("shell")
    expect(s.lastToolArgs.length).toBe(80)
    expect(s.lastToolArgs.startsWith("echo xxx")).toBe(true)
    expect(s.toolCount).toBe(1)
    expect(s.lastEventAt).toBe(T0 + 1000)
  })

  test("text is kept to 120 chars and PROGRESS/ACTION lines move lastSignalAt", () => {
    const st = tree()
    applyEvent(st, text("wrk", "just thinking out loud", T0 + 5 * MIN))
    expect(st.sessions.get("wrk")!.lastSignalAt).toBe(T0)
    applyEvent(st, text("wrk", "Done with step one.\n- **PROGRESS:** step 1 of 3 " + "y".repeat(300), T0 + 10 * MIN))
    expect(st.sessions.get("wrk")!.lastSignalAt).toBe(T0 + 10 * MIN)
    expect(st.sessions.get("wrk")!.lastText.length).toBeLessThanOrEqual(120)
    applyEvent(st, text("wrk", "ACTION: need a key", T0 + 12 * MIN))
    expect(st.sessions.get("wrk")!.lastSignalAt).toBe(T0 + 12 * MIN)
  })

  test("hasSignal ignores PROGRESS: in the middle of a line", () => {
    expect(hasSignal("see PROGRESS: later")).toBe(false)
    expect(hasSignal("> 1. progress: x")).toBe(true)
  })

  test("execution end events stop the run; succeeded counts as a signal; step.ended does not restart it", () => {
    const st = tree()
    applyEvent(st, ev("session.execution.succeeded", { sessionID: "wrk" }, T0 + 5 * MIN))
    const s = st.sessions.get("wrk")!
    expect(s.executing).toBe(false)
    expect(s.lastSignalAt).toBe(T0 + 5 * MIN)
    applyEvent(st, ev("session.step.ended", { sessionID: "wrk" }, T0 + 5 * MIN + 1))
    expect(s.executing).toBe(false)
    applyEvent(st, ev("session.execution.interrupted", { sessionID: "orch", reason: "user" }, T0 + 6 * MIN))
    expect(st.sessions.get("orch")!.executing).toBe(false)
    applyEvent(st, ev("session.execution.failed", { sessionID: "main", error: {} }, T0))
    applyEvent(st, ev("session.idle", { sessionID: "main" }, T0))
    expect(st.sessions.get("main")!.executing).toBe(false)
  })

  test("a session that ran before the plugin loaded starts at its first working event", () => {
    const st = makeState()
    applyEvent(st, ev("session.step.started", { sessionID: "old", agent: "general" }, T0 + 7 * MIN))
    const s = st.sessions.get("old")!
    expect(s.executing).toBe(true)
    expect(s.agent).toBe("general")
    expect(s.startedAt).toBe(T0 + 7 * MIN)
  })

  test("odd events do not throw", () => {
    const st = makeState()
    for (const e of [null, {}, { type: 1 }, { type: "session.tool.called", data: {} }, { type: "session.tool.called", data: { sessionID: "s", input: null } }]) {
      expect(() => applyEvent(st, e as any)).not.toThrow()
    }
  })
})

describe("swarm-watchdog stall detection", () => {
  test("no warning before stall_min, one when both elapsed and silence pass it", () => {
    const st = tree()
    expect(findStalls(st, cfg, T0 + 30 * MIN)).toHaveLength(0) // exactly 30: not over
    const stalls = findStalls(st, cfg, T0 + 31 * MIN)
    expect(stalls.map((s) => s.child.id).sort()).toEqual(["orch", "wrk"])
    const w = stalls.find((s) => s.child.id === "wrk")!
    expect(w.bucket).toBe(1)
    expect(w.parent.id).toBe("orch")
    expect(w.root.id).toBe("main")
    const o = stalls.find((s) => s.child.id === "orch")!
    expect(o.parent.id).toBe("main")
    expect(o.root.id).toBe("main")
  })

  test("the bucket moves only every stall_min, and warning ids are deterministic per run and warning number", () => {
    const st = tree()
    expect(findStalls(st, cfg, T0 + 59 * MIN).every((s) => s.bucket === 1)).toBe(true)
    expect(findStalls(st, cfg, T0 + 61 * MIN).every((s) => s.bucket === 2)).toBe(true)
    expect(stallID("ses_abc123", "b1", 1, 2)).toBe("msg_wd_sesabc123_b1_1_2")
    expect(stallID("ses_abc123", "b1", 1, 2)).toBe(stallID("ses_abc123", "b1", 1, 2))
    expect(stallID("ses_abc123", "b1", 1, 2, "root")).toBe("msg_wd_sesabc123_b1_1_2_root")
    expect(stallID("ses_abc123", "b1", 1, 3)).not.toBe(stallID("ses_abc123", "b1", 1, 2))
    expect(stallID("ses_abc123", "b1", 2, 1)).not.toBe(stallID("ses_abc123", "b1", 1, 1))
    expect(stallID("ses_abc123", "b2", 1, 1)).not.toBe(stallID("ses_abc123", "b1", 1, 1))
  })

  test("a PROGRESS line resets the silence clock", () => {
    const st = tree()
    applyEvent(st, text("wrk", "PROGRESS: still going", T0 + 25 * MIN))
    const at = T0 + 31 * MIN
    expect(findStalls(st, cfg, at).map((s) => s.child.id)).toEqual(["orch"]) // wrk is quiet for only 6 min
    expect(findStalls(st, cfg, T0 + 56 * MIN).map((s) => s.child.id).sort()).toEqual(["orch", "wrk"])
  })

  test("never for the main session, for an idle session, or for an unresolved parent", () => {
    const st = tree()
    applyEvent(st, started("main", T0)) // main runs for hours too
    applyEvent(st, ev("session.execution.succeeded", { sessionID: "wrk" }, T0 + 1 * MIN)) // wrk idle...
    st.sessions.get("wrk")!.lastSignalAt = T0 // ...with an old signal
    const ids = findStalls(st, cfg, T0 + 120 * MIN).map((s) => s.child.id)
    expect(ids).toEqual(["orch"])
    const lonely = makeState()
    applyEvent(lonely, started("x", T0)) // unresolved: parentID unknown
    expect(findStalls(lonely, cfg, T0 + 120 * MIN)).toHaveLength(0)
  })

  test("a stall_min from the config changes the window", () => {
    const st = tree()
    expect(findStalls(st, { ...cfg, stall_min: 5 }, T0 + 6 * MIN)).toHaveLength(2)
  })
})

describe("swarm-watchdog reconcile with the session list", () => {
  const item = (id: string, parentID: string | undefined, agent: string, time: any) => ({ id, parentID, agent, title: `t-${id}`, time })

  test("a quiet running session the events never showed enters the board, with its real start", async () => {
    const dir = tmp()
    const list = [
      item("main", undefined, "main", { created: T0 - 9 * MIN, updated: T0, busy: T0 - 9 * MIN }),
      item("orch", "main", "orchestrator", { created: T0 - 9 * MIN, updated: T0, busy: T0 - 8 * MIN, idle: T0 - 20 * MIN }),
      item("old", "main", "general", { created: T0 - 90 * MIN, updated: T0 - 80 * MIN, busy: T0 - 90 * MIN, idle: T0 - 80 * MIN }),
    ]
    const ctx = { session: { get: async () => ({}), list: async () => ({ data: list }), synthetic: async () => {} } }
    const st = makeState()
    await tick(ctx, st, { now: T0, cfgPath: join(dir, "w.json"), board: join(dir, "board.json") })
    const b = JSON.parse(readFileSync(join(dir, "board.json"), "utf8"))
    expect(b.sessions.map((s: any) => s.id).sort()).toEqual(["main", "orch"]) // "old" is idle
    const o = b.sessions.find((s: any) => s.id === "orch")
    expect(o).toMatchObject({ agent: "orchestrator", parentID: "main", startedAt: T0 - 8 * MIN, lastSignalAt: T0, state: "running" })
  })

  test("a session seen first by the list does not warn until it was silent for stall_min since that tick", async () => {
    const dir = tmp()
    const list = [
      item("main", undefined, "main", { updated: T0, busy: T0 - 120 * MIN }),
      item("w", "main", "general", { updated: T0, busy: T0 - 120 * MIN }),
    ]
    const sent: any[] = []
    const ctx = { session: { get: async () => ({}), list: async () => ({ data: list }), synthetic: async (m: any) => void sent.push(m) } }
    const st = makeState()
    const o = { cfgPath: join(dir, "w.json"), board: join(dir, "board.json") }
    expect((await tick(ctx, st, { now: T0, ...o })).sent).toBe(0)
    expect((await tick(ctx, st, { now: T0 + 29 * MIN, ...o })).sent).toBe(0)
    const r = await tick(ctx, st, { now: T0 + 31 * MIN, ...o })
    expect(r.sent).toBe(1)
    expect(sent[0].sessionID).toBe("main")
    expect(sent[0].text).toContain("running 151 min")
  })

  test("a session that the list shows idle since its start is closed; a newer run is kept", () => {
    const st = tree() // orch and wrk started at T0
    reconcile(st, [item("wrk", "orch", "general", { busy: T0 - MIN, idle: T0 + 2 * MIN })], T0 + 3 * MIN)
    expect(st.sessions.get("wrk")!.executing).toBe(false)
    reconcile(st, [item("orch", "main", "orchestrator", { busy: T0 - 9 * MIN, idle: T0 - 5 * MIN })], T0 + 3 * MIN)
    expect(st.sessions.get("orch")!.executing).toBe(true) // idle is older than this run
  })

  test("a failing or odd list changes nothing", async () => {
    const dir = tmp()
    const st = tree()
    const ctx = { session: { get: async () => ({}), list: async () => { throw new Error("x") }, synthetic: async () => {} } }
    await tick(ctx, st, { now: T0 + MIN, cfgPath: join(dir, "w.json"), board: join(dir, "board.json") })
    expect(st.sessions.get("wrk")!.executing).toBe(true)
    expect(() => reconcile(st, [null, {}, { id: 3 }, { id: "z" }] as any, T0)).not.toThrow()
    expect(st.sessions.has("z")).toBe(false)
  })
})

describe("swarm-watchdog message", () => {
  test("starts with WATCHDOG:, carries the facts, escapes dynamic text", () => {
    const st = tree()
    for (const e of tool("wrk", "shell", { command: 'rm <b> & "x"' }, T0 + 20 * MIN)) applyEvent(st, e)
    const x = findStalls(st, cfg, T0 + 50 * MIN).find((s) => s.child.id === "wrk")!
    const t = stallText(x)
    const lines = t.split("\n")
    expect(lines[0]).toBe('<background-result kind="subagent" sessionID="wrk" state="running" description="Watchdog">')
    expect(lines[1].startsWith("WATCHDOG: general wrk running 50 min, no PROGRESS/ACTION/result for 50 min, idle 30 min, last tool shell rm &lt;b&gt;")).toBe(true)
    expect(lines[1]).toContain("&amp; &quot;x&quot;. Run swarm-status wrk. Warning 1 of 6.")
    expect(lines[2]).toBe("</background-result>")
    expect(t).not.toContain("<b>")
  })

  test("numbers the warning: the next one after those already sent, never above the cap", () => {
    const st = tree()
    for (const e of tool("wrk", "shell", { command: "ls" }, T0 + 20 * MIN)) applyEvent(st, e)
    const x = findStalls(st, cfg, T0 + 50 * MIN).find((s) => s.child.id === "wrk")!
    x.child.warnings = 2
    expect(stallText(x)).toContain("Warning 3 of 6.")
    x.child.warnings = 5
    expect(stallText(x)).toContain("Warning 6 of 6.")
  })
})

describe("swarm-watchdog tick", () => {
  const paths = () => {
    const dir = tmp()
    return { dir, cfgPath: join(dir, "swarm-delegation", "watchdog.json"), board: join(dir, "state", "board.json") }
  }

  test("sends to the parent and to the root once per bucket, and never twice (also across a new state)", async () => {
    const p = paths()
    const { ctx, sent } = fakeCtx()
    const st = tree()
    const r1 = await tick(ctx, st, { now: T0 + 31 * MIN, cfgPath: p.cfgPath, board: p.board })
    // wrk -> orch + main; orch -> main (parent is the root, one message)
    expect(r1.sent).toBe(3)
    expect(sent.map((m) => `${m.sessionID}:${m.id}`).sort()).toEqual([
      "main:msg_wd_orch_b1_1_1",
      "main:msg_wd_wrk_b1_1_1_root",
      "orch:msg_wd_wrk_b1_1_1",
    ])
    for (const m of sent) {
      expect(m.delivery).toBe("steer")
      expect(m.description).toBe("Watchdog")
      expect(m.text.split("\n")[1].startsWith("WATCHDOG: ")).toBe(true)
    }
    // Same bucket again: nothing.
    expect((await tick(ctx, st, { now: T0 + 40 * MIN, cfgPath: p.cfgPath, board: p.board })).sent).toBe(0)
    // Next window: one more each.
    expect((await tick(ctx, st, { now: T0 + 61 * MIN, cfgPath: p.cfgPath, board: p.board })).sent).toBe(3)
    // A reloaded plugin in the same process (same token) with fresh counters and the same clock repeats ids: core admits them once.
    const again = tree()
    await tick(ctx, again, { now: T0 + 31 * MIN, cfgPath: p.cfgPath, board: p.board })
    expect(sent).toHaveLength(6)
  })

  test("a failed send is retried on the next tick", async () => {
    const p = paths()
    let fail = true
    const sent: any[] = []
    const ctx = {
      session: {
        get: async () => ({}),
        synthetic: async (m: any) => {
          if (fail) throw new Error("down")
          sent.push(m)
        },
      },
    }
    const st = tree()
    expect((await tick(ctx, st, { now: T0 + 31 * MIN, cfgPath: p.cfgPath, board: p.board })).sent).toBe(0)
    fail = false
    expect((await tick(ctx, st, { now: T0 + 32 * MIN, cfgPath: p.cfgPath, board: p.board })).sent).toBe(3)
  })

  test("at most MAX_WARNINGS warnings for one run", async () => {
    const p = paths()
    const { ctx, sent } = fakeCtx()
    const st = tree()
    for (let w = 1; w <= 10; w++) await tick(ctx, st, { now: T0 + (30 * w + 1) * MIN, cfgPath: p.cfgPath, board: p.board })
    expect(sent.filter((m) => m.sessionID === "orch")).toHaveLength(6) // wrk -> orch: 6 windows
  })

  test("each execution of one session gets its own warning ids (one orchestrator session, many runs)", async () => {
    const p = paths()
    const { ctx, sent } = fakeCtx() // admits an id once, like core
    const st = tree()
    await tick(ctx, st, { now: T0 + 31 * MIN, cfgPath: p.cfgPath, board: p.board })
    applyEvent(st, ev("session.execution.succeeded", { sessionID: "wrk" }, T0 + 40 * MIN))
    applyEvent(st, started("wrk", T0 + 50 * MIN)) // the same session runs again
    const r = await tick(ctx, st, { now: T0 + 81 * MIN, cfgPath: p.cfgPath, board: p.board })
    const ids = sent.filter((m) => m.sessionID === "orch").map((m) => m.id)
    expect(ids).toEqual(["msg_wd_wrk_b1_1_1", "msg_wd_wrk_b1_2_1"])
    expect(new Set(ids).size).toBe(2)
    expect(sent.filter((m) => m.metadata.watchdogChildID === "wrk" && m.sessionID === "main").map((m) => m.id)).toEqual([
      "msg_wd_wrk_b1_1_1_root",
      "msg_wd_wrk_b1_2_1_root",
    ])
    expect(r.sent).toBe(3) // wrk -> orch + main, orch (still in its first run, next window) -> main
    expect(sent.filter((m) => m.metadata.watchdogChildID === "orch").map((m) => m.id)).toEqual(["msg_wd_orch_b1_1_1", "msg_wd_orch_b1_1_2"])
    expect(st.sessions.get("wrk")!.warnings).toBe(1)
  })

  test("after MAX_WARNINGS, a PROGRESS signal and a new stall give a new warning, numbered from 1", async () => {
    const p = paths()
    const { ctx, sent } = fakeCtx()
    const st = tree()
    for (let w = 1; w <= 10; w++) await tick(ctx, st, { now: T0 + (30 * w + 1) * MIN, cfgPath: p.cfgPath, board: p.board })
    const toOrch = () => sent.filter((m) => m.sessionID === "orch")
    expect(toOrch()).toHaveLength(6)
    expect(toOrch().at(-1).text).toContain("Warning 6 of 6.")
    applyEvent(st, text("wrk", "PROGRESS: division docs: next step", T0 + 310 * MIN))
    await tick(ctx, st, { now: T0 + 335 * MIN, cfgPath: p.cfgPath, board: p.board }) // silent only 25 min
    expect(toOrch()).toHaveLength(6)
    await tick(ctx, st, { now: T0 + 341 * MIN, cfgPath: p.cfgPath, board: p.board })
    expect(toOrch()).toHaveLength(7)
    const last = toOrch().at(-1)
    expect(last.id).toBe("msg_wd_wrk_b1_1_7") // the sequence of the run goes on: a new id
    expect(last.text).toContain("Warning 1 of 6.")
  })

  test("resolves agent and parent lazily through session.get", async () => {
    const p = paths()
    const { ctx, sent } = fakeCtx({
      main: { id: "main", agent: "main" },
      orch: { id: "orch", agent: "orchestrator", parentID: "main", title: "the orch" },
      wrk: { id: "wrk", agent: "general", parentID: "orch", title: "the worker" },
    })
    const st = makeState()
    applyEvent(st, started("wrk", T0)) // only an execution event: nothing known yet
    applyEvent(st, started("orch", T0))
    await tick(ctx, st, { now: T0 + 31 * MIN, cfgPath: p.cfgPath, board: p.board })
    expect(st.sessions.get("wrk")!.agent).toBe("general")
    expect(st.sessions.get("main")!.parentID).toBeNull()
    expect(sent.map((m) => m.sessionID).sort()).toEqual(["main", "main", "orch"])
  })

  test("board file: shape, atomic write, only running sessions and their ancestors, private mode", async () => {
    const p = paths()
    const { ctx } = fakeCtx()
    const st = tree()
    applyEvent(st, created("done", "main", "general"))
    applyEvent(st, started("done", T0))
    applyEvent(st, ev("session.execution.succeeded", { sessionID: "done" }, T0 + MIN))
    applyEvent(st, created("other-root", undefined, "main")) // never ran
    for (const e of tool("wrk", "read", { filePath: "/a/b.ts" }, T0 + 2 * MIN)) applyEvent(st, e)
    const r = await tick(ctx, st, { now: T0 + 3 * MIN, cfgPath: p.cfgPath, board: p.board })
    expect(r.board).toBe(p.board)
    const b = JSON.parse(readFileSync(p.board, "utf8"))
    expect(Object.keys(b).sort()).toEqual(["sessions", "updatedAt"])
    expect(b.updatedAt).toBe(T0 + 3 * MIN)
    expect(b.sessions.map((s: any) => s.id).sort()).toEqual(["main", "orch", "wrk"])
    const w = b.sessions.find((s: any) => s.id === "wrk")
    expect(Object.keys(w).sort()).toEqual(
      ["agent", "id", "lastEventAt", "lastSignalAt", "lastText", "lastTool", "lastToolArgs", "parentID", "startedAt", "state", "title"].sort(),
    )
    expect(w).toMatchObject({ id: "wrk", agent: "general", parentID: "orch", title: "t-wrk", startedAt: T0, lastEventAt: T0 + 2 * MIN, lastTool: "read", lastToolArgs: "/a/b.ts", state: "running" })
    expect(b.sessions.find((s: any) => s.id === "main").state).toBe("idle")
    expect(readdirSync(join(p.board, "..")).filter((f) => f.endsWith(".tmp"))).toEqual([])
    expect(statSync(p.board).mode & 0o777).toBe(0o600)
    expect(buildBoard(makeState(), 5)).toEqual({ updatedAt: 5, sessions: [] })
  })
})

describe("swarm-watchdog config", () => {
  test("board path: SWARM_BOARD_PATH, else XDG_STATE_HOME, else ~/.local/state", () => {
    expect(boardPath({ SWARM_BOARD_PATH: "/x/b.json", XDG_STATE_HOME: "/s" })).toBe("/x/b.json")
    expect(boardPath({ XDG_STATE_HOME: "/s" })).toBe("/s/swarm/board.json")
    expect(boardPath({})).toBe(join(homedir(), ".local", "state", "swarm", "board.json"))
  })

  test("missing file is created with the defaults", () => {
    const dir = tmp()
    const path = join(dir, "swarm-delegation", "watchdog.json")
    expect(readConfig(path)).toEqual({ enabled: true, stall_min: 30, tick_s: 60, include_snippets: true })
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ enabled: true, stall_min: 30, tick_s: 60, include_snippets: true })
  })

  test("invalid JSON and bad values fall back to the defaults, without rewriting the file", () => {
    const dir = tmp()
    const path = join(dir, "w.json")
    writeFileSync(path, "{ nope")
    expect(readConfig(path)).toEqual({ enabled: true, stall_min: 30, tick_s: 60, include_snippets: true })
    expect(readFileSync(path, "utf8")).toBe("{ nope")
    writeFileSync(path, JSON.stringify({ stall_min: -1, tick_s: "x" }))
    expect(readConfig(path)).toEqual({ enabled: true, stall_min: 30, tick_s: 60, include_snippets: true })
    writeFileSync(path, JSON.stringify({ stall_min: 10, tick_s: 5, quiet_max_wait_minutes: 20 }))
    expect(readConfig(path)).toEqual({ enabled: true, stall_min: 10, tick_s: 5, include_snippets: true })
  })

  test("enabled:false is the kill switch: no board, no messages", async () => {
    const dir = tmp()
    const path = join(dir, "w.json")
    writeFileSync(path, JSON.stringify({ enabled: false }))
    const { ctx, sent } = fakeCtx()
    const board = join(dir, "board.json")
    const r = await tick(ctx, tree(), { now: T0 + 90 * MIN, cfgPath: path, board })
    expect(r.enabled).toBe(false)
    expect(sent).toHaveLength(0)
    expect(existsSync(board)).toBe(false)
  })
})

describe("swarm-watchdog plugin", () => {
  test("setup returns at once, never throws on a thin ctx, and a reload replaces the timer", async () => {
    await SwarmWatchdog.setup(undefined as any)
    await SwarmWatchdog.setup({})
    const events: any[] = []
    let wake: (() => void) | undefined
    const ctx = {
      event: {
        subscribe: async function* () {
          for (;;) {
            while (events.length) yield events.shift()
            await new Promise<void>((r) => (wake = r))
          }
        },
      },
      session: { get: async () => ({}), synthetic: async () => {} },
    }
    const dir = tmp()
    process.env.SWARM_BOARD_PATH = join(dir, "board.json")
    process.env.OPENCODE_CONFIG_DIR = dir
    try {
      await SwarmWatchdog.setup(ctx)
      const key = Symbol.for("opencode.plugin.swarm-watchdog.state")
      const st = (globalThis as any)[key]
      const first = st.timer
      expect(first).toBeDefined()
      const gen = st.gen
      events.push(created("p", undefined, "main"), ev("session.step.started", { sessionID: "p", agent: "main" }, Date.now()))
      wake?.()
      await new Promise((r) => setTimeout(r, 50))
      expect(st.sessions.get("p")?.executing).toBe(true)
      await SwarmWatchdog.setup(ctx) // reload
      expect(st.gen).toBe(gen + 1)
      expect(st.timer).not.toBe(first)
      // The first tick writes the board.
      await new Promise((r) => setTimeout(r, 3300))
      const b = JSON.parse(readFileSync(join(dir, "board.json"), "utf8"))
      expect(b.sessions.map((s: any) => s.id)).toEqual(["p"])
    } finally {
      clearTimeout((globalThis as any)[Symbol.for("opencode.plugin.swarm-watchdog.state")]?.timer)
      ;(globalThis as any)[Symbol.for("opencode.plugin.swarm-watchdog.state")].gen++ // stop the loops
      delete process.env.SWARM_BOARD_PATH
      delete process.env.OPENCODE_CONFIG_DIR
    }
  })
})

describe("swarm-watchdog process token", () => {
  test("a reload keeps the token; a restart (a new process) gives new ids for the same child, run and seq", async () => {
    const key = Symbol.for("opencode.plugin.swarm-watchdog.state")
    const ctx = {
      event: { subscribe: async function* () { await new Promise(() => {}) } },
      session: { get: async () => ({}), synthetic: async () => {} },
    }
    const dir = tmp()
    process.env.SWARM_BOARD_PATH = join(dir, "board.json")
    process.env.OPENCODE_CONFIG_DIR = dir
    const stop = () => {
      const st = (globalThis as any)[key]
      if (!st) return
      clearTimeout(st.timer)
      st.gen++ // stop the loops
    }
    const saved = (globalThis as any)[key]
    try {
      stop()
      delete (globalThis as any)[key] // a fresh process
      await SwarmWatchdog.setup(ctx)
      const first = (globalThis as any)[key].boot
      expect(first).toMatch(/^[a-z0-9]{1,16}$/)
      await SwarmWatchdog.setup(ctx) // a reload in the same process
      expect((globalThis as any)[key].boot).toBe(first)
      stop()
      delete (globalThis as any)[key] // the server restarts: a new process, new state
      await new Promise((r) => setTimeout(r, 5)) // a later clock
      await SwarmWatchdog.setup(ctx)
      const second = (globalThis as any)[key].boot
      expect(second).not.toBe(first)
      expect(stallID("orch", second, 1, 1)).not.toBe(stallID("orch", first, 1, 1))
      expect(stallID("orch", second, 1, 1, "root")).not.toBe(stallID("orch", first, 1, 1, "root"))
    } finally {
      stop()
      if (saved) (globalThis as any)[key] = saved
      else delete (globalThis as any)[key]
      delete process.env.SWARM_BOARD_PATH
      delete process.env.OPENCODE_CONFIG_DIR
    }
  })
})

describe("swarm-watchdog snippets", () => {
  test("redact masks obvious secrets and keeps the rest", () => {
    const r = (s: string) => redact(s)
    expect(r("curl -H 'Authorization: Bearer abcdef0123456789xyz' https://x")).toBe("curl -H 'Authorization: Bearer [redacted]' https://x")
    expect(r("API_KEY=sk-live-0123456789abcdef make run")).toBe("API_KEY=[redacted] make run")
    expect(r('{"token": "s3cr3tvalue", "name": "ok"}')).toBe('{"token": "[redacted]", "name": "ok"}')
    expect(r("export GITHUB_TOKEN=ghp_0123456789abcdefghijABCDEFGHIJ")).toBe("export GITHUB_TOKEN=[redacted]")
    expect(r("push with ghp_0123456789abcdefghijABCDEFGHIJ now")).toBe("push with [redacted] now")
    expect(r("git clone https://bob:hunter2pass@host/repo.git")).toBe("git clone https://bob:[redacted]@host/repo.git")
    expect(r("password: hunter2")).toBe("password: [redacted]")
    expect(r("bun test tests/unit --timeout 5000")).toBe("bun test tests/unit --timeout 5000")
  })

  test("tool args and text are redacted before they reach the state", () => {
    const st = tree()
    for (const e of tool("wrk", "shell", { command: "curl -H 'Authorization: Bearer abcdef0123456789xyz' x" }, T0 + MIN)) applyEvent(st, e)
    applyEvent(st, text("wrk", "the key is API_KEY=abc123456789", T0 + MIN))
    const w = st.sessions.get("wrk")!
    expect(w.lastToolArgs).not.toContain("abcdef0123456789xyz")
    expect(w.lastToolArgs).toContain("[redacted]")
    expect(w.lastText).toBe("the key is API_KEY=[redacted]")
  })

  test("include_snippets:false keeps args and text out of the board and the warning", async () => {
    const dir = tmp()
    const path = join(dir, "w.json")
    writeFileSync(path, JSON.stringify({ include_snippets: false }))
    expect(readConfig(path).include_snippets).toBe(false)
    const st = tree()
    for (const e of tool("wrk", "shell", { command: "make deploy TARGET=prod" }, T0 + MIN)) applyEvent(st, e)
    applyEvent(st, text("wrk", "deploying to prod", T0 + MIN))
    const { ctx, sent } = fakeCtx()
    const board = join(dir, "board.json")
    const r = await tick(ctx, st, { now: T0 + 61 * MIN, cfgPath: path, board })
    expect(r.sent).toBeGreaterThan(0)
    const b = JSON.parse(readFileSync(board, "utf8"))
    for (const row of b.sessions) {
      expect(row.lastToolArgs).toBe("")
      expect(row.lastText).toBe("")
    }
    for (const m of sent) expect(m.text).not.toContain("make deploy")
    const mine = sent.filter((m) => m.metadata.watchdogChildID === "wrk")
    expect(mine.length).toBeGreaterThan(0)
    for (const m of mine) expect(m.text).toContain("last tool shell.")
  })
})

test("the installer writes the same watchdog defaults as the plugin", () => {
  const py = readFileSync(join(import.meta.dir, "../../lib/install.py"), "utf8")
  const m = py.match(/^WATCHDOG_DEFAULTS = (\{.*\})$/m)
  expect(m).not.toBeNull()
  expect(JSON.parse(m![1].replace(/\bTrue\b/g, "true").replace(/\bFalse\b/g, "false"))).toEqual(DEFAULTS)
})

describe("swarm-watchdog host timeouts", () => {
  test("withTimeout returns the result, or undefined on a rejection or after the limit", async () => {
    expect(await withTimeout(async () => 7, 50)).toBe(7)
    expect(await withTimeout(async () => Promise.reject(new Error("x")), 50)).toBeUndefined()
    expect(await withTimeout(() => { throw new Error("sync") }, 50)).toBeUndefined()
    const t0 = Date.now()
    expect(await withTimeout(() => new Promise(() => {}), 30)).toBeUndefined()
    expect(Date.now() - t0).toBeLessThan(1000)
  })

  test("a tick finishes when every host call hangs: board written, no warning counted", async () => {
    const hang = () => new Promise(() => {})
    const ctx = { session: { list: hang, get: hang, synthetic: hang } }
    const st = makeState()
    applyEvent(st, started("wrk", T0)) // parent unknown: resolve must call get
    const dir = tmp()
    const board = join(dir, "board.json")
    const t0 = Date.now()
    const r = await tick(ctx, st, { now: T0 + 90 * MIN, cfgPath: join(dir, "w.json"), board, hostTimeoutMs: 20 })
    expect(Date.now() - t0).toBeLessThan(2000)
    expect(r.sent).toBe(0)
    expect(existsSync(board)).toBe(true)
  })

  test("a hung synthetic call counts as not sent, so the next tick tries again", async () => {
    const st = tree()
    const ctx = { session: { get: async () => ({}), synthetic: () => new Promise(() => {}) } }
    const dir = tmp()
    const r = await tick(ctx, st, { now: T0 + 61 * MIN, cfgPath: join(dir, "w.json"), board: join(dir, "b.json"), hostTimeoutMs: 20 })
    expect(r.sent).toBe(0)
    expect(st.sessions.get("wrk")!.warned).toBe(0)
  })
})

describe("swarm-watchdog event loop", () => {
  const noSleep = () => {
    const waits: number[] = []
    return { waits, sleep: async (ms: number) => void waits.push(ms) }
  }

  test("subscribes again when the stream ends or throws, and keeps handling events", async () => {
    const got: any[] = []
    let calls = 0
    let alive = true
    const { waits, sleep } = noSleep()
    await eventLoop({
      subscribe: () => {
        calls++
        const n = calls
        return (async function* () {
          if (n === 1) return // ended
          if (n === 2) throw new Error("dropped")
          yield { n }
          alive = false
        })()
      },
      onEvent: (e) => got.push(e),
      live: () => alive,
      sleep,
    })
    expect(calls).toBe(3)
    expect(got).toEqual([{ n: 3 }])
    expect(waits).toEqual([RESUBSCRIBE_MIN_MS, RESUBSCRIBE_MIN_MS * 2])
  })

  test("a subscribe call that throws at once is retried, and the backoff is bounded", async () => {
    let calls = 0
    const { waits, sleep } = noSleep()
    await eventLoop({
      subscribe: () => {
        calls++
        throw new Error("no stream")
      },
      onEvent: () => {},
      live: () => calls < 9,
      sleep,
    })
    expect(waits).toEqual([1000, 2000, 4000, 8000, 16000, RESUBSCRIBE_MAX_MS, RESUBSCRIBE_MAX_MS, RESUBSCRIBE_MAX_MS])
  })

  test("the backoff restarts after a stream that delivered an event", async () => {
    let calls = 0
    const { waits, sleep } = noSleep()
    await eventLoop({
      subscribe: () => {
        calls++
        const n = calls
        return (async function* () {
          if (n === 3) yield { n }
        })()
      },
      onEvent: () => {},
      live: () => calls < 5,
      sleep,
    })
    expect(waits).toEqual([1000, 2000, 1000, 2000])
  })

  test("stops when live() turns false, also during the wait, and an event handler error does not stop it", async () => {
    let gen = 1
    let calls = 0
    const handled: number[] = []
    await eventLoop({
      subscribe: () => {
        calls++
        return (async function* () {
          yield 1
          yield 2
        })()
      },
      onEvent: (e) => {
        handled.push(e)
        if (e === 1) throw new Error("odd event")
      },
      live: () => gen === 1,
      sleep: async () => {
        gen = 2 // reload while the loop waits
      },
    })
    expect(calls).toBe(1)
    expect(handled).toEqual([1, 2])
  })

  test("the plugin keeps its tick timer and handles events after the stream ended", async () => {
    let calls = 0
    const events: any[] = []
    const ctx = {
      event: {
        subscribe: () => {
          calls++
          if (calls === 1) return (async function* () {})() // ends at once
          return (async function* () {
            while (events.length === 0) await new Promise((r) => setTimeout(r, 20))
            while (events.length) yield events.shift()
            await new Promise(() => {})
          })()
        },
      },
      session: { get: async () => ({}), synthetic: async () => {} },
    }
    const dir = tmp()
    process.env.SWARM_BOARD_PATH = join(dir, "board.json")
    process.env.OPENCODE_CONFIG_DIR = dir
    const key = Symbol.for("opencode.plugin.swarm-watchdog.state")
    try {
      await SwarmWatchdog.setup(ctx)
      const st = (globalThis as any)[key]
      await new Promise((r) => setTimeout(r, 100))
      expect(calls).toBe(1)
      expect(st.timer).toBeDefined() // before: the end of the stream cleared it for good
      events.push(created("q", undefined, "main"), ev("session.step.started", { sessionID: "q", agent: "main" }, Date.now()))
      await new Promise((r) => setTimeout(r, RESUBSCRIBE_MIN_MS + 400))
      expect(calls).toBe(2)
      expect(st.sessions.get("q")?.executing).toBe(true)
      expect(st.timer).toBeDefined()
    } finally {
      const st = (globalThis as any)[key]
      clearTimeout(st?.timer)
      st.gen++ // stop the loops
      delete process.env.SWARM_BOARD_PATH
      delete process.env.OPENCODE_CONFIG_DIR
    }
  })
})
