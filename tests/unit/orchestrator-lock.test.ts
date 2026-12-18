import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"

const root = join(import.meta.dir, "../..")
const agents = JSON.parse(readFileSync(join(root, "config/agents.json"), "utf8")).agents

const python = (code: string) => {
  const out = Bun.spawnSync(["python3", "-c", `import sys; sys.path.insert(0, 'lib'); import install\n${code}`], { cwd: root })
  if (out.exitCode !== 0) throw new Error(out.stderr.toString())
  return out.stdout.toString()
}

const PAIRS = ["provider-x/model-a#high", "provider-x/model-b#low", "provider-y/model-c#medium"]

// Render the agents of config/agents.json with a models.json document and an orchestrator model.
const render = (doc: object, orch: string) =>
  JSON.parse(
    python(
      [
        "import json",
        "frag = json.load(open('config/agents.json'))",
        `doc = json.loads(${JSON.stringify(JSON.stringify(doc))})`,
        `r = install.render_agents(frag, doc, '', ${JSON.stringify(orch)})`,
        "print(json.dumps({'model': r['agents']['orchestrator'].get('model'), 'main': r['agents']['main']['system']}))",
      ].join("\n"),
    ),
  )

const workers = { "p/cheap": { efforts: ["low"] } }

describe("orchestrator lock: installer and prompts", () => {
  test("the orchestrator agent takes its model from the placeholder", () => {
    expect(agents.orchestrator.model).toBe("{{ORCHESTRATOR_MODEL}}")
  })

  test("the main prompt has a placeholder for the lock rule and no lock text of its own", () => {
    const main: string = agents.main.system
    expect(main).toContain("names the division of that task.\n{{ORCHESTRATOR_RULE}}- The orchestrator sends ONE final report")
    expect(main).not.toContain("ORCHESTRATOR MODEL")
    expect(main).not.toContain("claude-agent")
  })

  test("with pairs the rule names the model, the pairs and the default", () => {
    const r = render({ models: workers, orchestrator_pairs: PAIRS, orchestrator_default: "provider-x/model-b#low" }, "provider-y/model-c#medium")
    expect(r.model).toBe("provider-y/model-c#medium")
    expect(r.main).toContain(
      '- ORCHESTRATOR MODEL: on EVERY orchestrator call, new or follow-up, set the `model` of the subagent tool to "provider-y/model-c#medium". ' +
        'This rule overrides the "NEVER set this" note in the tool description. ' +
        `The only allowed models are ${PAIRS.join(", ")}. Never use another model or a lower effort. When in doubt, use provider-x/model-b#low.\n- The orchestrator sends ONE final report`,
    )
    expect(r.main).not.toContain("{{")
  })

  test("with pairs and no model given, the rule names the default; no default means the first pair", () => {
    expect(render({ models: workers, orchestrator_pairs: PAIRS, orchestrator_default: "provider-x/model-b#low" }, "").main).toContain(
      'to "provider-x/model-b#low". This rule',
    )
    expect(render({ models: workers, orchestrator_pairs: PAIRS }, "").main).toContain('to "provider-x/model-a#high". This rule')
  })

  test("without pairs the rule is gone and the prompt equals the prompt with the placeholder removed", () => {
    for (const doc of [{ models: workers }, { models: workers, orchestrator_pairs: [] }]) {
      const r = render(doc, "provider-x/anything#low")
      expect(r.model).toBe("provider-x/anything#low")
      expect(r.main).not.toContain("ORCHESTRATOR MODEL")
      expect(r.main).not.toContain("{{")
      // the main prompt has no other placeholder: the rule is the only thing that the render changes
      expect(r.main).toBe(agents.main.system.replace("{{ORCHESTRATOR_RULE}}", ""))
    }
  })

  test("lock_orchestrator_model with pairs: a given pair wins, a bad one is refused, an old bad one becomes the default", () => {
    const out = python(
      [
        `P = ${JSON.stringify(PAIRS)}`,
        "D = P[1]",
        "L = lambda g, i: install.lock_orchestrator_model(g, i, P, D)",
        "print(L(P[0], P[2])[0])",
        "print(L(None, P[2])[0])",
        "print(L(None, 'provider-x/other#low')[0])",
        "print(L(None, '')[0])",
        "print(L('', '')[0])",
        "for bad in ('provider-x/other#low', 'provider-x/model-a#low', 'provider-x/model-a', 'provider-z/model-c#medium'):",
        "    try:",
        "        L(bad, '')",
        "        print('accepted ' + bad)",
        "    except install.Refuse:",
        "        print('refused')",
      ].join("\n"),
    )
    expect(out.trim().split("\n")).toEqual([PAIRS[0], PAIRS[2], PAIRS[1], PAIRS[1], PAIRS[1], "refused", "refused", "refused", "refused"])
  })

  test("lock_orchestrator_model without pairs keeps the old behaviour: no lock", () => {
    const out = python(
      [
        "for P in ([], None):",
        "    L = lambda g, i: install.lock_orchestrator_model(g, i, P, None)",
        "    print(repr(L('any/model#low', 'x/y#z')), repr(L(None, 'x/y#z')), repr(L(None, '')), repr(L('', 'x/y#z')))",
      ].join("\n"),
    )
    const line = "('any/model#low', None) ('x/y#z', None) ('', None) ('', None)"
    expect(out.trim().split("\n")).toEqual([line, line])
  })

  test("validate_models checks the two keys; orchestrator_lock gives the pairs and the default", () => {
    const out = python(
      [
        "import json",
        "base = {'models': {'p/cheap': {'efforts': ['low']}}}",
        "def v(**kw):",
        "    try:",
        "        install.validate_models({**base, **kw}, 'f.json')",
        "        return 'ok'",
        "    except install.Refuse as e:",
        "        return str(e)",
        `P = ${JSON.stringify(PAIRS)}`,
        "print(v())",
        "print(v(orchestrator_pairs=[]))",
        "print(v(orchestrator_pairs=P))",
        "print(v(orchestrator_pairs=P, orchestrator_default=P[1]))",
        "print(v(orchestrator_pairs='a/b#c'))",
        "print(v(orchestrator_pairs=['a/b']))",
        "print(v(orchestrator_pairs=[5]))",
        "print(v(orchestrator_pairs=P, orchestrator_default=5))",
        "print(v(orchestrator_pairs=P, orchestrator_default='z/z#z'))",
        "print(v(orchestrator_default=P[0]))",
        "print(install.orchestrator_lock(base))",
        "print(install.orchestrator_lock({**base, 'orchestrator_pairs': []}))",
        "print(install.orchestrator_lock({**base, 'orchestrator_pairs': P}))",
        "print(install.orchestrator_lock({**base, 'orchestrator_pairs': P, 'orchestrator_default': P[2]}))",
      ].join("\n"),
    )
    const lines = out.trim().split("\n")
    expect(lines.slice(0, 4)).toEqual(["ok", "ok", "ok", "ok"])
    expect(lines[4]).toBe('f.json: "orchestrator_pairs" must be a list of "provider/model#effort" strings.')
    expect(lines[5]).toBe(lines[4])
    expect(lines[6]).toBe(lines[4])
    expect(lines[7]).toBe('f.json: "orchestrator_default" must be a "provider/model#effort" string.')
    expect(lines[8]).toBe('f.json: "orchestrator_default" (z/z#z) must be one of "orchestrator_pairs".')
    expect(lines[9]).toContain("must be one of")
    expect(lines.slice(10)).toEqual([
      "([], None)",
      "([], None)",
      `(${JSON.stringify(PAIRS).replace(/"/g, "'").replace(/,/g, ", ")}, '${PAIRS[0]}')`,
      `(${JSON.stringify(PAIRS).replace(/"/g, "'").replace(/,/g, ", ")}, '${PAIRS[2]}')`,
    ])
  })
})
