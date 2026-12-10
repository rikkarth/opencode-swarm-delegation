import { describe, expect, test } from "bun:test"
import ModelAllowlistPlugin, { check, loadAllowlist, modelsPath, parseModels } from "../../plugins/model-allowlist"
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
