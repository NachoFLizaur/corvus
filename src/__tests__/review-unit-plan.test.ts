import { expect, test } from "bun:test"
import { existsSync, mkdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { checkPlan, pathOf, planEvidence } from "../review-unit-plan"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
const lines = (count: number) => Array.from({ length: count }, (_, index) => `line ${index}\n`).join("")
const passes = { architecture: false, conventions: false }
const coordinates = async (read: (unit: string) => Promise<Value>, unit: string): Promise<string[]> => (await read(unit)).items.map((item: Value) => item.coordinate)

async function withCapture(files: Record<string, string>, use: (write: (meta: Value) => Promise<Value>, planPath: string, read: (unit?: string) => Promise<Value>, ask: (agent: string, args: Value) => Promise<Value>) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "base.txt": "base\n" } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), headSha = commitFiles(repo, files), reviewRoot = "reviews/local-main"
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const fake = createFakeContext(repo.root), cleanup = await registerTools(fake.ctx)
      const call = async (name: string, args: object, agent = "corvus-review"): Promise<Value> => {
        const tool = fake.tools.get(name)!
        return JSON.parse((await tool.execute(args, { agent, sessionID: agent } as Parameters<typeof tool.execute>[1])).content as string)
      }
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "plan" })).toMatchObject({ ok: true })
      const { evidence_id, capture } = await call("corvus_review_pr", { op: "capture", mode: "local", name: "project", runId: "plan", base })
      expect(await call("corvus_review_pr", { op: "notes", evidence_id, notes: [] })).toMatchObject({ ok: true })
      await use(meta => call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha, name: "unit-plan.yaml", meta: { evidence_id, ...meta } }),
        join(repo.root, ".corvus", reviewRoot, headSha, "unit-plan.yaml"), (unit = "v3/m001") => call("corvus_review_pr", { op: "evidence", capture, unit, page: 1 }),
        (agent, args) => call("corvus_review_pr", { evidence_id, ...args }, agent))
      await cleanup?.()
    }))
  } finally { repo.cleanup() }
}

test("folders take the rest, sizes count code apart from tests, and the fill packs whole files for the enabled checks", () => withCapture({
  "src/a.ts": lines(700), "src/a.test.ts": lines(1200), "lib/x.ts": lines(500), "lib/y.ts": lines(301),
  "big.ts": lines(900), "bun.lock": lines(4000), "notes.md": lines(10), "small.ts": lines(10),
}, async write => {
  const groups = { m001: ["src/#*"], m002: ["lib/#*"] }, oversized = { kind: "oversized", unit: "m002", files: 2, code_lines: 801, lines: 801 }
  expect(await write({ passes, groups })).toMatchObject({ ok: false, reason: "plan-incomplete", total_items: 5, items: [oversized,
    ...["big.ts", "bun.lock", "notes.md", "small.ts"].map(path => ({ kind: "missing", view: "primary", coordinate: `${path}#*` }))] })
  const added = Object.entries({ m900: 900, x900: 4000, x901: 10, m901: 10 }).map(([unit, lines]) => ({ row: ["v3", unit, "standards", "correctness"], lines }))
  expect(await write({ passes, groups, final: true })).toMatchObject({ ok: true, items: [oversized, ...added] })
  const named = { ...groups, m003: ["lib/y.ts#*"], m004: ["big.ts#*"], x001: ["bun.lock#*"], x002: ["notes.md#*", "small.ts#*"] }
  expect(await write({ passes, groups: named })).toMatchObject({ ok: true, items: [] })
}))

test("on a large change a requirement group must name its files or keeps only code, however little; the whole-scope units then get everything",
  () => withCapture({ "a.ts": lines(10), "test_a.py": lines(3200) }, async (write, _planPath, read) => {
  const meta = { groups: { m001: ["a.ts#*"], t001: ["test_a.py#*"], q001: ["#*"] }, focus: { q001: "R1: keep the value." } }
  const oversized = { kind: "oversized", unit: "q001", files: 2, code_lines: 10, lines: 3210 }
  expect(await write(meta)).toMatchObject({ ok: false, reason: "plan-incomplete", items: [oversized] })
  const accepted = await write({ ...meta, final: true })
  expect(accepted).toMatchObject({ ok: true, items: [{ ...oversized, kept: "code" }] })
  expect(accepted.whole_scope).toBeUndefined()
  for (const [unit, all] of Object.entries({ "v3/q001": "a.ts#*", "plain/std": "#*", "plain/sec": "#*" })) expect(await coordinates(read, unit)).toEqual([all])
}))

test("a refused write leaves no older plan, a captured run cannot skip the check, and unavailable records stay gaps", () => withCapture({
  "a.ts": lines(2), "b.ts": lines(2), "bad\\name.ts": lines(2),
}, async (write, planPath, read) => {
  const complete = { groups: { m001: ["a.ts#*", "b.ts#*"], q001: ["#*"] }, focus: { q001: "R1: keep the value." } }
  expect(await write(complete)).toMatchObject({ ok: true, path: planPath, items: [] })
  expect(await read()).toMatchObject({ ok: true, items: [{ coordinate: "a.ts#*" }, { coordinate: "b.ts#*" }] })
  const groups = { m001: ["a.ts#*", "gone.ts#*"], q001: ["#*"] }
  expect(await write({ ...complete, groups })).toMatchObject({ ok: false, reason: "plan-incomplete", total_items: 2,
    items: [{ kind: "unresolved", unit: "m001", selector: "gone.ts#*" }, { kind: "missing", coordinate: "b.ts#*" }] })
  expect(existsSync(planPath)).toBe(false)
  expect(await read()).toMatchObject({ ok: false, reason: "plan-unavailable" })
  expect(await write({ ...complete, groups, final: true })).toMatchObject({ ok: true, total_items: 2, items: [{ kind: "unresolved" }, { kind: "added", files: 1, lines: 2 }] })
  expect([await write({ unit_plan: [["plain", "std", "standards", "correctness"]], evidence_id: null }), existsSync(planPath)]).toEqual([expect.objectContaining({ ok: false, reason: "evidence-unknown" }), false])
}))

test("on a large change the whole-scope units read the code below a test folder too, and data and named tests stay tests", () => withCapture({
  "package.json": lines(1), "test/parity/check.ts": lines(500), "test/parity/serve.mjs": lines(250), "test/parity/page.html": lines(400), "test/parity/states.json": lines(1200),
  "test/parity/fixtures/app.ts": lines(300), "test/unit/check.test.ts": lines(600),
}, async (write, planPath, read, ask) => {
  const code = ["package.json#*", "test/parity/check.ts#*", "test/parity/serve.mjs#*"]
  const { whole_scope, items } = await write({ groups: {}, final: true })
  for (const unit of ["plain/std", "plain/sec", "v3/security", "v3/m900"]) expect(await coordinates(read, unit)).toEqual(code)
  expect([whole_scope, ...items.map((item: Value) => [item.row[1], item.files, item.code_lines, item.lines])]).toEqual(["code", ["m900", 3, 751, 751], ["t900", 4, 0, 2500]])
  expect(await ask("security-reviewer", { op: "brief", unit: "v3/security" })).toMatchObject({ captures: [{ files: 3 }], secret_search: [{ view: "primary" }] })
  expect(await ask("pr-code-reviewer", { op: "brief", unit: "v3/m900" })).toMatchObject({ ok: true })
  const done = { summary: "Reviewed.", limitations: [], probes: [], unfinished: [] }
  expect(await ask("pr-code-reviewer", { op: "report", unit: "v3/m900", done })).toMatchObject({ ok: false, reason: "pages-not-handed-in" })
  // A delta round that changed one file: the rest of the code stays with the whole-scope units, every other file with a detailed one.
  const [root] = planPath.split("/.corvus/"), head = planPath.split("/").at(-2)!, { evidence_id } = await ask("corvus-review", { op: "state" }), delta_base = "a".repeat(40), found = planEvidence(root, evidence_id, head)!
  mkdirSync(join(found.root, "lineage"))
  writeFileSync(join(found.root, "lineage", `${delta_base}-${head}.json`), JSON.stringify([{ path: "package.json" }]))
  const { plan } = checkPlan({ ...found, identity: { ...found.identity, mode: "pr" } }, { unit_plan: [], groups: {}, final: true, delta_base, review_root: "" }), of = (unit: string) => plan!.assigned[unit][0].coordinates
  expect([plan!.delta_base, of("std"), of("security"), of("m900"), of("t900").length]).toEqual([delta_base, code, code, ["package.json#*"], 4])
}))

test.each<[string, Record<string, number>, "code" | undefined]>([
  ["data does not count", { "a.ts": 500, "a.test.ts": 1500, "pnpm-lock.yaml": 4000 }, "code"],
  ["enough code of its own", { "a.ts": 600, "a.test.ts": 3000 }, "code"],
  ["too little code", { "a.ts": 599, "a.test.ts": 3000 }, undefined],
])("the whole-scope units get only the code of a large change if that is enough: %s", (_, files, whole_scope) =>
  withCapture(Object.fromEntries(Object.entries(files).map(([path, count]) => [path, lines(count)])), async write => {
    expect((await write({ groups: {}, final: true })).whole_scope).toBe(whole_scope)
  }))

const KINDS = {
  m900: "src/latest.java src/Contest.cs src/PodSpec.java src/test/java/TestUtils.java src/verdict-specs.ts src/audit.kt src/a.vue ci/unit-tests.yml test/helper.ts test/types.d.ts tests/common/mod.rs __tests__/util/page.tsx spec/spec_helper.rb test/test_helper.rb tests/test_utils.py tests/test_helpers.py src/test/java/FakeClock.java app/Tests/Builder.swift test/seed.sql test/run.sh",
  t900: "a.test.ts a.spec.mjs a.cy.ts a.e2e.ts a_test.go a-test.js a_spec.rb a_tests.cpp test_a.py test_a.rb test_a.c conftest.py app/tests.py app/test.py t/a.t src/OrderTest.java src/JSONTest.java src/OrderTest.cpp src/OrderTests.m src/OrderTests.cs src/OrderSpec.scala src/HTTPSpec.kt src/OrderIT.kt src/Http2Test.php tests/api.rs __tests__/page.tsx test/fixtures/app.ts testdata/main.go __fixtures__/a.js test/page.html test/README.md test/Dockerfile",
  x900: "docs/build.ts README.md bun.lock",
}
test("a file's name decides before its kind, and its kind before its folder", () => withCapture(
  Object.fromEntries(Object.values(KINDS).join(" ").split(" ").map(path => [path, path])), async (write, _planPath, read) => {
    await write({ groups: {}, final: true })
    for (const [unit, paths] of Object.entries(KINDS)) expect((await coordinates(read, `v3/${unit}`)).map(pathOf).sort()).toEqual(paths.split(" ").sort())
  }))
