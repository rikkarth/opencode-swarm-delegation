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

  test("the rule is placed before the show-the-user list", () => {
    expect(main.indexOf("COMPLETE ANSWERS:")).toBeLessThan(main.indexOf("What you show the user:"))
  })

  test("the checks are run by main or by read-only explore workers, with no 3-call limit", () => {
    expect(main).toContain("Run the checks yourself. If they are many or slow, start read-only explore workers.")
    expect(main).not.toContain("3-call limit")
    expect(main).not.toContain("the escape hatch applies")
  })

  test("the rules of the old always-delegate main are gone", () => {
    for (const s of [
      "Send all real work (code, research, multi-step tasks) to an orchestrator subagent",
      "Do not do the work yourself, except the direct answers allowed below.",
      "Do not spawn any other subagent.",
      "Answer a request that needs a tool directly ONLY if ALL five conditions are true",
      "In all other cases, send the task to the orchestrator.",
      "If you are in doubt, send the task to the orchestrator.",
      "ESCAPE HATCH",
      "Your own commands are read-only lookups",
      "Never edit or write a file, also not through a shell command.",
      "Never run a command that changes state.",
      "Your job is to keep this conversation clean and short",
      "single exception to the rule that your own commands are read-only lookups",
    ])
      expect(main).not.toContain(s)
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
      "ONE ORCHESTRATOR: this session has ONE orchestrator for its whole life.",
      "Act on a WATCHDOG wakeup only when the stuck session is an orchestrator, or an explore worker that you started yourself.",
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
