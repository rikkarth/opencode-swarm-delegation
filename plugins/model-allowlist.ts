/**
 * Model allowlist for subagent workers (OpenCode V2).
 *
 * Every `subagent` tool call that sets `model` must use an allowed model and,
 * when it names a variant (reasoning effort), an allowed variant.
 * Calls from the agents listed in `require_model_for` (the orchestrator) must set both
 * model and variant: they pick one per worker from the menu in their prompt. Other
 * agents (main -> orchestrator) may omit `model`; the target agent's pinned model then applies.
 *
 * The list lives in a user-editable file, read on every call (no restart needed):
 *   $OPENCODE_CONFIG_DIR/swarm-delegation/models.json
 *   (default: $XDG_CONFIG_HOME/opencode/swarm-delegation/models.json, i.e. ~/.config/opencode/...)
 * Shape:
 *   { "models": { "provider/model": { "efforts": ["low", "high"], "use": "when to use it" } },
 *     "require_model_for": ["orchestrator"] }
 * A model with an empty or missing `efforts` list takes no variant. Keys starting with "_" are ignored.
 *
 * Permissions only match the agent id, not the model, hence this hook.
 * Not covered: Code Mode `agent()` and `llm()` take a model without going through the subagent
 * tool, so this hook never sees them. Core checks only the `subagent` permission for agent()
 * (action "subagent", resource = agent id, same as the tool) and nothing for llm(), so no
 * permission rule can deny them for the orchestrator without also denying the tool.
 *
 * A `model` that is set but not a string is rejected for every agent. A call with no agent id is
 * treated as restricted (fail closed) when `require_model_for` is non-empty. Setup throws if the host has no
 * `ctx.tool.hook`. The subagent tool has no separate variant input: the variant is part of `model` (`ref#variant`).
 *
 * Orchestrator lock (code, not config: models.json cannot widen it). The orchestrator runs only on a pair in
 * ORCHESTRATOR_PAIRS. Two hooks enforce it (OpenCode v2.5.1):
 * - tool `execute.before` on a subagent call whose target `agent` is the orchestrator: a model outside the
 *   pairs is rejected; a new session with no model is rewritten to ORCHESTRATOR_DEFAULT (a call's model wins
 *   over the agent's configured model, `core/src/tool/plugin/subagent.ts:142`); a follow-up (sessionID) with
 *   no model keeps the session's model (`:131`), which the next hook guards.
 * - session `experimental.model.resolve` on every primary or compaction request of an orchestrator session:
 *   a model outside the pairs is replaced by ORCHESTRATOR_DEFAULT (`core/src/session/runner/model.ts:124`).
 *   This also covers Code Mode `agent()` and a model picked by hand. Core accepts only a same-provider
 *   replacement, so a session on another provider fails its request instead of running.
 */

import { readFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"

export type ModelEntry = { efforts?: string[]; use?: string }
export type ModelsFile = { models: Record<string, ModelEntry>; require_model_for?: string[] }
export type Allowlist = { models: Record<string, string[]>; mustPick: Set<string> }

const DEFAULT_MUST_PICK = ["orchestrator"]

/** Path of the allowlist file. Honours OPENCODE_CONFIG_DIR, then XDG_CONFIG_HOME. */
export const modelsPath = (env: NodeJS.ProcessEnv = process.env): string => {
  const dir = env.OPENCODE_CONFIG_DIR || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
  return join(dir, "swarm-delegation", "models.json")
}

/** Parse and validate the file content. Throws a clear error when it is unusable. */
export const parseModels = (text: string, source = "models.json"): Allowlist => {
  let raw: any
  try {
    raw = JSON.parse(text)
  } catch (e) {
    throw new Error(`[model-allowlist] ${source} is not valid JSON: ${(e as Error).message}`)
  }
  if (raw === null || typeof raw !== "object" || raw.models === null || typeof raw.models !== "object") {
    throw new Error(`[model-allowlist] ${source} must contain a "models" object ({ "provider/model": { "efforts": [...] } }).`)
  }
  const models: Record<string, string[]> = {}
  for (const [ref, entry] of Object.entries<any>(raw.models)) {
    if (ref.startsWith("_")) continue
    if (ref.includes("#")) throw new Error(`[model-allowlist] ${source}: model "${ref}" must not contain "#". Put the efforts in "efforts".`)
    const efforts = entry?.efforts ?? []
    if (!Array.isArray(efforts) || efforts.some((e) => typeof e !== "string" || e === "" || e.includes("#"))) {
      throw new Error(`[model-allowlist] ${source}: "efforts" of "${ref}" must be a list of non-empty strings.`)
    }
    models[ref] = efforts
  }
  if (Object.keys(models).length === 0) throw new Error(`[model-allowlist] ${source} lists no models.`)
  const must = raw.require_model_for ?? DEFAULT_MUST_PICK
  if (!Array.isArray(must) || must.some((a) => typeof a !== "string")) {
    throw new Error(`[model-allowlist] ${source}: "require_model_for" must be a list of agent ids.`)
  }
  return { models, mustPick: new Set<string>(must) }
}

/** Read the allowlist file. Throws a clear error when it is missing. */
export const loadAllowlist = (path = modelsPath()): Allowlist => {
  let text: string
  try {
    text = readFileSync(path, "utf8")
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(
        `[model-allowlist] Allowlist file not found: ${path}\n` +
          `Create it (see config/models.example.json in opencode-swarm-delegation), or run install.sh again.`,
      )
    }
    throw new Error(`[model-allowlist] The plugin cannot read ${path}: ${(e as Error).message}`)
  }
  return parseModels(text, path)
}

const menu = (list: Allowlist) =>
  Object.entries(list.models)
    .map(([ref, efforts]) => (efforts.length ? `  ${ref}#{${efforts.join("|")}}` : `  ${ref}`))
    .join("\n")

const reject = (list: Allowlist, why: string): never => {
  throw new Error(`[model-allowlist] ${why}\nAllowed models (providerID/modelID#variant):\n${menu(list)}`)
}

/** Throws when a subagent call from `agent` with this input is not allowed. */
export function check(agent: string, input: Record<string, unknown>, list: Allowlist = loadAllowlist()) {
  // Fail closed: a call with no agent id is treated as restricted whenever any agent is.
  const must = agent === "" ? list.mustPick.size > 0 : list.mustPick.has(agent)
  // A model that is set but not a string never reaches the tool as a valid ref: reject it for every agent.
  if (input.model !== undefined && typeof input.model !== "string") {
    reject(list, `"model" must be a string (providerID/modelID#variant). The value is ${input.model === null ? "null" : typeof input.model}.`)
  }
  const raw = typeof input.model === "string" ? input.model.trim() : ""
  if (raw === "") {
    if (must) reject(list, `Agent "${agent}" must set "model" with an effort variant on each worker call.`)
    return
  }
  const [ref, variant, ...rest] = raw.split("#")
  if (rest.length > 0) reject(list, `The format of model "${raw}" is not correct.`)
  // Own properties only: "constructor" or "__proto__" must not resolve through the prototype chain.
  const variants = Object.hasOwn(list.models, ref) ? list.models[ref] : undefined
  if (!variants) return reject(list, `Model "${ref}" is not allowed.`)
  if (variant === undefined || variant === "") {
    if (must && variants.length > 0) reject(list, `Model "${ref}" must have an effort variant (#${variants.join("|#")}).`)
    return
  }
  if (!variants.includes(variant)) {
    const hint = variants.length ? `use #${variants.join("|#")}` : "this model takes no variant"
    reject(list, `Variant "${variant}" is not allowed for ${ref} (${hint}).`)
  }
}

// ---- orchestrator lock. Keep ORCHESTRATOR_PAIRS equal to ORCHESTRATOR_PAIRS in lib/install.py.
export const ORCHESTRATOR_AGENT = "orchestrator"
export const ORCHESTRATOR_PAIRS: readonly string[] = [
  "claude-agent/sonnet#xhigh",
  "claude-agent/opus#medium",
  "claude-agent/opus#xhigh",
]
export const ORCHESTRATOR_DEFAULT = "claude-agent/opus#xhigh"
const DEFAULT_REF = { providerID: "claude-agent", id: "opus", variant: "xhigh" }

export const isOrchestrator = (id: unknown) => typeof id === "string" && id.trim().toLowerCase() === ORCHESTRATOR_AGENT

const rejectLock = (why: string): never => {
  throw new Error(
    `[model-allowlist] ${why}\nThe orchestrator runs only on: ${ORCHESTRATOR_PAIRS.join(", ")}. ` +
      `When in doubt, use ${ORCHESTRATOR_DEFAULT}.`,
  )
}

/**
 * The input to use for a subagent call whose target agent is the orchestrator. Throws when the model is
 * not an allowed pair. A new session with no model gets ORCHESTRATOR_DEFAULT. A follow-up with no model
 * keeps the session's model.
 */
export function lockOrchestratorCall(input: Record<string, unknown>): Record<string, unknown> {
  if (input.model !== undefined && typeof input.model !== "string") {
    rejectLock(`"model" must be a string (providerID/modelID#variant). The value is ${input.model === null ? "null" : typeof input.model}.`)
  }
  const raw = typeof input.model === "string" ? input.model.trim() : ""
  if (raw === "") {
    const { model: _drop, ...rest } = input
    const followUp = typeof input.sessionID === "string" && input.sessionID.trim() !== ""
    return followUp ? rest : { ...rest, model: ORCHESTRATOR_DEFAULT }
  }
  if (!ORCHESTRATOR_PAIRS.includes(raw)) rejectLock(`Model "${raw}" is not allowed for the orchestrator.`)
  return raw === input.model ? input : { ...input, model: raw }
}

const refString = (m: any) =>
  `${m?.providerID}/${m?.id}${typeof m?.variant === "string" && m.variant !== "" ? `#${m.variant}` : ""}`

/** The model an orchestrator request must use: the same ref when allowed, else ORCHESTRATOR_DEFAULT. */
export function lockResolvedModel(e: { agent?: unknown; kind?: unknown; model?: any }) {
  if (!isOrchestrator(e?.agent)) return
  // Title and generate are auxiliary requests (no tools, not the agent loop). A missing kind is checked.
  if (e.kind === "title" || e.kind === "generate") return
  if (ORCHESTRATOR_PAIRS.includes(refString(e.model))) return
  e.model = { ...DEFAULT_REF }
}

const isSubagentTool = (tool: unknown) =>
  typeof tool === "string" && (tool === "subagent" || tool.endsWith(".subagent"))

const ModelAllowlistPlugin = {
  id: "model-allowlist",

  async setup(ctx: any) {
    // Without the hook nothing enforces the allowlist: fail loudly instead of loading as a no-op.
    if (typeof ctx?.tool?.hook !== "function") {
      throw new Error("[model-allowlist] the host provides no ctx.tool.hook (execute.before). The plugin does not load without enforcement.")
    }
    if (typeof ctx?.session?.hook !== "function") {
      throw new Error("[model-allowlist] the host provides no ctx.session.hook (experimental.model.resolve). The orchestrator lock needs it.")
    }
    await ctx.tool.hook("execute.before", (e: any) => {
      if (!isSubagentTool(e?.tool) || e?.input === null || typeof e?.input !== "object") return
      // A call that starts or continues the orchestrator: the lock, not the worker allowlist.
      // The adapter copies e.input back to the call (plugin/src/promise/adapter.ts, execute.before).
      if (isOrchestrator(e.input.agent)) {
        e.input = lockOrchestratorCall(e.input)
        return
      }
      // The event always carries `agent` in v2.4.5; a missing one is checked as restricted (see check).
      check(typeof e.agent === "string" ? e.agent : "", e.input)
    })
    await ctx.session.hook("experimental.model.resolve", (e: any) => lockResolvedModel(e))
  },
}

export default ModelAllowlistPlugin
export { ModelAllowlistPlugin }
