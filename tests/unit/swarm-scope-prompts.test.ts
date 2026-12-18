import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const main: string = agents.main.system
const orch: string = agents.orchestrator.system

const SENTENCE =
  "Never use `--all`. A session outside your own tree is out of scope: never mention it, never act on it, never wait for it."
const count = (s: string, sub: string) => s.split(sub).length - 1
const bullet = (s: string, start: string) => {
  const i = s.indexOf(start)
  expect(i).toBeGreaterThanOrEqual(0)
  const j = s.indexOf("\n", i)
  return s.slice(i, j < 0 ? undefined : j)
}

describe("swarm scope: agents stay inside their own session tree", () => {
  test("main has the sentence in STATUS and in WATCHDOG, once in each", () => {
    for (const start of ["- STATUS:", "- WATCHDOG:"]) {
      const b = bullet(main, start)
      expect(count(b, SENTENCE)).toBe(1)
    }
    expect(count(main, SENTENCE)).toBe(2)
  })

  test("the orchestrator has no STATUS part; the sentence is in its WATCHDOG part, once", () => {
    expect(orch).not.toContain("- STATUS:")
    const b = bullet(orch, "- A line that starts with `WATCHDOG:`")
    expect(b).toContain("swarm-status")
    expect(count(b, SENTENCE)).toBe(1)
    expect(count(orch, SENTENCE)).toBe(1)
  })
})
