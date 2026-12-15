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

describe("orchestrator lock: installer and prompts", () => {
  test("the pairs in the plugin equal the pairs in the installer", () => {
    const lines = python("print('\\n'.join(install.ORCHESTRATOR_PAIRS)); print(install.ORCHESTRATOR_DEFAULT)").trim().split("\n")
    expect(lines.slice(0, -1)).toEqual([...ORCHESTRATOR_PAIRS])
    expect(lines.at(-1)).toBe(ORCHESTRATOR_DEFAULT)
  })

  test("the orchestrator agent takes its model from the placeholder", () => {
    expect(agents.orchestrator.model).toBe("{{ORCHESTRATOR_MODEL}}")
  })

  test("main sets an allowed orchestrator model on every call, opus xhigh when in doubt", () => {
    const main: string = agents.main.system
    expect(main).toContain('ORCHESTRATOR MODEL: on EVERY orchestrator call, new or follow-up, set the `model` of the subagent tool to "{{ORCHESTRATOR_MODEL}}".')
    expect(main).toContain("The only allowed models are {{ORCHESTRATOR_PAIRS}}. Never use another model or a lower effort.")
    expect(main).toContain("When in doubt, use {{ORCHESTRATOR_DEFAULT}}.")
  })

  test("the rendered main prompt names the installed pair and all allowed pairs", () => {
    const out = python(
      [
        "import json",
        "frag = json.load(open('config/agents.json'))",
        "doc = {'models': {'p/cheap': {'efforts': ['low']}}}",
        "r = install.render_agents(frag, doc, '', 'claude-agent/opus#medium')",
        "print(json.dumps({'model': r['agents']['orchestrator']['model'], 'main': r['agents']['main']['system']}))",
      ].join("\n"),
    )
    const r = JSON.parse(out)
    expect(r.model).toBe("claude-agent/opus#medium")
    expect(r.main).toContain('set the `model` of the subagent tool to "claude-agent/opus#medium"')
    expect(r.main).toContain(ORCHESTRATOR_PAIRS.join(", "))
    expect(r.main).toContain(`When in doubt, use ${ORCHESTRATOR_DEFAULT}.`)
    expect(r.main).not.toContain("{{")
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
