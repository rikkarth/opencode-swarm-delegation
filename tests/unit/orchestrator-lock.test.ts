import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ORCHESTRATOR_DEFAULT, ORCHESTRATOR_PAIRS } from "../../plugins/model-allowlist"

const root = join(import.meta.dir, "../..")
const agents = JSON.parse(readFileSync(join(root, "config/agents.json"), "utf8")).agents

const python = (code: string) => {
  const out = Bun.spawnSync(["python3", "-c", `import sys; sys.path.insert(0, 'lib'); import install\n${code}`], { cwd: root })
  if (out.exitCode !== 0) throw new Error(out.stderr.toString())
  return out.stdout.toString()
}

describe("orchestrator lock: installer", () => {
  test("the pairs in the plugin equal the pairs in the installer", () => {
    const lines = python("print('\\n'.join(install.ORCHESTRATOR_PAIRS)); print(install.ORCHESTRATOR_DEFAULT)").trim().split("\n")
    expect(lines.slice(0, -1)).toEqual([...ORCHESTRATOR_PAIRS])
    expect(lines.at(-1)).toBe(ORCHESTRATOR_DEFAULT)
  })

  test("the orchestrator agent takes its model from the placeholder", () => {
    expect(agents.orchestrator.model).toBe("{{ORCHESTRATOR_MODEL}}")
  })

  test("lock_orchestrator_model: a given pair wins, a bad one is refused, an old bad one becomes opus xhigh", () => {
    const out = python(
      [
        "L = install.lock_orchestrator_model",
        "print(L('claude-agent/sonnet#xhigh', 'claude-agent/opus#medium')[0])",
        "print(L(None, 'claude-agent/opus#medium')[0])",
        "print(L(None, 'claude-agent/sonnet#medium')[0])",
        "print(L(None, '')[0])",
        "print(L('', '')[0])",
        "for bad in ('claude-agent/haiku#low', 'opencode-go/deepseek-v4.1-flash#high', 'claude-agent/sonnet#medium', 'claude-agent/opus#low', 'claude-agent/opus'):",
        "    try:",
        "        L(bad, '')",
        "        print('accepted ' + bad)",
        "    except install.Refuse:",
        "        print('refused')",
      ].join("\n"),
    )
    expect(out.trim().split("\n")).toEqual([
      "claude-agent/sonnet#xhigh",
      "claude-agent/opus#medium",
      "claude-agent/opus#xhigh",
      "claude-agent/opus#xhigh",
      "claude-agent/opus#xhigh",
      "refused",
      "refused",
      "refused",
      "refused",
      "refused",
    ])
  })
})
