import { describe, expect, test } from "bun:test"
import ModelAllowlistPlugin, {
  ORCHESTRATOR_DEFAULT,
  ORCHESTRATOR_PAIRS,
  check,
  loadAllowlist,
  lockOrchestratorCall,
  lockResolvedModel,
  modelsPath,
  parseModels,
} from "../../plugins/model-allowlist"
import { writeModels } from "./helpers"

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
      await ModelAllowlistPlugin.setup({
        tool: { hook: async (_n: string, fn: any) => (hook = fn) },
        session: { hook: async () => {} },
      })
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
    await expect(ModelAllowlistPlugin.setup({ tool: { hook: async () => {} } })).rejects.toThrow(/no ctx\.session\.hook/)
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

// The worker allowlist that this machine uses, to show that the orchestrator lock leaves it unchanged.
const workers = parseModels(
  JSON.stringify({
    models: {
      "claude-agent/haiku": { efforts: ["low", "medium", "high", "xhigh", "max"] },
      "opencode-go/deepseek-v4.1-flash": { efforts: ["low", "high", "max"] },
      "claude-agent/sonnet": { efforts: ["low", "medium", "high", "xhigh", "max"] },
      "claude-agent/opus": { efforts: ["low", "medium", "high", "xhigh", "max"] },
    },
    require_model_for: ["orchestrator"],
  }),
)

describe("orchestrator lock", () => {
  test("exactly three pairs, and the default is opus xhigh", () => {
    expect([...ORCHESTRATOR_PAIRS].sort()).toEqual(["claude-agent/opus#medium", "claude-agent/opus#xhigh", "claude-agent/sonnet#xhigh"])
    expect(ORCHESTRATOR_DEFAULT).toBe("claude-agent/opus#xhigh")
  })

  test("the allowed pairs pass unchanged", () => {
    for (const model of ORCHESTRATOR_PAIRS) {
      const input = { agent: "orchestrator", prompt: "x", model }
      expect(lockOrchestratorCall(input)).toBe(input)
      expect(lockOrchestratorCall({ ...input, sessionID: "ses_1" }).model).toBe(model)
    }
    expect(lockOrchestratorCall({ agent: "orchestrator", model: " claude-agent/opus#medium " }).model).toBe("claude-agent/opus#medium")
  })

  test("haiku, deepseek and every other effort are rejected, also on a follow-up", () => {
    const bad = [
      "claude-agent/haiku#low",
      "claude-agent/haiku#xhigh",
      "opencode-go/deepseek-v4.1-flash#high",
      "opencode-go/deepseek-v4.1-flash#max",
      "claude-agent/sonnet#low",
      "claude-agent/sonnet#medium",
      "claude-agent/sonnet#high",
      "claude-agent/sonnet#max",
      "claude-agent/sonnet",
      "claude-agent/opus#low",
      "claude-agent/opus#high",
      "claude-agent/opus#max",
      "claude-agent/opus",
      "claude-agent/claude-opus-5#xhigh",
    ]
    for (const model of bad) {
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model })).toThrow(/not allowed for the orchestrator[\s\S]*opus#xhigh/)
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model, sessionID: "ses_1" })).toThrow(/not allowed/)
    }
    for (const model of [5, null, {}, ["claude-agent/opus#xhigh"]]) {
      expect(() => lockOrchestratorCall({ agent: "orchestrator", model })).toThrow(/must be a string/)
    }
  })

  test("a new orchestrator with no model gets opus xhigh; a follow-up with no model keeps its session model", () => {
    expect(lockOrchestratorCall({ agent: "orchestrator", prompt: "x" })).toEqual({ agent: "orchestrator", prompt: "x", model: "claude-agent/opus#xhigh" })
    expect(lockOrchestratorCall({ agent: "orchestrator", model: "  " }).model).toBe("claude-agent/opus#xhigh")
    expect(lockOrchestratorCall({ agent: "orchestrator", sessionID: "" }).model).toBe("claude-agent/opus#xhigh")
    const follow = lockOrchestratorCall({ agent: "orchestrator", sessionID: "ses_1", model: "" })
    expect("model" in follow).toBe(false)
  })

  test("the hook applies the lock by target agent, for any caller, and rewrites the input", async () => {
    const path = writeModels({ models: { "p/cheap": { efforts: ["low"] } } })
    const old = process.env.OPENCODE_CONFIG_DIR
    process.env.OPENCODE_CONFIG_DIR = path.replace(/\/swarm-delegation\/models\.json$/, "")
    try {
      let hook: any
      let resolve: any
      await ModelAllowlistPlugin.setup({
        tool: { hook: async (_n: string, fn: any) => (hook = fn) },
        session: { hook: async (n: string, fn: any) => n === "experimental.model.resolve" && (resolve = fn) },
      })
      const e: any = { tool: "subagent", agent: "main", input: { agent: "orchestrator", prompt: "x" } }
      hook(e)
      expect(e.input.model).toBe("claude-agent/opus#xhigh")
      expect(() => hook({ tool: "subagent", agent: "main", input: { agent: "orchestrator", model: "claude-agent/haiku#low" } })).toThrow(/not allowed for the orchestrator/)
      expect(() => hook({ tool: "subagent", input: { agent: "Orchestrator", model: "p/cheap#low" } })).toThrow(/not allowed for the orchestrator/)
      // p/cheap is a worker model only: allowed for a worker, not for the orchestrator
      expect(() => hook({ tool: "subagent", agent: "orchestrator", input: { agent: "general", model: "p/cheap#low" } })).not.toThrow()
      expect(typeof resolve).toBe("function")
    } finally {
      if (old === undefined) delete process.env.OPENCODE_CONFIG_DIR
      else process.env.OPENCODE_CONFIG_DIR = old
    }
  })

  test("the worker allowlist is unchanged: haiku, deepseek, sonnet and opus workers pass", () => {
    for (const model of ["claude-agent/haiku#low", "opencode-go/deepseek-v4.1-flash#low", "claude-agent/sonnet#medium", "claude-agent/opus#high", "claude-agent/opus#low"]) {
      expect(() => check("orchestrator", { agent: "general", model }, workers)).not.toThrow()
    }
    expect(() => check("orchestrator", { agent: "general" }, workers)).toThrow(/must set "model"/)
    expect(() => check("orchestrator", { agent: "general", model: "claude-agent/fable#low" }, workers)).toThrow(/not allowed/)
  })

  test("every orchestrator request is moved to an allowed pair; other agents and auxiliary requests are left alone", () => {
    const ev = (agent: string, model: any, kind = "primary") => ({ sessionID: "s", agent, kind, model })
    for (const [model, kind] of [
      [{ providerID: "claude-agent", id: "haiku", variant: "low" }, "primary"],
      [{ providerID: "claude-agent", id: "sonnet", variant: "medium" }, "primary"],
      [{ providerID: "claude-agent", id: "opus" }, "compaction"],
      [{ providerID: "opencode-go", id: "deepseek-v4.1-flash", variant: "high" }, "primary"],
      [{ providerID: "claude-agent", id: "opus", variant: "low" }, undefined],
    ] as const) {
      const e: any = ev("orchestrator", model, kind as any)
      lockResolvedModel(e)
      expect(e.model).toEqual({ providerID: "claude-agent", id: "opus", variant: "xhigh" })
    }
    for (const ref of ORCHESTRATOR_PAIRS) {
      const [p, rest] = ref.split("/")
      const [id, variant] = rest.split("#")
      const model = { providerID: p, id, variant }
      const e: any = ev("orchestrator", model)
      lockResolvedModel(e)
      expect(e.model).toBe(model)
    }
    const worker: any = ev("general", { providerID: "claude-agent", id: "haiku", variant: "low" })
    lockResolvedModel(worker)
    expect(worker.model.id).toBe("haiku")
    const title: any = ev("orchestrator", { providerID: "claude-agent", id: "haiku" }, "title")
    lockResolvedModel(title)
    expect(title.model.id).toBe("haiku")
  })

})
