import { describe, expect, test } from "bun:test"
import { execFileSync } from "node:child_process"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../..")
const agents = JSON.parse(readFileSync(join(root, "config/agents.json"), "utf8")).agents
const main: string = agents.main.system
const orch: string = agents.orchestrator.system

const RULE =
  "FINISH THE CHAIN: If the next step is mechanical, reversible and part of the work that the user asked for, do it. " +
  "This covers: rebase on the new main, resolve a trivial conflict, fix stale text that you noticed in the files you changed, re-run tests, push your own branch, and land a PR that you were told to land (fast-forward only). " +
  "Report the result, not the to-do. Ask only for: a taste review, spending money, deleting or overwriting data, a message to a person outside the team, a secret, or a real open choice. " +
  "An ACTION never lists your own next steps. This rule never widens the task: it does not allow a step outside the work that was asked for, and it does not change a hard stop."

describe("finish the chain: the rule is in both prompts", () => {
  for (const [name, prompt] of [
    ["main", main],
    ["orchestrator", orch],
  ] as const) {
    test(`${name} has the full rule as one bullet`, () => {
      expect(prompt).toContain(`\n- ${RULE}`)
      expect(prompt.split("FINISH THE CHAIN:").length).toBe(2)
    })
    test(`${name} has the key phrases`, () => {
      for (const s of [
        "mechanical, reversible",
        "rebase",
        "fast-forward only",
        "Report the result, not the to-do",
        "never widens the task",
        "it does not change a hard stop",
        "Ask only for:",
      ])
        expect(prompt).toContain(s)
    })
  }

  test("main sends the follow-up step to the orchestrator and never relays a mechanical step as an ACTION", () => {
    expect(main).toContain(
      "put the follow-up step in the brief as part of the task, and never tell the orchestrator to stop at a mechanical step. The brief says that a rebase, and a fix to a stale line that makes the check fail, are in scope. Do not relay a mechanical next step to the user as an ACTION.",
    )
  })
})

describe("finish the chain: orchestrator", () => {
  test("the ACTION rules say that an ACTION never lists your own next steps", () => {
    const part = orch.slice(orch.indexOf("What you send to MAIN"), orch.indexOf("# Long-running work"))
    expect(part).toContain("Never add it as a trailing sentence. An ACTION never lists your own next steps.")
  })

  test("the worker-brief rules include the follow-up sentence, within the scope of the unit", () => {
    const part = orch.slice(orch.indexOf("Every worker brief MUST include these rules:"), orch.indexOf("- Split any unit"))
    expect(part).toContain("(6) Do the mechanical follow-up steps of your unit. Report results, not to-dos.")
    expect(part).toContain("An investigate unit still reports only findings, and a step outside your unit is not yours.")
  })

  test("it does not remove the stop-and-report rule or the exact-scope rule", () => {
    expect(orch).toContain("(3) A worker that hits a question, an ambiguity or a surprise stops and reports it as a finding.")
    expect(orch).toContain("Every worker brief includes the stop-and-report rule of PHASES (3).")
    expect(orch).toContain("Do exactly what was asked, nothing more.")
  })
})

// The AUTO-ANSWER section and the HARD STOP list of main must not change.
const section = (s: string, from: string, to: string) => {
  const i = s.indexOf(from)
  const j = s.indexOf(to, i)
  expect(i).toBeGreaterThanOrEqual(0)
  expect(j).toBeGreaterThan(i)
  return s.slice(i, j)
}
const autoAnswer = (s: string) => section(s, "AUTO-ANSWER (these rules", "STATUS AND WATCHDOG")
const hardStop = (s: string) => section(s, "- HARD STOP:", "- If no rule matches")

// The base is origin/main. Without that ref (for example in a shallow clone), the fixture is the copy of the section at d6ad90a.
const baseMain = (): string => {
  try {
    const out = execFileSync("git", ["show", "origin/main:config/agents.json"], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] })
    return JSON.parse(out).agents.main.system
  } catch {
    return ""
  }
}

describe("finish the chain: the AUTO-ANSWER text and the HARD STOP list do not change", () => {
  const fixture = readFileSync(join(import.meta.dir, "fixtures/auto-answer-section-main.txt"), "utf8")
  const base = baseMain()

  test("against the fixture", () => {
    expect(autoAnswer(main)).toBe(fixture)
    expect(hardStop(main)).toBe(hardStop(fixture))
  })

  test("against origin/main, when the ref exists", () => {
    if (!base) return
    expect(autoAnswer(main)).toBe(autoAnswer(base))
    expect(hardStop(main)).toBe(hardStop(base))
  })

  test("the HARD STOP list still has ten items", () => {
    expect(hardStop(main).split("\n  - ").length - 1).toBe(10)
  })
})
