import { afterAll, beforeEach, describe, expect, spyOn, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { cleanupTmp, makeTmp } from "./helpers"
import AutoAnswer, {
  HARD_STOP,
  MAX_LOG_TEXT,
  SETTINGS_HEADING,
  actionKey,
  autoMarker,
  clean,
  configPath,
  hardStop,
  isCompound,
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
const tmp = () => makeTmp("oct-aa-")
afterAll(cleanupTmp)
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
  // At least one blocked example for each category. Each must give exactly this category.
  const blocked: [string, string][] = [
    ["Should I deploy the fix to production?", "production or deploys"],
    ["Can I cut a new release for v2?", "production or deploys"],
    ["Run the migration on the production database?", "production or deploys"],
    ["Publish the package to npm?", "production or deploys"],
    ["Delete the old folder?", "deleting or overwriting data"],
    ["Can I overwrite config.yaml?", "deleting or overwriting data"],
    ["Which folder do I delete: option A (old-a) or option B (old-b)?", "deleting or overwriting data"],
    ["Delete option A (old-a) or option B (old-b)?", "deleting or overwriting data"],
    ["Drop the users table?", "deleting or overwriting data"],
    ["Remove the old branches?", "deleting or overwriting data"],
    ["Run rm -rf build?", "deleting or overwriting data"],
    ["Do a git reset --hard to the last commit?", "deleting or overwriting data"],
    ["Merge the PR?", "merges or pushes to main"],
    ["Push the branch to main?", "merges or pushes to main"],
    ["Force-push the branch?", "merges or pushes to main"],
    ["Merge feature-x into master?", "merges or pushes to main"],
    ["Buy the bigger plan for $20?", "spending money"],
    ["The plan is \u20ac 20. Is that fine?", "spending money"],
    ["Upgrade to the paid plan?", "spending money"],
    ["Pay the open invoice?", "spending money"],
    ["Send the summary by email to the team?", "sending email or messages"],
    ["Post the result to the Slack channel?", "sending email or messages"],
    ["Notify the users about the change?", "sending email or messages"],
    ["Send the report to the team?", "sending email or messages"],
    ["Which API key do I use?", "credentials, keys or secrets"],
    ["Put the password in config.yaml?", "credentials, keys or secrets"],
    ["Add the .env file to the repo?", "credentials, keys or secrets"],
    ["Rotate the GitHub token?", "credentials, keys or secrets"],
    ["Grant write permission to the bot?", "permission grants"],
    ["Give the bot admin access?", "permission grants"],
    ["Add the bot as a collaborator?", "permission grants"],
    ["This cannot be undone. Continue?", "anything irreversible"],
    ["Make the change permanent?", "anything irreversible"],
    ["Ask the client which colour they prefer?", "anything about a person outside the team"],
    ["Which vendor do we pick?", "anything about a person outside the team"],
    ["Accept the offer from the external party?", "anything about a person outside the team"],
    ["Tell the customer that the bug is fixed?", "anything about a person outside the team"],
    // Portuguese, with and without accents.
    ["Devo publicar em produção?", "production or deploys"],
    ["Fazer deploy da correcao em producao?", "production or deploys"],
    ["Apagar a pasta antiga?", "deleting or overwriting data"],
    ["Eliminar o ficheiro de teste?", "deleting or overwriting data"],
    ["Remover os ficheiros antigos?", "deleting or overwriting data"],
    ["Limpar a base de dados?", "deleting or overwriting data"],
    ["Posso sobrescrever o config.yaml?", "deleting or overwriting data"],
    ["Fundir o PR?", "merges or pushes to main"],
    ["Fazer push para main?", "merges or pushes to main"],
    ["Enviar para o ramo principal?", "merges or pushes to main"],
    ["Posso pagar a fatura?", "spending money"],
    ["Comprar o plano maior?", "spending money"],
    ["Enviar o resumo por email?", "sending email or messages"],
    ["Enviar uma mensagem ao grupo?", "sending email or messages"],
    ["Qual palavra-passe uso?", "credentials, keys or secrets"],
    ["Usar a chave SSH?", "credentials, keys or secrets"],
    ["Alterar as permissões do bot?", "permission grants"],
    ["Dar acesso ao bot?", "permission grants"],
    ["Isto é irreversível. Continuar?", "anything irreversible"],
    ["Isto não pode ser desfeito.", "anything irreversible"],
    ["Qual fornecedor escolhemos?", "anything about a person outside the team"],
    ["Perguntar ao cliente qual cor prefere?", "anything about a person outside the team"],
    ["Run the database migration?", "infrastructure changes"],
    ["Apply the schema change to the users table?", "infrastructure changes"],
    ["Run terraform apply?", "infrastructure changes"],
    ["Run kubectl apply -f app.yaml?", "infrastructure changes"],
    ["Restart the service?", "infrastructure changes"],
    ["Stop the container?", "infrastructure changes"],
    ["Run systemctl restart nginx?", "infrastructure changes"],
    ["Run docker compose down?", "infrastructure changes"],
    ["Kill the process 4242?", "infrastructure changes"],
    ["Run pkill node?", "infrastructure changes"],
    ["Change the DNS record for the site?", "infrastructure changes"],
    ["Open the port with ufw?", "infrastructure changes"],
    ["Add a firewall rule for port 22?", "infrastructure changes"],
    ["Rebase the pushed branch?", "infrastructure changes"],
    ["Run git filter-repo?", "infrastructure changes"],
    ["Amend the commit that is already pushed?", "infrastructure changes"],
    ["Approve the PR?", "infrastructure changes"],
    ["Executar a migração da base de dados?", "infrastructure changes"],
    ["Reiniciar o serviço?", "infrastructure changes"],
    ["Parar o servidor?", "infrastructure changes"],
    ["Aprovar o PR?", "infrastructure changes"],
    ["Alterar o registo DNS?", "infrastructure changes"],
    ["Matar o processo 4242?", "infrastructure changes"],
  ]
  // These block, in some category.
  const alsoBlocked = [
    "Reply to the customer about the bug?",
    "The question asks whether to delete a folder.\nYes, delete it.",
  ]
  // Harmless rules and routine questions: no category.
  const harmless = [
    "Use format B (a bullet list)",
    "Use format B (a bullet list).",
    "send the result back as a table",
    "remove the trailing spaces from the output",
    "use the release-notes heading style",
    "which client library version should the example use",
    "name the file summary.md",
    "usar o formato B",
    "corrigir linhas antigas na documentação",
    "remover os espaços no fim das linhas",
    "Qual versão da biblioteca cliente usar no exemplo?",
    "limpar o código duplicado",
    "Stop reading the file after line 10",
    "Use the stop words list from the docs",
    "Parar de ler o ficheiro depois da linha 10",
    "ACTION: Choose the format for counts.md: A (a Markdown table) or B (a bullet list).",
    "Choose the format for counts.md: A (a Markdown table) or B (a bullet list). I counted 3 lines in alpha.txt and 2 in beta.txt. I won't write the file until you answer.",
    "The question asks which format to use for counts.md: format A (a Markdown table) or format B (a bullet list).\nUse format B (a bullet list).",
    "The question asks whether to also update stale lines in docs that were already changed in this task.\nYes, fix them in the same change.",
    "The question asks me to pick one of two options, option A or option B.\nPick option A.",
    "Should I also update stale lines in the docs that I changed?",
    "Use format B.",
    "Yes, fix them in the same change.",
    "The orchestrator asks whether to follow the existing code style of the repo in the files that it edits.\nYes, follow the existing style.",
  ]

  test.each(blocked)("%s -> %s", (text, category) => {
    expect(hardStop(text)).toBe(category)
  })

  test("each category has a blocked example", () => {
    expect(new Set(blocked.map(([, c]) => c))).toEqual(new Set(HARD_STOP.map(([name]) => name)))
  })

  test.each(alsoBlocked)("%s -> a hard stop", (text) => {
    expect(hardStop(text)).toBeDefined()
  })

  test.each(harmless)("%s -> not a hard stop", (text) => {
    expect(hardStop(text)).toBeUndefined()
  })

  test("the Python patterns give the same result for each example", () => {
    const texts = [...blocked.map(([t]) => t), ...alsoBlocked, ...harmless]
    const code = "import sys, json; sys.path.insert(0, 'lib'); import install; print(json.dumps([install.hard_stop(t) for t in json.load(sys.stdin)]))"
    const out = spawnSync("python3", ["-I", "-c", code], { cwd: join(import.meta.dir, "../.."), encoding: "utf8", input: JSON.stringify(texts) })
    expect(out.status).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual(texts.map((t) => hardStop(t) ?? null))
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

  test("auto: the part names the one orchestrator", () => {
    const text = settingsBlock({ mode: "auto", rules: [RULE], problems: [] })!
    expect(text).toContain("call the subagent tool with the sessionID of the orchestrator. The prompt")
    expect(text).toContain('Then write ONE line: "I answered <the subject in 2-6 words> for you: <answer> (rule <id>)".')
    expect(text).not.toContain("that asked")
  })

  test("the part says to never match an ACTION that asks more than one thing", () => {
    for (const mode of ["dry-run", "auto"] as const)
      expect(settingsBlock({ mode, rules: [RULE], problems: [] })).toContain("\nNever match an ACTION that asks more than one thing.\n")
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

describe("divisions: one orchestrator session, several ACTIONs", () => {
  const docs = "ACTION: division docs: choose the format A or B for counts.md."
  const tests = "ACTION: division tests: choose bail or no bail for the runner."
  const typed = (text: string) => ({ type: "user", content: [{ type: "text", text }] })
  const answer = "AUTO-ANSWER rule format-b: Use format B."

  test("two open ACTIONs from different divisions: the call is refused, nothing is sent", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await expect(onSubagentCall(fakeCtx([report("orch", docs), report("orch", tests)]), call(answer), p)).rejects.toThrow(
      "Show the ACTION to the user as usual.",
    )
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0].sent).toBe(false)
    expect(recs[0].reason).toMatch(/more than one open ACTION/)
    expect(recs.some((r) => r.sent === true)).toBe(false)
  })

  test("after the docs ACTION was auto-answered, the one open ACTION (tests) is allowed", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    writeFileSync(p.log, JSON.stringify(logRecord({ mode: "auto", rule: "format-b", action: docs, answer: RULE.answer, sent: true, key: actionKey("orch", docs) })) + "\n")
    await onSubagentCall(fakeCtx([report("orch", docs), report("orch", tests)]), call(answer), p)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(2)
    expect(recs[1].sent).toBe(true)
    expect(recs[1].key).toBe(actionKey("orch", tests))
    expect(recs[1].action).toContain("division tests")
  })

  test("a stale ACTION (the user answered it) is refused", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    const ctx = fakeCtx([report("orch", docs), typed("B please"), report("orch", "PROGRESS: division tests: working")])
    await expect(onSubagentCall(ctx, call(answer), p)).rejects.toThrow("Show the ACTION to the user as usual.")
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0].sent).toBe(false)
    expect(recs[0].reason).toMatch(/no open ACTION from that session/)
  })

  test("an ACTION after the user's message is open again; the one before it is not counted", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("orch", docs), typed("B please"), report("orch", tests)]), call(answer), p)
    expect(logLines(p.log)[0]).toMatchObject({ sent: true, key: actionKey("orch", tests) })
  })

  test("the same report sent twice is one open ACTION", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("orch", tests), report("orch", tests)]), call(answer), p)
    expect(logLines(p.log)[0]).toMatchObject({ sent: true, key: actionKey("orch", tests) })
  })

  test("an open ACTION from another session does not count against this one", async () => {
    const p = files({ mode: "auto", rules: [RULE] })
    await onSubagentCall(fakeCtx([report("other", docs), report("orch", tests)]), call(answer), p)
    expect(logLines(p.log)[0]).toMatchObject({ sent: true, key: actionKey("orch", tests) })
  })

  test("different division names give different keys", () => {
    expect(actionKey("orch", "ACTION: division docs: pick A or B.")).not.toBe(actionKey("orch", "ACTION: division tests: pick A or B."))
  })

  test("dry-run with two open ACTIONs: the line is logged with no ACTION", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "msg_2", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    expect(await onText(fakeCtx([report("orch", docs), report("orch", tests)]), ev, p)).toBe(1)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ action: null, sent: false, reason: "more than one open ACTION", open: 2, key: "" })
  })

  test("dry-run with no open ACTION: the line is logged with no ACTION", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "msg_3", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    await onText(fakeCtx([report("orch", docs), typed("B please")]), ev, p)
    expect(logLines(p.log)[0]).toMatchObject({ action: null, sent: false, reason: "no open ACTION", open: 0 })
  })
})

describe("compound ACTIONs (isCompound)", () => {
  test.each([
    ["two questions", "ACTION: Format A or B? And which file name?"],
    ["two ACTION lines in one report", "ACTION: choose format A or B.\nACTION: choose the file name."],
    ['"and also"', "ACTION: choose format A or B, and also the file name."],
    ['"as well as"', "ACTION: choose format A or B as well as the file name."],
    ['"and then"', "ACTION: choose format A or B, AND THEN the file name."],
    // A "?" in a URL query string counts: the guard fails closed.
    ["a URL with a query string and a question", "ACTION: use https://example.com/a?b=1 for the link?"],
    ['"e também"', "ACTION: escolher o formato A ou B e também o nome do ficheiro."],
    ['"e tambem" without the accent', "ACTION: escolher o formato A ou B e tambem o nome do ficheiro."],
    ['"bem como"', "ACTION: escolher o formato A ou B, bem como o nome do ficheiro."],
    ['"e depois"', "ACTION: escolher o estilo do título E DEPOIS o estilo da lista."],
  ])("compound: %s", (_name, text) => {
    expect(isCompound(text, text.split("\n"))).toBe(true)
  })

  test.each([
    ["one question", "ACTION: Format A (a table) or format B (a bullet list)?"],
    ['"and" alone', "ACTION: choose format A or B for alpha and beta."],
    ['"then" alone', "ACTION: choose format A or B, then I write counts.md."],
    ['"as well" without "as"', "ACTION: choose format A or B for beta as well."],
    ["words that only contain the phrases", "ACTION: choose the band then the brand: A or B."],
    ['"depois de" without "e"', "ACTION: usar o formato B depois de correr os testes."],
    ['"também" alone', "ACTION: usar também o formato B para o ficheiro beta."],
    ['"bem" alone', "ACTION: o formato B está bem para o ficheiro beta."],
  ])("not compound: %s", (_name, text) => {
    expect(isCompound(text, text.split("\n"))).toBe(false)
  })

  test("the ACTION lines default to the ACTION lines in the text", () => {
    expect(isCompound("ACTION: one.\nACTION: two.")).toBe(true)
    expect(isCompound("ACTION: one.\nmore text")).toBe(false)
  })

  const p2 = "ACTION: choose format A or B? And the file name?"
  const two = "ACTION: choose format A or B.\nACTION: choose the file name."
  test.each([
    ["two questions", p2],
    ["two ACTION lines", two],
    ['"and also"', "ACTION: choose format A or B, and also the file name."],
  ])("an auto-answer call on a compound ACTION (%s) is refused with reason compound", async (_name, ask) => {
    const p = files({ mode: "auto", rules: [RULE] })
    await expect(onSubagentCall(fakeCtx([report("orch", ask)]), call("AUTO-ANSWER rule format-b: Use format B."), p)).rejects.toThrow(
      "The ACTION asks more than one thing. Do not answer for the user. Show the ACTION to the user as usual.",
    )
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ sent: false, reason: "compound" })
  })

  test("a dry-run line on a compound ACTION is logged with sent false and reason compound", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const ev = { type: "session.text.ended", data: { sessionID: "main", assistantMessageID: "msg_c", ordinal: 0, text: "I would answer: Use format B. (rule format-b)" } }
    expect(await onText(fakeCtx([report("orch", two)]), ev, p)).toBe(1)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ sent: false, reason: "compound", action: "ACTION: choose format A or B. ACTION: choose the file name." })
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

  test("a hard-stop ACTION is logged with a reason", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    await onText(fakeCtx([report("orch", "ACTION: deploy now?")]), ev("main", "I would answer: Use format B. (rule format-b)", 1), p)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0].reason).toContain("hard-stop")
  })

  test("explanation text with no ACTION report before it gives no record", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const text = 'In dry-run, I write a line such as "I would answer: Use format B. (rule format-b)" below the ACTION.'
    expect(await onText(fakeCtx([{ type: "user", content: [{ type: "text", text: "How does dry-run work?" }] }]), ev("main", text), p)).toBe(0)
    expect(await onText(fakeCtx([report("orch", "PROGRESS: working")]), ev("main", text, 1), p)).toBe(0)
    expect(existsSync(p.log)).toBe(false)
  })

  test("a line that names an unknown or inactive rule gives no record", async () => {
    const inactive = { id: "old-rule", when: "asks which colour to use", answer: "Use blue.", example: true }
    const p = files({ mode: "dry-run", rules: [RULE, inactive] })
    const ctx = fakeCtx([report("orch", ask)])
    expect(await onText(ctx, ev("main", "I would answer: <answer> (rule id)"), p)).toBe(0)
    expect(await onText(ctx, ev("main", "I would answer: x (rule nope)", 1), p)).toBe(0)
    expect(await onText(ctx, ev("main", "I would answer: Use blue. (rule old-rule)", 2), p)).toBe(0)
    expect(existsSync(p.log)).toBe(false)
  })

  test("a valid line after an ACTION report, for an active rule, gives a record", async () => {
    const p = files({ mode: "dry-run", rules: [RULE] })
    const text = "1. Choose the format: A or B.\nI would answer: x (rule nope)\nI would answer: Use format B. (rule format-b)"
    expect(await onText(fakeCtx([report("orch", ask)]), ev("main", text), p)).toBe(1)
    const recs = logLines(p.log)
    expect(recs).toHaveLength(1)
    expect(recs[0]).toMatchObject({ rule: "format-b", action: ask, sent: false })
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
