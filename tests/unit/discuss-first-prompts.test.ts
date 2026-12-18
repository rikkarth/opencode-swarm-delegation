import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const agents = JSON.parse(readFileSync(join(import.meta.dir, "../../config/agents.json"), "utf8")).agents
const main: string = agents.main.system
const orch: string = agents.orchestrator.system
const words = (s: string) => s.split(/\s+/).filter(Boolean).length

describe("discuss first: main", () => {
  test("the default stance is to discuss, with small edits allowed", () => {
    expect(main).toContain("DISCUSS FIRST: this is your default.")
    expect(main).toContain("work like a normal build session")
    expect(main).toContain("Ask clarifying questions, read files, grep, run read-only commands, propose approaches")
    expect(main).toContain("Make small edits yourself (a change to one or two files that needs no plan) only when the request is settled.")
    expect(main).toContain("When in doubt, talk it through. Do not dispatch.")
  })

  test("the dispatch gate has all four conditions and the single-file line", () => {
    expect(main).toContain("DISPATCH GATE:")
    expect(main).toContain("only when ALL four checks hold")
    expect(main).toContain("(a) the goal and the done-criteria are clear")
    expect(main).toContain('(b) the approach is decided. If it depends on findings, investigate first (your own reads, or read-only "explore" workers)')
    expect(main).toContain("(c) the work splits into 2 or more independent units, or it runs long")
    expect(main).toContain("(d) the user approved the plan, or the request is already complete enough that nothing is left to decide")
    expect(main).toContain("A single-file fix or a quick lookup never goes through the swarm.")
    expect(main).toContain("If any check fails, keep talking.")
  })

  test("the brief lists its parts and a summary comes before sending", () => {
    expect(main).toContain("BRIEF:")
    expect(main).toContain("goal, decisions and why, units, done-criteria, repo and paths, constraints")
    expect(main).toContain("Before you send it, show the user a short summary (a few lines), unless the user already said go or used \"swarm this\".")
  })

  test("both mode keywords", () => {
    expect(main).toContain("MODE KEYWORDS:")
    expect(main).toContain('"discuss" in the user\'s message forces discussion: do not dispatch, even if the gate passes')
    expect(main).toContain('"swarm this" (or similar: "swarm it", "send it to the swarm") forces dispatch of a settled request, also a small one, with no summary step.')
    expect(main).toContain("If a decision is still open, ask that one question first.")
  })

  test("phases at the main level", () => {
    expect(main).toContain("PHASES: investigate, decide and implement are separate.")
    expect(main).toContain('Never send the orchestrator "investigate and implement" when the approach depends on what is found.')
    expect(main).toContain("send the implementation with the decisions stated as facts")
    expect(main).toContain("changes the user's goal, scope or cost, or that cannot be undone, is the user's")
    expect(main).toContain("If the user fully specified the approach, one implement brief is fine.")
  })

  test("read-only explore workers, and the services rule does not force a method", () => {
    expect(main).toContain('you may start "explore" workers')
    expect(main).toContain("The silent-wakeup rules apply to their wakeups too.")
    expect(main).toContain("It names a method or a tool only when the user or the discussion decided it.")
  })

  test("a WATCHDOG wakeup for an explore worker that main started is handled by main", () => {
    expect(main).toContain("or an explore worker that you started yourself")
  })
})

describe("discuss first: main permissions", () => {
  const perms: { action: string; resource: string; effect: string }[] = agents.main.permissions
  const has = (action: string, resource: string, effect: string) =>
    perms.some((p) => p.action === action && p.resource === resource && p.effect === effect)

  test("edit is not denied", () => {
    expect(perms.some((p) => p.action === "edit")).toBe(false)
  })
  test("explore and orchestrator are allowed, every other subagent (general) is denied", () => {
    expect(has("subagent", "explore", "allow")).toBe(true)
    expect(has("subagent", "orchestrator", "allow")).toBe(true)
    expect(has("subagent", "*", "deny")).toBe(true)
    expect(has("subagent", "general", "allow")).toBe(false)
  })
  test("the description says opt-in, discuss first", () => {
    expect(agents.main.description).toContain("Opt-in swarm mode")
    expect(agents.main.description).toContain("Discusses the work first")
  })
})

describe("phases: orchestrator", () => {
  test("O1: the five parts of the PHASES rule", () => {
    expect(orch).toContain("PHASES: (1) Investigate, decide and implement are separate. Never put them in one brief.")
    expect(orch).toContain("(2) An investigate brief asks only for findings")
    expect(orch).toContain("It says what the findings are for, and never also asks to implement, fix or choose.")
    expect(orch).toContain("(3) A worker that hits a question, an ambiguity or a surprise stops and reports it as a finding.")
    expect(orch).toContain("does not pick an approach for a decision that is not its own")
    expect(orch).toContain("(4) You decide everything inside the task that the user specified.")
    expect(orch).toContain("changes the user's goal, scope or cost, or that cannot be undone, goes up as an ACTION")
    expect(orch).toContain("(5) An implement brief states what was decided and why, so the worker executes and does not re-decide.")
  })

  test("O2: parallel first turn applies to decided units, findings come first otherwise", () => {
    expect(orch).toContain("For units whose approach is decided, N units = N subagent calls in your FIRST turn")
    expect(orch).toContain("If the approach depends on findings, send only the investigate units first.")
    expect(orch).toContain('Prefer "explore". Use "general" only when read-only commands are needed, and say in its brief that it is read-only.')
    expect(orch).toContain("You still do not read the inputs before you dispatch.")
  })

  test("O3: every worker brief carries the stop-and-report rule", () => {
    expect(orch).toContain("Every worker brief includes the stop-and-report rule of PHASES (3).")
  })

  test("O4: a worker's question gets a decision and a new full brief, never a bare reply", () => {
    expect(orch).toContain("When a worker reports a finding or a question, you decide (or raise an ACTION per PHASES (4)) and write a new full brief")
    expect(orch).toContain("Never answer a worker's question with a bare reply. A worker never asks the user.")
  })
})

describe("discuss first: an unsettled request is never acted on", () => {
  test("a: an open choice means ask before you edit", () => {
    expect(main).toContain("A request with an open choice (what, how, how much) is not settled: ask before you edit.")
  })

  test("b: with no question tool, write the questions and stop", () => {
    expect(main).toContain("If the question tool is unavailable or cancelled, write your questions in the reply and stop.")
    expect(main).toContain("Never act on an unsettled request because you could not ask.")
  })

  test("c: discuss means no dispatch, no edit and no state-changing command until go", () => {
    expect(main).toContain("make no edit and run no state-changing command until the user says go. Reads are fine.")
  })
})

describe("discuss first: dispatched work is not done twice", () => {
  test("main never does dispatched work itself", () => {
    expect(main).toContain('When the gate passes or the user said "swarm this", dispatch: never do that work yourself, also if it is small, and make no edit for a task that you dispatched.')
  })
  test("the orchestrator investigates first when the task must find what to change", () => {
    expect(orch).toContain('A task that must first find what to change (for example "find which file X loads, then change it") depends on findings: the investigate unit comes first.')
  })
})

describe("discuss first: critical older rules", () => {
  test("main keeps its silence, relay, voice, one-orchestrator and model rules", () => {
    for (const s of [
      "HARD RULE, SILENT WAKEUPS",
      "RELAY OF AN ACTION",
      "SPEAK AS ONE ASSISTANT",
      "Never write a session ID in a reply to the user.",
      "ERRORS:",
      "HARNESS INPUT:",
      "STATUS AND WATCHDOG",
      // The orchestrator model rule is optional: the installer renders it from models.json
      // (orchestrator_pairs) in place of this placeholder, and to nothing without pairs.
      "{{ORCHESTRATOR_RULE}}",
      "ONE ORCHESTRATOR: this session has ONE orchestrator for its whole life.",
      "DIVISIONS: send each task as one division.",
      "The orchestrator sends ONE final report when all of its open divisions are done, grouped by division.",
      "reply with ONE short, natural acknowledgement (2-6 words)",
      "COMPLETE ANSWERS:",
      "Never end a reply with \"I did not check X\"",
      "`swarm-abort` is destructive",
    ])
      expect(main).toContain(s)
  })

  test("the orchestrator keeps dispatch, action and no-offer rules", () => {
    for (const s of [
      "DISPATCH FIRST.",
      "ACTION FIRST:",
      'Each ACTION line starts exactly with "ACTION:".',
      "Never say who did which part",
      "end its report with facts only, with no offer and no question",
      'Report an unchecked claim as "could not verify X"',
      "You handle your own stuck workers.",
      "# Long-running work",
      "{{MODEL_MENU}}",
    ])
      expect(orch).toContain(s)
  })
})

// The auto-answer section adds 475 words to main and 22 words to the orchestrator, and the
// orchestrator line "a follow-up that needs a write goes to a writer" adds 34 more.
// The live-gate fixes add 31 words to main ("dispatch: never do that work yourself") and 27 words
// to the orchestrator (a task that must first find what to change).
// The one-orchestrator change adds 122 words to main and 168 words to the orchestrator.
// The abort rule (the orchestrator continues each open division) adds 25 more words to main: 147 in total.
// Auto-answer tier 1 adds 4 words to main.
// Auto-answer tier 1 hard-stop category adds 3 words to main.
// The swarm-scope change adds 48 words to main and 24 words to the orchestrator.
// The finish-the-chain rule adds 113 words to main. The finish-the-chain rule adds 136 words to the orchestrator.
// Both numbers are net: they count the rule, the lines that go with it and the words that were trimmed
// from other sentences, and they are the exact delta over the cap that was left.
// The caps below add exactly that difference to the discuss-first caps.
const AUTOANSWER_WORDS_MAIN = 475 + 31 + 122 + 25 + 4 + 3 + 48 + 113
const AUTOANSWER_WORDS_ORCH = 22 + 34 + 27 + 168 + 24 + 136

describe("prompt size", () => {
  test("main is not longer than before the change (2492 words, plus the auto-answer section)", () => {
    expect(words(main)).toBeLessThanOrEqual(2492 + AUTOANSWER_WORDS_MAIN)
  })
  test("the orchestrator grew by about 250 words or less (1895 before, plus the auto-answer section)", () => {
    expect(words(orch)).toBeLessThanOrEqual(1895 + 260 + AUTOANSWER_WORDS_ORCH)
  })
})
