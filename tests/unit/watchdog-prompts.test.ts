import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { applyEvent, findStalls, makeState, stallText } from "../../plugins/swarm-watchdog"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const MIN = 60_000

describe("WATCHDOG handling in the prompts: one handler per stuck session", () => {
  test("main acts only on an orchestrator or an explore worker it started, and writes nothing for a worker under an orchestrator", () => {
    const main: string = agents.main.system
    expect(main).toContain(
      "Act on a WATCHDOG wakeup only when the stuck session is an orchestrator, or an explore worker that you started yourself. If a worker under an orchestrator is stuck, its orchestrator acts. Write nothing.",
    )
    expect(main).toContain("The agent name of that session follows `WATCHDOG:`.")
    expect(main).toContain("Run it only on an orchestrator session, or an explore worker that you started,")
    expect(main).toContain("For an explore worker, continue with what you have.")
  })

  test("the orchestrator handles its own stuck workers", () => {
    expect(agents.orchestrator.system).toContain("You handle your own stuck workers. MAIN does not act on them.")
  })
})

describe("WATCHDOG message names the stuck agent, so main can tell an orchestrator from a worker", () => {
  test("the root copy for a stuck worker says `general`, and the copy for a stuck orchestrator says `orchestrator`", () => {
    const st = makeState()
    const T0 = 1_000_000
    const created = (sessionID: string, parentID: string | undefined, agent: string) => ({
      type: "session.created",
      created: T0,
      data: { sessionID, parentID, agent },
    })
    for (const e of [created("main", undefined, "main"), created("orch", "main", "orchestrator"), created("wrk", "orch", "general")]) applyEvent(st, e)
    for (const id of ["orch", "wrk"]) applyEvent(st, { type: "session.execution.started", created: T0, data: { sessionID: id } })
    const stalls = findStalls(st, { enabled: true, stall_min: 30, tick_s: 60, include_snippets: true }, T0 + 40 * MIN)
    const body = (id: string) => stallText(stalls.find((s) => s.child.id === id)!).split("\n")[1]
    expect(body("wrk").startsWith("WATCHDOG: general wrk ")).toBe(true)
    expect(body("orch").startsWith("WATCHDOG: orchestrator orch ")).toBe(true)
  })
})
