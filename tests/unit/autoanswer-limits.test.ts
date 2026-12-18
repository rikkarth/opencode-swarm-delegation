// Rule limits of the auto-answer plugin: must_match, max_per_session, max_uses, expires and scope. The rule lint.
import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupTmp, makeTmp } from "./helpers"
import {
  DEFAULT_MAX_PER_SESSION,
  MAX_MUST_MATCH,
  expiryTime,
  inScope,
  lintConfig,
  loadConfig,
  mustMatch,
  onSubagentCall,
  onText,
  parseConfig,
  ruleExtras,
  sessHash,
  sessionDir,
  settingsBlock,
} from "../../plugins/autoanswer"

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

// One report per asking session, so that each call is for a new open ACTION.
const ask = (n: number) => `ACTION: Choose the format for counts-${n}.md: A or B.`
const sendMany = async (p: { cfg: string; log: string }, n: number, child = "orch", info?: Record<string, any>) => {
  const ok: boolean[] = []
  for (let i = 0; i < n; i++) {
    const ctx = fakeCtx([report(child, ask(i))], info)
    ok.push(await onSubagentCall(ctx, call(PROMPT, child), p).then(() => true, () => false))
  }
  return ok
}

describe("max_per_session", () => {
  test("the default is 5", async () => {
    expect(DEFAULT_MAX_PER_SESSION).toBe(5)
    expect(parseConfig(JSON.stringify({ mode: "auto", rules: [RULE] })).max_per_session).toBeUndefined()
    const p = files({ mode: "auto", rules: [RULE] })
    expect(await sendMany(p, 6)).toEqual([true, true, true, true, true, false])
    const last = logLines(p.log).at(-1)
    expect(last).toMatchObject({ sent: false, reason: "cap reached" })
  })

  test("a valid value is used, and another session has its own count", async () => {
    const p = files({ mode: "auto", max_per_session: 2, rules: [RULE] })
    expect(await sendMany(p, 3)).toEqual([true, true, false])
    expect(await sendMany(p, 1, "orch2")).toEqual([true])
  })

  test.each([0, 51, 2.5, "3", null])("an invalid value (%p) is a problem line and the default applies", (v) => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", max_per_session: v, rules: [RULE] }))
    expect(cfg.max_per_session).toBeUndefined()
    expect(cfg.rules).toHaveLength(1)
    expect(cfg.problems).toHaveLength(1)
    expect(cfg.problems[0]).toContain('"max_per_session" must be an integer from 1 to 50')
  })

  test("1 and 50 are valid", () => {
    expect(parseConfig(JSON.stringify({ max_per_session: 1 })).max_per_session).toBe(1)
    expect(parseConfig(JSON.stringify({ max_per_session: 50 })).max_per_session).toBe(50)
  })

  test("sess is the first 12 hex characters of sha256 of the session id, and never the id", async () => {
    const id = "ses_secret0123456789"
    const p = files({ mode: "auto", rules: [RULE] })
    await sendMany(p, 1, id)
    const [rec] = logLines(p.log)
    expect(rec.sess).toMatch(/^[0-9a-f]{12}$/)
    expect(rec.sess).toBe(new Bun.CryptoHasher("sha256").update(id).digest("hex").slice(0, 12))
    expect(rec.sess).toBe(sessHash(id))
    expect(readFileSync(p.log, "utf8")).not.toContain(id)
    expect(readFileSync(p.log, "utf8")).not.toContain("secret0123")
  })

  test("every new record has sess: refusals and dry-run lines too", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("orch", ask(1))]), call(PROMPT), p).catch(() => undefined)
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "m9", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    await onText(fakeCtx([report("orch", ask(1))]), ev, p)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(2)
    for (const r of recs) expect(r.sess).toBe(sessHash("orch"))
  })
})

describe("max_uses", () => {
  test("an integer of 1 or more is kept; another value makes the rule ignored", () => {
    expect(ruleExtras({ max_uses: 1 })).toEqual({ max_uses: 1 })
    for (const v of [0, -1, 1.5, "2", null]) {
      const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, max_uses: v }] }))
      expect(cfg.rules).toEqual([])
      expect(cfg.problems[0]).toContain('"max_uses" must be an integer of 1 or more.')
    }
  })

  test('the rule is refused with "max_uses" after that many sent records, over all sessions', async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, max_uses: 2 }] })
    expect(await sendMany(p, 1, "s1")).toEqual([true])
    expect(await sendMany(p, 1, "s2")).toEqual([true])
    expect(await sendMany(p, 1, "s3")).toEqual([false])
    expect(logLines(p.log).at(-1)).toMatchObject({ sent: false, reason: "max_uses" })
  })

  test("refused records do not count", async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, max_uses: 1 }] })
    await onSubagentCall(fakeCtx([report("orch", ask(1))]), call("AUTO-ANSWER rule format-b: Use format A."), p).catch(() => undefined)
    expect(await sendMany(p, 1)).toEqual([true])
  })
})

describe("expires", () => {
  const now = new Date("2026-06-15T12:00:00Z")
  const parse = (expires: unknown) => parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, expires }] }), "f", now)

  test("a date in the future, and the same day, keep the rule", () => {
    expect(parse("2026-06-16").rules).toHaveLength(1)
    expect(parse("2026-06-15").rules).toHaveLength(1) // valid to the end of the day (UTC)
    expect(parse("2026-06-15T13:00:00Z").rules).toHaveLength(1)
    expect(parse("2026-06-15T14:00:00+01:00").rules).toHaveLength(1)
  })

  test("after the date, the rule is ignored with a problem line", () => {
    for (const v of ["2026-06-14", "2026-06-15T11:59:59Z"]) {
      const cfg = parse(v)
      expect(cfg.rules).toEqual([])
      expect(cfg.problems[0]).toContain("the rule expired")
    }
  })

  test("an unparsable value makes the rule ignored with a problem line", () => {
    for (const v of ["tomorrow", "2026-02-30", "2026-13-01", "15/06/2026", "2026-06-15T25:00:00Z", 20260615, ""]) {
      const cfg = parse(v)
      expect(cfg.rules).toEqual([])
      expect(cfg.problems[0]).toContain('"expires" must be an ISO date')
    }
    expect(expiryTime("2026-02-28")).toBe(Date.parse("2026-03-01T00:00:00Z") - 1)
  })
})

describe("scope", () => {
  test("the path boundary: /a/b matches /a/b and /a/b/c, not /a/bc", () => {
    expect(inScope("/a/b", ["/a/b"])).toBe(true)
    expect(inScope("/a/b/c", ["/a/b"])).toBe(true)
    expect(inScope("/a/b/c", ["/a/b/"])).toBe(true)
    expect(inScope("/a/bc", ["/a/b"])).toBe(false)
    expect(inScope("/a", ["/a/b"])).toBe(false)
    expect(inScope("/a/b/../bc", ["/a/b"])).toBe(false)
    expect(inScope("/x/y", ["/a/b", "/x"])).toBe(true)
    expect(inScope("/x/y", ["/"])).toBe(true)
  })

  test("the list must have absolute paths, and the paths are normalised", () => {
    expect(ruleExtras({ scope: ["/a/b/../c/"] })).toEqual({ scope: ["/a/c"] })
    for (const v of [[], ["rel/path"], "/a", [""], [5]]) {
      const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, scope: v }] }))
      expect(cfg.rules).toEqual([])
      expect(cfg.problems[0]).toContain('"scope" must be a list of absolute directory paths')
    }
  })

  test("the directory comes from the session info (V2 location.directory, V1 directory)", async () => {
    expect(await sessionDir(fakeCtx([], { main: { location: { directory: "/w/p" } } }), "main")).toBe("/w/p")
    expect(await sessionDir(fakeCtx([], { main: { data: { directory: "/w/q/" } } }), "main")).toBe("/w/q")
    expect(await sessionDir(fakeCtx([], { main: { location: { directory: "rel" } } }), "main")).toBeUndefined()
    expect(await sessionDir({ session: { get: async () => Promise.reject(new Error("x")) } }, "main")).toBeUndefined()
    expect(await sessionDir({ session: {} }, "main")).toBeUndefined()
  })

  test("in the scope: sent", async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, scope: ["/work/repo"] }] })
    expect(await sendMany(p, 1, "orch", { main: { agent: "main", location: { directory: "/work/repo/sub" } } })).toEqual([true])
  })

  test('outside the scope: refused with "scope"', async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, scope: ["/work/repo"] }] })
    expect(await sendMany(p, 1, "orch", { main: { agent: "main", location: { directory: "/work/repo2" } } })).toEqual([false])
    expect(logLines(p.log)[0]).toMatchObject({ sent: false, reason: "scope" })
  })

  test('fail closed: an unknown directory is refused with "scope unknown"', async () => {
    const p = files({ mode: "auto", rules: [{ ...RULE, scope: ["/work/repo"] }] })
    expect(await sendMany(p, 1, "orch", { main: { agent: "main" } })).toEqual([false])
    expect(logLines(p.log)[0]).toMatchObject({ sent: false, reason: "scope unknown" })
  })

  test("a rule without scope does not need the directory", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    expect(await sendMany(p, 1, "orch", { main: { agent: "main" } })).toEqual([true])
  })
})

describe("rule lint", () => {
  const lint = (rules: any[]) => lintConfig(parseConfig(JSON.stringify({ mode: "dry-run", rules })))

  test("a good rule has no warning", () => {
    expect(lint([RULE])).toEqual([])
  })

  test("a when text with fewer than 8 words", () => {
    expect(lint([{ ...RULE, when: "asks which format to use now" }])).toEqual([{ rule: "format-b", reason: expect.stringContaining("has 6 words") }])
    expect(lint([{ ...RULE, when: "one two three four five six seven eight" }])).toEqual([])
  })

  test.each(["anything", "any question", "everything", "whatever", "Anything"])("a when text with the generic word %p", (word) => {
    const ws = lint([{ ...RULE, when: `The orchestrator asks ${word} about the format of the report.` }])
    expect(ws).toHaveLength(1)
    expect(ws[0]).toMatchObject({ rule: "format-b", reason: expect.stringContaining(`generic word "${word.toLowerCase()}"`) })
  })

  test.each(["yes", "Yes.", "  OK ", "ok.", "go ahead", "Go ahead."])("an answer that is only %p", (answer) => {
    const ws = lint([{ ...RULE, answer }])
    expect(ws).toEqual([{ rule: "format-b", reason: expect.stringContaining('the "answer" is only') }])
  })

  test("longer answers are not bare", () => {
    expect(lint([{ ...RULE, answer: "Yes, use format B." }, { ...RULE, id: "b", answer: "okay" }])).toEqual([])
  })

  test("a rule with a warning stays active, and the warnings are one per reason", () => {
    const cfg = parseConfig(JSON.stringify({ mode: "dry-run", rules: [{ id: "vague", when: "anything", answer: "yes" }] }))
    expect(cfg.rules).toHaveLength(1)
    expect(lintConfig(cfg).map((w) => w.reason.split(" ").slice(0, 3).join(" "))).toEqual(['the "when" text', 'the "when" text', 'the "answer" is'])
  })

  test("loadConfig warns one time for each file version", () => {
    const warn = quietWarn()
    const p = files({ mode: "dry-run", rules: [{ id: "vague", when: "anything goes", answer: "ok" }] })
    for (let i = 0; i < 3; i++) loadConfig(p.cfg)
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("warning:"))).toHaveLength(3)
    writeFileSync(p.cfg, JSON.stringify({ mode: "dry-run", rules: [{ id: "vague", when: "anything goes", answer: "ok." }] }))
    loadConfig(p.cfg)
    expect(warn.mock.calls.filter((c) => String(c[0]).includes("warning:"))).toHaveLength(6)
    warn.mockRestore()
  })
})

describe("bin/autoanswer-lint", () => {
  const BIN = join(import.meta.dir, "..", "..", "bin", "autoanswer-lint")
  const run = (args: string[], env: Record<string, string> = {}) =>
    spawnSync(process.execPath, [BIN, ...args], { encoding: "utf8", env: { PATH: process.env.PATH ?? "", HOME: makeTmp("oct-aah-"), ...env } })

  test("a clean file: exit 0", () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const out = run([p.cfg])
    expect(out.status).toBe(0)
    expect(out.stdout).toContain("No problem and no warning.")
  })

  test("ignored rules and warnings are printed with the rule id and the reason: exit 1", () => {
    const p = files({ mode: "dry-run", rules: [RULE, { ...RULE, id: "bad-re", must_match: "(" }, { ...RULE, id: "bare", answer: "yes" }] })
    const out = run([p.cfg])
    expect(out.status).toBe(1)
    expect(out.stdout).toContain('rule 2 "bad-re": "must_match" is not a correct regular expression')
    expect(out.stdout).toContain('rule "bare": the "answer" is only "yes"')
  })

  test("the default path is $OPENCODE_CONFIG_DIR/swarm-delegation/autoanswer.json", () => {
    const dir = makeTmp("oct-aad-")
    mkdirSync(join(dir, "swarm-delegation"))
    writeFileSync(join(dir, "swarm-delegation", "autoanswer.json"), JSON.stringify({ mode: "dry-run", rules: [{ ...RULE, answer: "ok" }] }))
    const out = run([], { OPENCODE_CONFIG_DIR: dir })
    expect(out.status).toBe(1)
    expect(out.stdout).toContain(join(dir, "swarm-delegation", "autoanswer.json"))
  })

  test("a file that cannot be read: exit 1", () => {
    expect(run([join(makeTmp("oct-aam-"), "missing.json")]).status).toBe(1)
  })
})
