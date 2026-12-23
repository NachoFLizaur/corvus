import { expect, test } from "bun:test"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}\n`).join("")
const plan = (...units: string[]) => [["plain", "std", "standards", "correctness"], ["plain", "sec", "spec", "security"], ...units.map(unit => ["v3", unit, "standards", "correctness"])]

async function withCapture(files: Record<string, string>, use: (write: (meta: Value) => Promise<Value>, planPath: string, read: (unit?: string) => Promise<Value>) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "base.txt": "base\n" } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), headSha = commitFiles(repo, files), reviewRoot = "reviews/local-main"
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const fake = createFakeContext(repo.root), cleanup = await registerTools(fake.ctx)
      const call = async (name: string, args: object): Promise<Value> => {
        const tool = fake.tools.get(name)!
        return JSON.parse((await tool.execute(args, { agent: "corvus-review", sessionID: "orchestrator" } as Parameters<typeof tool.execute>[1])).content as string)
      }
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "plan" })).toMatchObject({ ok: true })
      const { evidence_id, capture } = await call("corvus_review_pr", { op: "capture", mode: "local", name: "project", runId: "plan", base })
      await use(meta => call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha, name: "unit-plan.yaml", meta: { evidence_id, ...meta } }),
        join(repo.root, ".corvus", reviewRoot, headSha, "unit-plan.yaml"), (unit = "v3/m001") => call("corvus_review_pr", { op: "evidence", capture, unit, page: 1 }))
      await cleanup?.()
    }))
  } finally { repo.cleanup() }
}

test("folders take the rest, sizes count code apart from tests, and the fill packs whole files for the enabled checks", () => withCapture({
  "src/a.ts": lines(700), "src/a.test.ts": lines(1200), "lib/x.ts": lines(500), "lib/y.ts": lines(301),
  "big.ts": lines(900), "bun.lock": lines(4000), "notes.md": lines(10), "small.ts": lines(10),
}, async write => {
  const groups = { m001: ["src/#*"], m002: ["lib/#*"] }, oversized = { kind: "oversized", unit: "m002", files: 2, code_lines: 801, lines: 801 }
  expect(await write({ unit_plan: plan("m001", "m002"), groups })).toMatchObject({ ok: false, reason: "plan-incomplete", total_items: 5, items: [oversized,
    ...["big.ts", "bun.lock", "notes.md", "small.ts"].map(path => ({ kind: "missing", view: "primary", coordinate: `${path}#*` }))] })
  const added = Object.entries({ m900: 900, x900: 4000, x901: 10, m901: 10 }).map(([unit, lines]) => ({ row: ["v3", unit, "standards", "correctness"], lines }))
  expect(await write({ unit_plan: plan("m001", "m002"), groups, final: true })).toMatchObject({ ok: true, items: [oversized, ...added] })
  const named = { ...groups, m003: ["lib/y.ts#*"], m004: ["big.ts#*"], x001: ["bun.lock#*"], x002: ["notes.md#*", "small.ts#*"] }
  expect(await write({ unit_plan: plan(...Object.keys(named)), groups: named })).toMatchObject({ ok: true, items: [] })
}))

test("on a large change a requirement group must name its files, and it and the whole-scope units read only the code",
  () => withCapture({ "a.ts": lines(10), "a.test.ts": lines(3200) }, async (write, _planPath, read) => {
  const meta = { unit_plan: [...plan("m001", "t001"), ["v3", "q001", "spec", "correctness"]], groups: { m001: ["a.ts#*"], t001: ["a.test.ts#*"], q001: ["#*"] }, focus: { q001: "R1: keep the value." } }
  const oversized = { kind: "oversized", unit: "q001", files: 2, code_lines: 10, lines: 3210 }
  expect(await write(meta)).toMatchObject({ ok: false, reason: "plan-incomplete", whole_scope: "code", items: [oversized] })
  expect(await write({ ...meta, final: true })).toMatchObject({ ok: true, whole_scope: "code", items: [{ ...oversized, kept: "code" }] })
  for (const unit of ["v3/q001", "plain/std", "plain/sec"]) expect((await read(unit)).items.map((item: Value) => item.coordinate)).toEqual(["a.ts#*"])
}))

test("a refused write leaves no older plan, a captured run cannot skip the check, and unavailable records stay gaps", () => withCapture({
  "a.ts": lines(2), "b.ts": lines(2), "bad\\name.ts": lines(2),
}, async (write, planPath, read) => {
  const complete = { unit_plan: [...plan("m001"), ["v3", "q001", "spec", "correctness"]], groups: { m001: ["a.ts#*", "b.ts#*"], q001: ["#*"] }, focus: { q001: "R1: keep the value." } }
  expect(await write(complete)).toMatchObject({ ok: true, path: planPath, items: [] })
  expect(await read()).toMatchObject({ ok: true, items: [{ coordinate: "a.ts#*" }, { coordinate: "b.ts#*" }] })
  const groups = { m001: ["a.ts#*", "gone.ts#*"], q001: ["#*"] }
  expect(await write({ ...complete, groups })).toMatchObject({ ok: false, reason: "plan-incomplete", total_items: 2,
    items: [{ kind: "unresolved", unit: "m001", selector: "gone.ts#*" }, { kind: "missing", coordinate: "b.ts#*" }] })
  expect(existsSync(planPath)).toBe(false)
  expect(await read()).toMatchObject({ ok: false, reason: "plan-unavailable" })
  expect(await write({ ...complete, groups, final: true })).toMatchObject({ ok: true, total_items: 2, items: [{ kind: "unresolved" }, { kind: "added", files: 1, lines: 2 }] })
  expect([await write({ unit_plan: complete.unit_plan, evidence_id: null }), existsSync(planPath)]).toEqual([expect.objectContaining({ ok: false, reason: "evidence-unknown" }), false])
}))
