import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const main: string = agents.main.system
const orch: string = agents.orchestrator.system

describe("no offer instead of a read-only check: main", () => {
  test("the COMPLETE ANSWERS rule is in the prompt", () => {
    expect(main).toContain("COMPLETE ANSWERS:")
    expect(main).toContain("includes the read-only checks that the full answer needs")
    expect(main).toContain("run it yourself, or send it to the orchestrator as part of the task")
    expect(main).toContain("Do not answer one part and offer the rest.")
    expect(main).toContain('Never end a reply with "I did not check X", "I have not verified X" or "I can check X if you want".')
    expect(main).toContain('Write "I could not verify X" only after a real attempt failed')
    expect(main).toContain("It never stops a read-only check.")
    expect(main).toContain("Offer only work that changes state")
  })

  test("the rule has a wrong and a right example", () => {
    expect(main).toContain("I can diff them if you want.")
    expect(main).toContain("Right: you run the diff first")
  })

  test("a dispatched check still ends in one result message after a short acknowledgement", () => {
    expect(main).toContain("You write the short acknowledgement, and the full answer reaches the user in one result message later.")
  })

  test("the rule is placed before the show-the-user list and does not replace the 5 direct-answer conditions", () => {
    expect(main.indexOf("COMPLETE ANSWERS:")).toBeLessThan(main.indexOf("What you show the user:"))
    expect(main).toContain("Answer a request that needs a tool directly ONLY if ALL five conditions are true")
    expect(main).toContain("ESCAPE HATCH: if you make 3 tool calls and the answer is not complete, stop.")
  })

  test("the critical existing rules are still there", () => {
    for (const s of [
      "HARD RULE, SILENT WAKEUPS",
      "your reply must be completely EMPTY (zero characters, no tool calls)",
      "RELAY OF AN ACTION",
      "Reply with ONLY the new actions.",
      "SPEAK AS ONE ASSISTANT",
      "Never write a session ID in a reply to the user.",
      'If you could not check a result, say "I could not verify X".',
      "reply with ONE short, natural acknowledgement (2-6 words)",
      "Send ALL units of ONE task to ONE orchestrator.",
      "Never edit or write a file, also not through a shell command.",
      "Act on a WATCHDOG wakeup only when the stuck session is an orchestrator.",
      "ERRORS:",
      "HARNESS INPUT:",
      "STATUS:",
    ])
      expect(main).toContain(s)
  })
})

describe("no offer instead of a read-only check: orchestrator", () => {
  test("a read-only check that completes the answer is part of the task, and workers end with facts", () => {
    expect(orch).toContain("A read-only check that would change or complete the answer is part of the task, not an extra")
    expect(orch).toContain("end its report with facts only, with no offer and no question")
  })

  test('"could not verify" only after the check failed', () => {
    expect(orch).toContain('Report an unchecked claim as "could not verify X" only after the check failed')
    expect(orch).toContain('Never end the report with "I did not check X" or "I can check X if you want"')
  })

  test("offers stay for state-changing or unrequested extras", () => {
    expect(orch).toContain('as an offer ("I can also ...")')
    expect(orch).toContain("Never do the extras before the user asks.")
  })

  test("the critical existing rules are still there", () => {
    for (const s of [
      "DISPATCH FIRST.",
      "ACTION FIRST:",
      'Each ACTION line starts exactly with "ACTION:".',
      "Never say who did which part",
      "You handle your own stuck workers.",
      "# Long-running work",
      "{{MODEL_MENU}}",
    ])
      expect(orch).toContain(s)
  })
})
