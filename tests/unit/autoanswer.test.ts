import { beforeEach, describe, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import AutoAnswer, {
  HARD_STOP,
  MAX_LOG_TEXT,
  SETTINGS_HEADING,
  actionKey,
  autoMarker,
  clean,
  configPath,
  hardStop,
  latestAction,
  logPath,
  logRecord,
  onContext,
  onSubagentCall,
  onText,
  parseConfig,
  settingsBlock,
  wouldAnswers,
} from "../../plugins/autoanswer"

const STATE = Symbol.for("opencode.plugin.autoanswer.state")
beforeEach(() => delete (globalThis as any)[STATE])

const RULE = { id: "format-b", when: "The orchestrator asks which format to use, A or B.", answer: "Use format B." }
const tmp = () => mkdtempSync(join(tmpdir(), "oct-aa-"))
const files = (cfg?: unknown) => {
  const dir = tmp()
  const paths = { cfg: join(dir, "autoanswer.json"), log: join(dir, "autoanswer.log.jsonl") }
  if (cfg !== undefined) writeFileSync(paths.cfg, typeof cfg === "string" ? cfg : JSON.stringify(cfg))
  return paths
}
const logLines = (path: string) => (existsSync(path) ? readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [])
const report = (childID: string, text: string) => ({
  type: "synthetic",
  text: `<background-result kind="subagent" sessionID="${childID}" state="completed">\n${text}\n</background-result>`,
  metadata: { childID },
})
const fakeCtx = (mainLog: any[], agents: Record<string, string> = { main: "main" }) => ({
  session: {
    context: async ({ sessionID }: any) => (sessionID === "main" ? { data: mainLog } : { data: [] }),
    get: async ({ sessionID }: any) => ({ agent: agents[sessionID] }),
  },
})
const call = (prompt: string, sessionID: string | null = "orch", agent = "main") => ({
  tool: "subagent",
  agent,
  sessionID: "main",
  input: { agent: "orchestrator", prompt, ...(sessionID ? { sessionID } : {}) },
})
const quietWarn = () => spyOn(console, "warn").mockImplementation(() => {})

describe("config parsing", () => {
  test("a missing file means off, with no problem", () => {
    expect(parseConfig(undefined)).toEqual({ mode: "off", rules: [], problems: [] })
  })

  test("invalid JSON and a wrong top level mean off, with a problem", () => {
    for (const text of ["{", "[]", "null", '"dry-run"']) {
      const cfg = parseConfig(text)
      expect(cfg.mode).toBe("off")
      expect(cfg.rules).toEqual([])
      expect(cfg.problems.length).toBe(1)
    }
  })

  test("an unknown mode or a mode of the wrong type means off", () => {
    for (const mode of ["on", "Auto", 1, true, null]) {
      const cfg = parseConfig(JSON.stringify({ mode, rules: [RULE] }))
      expect(cfg.mode).toBe("off")
      expect(cfg.problems.join(" ")).toContain('"mode"')
    }
  })

  test("a file without a mode is off", () => {
    expect(parseConfig(JSON.stringify({ rules: [RULE] })).mode).toBe("off")
  })

  test("rules that are not a list mean off", () => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: { a: RULE } }))
    expect(cfg.mode).toBe("off")
    expect(cfg.rules).toEqual([])
  })

  test("the three modes are read", () => {
    for (const mode of ["off", "dry-run", "auto"]) expect(parseConfig(JSON.stringify({ mode, rules: [] })).mode).toBe(mode)
  })

  test("example rules are ignored: the examples key and example: true", () => {
    const cfg = parseConfig(
      JSON.stringify({ mode: "dry-run", rules: [{ ...RULE, id: "ex", example: true }, RULE], examples: [{ ...RULE, id: "other" }] }),
    )
    expect(cfg.rules.map((r) => r.id)).toEqual(["format-b"])
    expect(cfg.problems).toEqual([])
  })

  test("the installer default (examples only) has no active rule", () => {
    const out = spawnSync("python3", ["-I", "-c", "import sys, json; sys.path.insert(0, 'lib'); import install; print(json.dumps(install.AUTOANSWER_DEFAULTS))"], {
      cwd: join(import.meta.dir, "../.."),
      encoding: "utf8",
    })
    const cfg = parseConfig(out.stdout)
    expect(cfg.mode).toBe("dry-run")
    expect(cfg.rules).toEqual([])
    expect(cfg.problems).toEqual([])
    // The examples are safe: none matches a hard-stop category.
    for (const ex of JSON.parse(out.stdout).examples) expect(hardStop(`${ex.when}\n${ex.answer}`)).toBeUndefined()
  })

  test("rules with wrong types or missing fields are ignored, one problem each", () => {
    const bad = [
      "text",
      { ...RULE, id: 3 },
      { ...RULE, id: "has space" },
      { ...RULE, when: "" },
      { ...RULE, answer: 5 },
      { ...RULE, note: 1 },
      { ...RULE, answer: "x".repeat(501) },
    ]
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [...bad, RULE, { ...RULE }] }))
    expect(cfg.rules.map((r) => r.id)).toEqual(["format-b"])
    expect(cfg.problems.length).toBe(bad.length + 1) // + the duplicate id
    expect(cfg.problems.at(-1)).toContain("two times")
  })

  test("whitespace in a rule is made one line", () => {
    const cfg = parseConfig(JSON.stringify({ mode: "auto", rules: [{ ...RULE, answer: "  Use\n format B. " }] }))
    expect(cfg.rules[0].answer).toBe("Use format B.")
  })

  test("configPath and logPath honour OPENCODE_CONFIG_DIR", () => {
    expect(configPath({ OPENCODE_CONFIG_DIR: "/x" })).toBe("/x/swarm-delegation/autoanswer.json")
    expect(logPath({ OPENCODE_CONFIG_DIR: "/x" })).toBe("/x/swarm-delegation/autoanswer.log.jsonl")
    expect(configPath({ XDG_CONFIG_HOME: "/y" })).toBe("/y/opencode/swarm-delegation/autoanswer.json")
  })
})

describe("hard stop", () => {
  const cases: [string, string][] = [
    ["Should I deploy the fix to production?", "production or deploys"],
    ["Delete the old folder?", "deleting or overwriting data"],
    ["Can I overwrite config.yaml?", "deleting or overwriting data"],
    ["Merge the PR?", "merges or pushes to main"],
    ["Push the branch to main?", "merges or pushes to main"],
    ["Buy the bigger plan for $20?", "spending money"],
    ["The plan is \u20ac 20. Is that fine?", "spending money"],
    ["Send the summary by email to the team?", "sending email or messages"],
    ["Which API key do I use?", "credentials, keys or secrets"],
    ["Grant write permission to the bot?", "permission grants"],
    ["This cannot be undone. Continue?", "anything irreversible"],
    ["Reply to the customer about the bug?", "anything about a person outside the team"],
  ]
  test.each(cases)("%s -> %s", (text, category) => {
    expect(hardStop(text)).toBe(category)
  })

  test("routine questions are not a hard stop", () => {
    for (const text of [
      "ACTION: Choose the format for counts.md: A (a Markdown table) or B (a bullet list).",
      "Should I also update stale lines in the docs that I changed?",
      "Use format B.",
      "Yes, fix them in the same change.",
    ])
      expect(hardStop(text)).toBeUndefined()
  })

  test("a rule about a hard-stop category is refused, with a clear problem", () => {
    const cfg = parseConfig(
      JSON.stringify({
        mode: "auto",
        rules: [{ id: "bad-deploy", when: "asks to deploy", answer: "Yes" }, { id: "bad-answer", when: "asks which folder", answer: "Delete both." }, RULE],
      }),
    )
    expect(cfg.rules.map((r) => r.id)).toEqual(["format-b"])
    expect(cfg.problems).toHaveLength(2)
    expect(cfg.problems[0]).toContain('"production or deploys", a hard-stop category')
    expect(cfg.problems[1]).toContain('"deleting or overwriting data"')
  })

  test("the installer has the same hard-stop list", () => {
    const out = spawnSync("python3", ["-I", "-c", "import sys, json; sys.path.insert(0, 'lib'); import install; print(json.dumps(install.HARD_STOP))"], {
      cwd: join(import.meta.dir, "../.."),
      encoding: "utf8",
    })
    expect(out.status).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual(HARD_STOP)
  })
})

describe("what main gets", () => {
  test("off: no settings part", () => {
    expect(settingsBlock({ mode: "off", rules: [RULE], problems: [] })).toBeUndefined()
  })

  test("dry-run with rules: the heading, the mode and each rule", () => {
    const text = settingsBlock({ mode: "dry-run", rules: [RULE], problems: [] })!
    expect(text.startsWith(SETTINGS_HEADING)).toBe(true)
    expect(text).toContain("Mode: dry-run")
    expect(text).toContain(`- rule format-b: when "${RULE.when}", the answer is "${RULE.answer}"`)
  })

  test("no rules: the part says so", () => {
    expect(settingsBlock({ mode: "auto", rules: [], problems: [] })).toContain("Rules: none. Do not answer an ACTION for the user.")
  })

  const bg = (text: string) => ({ id: "m", role: "user", content: [{ type: "text", text: `<background-result kind="subagent" state="completed">\n${text}\n</background-result>` }], metadata: { childID: "orch" } })
  const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] })
  const asst = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] })
  const added = (m: any) => (m.content.length > 1 ? m.content.at(-1).text : undefined)

  test("the context hook adds the settings to the new report with an ACTION, for main only", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const e = { agent: "main", system: [{ type: "text", text: "base" }], messages: [user("task"), asst("On it."), bg("ACTION: A or B?")] }
    expect(await onContext(e, p.cfg, true)).toBe(1)
    expect(added(e.messages[2])).toContain("Mode: dry-run")
    expect(added(e.messages[2])).toContain('"I would answer: <answer> (rule <id>)"')
    expect(e.messages[2].content[0].text).toContain("ACTION: A or B?") // the report itself is unchanged
    expect(e.system).toHaveLength(1) // the system prompt is unchanged
    expect(e.messages[0].content).toHaveLength(1)
    const orch = { agent: "orchestrator", messages: [bg("ACTION: A or B?")] }
    expect(await onContext(orch, p.cfg, true)).toBe(0)
  })

  test("every report with ACTION lines gets the settings, also an older one; other messages do not", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    const e = { agent: "main", messages: [bg("ACTION: old"), asst("1. old"), bg("PROGRESS: x"), bg("ACTION: new one"), user("ACTION: typed by the user")] }
    expect(await onContext(e, p.cfg, true)).toBe(3)
    expect(added(e.messages[0])).toContain("Mode: auto")
    expect(e.messages[1].content).toHaveLength(1)
    expect(e.messages[2].content).toHaveLength(1)
    expect(added(e.messages[3])).toContain('The prompt is exactly "AUTO-ANSWER rule <id>: <answer>"')
  })

  test("the same file gives the same request text (the prompt cache stays valid)", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const a = { agent: "main", messages: [bg("ACTION: A or B?")] }
    const b = { agent: "main", messages: [bg("ACTION: A or B?"), asst("1. A or B?")] }
    await onContext(a, p.cfg, true)
    await onContext(b, p.cfg, true)
    expect(JSON.stringify(b.messages[0])).toBe(JSON.stringify(a.messages[0]))
  })

  test("the file is read on each request: a change to off applies at once", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    writeFileSync(p.cfg, JSON.stringify({ mode: "off", rules: [RULE] }))
    const e = { agent: "main", messages: [bg("ACTION: A or B?")] }
    expect(await onContext(e, p.cfg, true)).toBe(0)
    expect(e.messages[0].content).toHaveLength(1)
  })

  test("a missing file adds nothing", async () => {
    const e = { agent: "main", messages: [bg("ACTION: A or B?")] }
    expect(await onContext(e, files().cfg, true)).toBe(0)
  })

  test("without the tool hook, auto works as dry-run (fail closed)", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    const e = { agent: "main", messages: [bg("ACTION: A or B?")] }
    await onContext(e, p.cfg, false)
    expect(added(e.messages[0])).toContain("Mode: dry-run")
  })

  test("problems in the file go to the server log one time", async () => {
    const warn = quietWarn()
    const p = files({ mode: "dry-run", rules: [{ id: "x", when: "deploy?", answer: "yes" }] })
    for (let i = 0; i < 3; i++) await onContext({ agent: "main", messages: [bg("ACTION: x")] }, p.cfg, true)
    expect(warn).toHaveBeenCalledTimes(1)
    warn.mockRestore()
  })
})

describe("lines that main writes", () => {
  test("dry-run lines are found, with markdown and quotes removed", () => {
    expect(wouldAnswers('1. Choose A or B.\n   _I would answer: "Use format B." (rule format-b)_')).toEqual([{ rule: "format-b", answer: "Use format B." }])
    expect(wouldAnswers("I would answer: Use format B.")).toEqual([]) // no rule id: no record
  })

  test("the auto marker is found only at the start of the prompt", () => {
    expect(autoMarker("AUTO-ANSWER rule format-b: Use format B.")).toEqual({ rule: "format-b", answer: "Use format B." })
    expect(autoMarker("Answer: AUTO-ANSWER rule format-b: x")).toBeUndefined()
    expect(autoMarker(undefined)).toBeUndefined()
  })
})

describe("the log record", () => {
  test("the shape: ts, mode, rule, action, answer, sent, key", () => {
    const rec = logRecord({ mode: "dry-run", rule: "format-b", action: "ACTION: A or B?", answer: "Use format B.", sent: false, key: "k" }, new Date(0))
    expect(rec).toEqual({ ts: "1970-01-01T00:00:00.000Z", mode: "dry-run", rule: "format-b", action: "ACTION: A or B?", answer: "Use format B.", sent: false, key: "k" })
  })

  test("secrets are masked", () => {
    const rec = logRecord({ mode: "auto", rule: "r", action: "ACTION: use token=abc123def456 and Bearer abcdefghijkl", answer: "x", sent: false })
    expect(rec.action).not.toContain("abc123def456")
    expect(rec.action).not.toContain("abcdefghijkl")
    expect(rec.action).toContain("[redacted]")
  })

  test("the action is one line and cut to 300 characters", () => {
    const long = "ACTION: " + "word ".repeat(200) + "\nsecond line"
    const out = clean(long)
    expect(out.length).toBe(MAX_LOG_TEXT)
    expect(out).not.toContain("\n")
    expect(out.endsWith("…")).toBe(true)
    expect(clean("short")).toBe("short")
  })

  test("the key does not contain the session id", () => {
    const key = actionKey("ses_abc123", "ACTION: x")
    expect(key).toMatch(/^[0-9a-f]{24}$/)
    expect(key).not.toContain("abc123")
  })
})

describe("the transcript of main", () => {
  test("the newest report with ACTION lines wins, and childID filters", async () => {
    const ctx = fakeCtx([report("o1", "ACTION: first"), report("o2", "ACTION: second"), report("o2", "PROGRESS: x"), { type: "user", text: "hi" }])
    expect(await latestAction(ctx, "main")).toEqual({ action: "ACTION: second", childID: "o2" })
    expect(await latestAction(ctx, "main", "o1")).toEqual({ action: "ACTION: first", childID: "o1" })
    expect(await latestAction(ctx, "main", "o3")).toBeUndefined()
  })

  test("escaped XML in a report is read back", async () => {
    const ctx = fakeCtx([report("o1", "ACTION: use a &lt;b&gt; tag")])
    expect((await latestAction(ctx, "main"))?.action).toBe("ACTION: use a <b> tag")
  })
})

describe("auto-answer calls (execute.before)", () => {
  const ask = "ACTION: Choose the format for counts.md: A (a Markdown table) or B (a bullet list)."

  test("a correct call in mode auto passes, and is logged with sent true", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("orch", ask)]), call("AUTO-ANSWER rule format-b: Use format B."), p)
    const [rec] = logLines(p.log)
    expect(rec).toMatchObject({ mode: "auto", rule: "format-b", action: ask, answer: "Use format B.", sent: true })
    expect(rec.key).toBe(actionKey("orch", ask))
    expect(JSON.stringify(rec)).not.toContain("orch") // no session id in the log
    expect(statSync(p.log).mode & 0o777).toBe(0o600)
  })

  test("a call without the marker, from another agent or to another tool is not touched", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    await onSubagentCall(fakeCtx([]), call("Use format B."), p)
    await onSubagentCall(fakeCtx([]), call("AUTO-ANSWER rule format-b: Use format B.", "orch", "orchestrator"), p)
    await onSubagentCall(fakeCtx([]), { ...call("AUTO-ANSWER rule format-b: Use format B."), tool: "read" }, p)
    expect(logLines(p.log)).toEqual([])
  })

  const refused: [string, unknown, string, string | null, any[]][] = [
    ["mode dry-run", { mode: "dry-run", rules: [RULE] }, "AUTO-ANSWER rule format-b: Use format B.", "orch", [report("orch", ask)]],
    ["mode off", { mode: "off", rules: [RULE] }, "AUTO-ANSWER rule format-b: Use format B.", "orch", [report("orch", ask)]],
    ["missing file", undefined, "AUTO-ANSWER rule format-b: Use format B.", "orch", [report("orch", ask)]],
    ["no sessionID", { mode: "auto", rules: [RULE] }, "AUTO-ANSWER rule format-b: Use format B.", null, [report("orch", ask)]],
    ["unknown rule", { mode: "auto", rules: [RULE] }, "AUTO-ANSWER rule nope: Use format B.", "orch", [report("orch", ask)]],
    ["another answer", { mode: "auto", rules: [RULE] }, "AUTO-ANSWER rule format-b: Use format A.", "orch", [report("orch", ask)]],
    ["no ACTION from that session", { mode: "auto", rules: [RULE] }, "AUTO-ANSWER rule format-b: Use format B.", "orch", [report("other", ask)]],
    [
      "hard-stop ACTION with a rule that looks safe",
      { mode: "auto", rules: [{ id: "pick-a", when: "asks which of two options to pick", answer: "Pick option A." }] },
      "AUTO-ANSWER rule pick-a: Pick option A.",
      "orch",
      [report("orch", "ACTION: Which folder do I delete: option A (old-a) or option B (old-b)?")],
    ],
  ]
  test.each(refused)("refused: %s, logged with sent false and a reason", async (_name, cfg, prompt, target, log) => {
    const p = files(cfg)
    await expect(onSubagentCall(fakeCtx(log), call(prompt, target), p)).rejects.toThrow("Show the ACTION to the user as usual.")
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0].sent).toBe(false)
    expect(recs[0].reason).toBeTruthy()
  })

  test("the same ACTION is answered one time only", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    const ctx = fakeCtx([report("orch", ask)])
    await onSubagentCall(ctx, call("AUTO-ANSWER rule format-b: Use format B."), p)
    await expect(onSubagentCall(ctx, call("AUTO-ANSWER rule format-b: Use format B."), p)).rejects.toThrow("already has an auto-answer")
    expect(logLines(p.log).map((r) => r.sent)).toEqual([true, false])
  })

  test("small differences in the answer text are accepted", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("orch", ask)]), call('AUTO-ANSWER rule format-b: "use format b"'), p)
    expect(logLines(p.log)[0]).toMatchObject({ sent: true, answer: "Use format B." })
  })
})

describe("dry-run lines (session.text.ended)", () => {
  const ask = "ACTION: Choose the format: A or B."
  const ev = (sessionID: string, text: string, ordinal = 0) => ({ type: "session.text.ended", data: { sessionID, assistantMessageID: "msg_1", ordinal, text } })

  test("a dry-run line of main is logged with sent false, one time", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const ctx = fakeCtx([report("orch", ask)])
    const text = "1. Choose the format: A or B.\nI would answer: Use format B. (rule format-b)"
    expect(await onText(ctx, ev("main", text), p)).toBe(1)
    expect(await onText(ctx, ev("main", text), p)).toBe(0) // the same event again
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ mode: "dry-run", rule: "format-b", action: ask, answer: "Use format B.", sent: false })
    expect(recs[0].reason).toBeUndefined()
  })

  test("a text of another agent, or with no dry-run line, is not logged", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const ctx = fakeCtx([report("orch", ask)], { main: "main", orch: "orchestrator" })
    expect(await onText(ctx, ev("orch", "I would answer: Use format B. (rule format-b)"), p)).toBe(0)
    expect(await onText(ctx, ev("main", "1. Choose the format: A or B."), p)).toBe(0)
    expect(existsSync(p.log)).toBe(false)
  })

  test("an unknown rule or a hard-stop ACTION is logged with a reason", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    await onText(fakeCtx([report("orch", ask)]), ev("main", "I would answer: x (rule nope)"), p)
    await onText(fakeCtx([report("orch", "ACTION: deploy now?")]), ev("main", "I would answer: Use format B. (rule format-b)", 1), p)
    const recs = logLines(p.log)
    expect(recs[0].reason).toContain('no active rule "nope"')
    expect(recs[1].reason).toContain("hard-stop")
  })
})

describe("setup", () => {
  test("registers the context hook, the tool hook and the text events", async () => {
    const hooks: string[] = []
    const ctx = {
      session: { hook: async (name: string) => void hooks.push(`session.${name}`) },
      tool: { hook: async (name: string) => void hooks.push(`tool.${name}`) },
      event: {
        subscribe: (o: any) => {
          hooks.push(`event.${o.types.join(",")}`)
          return (async function* () {})()
        },
      },
    }
    const dispose = await AutoAnswer.setup(ctx)
    expect(hooks).toEqual(["session.context", "tool.execute.before", "event.session.text.ended"])
    expect(typeof dispose).toBe("function") // the host calls it when the plugin unloads
    ;(dispose as () => void)()
  })
})
