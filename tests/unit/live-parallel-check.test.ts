// Offline test of the parallel check of live case 1 (tests/live/lib.sh: sd_parallel_verdict).
// The check reads plain records, so sample data is enough. No LLM and no DB.
import { describe, expect, test } from "bun:test"
import { join } from "node:path"

const lib = join(import.meta.dir, "..", "live", "lib.sh")

const verdict = (records: string[]) => {
  const p = Bun.spawnSync(["bash", "-c", `. "${lib}"; sd_parallel_verdict`], {
    stdin: new TextEncoder().encode(records.join("\n") + "\n"),
  })
  return { code: p.exitCode, out: p.stdout.toString().trim() }
}

const T = 1_700_000_000_000
const w = (id: string, created: number, done: number) => `W|ses_${id}|${T + created}|${done ? T + done : 0}`
const c = (msg: string) => `C|msg_${msg}`

describe("live case 1: parallel check", () => {
  test("one dispatch turn passes, also when the first worker ends before the last one starts", () => {
    // The runtime started the calls about 1 s apart, and worker a ended after 0.8 s.
    const r = verdict([w("a", 0, 800), w("b", 1000, 1800), w("c", 2000, 2800), c("one"), c("one"), c("one")])
    expect(r.code).toBe(0)
    expect(r.out).toStartWith("parallel: all subagent calls are in one message")
  })

  test("separate turns pass when two workers overlap in time", () => {
    const r = verdict([w("a", 0, 3000), w("b", 1000, 4000), w("c", 5000, 6000), c("m1"), c("m2"), c("m3")])
    expect(r.code).toBe(0)
    expect(r.out).toStartWith("parallel: two workers overlap")
  })

  test("separate turns with workers one after another fail", () => {
    const r = verdict([w("a", 0, 1000), w("b", 1500, 2500), w("c", 3000, 4000), c("m1"), c("m2"), c("m3")])
    expect(r.code).toBe(1)
    expect(r.out).toStartWith("sequential:")
  })

  test("workers that only touch (end = start) are not an overlap", () => {
    const r = verdict([w("a", 0, 1000), w("b", 1000, 2000), c("m1"), c("m2")])
    expect(r.code).toBe(1)
  })

  test("a worker with no finished turn does not make an overlap", () => {
    const r = verdict([w("a", 0, 1000), w("b", 500, 0), c("m1"), c("m2")])
    expect(r.code).toBe(1)
  })

  test("one subagent call is not a dispatch of several workers", () => {
    const r = verdict([w("a", 0, 1000), c("m1")])
    expect(r.code).toBe(1)
  })

  test("no data fails", () => {
    expect(verdict([]).code).toBe(1)
  })

  test("two calls in one message and a third later: the overlap decides", () => {
    const apart = verdict([w("a", 0, 500), w("b", 100, 600), w("c", 5000, 6000), c("m1"), c("m1"), c("m2")])
    expect(apart.code).toBe(0)
    const seq = verdict([w("a", 0, 500), w("b", 1000, 1500), w("c", 5000, 6000), c("m1"), c("m2"), c("m3")])
    expect(seq.code).toBe(1)
  })
})
