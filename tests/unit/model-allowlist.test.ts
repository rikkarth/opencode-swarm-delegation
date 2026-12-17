import { afterAll, describe, expect, test } from "bun:test"
import ModelAllowlistPlugin, {
  type OrchestratorLock,
  check,
  loadAllowlist,
  lockOrchestratorCall,
  lockResolvedModel,
  modelsPath,
  parseModels,
} from "../../plugins/model-allowlist"
import { cleanupTmp, writeModels } from "./helpers"

afterAll(cleanupTmp)

const list = parseModels(
  JSON.stringify({
    models: {
      "p/cheap": { efforts: ["low", "high"], use: "simple" },
      "p/plain": {},
    },
  }),
)

describe("model-allowlist", () => {
  test("an allowed model with an allowed effort passes", () => {
    expect(() => check("orchestrator", { model: "p/cheap#low" }, list)).not.toThrow()
    expect(() => check("orchestrator", { model: "p/plain" }, list)).not.toThrow()
  })

  test("orchestrator without a model is blocked", () => {
    expect(() => check("orchestrator", {}, list)).toThrow(/must set "model"/)
    expect(() => check("orchestrator", { model: "  " }, list)).toThrow(/must set "model"/)
  })

  test("orchestrator without an effort is blocked when the model lists efforts", () => {
    expect(() => check("orchestrator", { model: "p/cheap" }, list)).toThrow(/must have an effort/)
  })

  test("a model that is not listed is blocked, and the error shows the menu", () => {
    expect(() => check("orchestrator", { model: "p/other#low" }, list)).toThrow(/not allowed[\s\S]*p\/cheap#\{low\|high\}/)
    expect(() => check("main", { model: "p/other#low" }, list)).toThrow(/not allowed/)
  })

  test("an effort that is not listed is blocked", () => {
    expect(() => check("orchestrator", { model: "p/cheap#max" }, list)).toThrow(/Variant "max"/)
    expect(() => check("orchestrator", { model: "p/plain#low" }, list)).toThrow(/takes no variant/)
  })

  test("a malformed model is blocked", () => {
    expect(() => check("orchestrator", { model: "p/cheap#low#high" }, list)).toThrow(/is not correct/)
  })

  test("a non-orchestrator agent may omit the model or the effort", () => {
    expect(() => check("main", {}, list)).not.toThrow()
    expect(() => check("main", { model: "p/cheap" }, list)).not.toThrow()
  })

  test("prototype property names are not treated as listed models", () => {
    for (const name of ["constructor", "__proto__", "toString", "hasOwnProperty"]) {
      expect(() => check("orchestrator", { model: name }, list)).toThrow(/not allowed/)
      expect(() => check("main", { model: `${name}#low` }, list)).toThrow(/not allowed/)
    }
  })

  test("a model that is set but not a string is rejected for every agent", () => {
    for (const model of [5, true, null, {}, ["p/cheap#low"]]) {
      expect(() => check("main", { model }, list)).toThrow(/must be a string/)
      expect(() => check("orchestrator", { model }, list)).toThrow(/must be a string/)
    }
    expect(() => check("main", { model: undefined }, list)).not.toThrow()
  })

  test("a call with no agent id is treated as restricted when require_model_for is non-empty", () => {
    expect(() => check("", {}, list)).toThrow(/must set "model"/)
    expect(() => check("", { model: "p/cheap" }, list)).toThrow(/must have an effort/)
    expect(() => check("", { model: "p/cheap#low" }, list)).not.toThrow()
    const open = parseModels(JSON.stringify({ models: { "p/cheap": { efforts: ["low"] } }, require_model_for: [] }))
    expect(() => check("", {}, open)).not.toThrow()
  })

  test("the hook checks subagent calls, and a missing event.agent fails closed", async () => {
    const path = writeModels({ models: { "p/cheap": { efforts: ["low"] } } })
    const old = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = path.replace(/\/swarm-delegation\/models\.json$/, "")
    try {
      let hook: any
      await ModelAllowlistPlugin.setup({ tool: { hook: async (_n: string, fn: any) => (hook = fn) } })
      expect(() => hook({ tool: "subagent", agent: "orchestrator", input: { model: "p/cheap#low" } })).not.toThrow()
      expect(() => hook({ tool: "subagent", input: {} })).toThrow(/must set "model"/)
      expect(() => hook({ tool: "subagent", agent: 7, input: {} })).toThrow(/must set "model"/)
      expect(() => hook({ tool: "subagent", agent: "main", input: { model: 3 } })).toThrow(/must be a string/)
      expect(() => hook({ tool: "read", input: {} })).not.toThrow()
    } finally {
      if (old === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = old
    }
  })

  test("setup throws when the host has no ctx.tool.hook", async () => {
    await expect(ModelAllowlistPlugin.setup({})).rejects.toThrow(/no ctx\.tool\.hook/)
    await expect(ModelAllowlistPlugin.setup({ tool: {} })).rejects.toThrow(/does not load without enforcement/)
  })

  test("a custom models.json works, including require_model_for", () => {
    const path = writeModels({
      models: { "x/one": { efforts: ["fast"] }, _note: {} },
      require_model_for: ["boss"],
    })
    const custom = loadAllowlist(path)
    expect(() => check("boss", { model: "x/one#fast" }, custom)).not.toThrow()
    expect(() => check("boss", {}, custom)).toThrow(/must set/)
    expect(() => check("orchestrator", {}, custom)).not.toThrow() // not in the custom list
    expect(() => check("boss", { model: "p/cheap#low" }, custom)).toThrow(/not allowed/)
  })

  test("check() reads the default file path from OPENCODE_CONFIG_DIR on each call", () => {
    const path = writeModels({ models: { "a/b": { efforts: ["low"] } } })
    const dir = path.replace(/\/swarm-delegation\/models\.json$/, "")
    expect(modelsPath({ OPENCODE_CONFIG_DIR: dir })).toBe(path)
    const old = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = dir
    try {
      expect(() => check("orchestrator", { model: "a/b#low" })).not.toThrow()
      expect(() => check("orchestrator", { model: "a/c#low" })).toThrow(/not allowed/)
    } finally {
      if (old === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = old
    }
  })

  test("a missing file gives a clear error with its path", () => {
    expect(() => loadAllowlist("/nonexistent-dir/swarm-delegation/models.json")).toThrow(
      /not found: \/nonexistent-dir\/swarm-delegation\/models\.json/,
    )
  })

  test("invalid files give clear errors", () => {
    expect(() => parseModels("{nope")).toThrow(/not valid JSON/)
    expect(() => parseModels("{}")).toThrow(/"models" object/)
    expect(() => parseModels('{"models":{}}')).toThrow(/no models/)
    expect(() => parseModels('{"models":{"a/b#low":{}}}')).toThrow(/must not contain/)
    expect(() => parseModels('{"models":{"a/b":{"efforts":"low"}}}')).toThrow(/efforts/)
  })
})

// ---- optional orchestrator lock (models.json keys "orchestrator_pairs" and "orchestrator_default")
const PAIRS = ["claude-agent/sonnet#xhigh", "claude-agent/opus#medium", "claude-agent/opus#xhigh"]
const baseModels = { "p/cheap": { efforts: ["low"] } }
const withKeys = (keys: Record<string, unknown>) => JSON.stringify({ models: baseModels, ...keys })
const lockOf = (keys: Record<string, unknown>): OrchestratorLock => parseModels(withKeys(keys)).orchestrator!

// Runs the plugin setup against a models.json and gives the hooks it registered.
const setupWith = async (content: unknown, session: any = {}) => {
  const path = writeModels(content)
  const old = process.env.OPENCODE_CONFIG_DIR
  process.env.OPENCODE_CONFIG_DIR = path.replace(/\/swarm-delegation\/models\.json$/, "")
  const registered: string[] = []
  const hooks: Record<string, any> = {}
  try {
    await ModelAllowlistPlugin.setup({
      tool: { hook: async (_n: string, fn: any) => ((hooks.tool = fn), registered.push("tool:execute.before")) },
      ...(session === null
        ? {}
        : { session: { hook: async (n: string, fn: any) => ((hooks[n] = fn), registered.push(`session:${n}`)), ...session } }),
    })
  } catch (e) {
    return { error: e as Error, registered, hooks, restore: () => {} }
  }
  const restore = () => {
    if (old === undefined) delete process.env.OPENCODE_CONFIG_DIR
    else process.env.OPENCODE_CONFIG_DIR = old
  }
  return { error: undefined, registered, hooks, restore }
}

describe("orchestrator lock: no key, no lock", () => {
  test("no key: parseModels gives no lock", () => {
    expect(parseModels(withKeys({})).orchestrator).toBeUndefined()
  })

  test("an empty list: no lock", () => {
    expect(parseModels(withKeys({ orchestrator_pairs: [] })).orchestrator).toBeUndefined()
  })

  test("no key: no lock hook is registered and ctx.session.hook is not needed", async () => {
    for (const content of [{ models: baseModels }, { models: baseModels, orchestrator_pairs: [] }]) {
      for (const session of [{}, null]) {
        const r = await setupWith(content, session)
        try {
          expect(r.error).toBeUndefined()
          expect(r.registered).toEqual(["tool:execute.before"])
        } finally {
          r.restore()
        }
      }
    }
  })

  test("no key: an orchestrator call goes through check() and require_model_for, as before", async () => {
    const r = await setupWith({ models: baseModels })
    try {
      // a call to the orchestrator with no model is not rewritten; a worker model is fine, a bad one is not
      const noModel: any = { tool: "subagent", agent: "main", input: { agent: "orchestrator", prompt: "x" } }
      r.hooks.tool(noModel)
      expect("model" in noModel.input).toBe(false)
      const ok: any = { tool: "subagent", agent: "main", input: { agent: "orchestrator", model: "p/cheap#low" } }
      expect(() => r.hooks.tool(ok)).not.toThrow()
      expect(ok.input.model).toBe("p/cheap#low")
      expect(() => r.hooks.tool({ tool: "subagent", agent: "main", input: { agent: "orchestrator", model: "claude-agent/haiku#low" } })).toThrow(/is not allowed/)
      expect(() => r.hooks.tool({ tool: "subagent", agent: "orchestrator", input: { agent: "general" } })).toThrow(/must set "model"/)
    } finally {
      r.restore()
    }
  })
})

describe("orchestrator lock: pairs in models.json", () => {
  test("the pairs and the default are read from the file; no default means the first pair", () => {
    const withDefault = lockOf({ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus#xhigh" })
    expect([...withDefault.pairs]).toEqual(PAIRS)
    expect(withDefault.default).toBe("claude-agent/opus#xhigh")
    expect(withDefault.defaultRef).toEqual({ providerID: "claude-agent", id: "opus", variant: "xhigh" })
    const noDefault = lockOf({ orchestrator_pairs: PAIRS })
    expect(noDefault.default).toBe("claude-agent/sonnet#xhigh")
    expect(noDefault.defaultRef).toEqual({ providerID: "claude-agent", id: "sonnet", variant: "xhigh" })
    // a model id may hold a slash: the provider is what comes before the first one
    expect(lockOf({ orchestrator_pairs: ["host/org/model-x#high"] }).defaultRef).toEqual({ providerID: "host", id: "org/model-x", variant: "high" })
  })

  test("invalid values are an error", () => {
    const bad: [Record<string, unknown>, RegExp][] = [
      [{ orchestrator_pairs: "claude-agent/opus#xhigh" }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: {} }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: [5] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: ["claude-agent/opus"] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: ["opus#xhigh"] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: ["a/b#c#d"] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: ["a/b#"] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: ["a/b# c"] }, /"orchestrator_pairs" must be a list/],
      [{ orchestrator_pairs: PAIRS, orchestrator_default: 5 }, /"orchestrator_default" must be a/],
      [{ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus" }, /"orchestrator_default" must be a/],
      [{ orchestrator_pairs: PAIRS, orchestrator_default: null }, /"orchestrator_default" must be a/],
    ]
    for (const [keys, re] of bad) expect(() => parseModels(withKeys(keys), "x.json")).toThrow(re)
  })

  test("a default that is not in the pairs is an error", () => {
    expect(() => parseModels(withKeys({ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/haiku#low" }))).toThrow(
      /"orchestrator_default" \(claude-agent\/haiku#low\) must be one of "orchestrator_pairs"/,
    )
    // a default with no pairs is outside the pairs too
    expect(() => parseModels(withKeys({ orchestrator_default: "claude-agent/opus#xhigh" }))).toThrow(/must be one of/)
    expect(() => parseModels(withKeys({ orchestrator_pairs: [], orchestrator_default: "claude-agent/opus#xhigh" }))).toThrow(/must be one of/)
  })

  test("an invalid key makes the plugin fail on each call, like any other invalid models.json", async () => {
    const r = await setupWith({ models: baseModels, orchestrator_pairs: "x" })
    try {
      expect(r.error).toBeUndefined()
      expect(() => r.hooks.tool({ tool: "subagent", agent: "main", input: { agent: "orchestrator", model: "p/cheap#low" } })).toThrow(/"orchestrator_pairs" must be a list/)
    } finally {
      r.restore()
    }
  })

  test("with pairs the setup registers the resolve hook, and it needs ctx.session.hook", async () => {
    const r = await setupWith({ models: baseModels, orchestrator_pairs: PAIRS })
    try {
      expect(r.registered).toEqual(["tool:execute.before", "session:experimental.model.resolve"])
    } finally {
      r.restore()
    }
    const missing = await setupWith({ models: baseModels, orchestrator_pairs: PAIRS }, null)
    try {
      expect(missing.error?.message).toMatch(/no ctx\.session\.hook/)
    } finally {
      missing.restore()
    }
  })

  test("the allowed pairs pass unchanged", () => {
    const lock = lockOf({ orchestrator_pairs: PAIRS })
    for (const model of PAIRS) {
      const input = { agent: "orchestrator", prompt: "x", model }
      expect(lockOrchestratorCall(input, lock)).toBe(input)
      expect(lockOrchestratorCall({ ...input, sessionID: "ses_1" }, lock).model).toBe(model)
    }
    expect(lockOrchestratorCall({ agent: "orchestrator", model: " claude-agent/opus#medium " }, lock).model).toBe("claude-agent/opus#medium")
  })

  test("any other model or effort is rejected, also on a follow-up", () => {
    const lock = lockOf({ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus#xhigh" })
    const bad = [
      "claude-agent/haiku#low",
      "opencode-go/deepseek-v4.1-flash#high",
      "claude-agent/sonnet#medium",
      "claude-agent/sonnet",
      "claude-agent/opus#low",
      "claude-agent/opus",
    ]
    for (const model of bad) {
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model }, lock)).toThrow(/not allowed for the orchestrator[\s\S]*opus#xhigh/)
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model, sessionID: "ses_1" }, lock)).toThrow(/not allowed/)
    }
    for (const model of [5, null, {}, ["claude-agent/opus#xhigh"]]) {
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model }, lock)).toThrow(/must be a string/)
    }
  })

  test("a new orchestrator with no model gets the default; a follow-up with no model keeps its session model", () => {
    const lock = lockOf({ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus#medium" })
    expect(lockOrchestratorCall({ agent: "orchestrator", prompt: "x" }, lock)).toEqual({ agent: "orchestrator", prompt: "x", model: "claude-agent/opus#medium" })
    expect(lockOrchestratorCall({ agent: "orchestrator", model: "  " }, lock).model).toBe("claude-agent/opus#medium")
    expect(lockOrchestratorCall({ agent: "orchestrator", sessionID: "" }, lock).model).toBe("claude-agent/opus#medium")
    expect("model" in lockOrchestratorCall({ agent: "orchestrator", sessionID: "ses_1", model: "" }, lock)).toBe(false)
  })

  test("no default: the first pair is used", () => {
    const lock = lockOf({ orchestrator_pairs: ["provider-a/model-x#high", "provider-a/model-y#low"] })
    expect(lockOrchestratorCall({ agent: "orchestrator" }, lock).model).toBe("provider-a/model-x#high")
    const e: any = { agent: "orchestrator", kind: "primary", model: { providerID: "provider-a", id: "model-y", variant: "medium" } }
    lockResolvedModel(e, lock)
    expect(e.model).toEqual({ providerID: "provider-a", id: "model-x", variant: "high" })
  })

  test("the hook applies the lock by target agent, for any caller, and rewrites the input", async () => {
    const r = await setupWith({ models: baseModels, orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus#xhigh" })
    try {
      const e: any = { tool: "subagent", agent: "main", input: { agent: "orchestrator", prompt: "x" } }
      r.hooks.tool(e)
      expect(e.input.model).toBe("claude-agent/opus#xhigh")
      expect(() => r.hooks.tool({ tool: "subagent", agent: "main", input: { agent: "orchestrator", model: "claude-agent/haiku#low" } })).toThrow(/not allowed for the orchestrator/)
      expect(() => r.hooks.tool({ tool: "subagent", input: { agent: "Orchestrator", model: "p/cheap#low" } })).toThrow(/not allowed for the orchestrator/)
      // p/cheap is a worker model only: allowed for a worker, not for the orchestrator
      expect(() => r.hooks.tool({ tool: "subagent", agent: "orchestrator", input: { agent: "general", model: "p/cheap#low" } })).not.toThrow()
      expect(typeof r.hooks["experimental.model.resolve"]).toBe("function")
    } finally {
      r.restore()
    }
  })

  test("the worker allowlist is unchanged by the lock", () => {
    const list = parseModels(
      JSON.stringify({
        models: { "claude-agent/haiku": { efforts: ["low", "high"] }, "claude-agent/opus": { efforts: ["low", "xhigh"] } },
        orchestrator_pairs: PAIRS,
      }),
    )
    for (const model of ["claude-agent/haiku#low", "claude-agent/opus#low"]) {
      expect(() => check("orchestrator", { agent: "general", model }, list)).not.toThrow()
    }
    expect(() => check("orchestrator", { agent: "general" }, list)).toThrow(/must set "model"/)
  })

  test("every orchestrator request is moved to an allowed pair; other agents and auxiliary requests are left alone", () => {
    const lock = lockOf({ orchestrator_pairs: PAIRS, orchestrator_default: "claude-agent/opus#xhigh" })
    const ev = (agent: string, model: any, kind = "primary") => ({ sessionID: "s", agent, kind, model })
    for (const [model, kind] of [
      [{ providerID: "claude-agent", id: "haiku", variant: "low" }, "primary"],
      [{ providerID: "claude-agent", id: "sonnet", variant: "medium" }, "primary"],
      [{ providerID: "claude-agent", id: "opus" }, "compaction"],
      [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }, "primary"],
      [{ providerID: "claude-agent", id: "opus", variant: "low" }, undefined],
    ] as const) {
      const e: any = ev("orchestrator", model, kind as any)
      lockResolvedModel(e, lock)
      expect(e.model).toEqual({ providerID: "claude-agent", id: "opus", variant: "xhigh" })
    }
    for (const ref of PAIRS) {
      const [p, rest] = ref.split("/")
      const [id, variant] = rest.split("#")
      const model = { providerID: p, id, variant }
      const e: any = ev("orchestrator", model)
      lockResolvedModel(e, lock)
      expect(e.model).toBe(model)
    }
    const worker: any = ev("general", { providerID: "claude-agent", id: "haiku", variant: "low" })
    lockResolvedModel(worker, lock)
    expect(worker.model.id).toBe("haiku")
    const title: any = ev("orchestrator", { providerID: "claude-agent", id: "haiku" }, "title")
    lockResolvedModel(title, lock)
    expect(title.model.id).toBe("haiku")
  })

  test("the resolve hook reads the file on each request: it does nothing after the pairs are removed", async () => {
    const r = await setupWith({ models: baseModels, orchestrator_pairs: PAIRS })
    try {
      const e: any = { agent: "orchestrator", kind: "primary", model: { providerID: "claude-agent", id: "haiku", variant: "low" } }
      r.hooks["experimental.model.resolve"](e)
      expect(e.model.id).toBe("sonnet")
      const { writeFileSync } = await import("node:fs")
      writeFileSync(modelsPath(), JSON.stringify({ models: baseModels }))
      const again: any = { agent: "orchestrator", kind: "primary", model: { providerID: "claude-agent", id: "haiku", variant: "low" } }
      r.hooks["experimental.model.resolve"](again)
      expect(again.model.id).toBe("haiku")
    } finally {
      r.restore()
    }
  })
})
