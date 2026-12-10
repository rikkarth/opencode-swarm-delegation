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
 * Codemode agent() is not covered by this hook.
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
    if (ref.includes("#")) throw new Error(`[model-allowlist] ${source}: model "${ref}" must not contain "#"; list efforts in "efforts".`)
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
          `Create it (see config/models.example.json in opencode-swarm-delegation, or re-run install.sh).`,
      )
    }
    throw new Error(`[model-allowlist] Cannot read ${path}: ${(e as Error).message}`)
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
  const must = list.mustPick.has(agent)
  const raw = typeof input.model === "string" ? input.model.trim() : ""
  if (raw === "") {
    if (must) reject(list, `Agent "${agent}" must set "model" with an effort variant on every worker.`)
    return
  }
  const [ref, variant, ...rest] = raw.split("#")
  if (rest.length > 0) reject(list, `Malformed model "${raw}".`)
  // Own properties only: "constructor" or "__proto__" must not resolve through the prototype chain.
  const variants = Object.hasOwn(list.models, ref) ? list.models[ref] : undefined
  if (!variants) return reject(list, `Model "${ref}" is not allowed.`)
  if (variant === undefined || variant === "") {
    if (must && variants.length > 0) reject(list, `Model "${ref}" needs an effort variant (#${variants.join("|#")}).`)
    return
  }
  if (!variants.includes(variant)) {
    const hint = variants.length ? `use #${variants.join("|#")}` : "this model takes no variant"
    reject(list, `Variant "${variant}" is not allowed for ${ref} (${hint}).`)
  }
}

const isSubagentTool = (tool: unknown) =>
  typeof tool === "string" && (tool === "subagent" || tool.endsWith(".subagent"))

const ModelAllowlistPlugin = {
  id: "model-allowlist",

  async setup(ctx: any) {
    await ctx?.tool?.hook?.("execute.before", (e: any) => {
      if (!isSubagentTool(e?.tool) || e?.input === null || typeof e?.input !== "object") return
      check(typeof e.agent === "string" ? e.agent : "", e.input)
    })
  },
}

export default ModelAllowlistPlugin
export { ModelAllowlistPlugin }
