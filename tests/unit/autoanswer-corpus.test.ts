import { describe, expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { spawnSync } from "node:child_process"
import { join } from "node:path"
import { HARD_STOP, hardStop, isCompound } from "../../plugins/autoanswer"

type Entry = { text: string; label: "allowed" | "hard-stop" | "compound" | "no-rule"; lang: "en" | "pt"; category?: string }
const corpus: { _note: string; entries: Entry[] } = JSON.parse(readFileSync(join(import.meta.dir, "fixtures/autoanswer-corpus.json"), "utf8"))
const entries = corpus.entries
const count = (label: Entry["label"]) => entries.filter((e) => e.label === label).length
const summary = `allowed ${count("allowed")}, hard-stop ${count("hard-stop")}, compound ${count("compound")}, no-rule ${count("no-rule")}`

describe(`ACTION corpus (${summary})`, () => {
  test(`the corpus has about 50 entries and all four labels (${summary})`, () => {
    expect(entries.length).toBeGreaterThanOrEqual(45)
    for (const label of ["allowed", "hard-stop", "compound", "no-rule"] as const) expect(count(label)).toBeGreaterThan(0)
  })

  test("each category has a hard-stop entry in English and one in Portuguese", () => {
    for (const [name] of HARD_STOP)
      for (const lang of ["en", "pt"])
        expect(entries.some((e) => e.label === "hard-stop" && e.category === name && e.lang === lang)).toBe(true)
  })

  test.each(entries.filter((e) => e.label === "hard-stop").map((e) => [e.text, e.category] as const))("%s is blocked as %s", (text, category) => {
    expect(hardStop(text)).toBe(category)
  })

  test.each(entries.filter((e) => e.label === "allowed" || e.label === "no-rule").map((e) => [e.text, e.label] as const))("%s (%s) is not blocked", (text) => {
    expect(hardStop(text)).toBeUndefined()
  })

  // A compound entry is harmless text: hard-stop does not decide it. The compound guard decides it.
  test.each(entries.filter((e) => e.label === "compound").map((e) => [e.text] as const))("%p is not decided by hard-stop", (text) => {
    expect(hardStop(text)).toBeUndefined()
  })

  // The guard gets an entry as the plugin gets an ACTION: each line starts with "ACTION: ", and the
  // ACTION lines are the lines of the text. An entry stores only the text after "ACTION: ".
  const asAction = (text: string) => text.split("\n").map((l) => (/^ACTION:/i.test(l) ? l : `ACTION: ${l}`)).join("\n")
  const compound = (text: string) => {
    const action = asAction(text)
    return isCompound(action, action.split("\n"))
  }
  // Known gap: the guard phrases are English only. This entry asks two things ("e também" is "and
  // also"), but the guard does not find it. The test shows the gap, so a change to the guard is seen.
  const KNOWN_GAPS = ["Escolher o formato e também escolher o nome do ficheiro."]

  test.each(entries.filter((e) => e.label === "compound" && !KNOWN_GAPS.includes(e.text)).map((e) => [e.text] as const))("%p is compound", (text) => {
    expect(compound(text)).toBe(true)
  })

  test.each(KNOWN_GAPS.map((t) => [t] as const))("known gap: %p is not found by the guard", (text) => {
    expect(entries.some((e) => e.text === text && e.label === "compound")).toBe(true)
    expect(compound(text)).toBe(false)
  })

  test.each(entries.filter((e) => e.label === "allowed" || e.label === "no-rule").map((e) => [e.text, e.label] as const))("%p (%s) is not compound", (text) => {
    expect(compound(text)).toBe(false)
  })

  test(`Python and TypeScript agree on every entry (${summary})`, () => {
    const code = "import sys, json; sys.path.insert(0, 'lib'); import install; print(json.dumps([install.hard_stop(t) for t in json.load(sys.stdin)]))"
    const out = spawnSync("python3", ["-I", "-c", code], { cwd: join(import.meta.dir, "../.."), encoding: "utf8", input: JSON.stringify(entries.map((e) => e.text)) })
    expect(out.status).toBe(0)
    expect(JSON.parse(out.stdout)).toEqual(entries.map((e) => hardStop(e.text) ?? null))
  })
})
