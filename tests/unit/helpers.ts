// Minimal fakes for the plugin context. Not the real OpenCode API: only what the plugins call.
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const made: string[] = []

/** Makes a temp dir under os.tmpdir(). Remove it with cleanupTmp, in afterAll or afterEach. */
export const makeTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  made.push(dir)
  return dir
}

/** Removes every dir that makeTmp made since the last call. */
export const cleanupTmp = (): void => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true })
}

/** Writes a models.json in a fresh temp dir and returns the file path. */
export const writeModels = (content: unknown): string => {
  const dir = makeTmp("oct-models-")
  mkdirSync(join(dir, "swarm-delegation"))
  const path = join(dir, "swarm-delegation", "models.json")
  writeFileSync(path, typeof content === "string" ? content : JSON.stringify(content))
  return path
}

export const textMsg = (type: "assistant" | "user", text: string) => ({ type, content: [{ type: "text", text }] })

/** Fake session API for orchestrator-quiet. Admits a synthetic id once, like core does. */
export function fakeQuietCtx(opts: { assistantTexts: string[]; workers?: string[]; parentReadable?: boolean }) {
  const parentLog: any[] = []
  const sent: any[] = []
  const hooks: Record<string, (e: any) => Promise<void>> = {}
  const ctx = {
    session: {
      hook: async (name: string, fn: any) => {
        hooks[name] = fn
      },
      get: async ({ sessionID }: any) =>
        sessionID === "child" ? { agent: "orchestrator", parentID: "parent" } : { agent: "main" },
      context: async ({ sessionID }: any) => {
        if (sessionID === "child") return { data: opts.assistantTexts.map((t) => textMsg("assistant", t)) }
        if (opts.parentReadable === false) throw new Error("unreadable")
        return { data: parentLog }
      },
      synthetic: async (m: any) => {
        await new Promise((r) => setTimeout(r, 5)) // let concurrent callers interleave
        if (parentLog.some((p) => p.id === m.id)) return
        sent.push(m)
        parentLog.push({ type: "synthetic", id: m.id, text: m.text, metadata: m.metadata })
      },
      wait: async () => {},
    },
  }
  const event = {
    sessionID: "child",
    background: (opts.workers ?? ["w1"]).map((id) => ({ kind: "subagent", sessionID: "child", childSessionID: id })),
  }
  return { ctx, hooks, sent, parentLog, event }
}
