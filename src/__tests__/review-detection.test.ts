import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { cacheRoot, repositoryKey } from "../review-run-area"
import { done, finding, rows, withReview, type Value } from "./fixtures/review-reviewer"

test("a review of two LOCAL views seals full from briefs, reads and reports alone", () => withReview(async review => {
  expect(await review.state()).toMatchObject({ phase: "planning", run_id: review.runId, evidence_id: review.evidence_id, rows: [] })
  const exclusions = [{ pattern: "docs/**", dimensions: ["security"] }], config = { path_rules: [{ pattern: "docs/**", skip_passes: ["security", "conventions"] }] }
  const { dispatch } = await review.plan({ exclusions })
  expect(dispatch.map((line: Value) => [line.unit, line.agent])).toEqual([["plain/std", "pr-code-reviewer"], ["plain/sec", "security-reviewer"], ["v3/m001", "pr-code-reviewer"], ["v3/q001", "security-reviewer"]])
  expect(await review.unit("plain/std")).toMatchObject({ status: "not-started", dispatch: dispatch[0] })
  for (const { unit } of dispatch) {
    const { read, report } = review.reviewer(unit), brief = await read()
    expect(brief).toMatchObject({ focus: unit === "v3/q001" ? "R1: the value must be kept." : null, exclusions, context_path: null, review_input: { unavailable: "missing" } })
    expect(brief.captures.map((capture: Value) => capture.view)).toEqual(["primary", "staged"])
    expect(await report({ done })).toMatchObject({ ok: true, ids: [] })
  }
  expect(await review.state()).toMatchObject({ phase: "synthesis", exclusions, checks: { architecture: "completed", correctness: "completed", conventions: "completed", security: "completed" } })
  expect(await review.seal()).toMatchObject({ full: false, coverage: ["reduced-scope"] })
  const full = await review.seal({ config })
  expect(full).toMatchObject({ full: true, coverage: [] })
  expect((await review.state()).phase).toBe("sealed")
  await review.reviewer("plain/std").report({ findings: [finding] })
  expect(await full.again()).toMatchObject({ state: "recovered", generation_id: full.generation_id })
  await review.reviewer("v3/m001").report({ done: { ...done, unfinished: [{ axis: "standards", dimension: "conventions", reason: "No rules found." }] } })
  expect((await review.unit("v3/m001")).unfinished).toEqual([{ axis: "standards", dimension: "conventions", reason: "No rules found." }])
  expect((await review.seal({ config })).coverage).toContain('unit-not-completed:["v3","m001","standards","conventions"]')
}, true), 30_000)

test("briefs, reports, plans and compute refuse what is not theirs", () => withReview(async review => {
  expect(await review.plan({ focus: { m001: "Look here." } })).toMatchObject({ ok: false, reason: "plan-incomplete", items: expect.arrayContaining([expect.objectContaining({ kind: "no-focus", unit: "q001" })]) })
  expect((await review.reviewer("plain/std").brief()).reason).toBe("plan-unavailable")
  await review.plan()
  const { brief, turn, page, report } = review.reviewer("plain/std"), { capture } = review.captured
  await brief()
  for (const [unit, session, agent, reason] of [["v3/m001", "other", "security-reviewer", "agent-not-responsible"], ["v3/m999", "other", "pr-code-reviewer", "unit-not-planned"], ["plain/std", "other", "pr-code-reviewer", "unit-has-reviewer"],
    ["v3/m001", "child-plain/std", "pr-code-reviewer", "session-has-other-unit"], ["plain/std", "main", "corvus-review", "caller-not-allowed"]]) expect((await review.reviewer(unit, session, agent).brief()).reason).toBe(reason)
  expect((await review.reviewer("v3/m001").report({ findings: [finding] })).reason).toBe("brief-required")
  for (const [change, field] of [[{ axis: "spec" }, "dimension"], [{ line_start: "1" }, "findings[0].line_start"], [{ line_end: 0 }, "findings[0].line_end"], [{ file: "../a" }, "file, line_end"], [{ title: "x".repeat(201) }, "findings[0].title"], [{ id: "mine" }, "findings[0].id"]] as const)
    expect(await report({ findings: [{ ...finding, ...change }] })).toMatchObject({ ok: false, reason: "invalid-field", field })
  expect((await report({ findings: Array(6).fill({ ...finding, body: "x".repeat(1_000) }) })).reason).toBe("report-too-large")
  const [{ pages }] = await turn(page(capture, 1))
  expect(await report({ findings: [finding, finding], done })).toMatchObject({ ok: false, reason: "pages-not-handed-in", ids: ["logic-standards-plain-std-001", "logic-standards-plain-std-001"],
    missing: [{ capture, pages: Array.from({ length: pages - 1 }, (_, index) => index + 2) }] })
  expect(await review.unit("plain/std")).toMatchObject({ status: "open", findings: 1 })
  for (const key of ["incomplete_units", "incomplete_units_omitted", "sampled", "reduced_scope", "coverage_gaps", "ledger_limitation"]) expect((await review.seal({ [key]: [] })).reason).toBe("invalid-arguments")
}))

test("an interrupted reviewer keeps its findings, a retry replaces it, and a new plan voids or removes units", () => withReview(async review => {
  await review.plan()
  const [first, second, third] = ["first", "second", "third"].map(session => review.reviewer("plain/std", session)), id = "logic-standards-plain-std-001"
  await first.read(); await first.report({ findings: [finding] })
  expect(await review.state()).toMatchObject({ phase: "reviewing", rows: expect.arrayContaining([expect.objectContaining({ unit: "plain/std", status: "open" }), expect.objectContaining({ id, session_finished: false, replaced: false })]) })
  expect(await review.unit("plain/std", { retry: ["plain/std"] })).toMatchObject({ status: "not-started" })
  await second.read(); await second.report({ findings: [finding], done })
  expect(await review.unit("plain/std")).toMatchObject({ status: "completed", session: "second", findings: 2 })
  await review.state({ retry: ["plain/std"] }); await third.read()
  expect(await review.unit("plain/std")).toMatchObject({ status: "completed", session: "second", retrying: "third" })
  await third.report({ done: { ...done, unfinished: [{ axis: "standards", dimension: "conventions", reason: "No time." }] } })
  expect(await review.unit("plain/std")).toMatchObject({ status: "completed", session: "second", unfinished: [] })
  expect((await review.state({ retry: ["plain/std"] })).reason).toBe("retry-limit")
  await review.plan({ unit_plan: rows.map(row => row[1] === "std" ? [...row, "security"] : row) })
  await second.report({ done })
  expect((await review.unit("plain/std")).status).toBe("open")
  await second.brief(); await second.report({ done })
  expect((await review.unit("plain/std")).status).toBe("completed")
  const extra = review.reviewer("v3/m001")
  await extra.brief(); await extra.report({ findings: [finding] })
  await review.plan({ unit_plan: rows.filter(row => row[1] !== "m001"), groups: { q001: ["a.ts#*"] } })
  expect((await review.state()).rows.at(-1)).toMatchObject({ id: "logic-standards-v3-m001-001", unit: "v3/m001", unit_removed: true })
  expect(await review.state({ id: "logic-standards-v3-m001-001" })).toMatchObject({ ok: true, finding })
}))

test("a page counts only when its full text was in the request that led to a report", () => withReview(async review => {
  await review.plan()
  const { capture } = review.captured, { turn, page, brief, report, compact } = review.reviewer("v3/m001"), status = async () => (await review.unit("v3/m001")).status, lost = [{ capture, pages: [1] }]
  await brief()
  const [{ pages }] = await turn(page(capture, 1))
  expect(pages).toBeGreaterThan(2)
  compact()
  await turn(...Array.from({ length: pages - 1 }, (_, index) => page(capture, index + 2)), page(capture, 2), { op: "evidence", capture, coordinates: ["a.ts#*"], page: 1 })
  expect((await brief()).read_again).toEqual(lost)
  expect(await report({ done })).toMatchObject({ reason: "pages-not-handed-in", missing: lost })
  const [, sameTurn] = await turn(page(capture, 1), { op: "report", done })
  expect([sameTurn.missing, await status()]).toEqual([lost, "open"])
  expect(await report({ done })).toMatchObject({ ok: true, read_again: [] })
  compact()
  expect([(await brief()).read_again, await status()]).toEqual([[], "completed"])
}))

test("state survives a round saved as not full, pages its findings and returns one record; a drifted workspace is not handed out", () => withReview(async review => {
  await review.plan()
  await review.workspace("acquire")
  const { brief, read, report } = review.reviewer("plain/std")
  expect((await read()).workspace).toMatchObject({ kind: "in-place", path: review.repo.root })
  for (let index = 0; index < 120; index++) await report({ findings: [{ ...finding, line_start: index + 1, title: "x".repeat(200) }] })
  await report({ done })
  const { pages } = await review.state(), last = (await review.state({ page: pages })).rows.at(-1)
  expect([pages > 1, last.id]).toEqual([true, "logic-standards-plain-std-120"])
  expect(await review.state({ id: last.id })).toMatchObject({ severity: 3, finding: { body: finding.body, line_start: 120 } })
  expect(await review.state({ id: "plain/std" })).toMatchObject({ reports: [{ done }] })
  const partial = await review.seal()
  expect(partial.coverage).toContain("unit-not-covered:plain/sec:no-delivery")
  const sealed = (generation_id: string) => ({ phase: "sealed", sealed: { round: 1, generation_id } }), late = review.reviewer("plain/sec")
  expect(await review.state()).toMatchObject(sealed(partial.generation_id))
  await late.read()
  expect(await late.report({ done })).toMatchObject({ ok: true })
  expect([await partial.again(), await review.state()]).toMatchObject([{ state: "recovered", generation_id: partial.generation_id }, sealed(partial.generation_id)])
  let revised: Value = partial
  for (const text of ["Edited.", "Edited again."]) {
    revised = await review.revise(revised, text)
    expect(await review.state()).toMatchObject(sealed(revised.generation_id))
  }
  await review.state({ retry: ["plain/std"] })
  expect((await review.state()).phase).toBe("reviewing")
  fs.writeFileSync(join(review.repo.root, "a.ts"), "drift\n")
  expect((await brief()).workspace).toBeNull()
}), 30_000)

test("reports go first: with a release, with a failed release and with a later capture", () => withReview(async review => {
  await review.plan()
  await review.workspace("acquire")
  const { brief, report } = review.reviewer("plain/std"), parent = join(cacheRoot(), repositoryKey(review.repo.root)), root = join(parent, fs.readdirSync(parent)[0]), old = join(parent, "e".repeat(64)), owner = join(old, "owner.json")
  await brief(); await report({ findings: [finding] })
  fs.cpSync(root, old, { recursive: true })
  fs.writeFileSync(owner, JSON.stringify({ ...JSON.parse(fs.readFileSync(owner, "utf8")), runKey: "e".repeat(64), created: "2020-01-01T00:00:00.000Z" }))
  await review.pr({ op: "capture", mode: "local", name: "project", runId: review.runId })
  expect([fs.existsSync(old), fs.existsSync(join(root, "reports"))]).toEqual([false, true])
  fs.mkdirSync(join(root, "snapshots", "stray"), { recursive: true, mode: 0o700 })
  expect((await review.workspace("release")).ok).toBe(false)
  expect([(await report({ findings: [finding] })).reason, fs.existsSync(join(root, "reports"))]).toEqual(["run-closed", false])
  fs.rmdirSync(join(root, "snapshots", "stray"))
  expect(await review.workspace("release")).toMatchObject({ ok: true })
  expect(fs.existsSync(root)).toBe(false)
}))
