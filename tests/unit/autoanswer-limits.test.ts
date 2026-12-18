// Rule limits of the auto-answer plugin: must_match.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupTmp, makeTmp } from "./helpers"
import { MAX_MUST_MATCH, mustMatch, onSubagentCall, onText, parseConfig, ruleExtras, settingsBlock } from "../../plugins/autoanswer"

const STATE = Symbol.for("opencode.plugin.autoanswer.state")
beforeEach(() => delete (globalThis as any)[STATE])
afterAll(cleanupTmp)

const RULE = { id: "format-b", when: "The orchestrator asks which format to use for the report, A or B.", answer: "Use format B." }
const ASK = "ACTION: Choose the format for counts.md: A (a Markdown table) or B (a bullet list)."
const PROMPT = "AUTO-ANSWER rule format-b: Use format B."

const files = (cfg?: unknown) => {
  const dir = makeTmp("oct-aal-")
  const paths = { cfg: join(dir, "autoanswer.json"), log: join(dir, "autoanswer.log.jsonl") }
  if (cfg !== undefined) writeFileSync(paths.cfg, typeof cfg === "string" ? cfg : JSON.stringify(cfg))
  return paths
}
const logLines = (path: string) =>
  existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []
const report = (childID: string, text: string) => ({
  type: "synthetic",
  text: `<background-result kind="subagent" sessionID="${childID}" state="completed">\n${text}\n</background-result>`,
  metadata: { childID },
})
const fakeCtx = (mainLog: any[], info: Record<string, any> = { main: { agent: "main" } }) => ({
  session: {
    context: async ({ sessionID }: any) => (sessionID === "main" ? { data: mainLog } : { data: [] }),
    get: async ({ sessionID }: any) => info[sessionID],
  },
})
const call = (prompt: string, sessionID = "orch") => ({
  tool: "subagent",
  agent: "main",
  sessionID: "main",
  input: { agent: "orchestrator", prompt, sessionID },
})
const quietWarn = () => spyOn(console, "warn").mockImplementation(() => {})

describe("must_match", () => {
  test("a correct value is kept", () => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, must_match: "counts\\.md" }] }))
    expect(cfg.problems).toEqual([])
    expect(cfg.rules[0].must_match).toBe("counts\\.md")
  })

  test.each([
    ["does not compile", "(a"],
    ["too long", "a".repeat(MAX_MUST_MATCH + 1)],
    ["empty", ""],
    ["not text", 5],
  ])("a value that %s makes the rule ignored, with a problem line", (_name, value) => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, must_match: value }] }))
    expect(cfg.rules).toEqual([])
    expect(cfg.problems).toHaveLength(1)
    expect(cfg.problems[0]).toContain('"must_match"')
    expect(cfg.problems[0]).toContain("The plugin ignores it.")
  })

  test("200 characters is the maximum", () => {
    expect(ruleExtras({ must_match: "a".repeat(MAX_MUST_MATCH) })).toEqual({ must_match: "a".repeat(MAX_MUST_MATCH) })
  })

  test("the match is case-insensitive", () => {
    const rule = { ...RULE, must_match: "COUNTS\\.MD" }
    expect(mustMatch(rule, ASK)).toBe(true)
    expect(mustMatch(rule, "ACTION: Choose the format for other.md")).toBe(false)
    expect(mustMatch(RULE, "anything")).toBe(true)
  })

  test("the settings part shows the limit", () => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, must_match: "counts\\.md" }, { ...RULE, id: "other" }] }))
    const block = settingsBlock(cfg)!
    expect(block).toContain("the ACTION must also match /counts\\.md/i")
    expect(block.split("\n").filter((l) => l.includes("must also match"))).toHaveLength(1)
  })

  test("execute.before: an ACTION that matches is sent", async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, must_match: "counts\\.md" }] })
    await onSubagentCall(fakeCtx([report("orch", ASK)]), call(PROMPT), p)
    expect(logLines(p.log)[0]).toMatchObject({ sent: true })
  })

  test('execute.before: an ACTION that does not match is refused with reason "must_match"', async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, must_match: "summary\\.md" }] })
    await expect(onSubagentCall(fakeCtx([report("orch", ASK)]), call(PROMPT), p)).rejects.toThrow("Show the ACTION to the user as usual.")
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ sent: false, reason: "must_match" })
  })

  test('dry-run: a would-answer line whose ACTION does not match is logged with reason "must_match"', async () => {
    const p = files({ mode: "dry-run", rules: [{ ...RULE, must_match: "summary\\.md" }] })
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "m1", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    expect(await onText(fakeCtx([report("orch", ASK)]), ev, p)).toBe(1)
    expect(logLines(p.log)[0]).toMatchObject({ sent: false, reason: "must_match" })
  })

  test("dry-run: a would-answer line whose ACTION matches has no reason", async () => {
    quietWarn()
    const p = files({ mode: "dry-run", rules: [{ ...RULE, must_match: "counts" }] })
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "m2", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    await onText(fakeCtx([report("orch", ASK)]), ev, p)
    const [rec] = logLines(p.log)
    expect(rec.sent).toBe(false)
    expect(rec.reason).toBeUndefined()
  })
})
