import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const main: string = agents.main.system
const orch: string = agents.orchestrator.system

describe("one orchestrator and divisions: main", () => {
  test("a session has ONE orchestrator for its whole life, with an exception for a lost session", () => {
    expect(main).toContain("ONE ORCHESTRATOR: this session has ONE orchestrator for its whole life.")
    expect(main).toContain("Start it on your first dispatch and remember its sessionID.")
    expect(main).toContain("Send EVERY later dispatch, follow-up and answer to that same session through the subagent tool's sessionID field.")
    expect(main).toContain("This also applies to a task that is not related to earlier tasks.")
    expect(main).toContain("Never start a second orchestrator.")
    expect(main).toContain(
      "Exception: if the subagent tool reports that the session does not exist or cannot continue, start a new orchestrator. Tell it the divisions that are still open, and use its sessionID from then on.",
    )
  })

  test("each task is a division, and a request that lists jobs together is ONE task", () => {
    expect(main).toContain("A DIVISION is one task inside the orchestrator.")
    expect(main).toContain("DIVISIONS: send each task as one division.")
    expect(main).toContain("put all of them into ONE message to the orchestrator")
    expect(main).toContain("Name each task as a division: a short name, its goal and its done-criteria.")
    expect(main).toContain("are units of ONE task, also if they are independent of each other.")
    expect(main).toContain("goes to the same orchestrator as a new division, even if the task is small.")
    expect(main).toContain("goes to the same orchestrator and names the division of that task.")
  })

  test("the orchestrator sends ONE final report for all divisions, and ACTIONs are relayed at once", () => {
    expect(main).toContain(
      "The orchestrator sends ONE final report when all of its open divisions are done, grouped by division. That report is the final result. Write no result for one division alone. Relay an ACTION at once, whatever its division. Only completed results wait.",
    )
    expect(main).toContain("If one division failed, write its failure in the final result, together with the results of the other divisions.")
  })

  test("the actions share one numbering and an answer names its division", () => {
    expect(main).toContain("in one sequence for all divisions")
    expect(main).toContain("send the answer to the orchestrator session, and name the division that asked.")
    expect(main).toContain("with the sessionID of the orchestrator, as for an answer from the user")
    expect(main).toContain('The prompt is exactly "AUTO-ANSWER rule <id>: <answer>"')
  })

  test("the relay names the task in plain words when more than one division is open", () => {
    expect(main).toContain("If more than one division is open, name the task by its short name, in plain words.")
  })

  test("after an abort, the follow-up names each open division", () => {
    expect(main).toContain(
      "An abort of the orchestrator stops all of its divisions. Your follow-up then names each division that was open, so that the orchestrator continues each one.",
    )
  })

  test("main has none of the old several-orchestrators phrases", () => {
    for (const s of [
      "its own orchestrator",
      "NEW orchestrator",
      "more than one orchestrator",
      "one orchestrator session per task",
      "one orchestrator per task",
      "for all orchestrators",
      "orchestrator that asked",
    ])
      expect(main).not.toContain(s)
  })
})

describe("one orchestrator and divisions: orchestrator", () => {
  test("the DIVISIONS rule keeps a list and runs the divisions in parallel", () => {
    expect(orch).toContain("DIVISIONS: MAIN sends you all of its tasks, for the whole session.")
    expect(orch).toContain("Each task is one DIVISION, with a short name, a goal and done-criteria.")
    expect(orch).toContain(
      "Keep a list of the divisions with their units, workers and status (running, waiting for an ACTION, done, failed).",
    )
    expect(orch).toContain("Each worker belongs to exactly one division.")
    expect(orch).toContain("Run the divisions in parallel. A problem in one division does not stop or delay another division.")
    expect(orch).toContain("A new task from MAIN is a new division, also after a final report; then a new cycle starts.")
    expect(orch).toContain(
      "A follow-up goes to the division that it names. If it names no division, use the division with the same subject. If no division has that subject, start a new division.",
    )
    expect(orch).toContain("- Divide each division into units.")
    expect(orch).not.toContain("- Divide the task into units.")
  })

  test("the ACTION line names the division and still starts exactly with ACTION:", () => {
    expect(orch).toContain('"ACTION: division <name>: <exactly what the user must do and why>"')
    expect(orch).toContain('After "ACTION:", name the division: "ACTION: division <name>: …".')
    expect(orch).toContain('Each ACTION line starts exactly with "ACTION:".')
    expect(orch).toContain("Do not write a number, a bullet or bold text before it.")
  })

  test("the PROGRESS line names each division", () => {
    expect(orch).toContain('one single line that starts with "PROGRESS:" and names each division that it is about')
    expect(orch).toContain('(example: "PROGRESS: division docs: 2 workers running; division tests: done")')
  })

  test("the final report waits for all open divisions and is grouped by division", () => {
    expect(orch).toContain("Only when ALL open divisions are done (completed, failed or stopped): send ONE final short report, grouped by division.")
    expect(orch).toContain("For each division include these items: what was done, where (paths, worktree, branch, PR), the commit and push status, and the failures.")
    expect(orch).toContain("A division that is done waits for the others; do not report it alone.")
    expect(orch).not.toContain("Only when ALL workers are done")
  })
})
