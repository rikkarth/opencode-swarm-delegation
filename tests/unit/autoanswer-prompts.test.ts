import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { AUTO_PREFIX, SETTINGS_HEADING, autoMarker, wouldAnswers } from "../../plugins/autoanswer"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const main: string = agents.main.system

describe("AUTO-ANSWER rules in the prompts", () => {
  test("main has the full hard-stop list", () => {
    for (const item of [
      "production or deploys",
      "deleting or overwriting data",
      "merges or pushes to main",
      "spending money",
      "sending email or messages",
      "credentials, keys or secrets",
      "permission grants",
      "anything irreversible",
      "anything about a person outside the team",
      "infrastructure changes",
    ])
      expect(main).toContain(`\n  - ${item}\n`)
  })

  test("main names the settings heading that the plugin adds, and no settings means off", () => {
    expect(main).toContain(`"${SETTINGS_HEADING}"`)
    expect(main).toContain("If that part is not there, the mode is off.")
  })

  test("the two new lines are in the text-only list, and their formats parse in the plugin", () => {
    expect(main).toContain('  - (h) in auto-answer mode "dry-run": ONE line "I would answer: <answer> (rule <id>)"')
    expect(main).toContain('  - (i) in auto-answer mode "auto": ONE line "I answered <subject> for you: <answer> (rule <id>)"')
    expect(main).toContain("The only exceptions are the AUTO-ANSWER lines (h) and (i).")
    expect(wouldAnswers("I would answer: Use format B. (rule format-b)")).toEqual([{ rule: "format-b", answer: "Use format B." }])
    expect(main).toContain(`The prompt is exactly "${AUTO_PREFIX} rule <id>: <answer>"`)
    expect(autoMarker(`${AUTO_PREFIX} rule format-b: Use format B.`)).toEqual({ rule: "format-b", answer: "Use format B." })
  })

  test("a follow-up that needs a write goes to a worker that can write", () => {
    expect(agents.orchestrator.system).toContain(
      'A follow-up that needs a write goes to a worker that can write. If the worker of the unit is read-only ("explore"), dispatch a new "general" worker with the full brief and the answer.',
    )
  })

  test("the orchestrator treats an AUTO-ANSWER as an answer from the user", () => {
    expect(agents.orchestrator.system).toContain('An answer that starts with "AUTO-ANSWER" comes from a rule that the user wrote.')
  })
})
