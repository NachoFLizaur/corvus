import { expect, test } from "bun:test"
import * as fs from "node:fs"
import { join } from "node:path"
import { acquire } from "../review-lock"
import { createPersistExecutor } from "../review-persist"
import { splitReview } from "../review-split"
import { cacheRoot, locateIdentityArea, repositoryKey } from "../review-run-area"
import { done, finding, presented, shownAs, unfinished, withReview, type Value } from "./fixtures/review-reviewer"

test("a review of two LOCAL views seals full from briefs, reads and reports alone", () => withReview(async review => {
  expect(await review.state()).toMatchObject({ phase: "planning", run_id: review.runId, evidence_id: review.evidence_id, rows: [] })
  const exclusions = [{ pattern: "docs/**", dimensions: ["security"] }], config = { path_rules: [{ pattern: "docs/**", skip_passes: ["security", "conventions"] }] }
  const { dispatch } = await review.plan({ exclusions })
  expect(dispatch.map((line: Value) => [line.unit, line.agent])).toEqual([["plain/std", "pr-code-reviewer"], ["plain/sec", "security-reviewer"], ["v3/security", "security-reviewer"], ["v3/m001", "pr-code-reviewer"], ["v3/q001", "security-reviewer"]])
  expect(await review.unit("plain/std")).toMatchObject({ status: "not-started", dispatch: dispatch[0] })
  for (const { unit } of dispatch) {
    const { read, report } = review.reviewer(unit), brief = await read()
    expect(brief).toMatchObject({ focus: unit === "v3/q001" ? "R1: the value must be kept." : null, exclusions, context_path: null, notes: [] })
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
  for (const change of [{ config: {} }, { evidence: { unavailable: "evidence-absent" } }]) expect(await full.again(change)).toMatchObject({ ok: false, reason: "attempt-already-published" })
  await review.reviewer("v3/m001").report({ done: { ...done, unfinished: [{ axis: "standards", dimension: "conventions", files: ["a.ts"], reason: "No rules found." }] } })
  await review.decide({ drop: [{ reason: "suppressed", ids: ["logic-standards-plain-std-001"] }] })
  expect(await review.unit("v3/m001")).toMatchObject({ status: "open", unfinished: [{ axis: "standards", dimension: "conventions", files: ["a.ts"], reason: "No rules found." }] })
  expect((await review.seal({ config })).coverage).toContain('unit-not-completed:["v3","m001","standards","conventions"]')
}, true), 30_000)

test("the units' rows follow from their ids and the enabled checks, and the seal asks for the same ones", () => withReview(async review => {
  // Security rows for the general checks would hand them to a reviewer that never does them.
  const { dispatch } = await review.plan({ unit_plan: [["plain", "sec", "standards", "architecture", "correctness", "conventions"]], passes: { security: false }, groups: { m001: ["a.ts#*", "b.ts#*"] }, focus: {} })
  expect(dispatch.map((line: Value) => line.unit)).toEqual(["plain/std", "v3/m001"])
  for (const { unit } of dispatch) {
    const { read, report } = review.reviewer(unit)
    expect((await read()).dimensions).toEqual({ standards: ["architecture", "correctness", "conventions"], spec: [] })
    await report({ done })
  }
  expect(await review.seal({ config: { passes: { security: false } } })).toMatchObject({ full: true, coverage: [] })
  expect(await review.seal()).toMatchObject({ full: false, coverage: ["reduced-scope"] })
}))

test("a plan needs its own run's lock, keeps every requirement and holds only once written", () => withReview(async review => {
  const { path } = await review.plan(), focus = { q001: "Another requirement." }, lock = (op: string, runId: string) => review.call("corvus_review_lock", { op, reviewRoot: review.reviewRoot, runId, ...(op === "release" ? { mode: "delete" } : {}) })
  await lock("release", review.runId); await lock("acquire", "stranger")
  expect(await review.plan({ focus })).toMatchObject({ ok: false, reason: "not-lock-owner" })
  expect([(await review.state()).phase, fs.existsSync(path)]).toEqual(["reviewing", true])
  await lock("release", "stranger"); await lock("acquire", review.runId)
  // Another run takes the lock by force while the plan file is being installed.
  const persist = createPersistExecutor(join(review.repo.root, ".corvus"), { stateDirectory: review.repo.root, fs: { ...fs, renameSync: (from, to) => { fs.renameSync(from, to); acquire({ reviewRoot: review.reviewRoot, runId: "stranger", force: true }, { reviewStateRoot: join(review.repo.root, ".corvus") }) } } })
  expect(JSON.parse(persist({ op: "write_meta", reviewRoot: review.reviewRoot, headSha: review.captured.evidence.code_head, name: "unit-plan.yaml", meta: { evidence_id: review.evidence_id, groups: {}, final: true } }, "corvus-review"))).toMatchObject({ ok: false, reason: "not-lock-owner" })
  expect((await review.state()).phase).toBe("planning")
  await lock("release", "stranger"); await lock("acquire", review.runId)
  for (const selectors of [[], ["gone.ts#*"]]) expect(await review.plan({ groups: { q001: selectors } })).toMatchObject({ ok: false, reason: "plan-incomplete", items: expect.arrayContaining([expect.objectContaining({ kind: "empty", unit: "q001" })]) })
  fs.chmodSync(join(path, ".."), 0o555)
  try { expect([(await review.plan()).ok, (await review.state()).phase, (await review.seal()).reason]).toEqual([false, "planning", "plan-not-accepted"]) } finally { fs.chmodSync(join(path, ".."), 0o755) }
  await review.plan()
  // Reviewers that return without a brief use up the same three starts.
  expect([(await review.unit("plain/sec", { retry: ["plain/sec"] })).status, (await review.state({ retry: ["plain/sec"] })).ok, (await review.state({ retry: ["plain/sec"] })).reason]).toEqual(["not-started", true, "retry-limit"])
  expect(await review.unit("plain/sec")).toMatchObject({ status: "open", session: null })
  expect((await review.reviewer("plain/sec").brief()).reason).toBe("unit-has-reviewer")
}))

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
  for (const key of ["aliases", "aliases_omitted", "incomplete_units", "incomplete_units_omitted", "sampled", "reduced_scope", "coverage_gaps", "ledger_limitation"]) expect((await review.seal({ [key]: [] })).reason).toBe("invalid-arguments")
}))

test("an interrupted reviewer keeps its findings, the newest finished one counts, and a new plan voids or removes units", () => withReview(async review => {
  await review.plan()
  const [first, second, third] = ["first", "second", "third"].map(session => review.reviewer("plain/std", session)), id = "logic-standards-plain-std-001"
  await first.read(); await first.report({ findings: [finding] })
  expect(await review.state()).toMatchObject({ phase: "reviewing", rows: expect.arrayContaining([expect.objectContaining({ unit: "plain/std", status: "open" }), expect.objectContaining({ id, session_finished: false, replaced: false })]) })
  expect(await review.unit("plain/std", { retry: ["plain/std"] })).toMatchObject({ status: "not-started" })
  await second.read(); await second.report({ findings: [finding], done })
  expect(await review.unit("plain/std")).toMatchObject({ status: "completed", session: "second", findings: 2 })
  await review.state({ retry: ["plain/std"] }); await third.read()
  expect(await review.unit("plain/std")).toMatchObject({ status: "completed", session: "second", retrying: "third" })
  await third.report(unfinished("conventions", "b.ts"))
  expect(await review.unit("plain/std")).toMatchObject({ status: "open", session: "third", unfinished: [{ dimension: "conventions" }], findings: 2 })
  expect((await review.state()).rows.filter((row: Value) => row.id).map((row: Value) => [row.session, row.session_finished, row.replaced])).toEqual([["first", false, true], ["second", true, true]])
  expect((await review.state({ retry: ["plain/std"] })).reason).toBe("retry-limit")
  await review.plan({ passes: { conventions: false } })
  await third.report({ done })
  expect(await review.unit("plain/std")).toMatchObject({ status: "open", findings: 2 })
  await third.brief(); await third.report({ done })
  expect((await review.unit("plain/std")).status).toBe("completed")
  const extra = review.reviewer("v3/m001")
  await extra.read(); await extra.report({ findings: [finding], done: { ...done, summary: "Earlier." } }); await extra.report({ done })
  await review.plan({ groups: { q001: ["a.ts#*"] } })
  expect((await review.state()).rows.at(-1)).toMatchObject({ id: "logic-standards-v3-m001-001", unit: "v3/m001", unit_removed: true })
  expect((await review.state({ id: "reports" })).reports.slice(3)).toEqual([{ unit: "v3/m001", session: "child-v3/m001", settled: false, done }])
  expect(await review.state({ id: "logic-standards-v3-m001-001" })).toMatchObject({ ok: true, finding })
}))

test("findings and reports come in full pages, each row once, also in long text and with a unit open after its last retry", () => withReview(async review => {
  await review.plan()
  const pagesOf = async (id: string) => {
    const { pages } = await review.state({ id })
    expect((await review.state({ id, page: pages + 1 })).reason).toBe("page-out-of-range")
    return Promise.all(Array.from({ length: pages }, (_, index) => review.state({ id, page: index + 1 })))
  }
  for (const id of ["findings", "reports"]) expect(await pagesOf(id)).toMatchObject([{ ok: true, total: 0, [id]: [], page: 1, pages: 1 }])
  const [first, second, third] = ["first", "second", "third"].map(session => review.reviewer("plain/std", session))
  // As long as one `report` call may be.
  const longest = (make: (text: string) => Value) => make("規".repeat(6_000 - JSON.stringify({ op: "report", unit: "plain/std", evidence_id: review.evidence_id, ...make("") }).length))
  await first.read()
  for (const line_start of [1, 2, 3]) expect((await first.report(longest(text => ({ findings: [{ ...finding, line_start, body: text.slice(0, 3_000), suggestion: text.slice(3_000) }] })))).ok).toBe(true)
  await review.state({ retry: ["plain/std"] })
  const last = longest(text => ({ done: { ...unfinished("conventions", "b.ts").done, summary: text.slice(0, 2_000), limitations: [text.slice(2_000, 3_000), text.slice(3_000, 4_000)], probes: [text.slice(4_000, 5_000), text.slice(5_000)] } }))
  await second.read(); await second.report({ findings: [finding] }); expect((await second.report(last)).ok).toBe(true)
  await review.state({ retry: ["plain/std"] }); await third.read(); await third.report({ findings: [finding] })
  expect((await review.state({ retry: ["plain/std"] })).reason).toBe("retry-limit")
  await review.decide({ drop: [{ reason: "not-confirmed", ids: ["logic-standards-plain-std-001"], note: "Kept elsewhere." }] })
  const { phase, rows } = await review.state(), pages = await pagesOf("findings"), found = pages.flatMap(page => page.findings), index = rows.filter((row: Value) => row.id)
  expect([phase, pages.length > 1, pages.every(page => page.total === 5 && page.undecided === 3)]).toEqual(["reviewing", true, true])
  expect(found.map(row => row.id)).toEqual(index.map((row: Value) => row.id))
  for (const [at, { label, confidence, place, title, origin, ...marks }] of index.entries()) {
    const { ok, run_id, evidence_id, untrusted, api_calls, ...single } = await review.state({ id: marks.id })
    expect(found[at]).toEqual({ ...single, ...marks })
  }
  expect((await pagesOf("reports")).flatMap(page => page.reports)).toEqual([["first", null], ["second", last.done], ["third", null]].map(([session, done]) => ({ unit: "plain/std", session, settled: session === "second", done })))
}))

const note = (kind: string, path: string | null = null, text = `${kind} of ${path}`) => ({ kind, path, text })

test("each unit gets the notes that concern its checks and files, and only the gatherer's kinds come from the gatherer", () => withReview(async review => {
  const gathered = [note("convention"), note("convention", "b.ts"), note("file", "a.ts"), note("file", "b.ts"), note("earlier", "a.ts")]
  const configured = [note("rule"), note("rule", "a.ts"), note("elevated", "auth/**"), note("advisory", "b.ts"), note("fact"), note("file", "gone.ts")]
  expect(await review.notes(gathered, "pr-context-gatherer")).toMatchObject({ ok: true, added: 5, unmatched: [] })
  expect(await review.notes([gathered[0], configured[0]], "pr-context-gatherer")).toMatchObject({ ok: false, reason: "invalid-field", field: "notes[1].kind" })
  expect(await review.notes([...configured, gathered[0], configured[0]])).toMatchObject({ ok: true, added: 6, stored: 11, unmatched: ["gone.ts"] })
  await review.plan({ groups: { m001: ["b.ts#*"], m002: ["a.ts#*"], q001: ["a.ts#*"] } })
  const [all, onB, fileA, fileB, earlier] = gathered, [rule, ruleA, elevated, advisory, fact] = configured
  for (const [unit, expected] of [
    ["plain/std", [all, onB, fileA, fileB, earlier, rule, ruleA, fact]],
    ["v3/m001", [all, onB, fileB, rule, fact]],
    ["v3/m002", [all, fileA, earlier, rule, ruleA, fact]],
    ["v3/security", [fileA, fileB, earlier, elevated, advisory, fact]],
    ["v3/q001", [fileA, earlier, elevated, fact]],
  ] as const) expect((await review.reviewer(unit).brief()).notes, unit).toEqual(expected)
  expect((await review.state({ id: "notes" })).notes).toEqual([...gathered, ...configured])
}, true))

test("only the main session's own notes open the way to a plan, and an empty list is enough", () => withReview(async review => {
  await review.notes([note("file", "a.ts")], "pr-context-gatherer")
  expect((await review.state()).next).toContain("`notes`")
  expect([(await review.plan()).reason, (await review.state()).phase]).toEqual(["notes-missing", "planning"])
  expect(await review.notes()).toMatchObject({ ok: true, added: 0, stored: 1 })
  expect((await review.plan()).ok).toBe(true)
}, false, false))

test("a run begun by 0.12.0 goes on after a notes call, and its leftover file does no harm", () => withReview(async review => {
  const { dispatch } = await review.plan(), area = locateIdentityArea(review.repo.root, review.evidence_id)!
  const { read, report, brief } = review.reviewer("plain/std"), id = "logic-standards-plain-std-001"
  for (const { unit } of dispatch) if (unit !== "plain/std") await review.finish(unit)
  await read()
  fs.rmSync(join(area.root, "reports/notes"), { recursive: true })
  fs.writeFileSync(join(review.repo.root, ".corvus", review.reviewRoot, "review-input.json"), "{")
  expect((await report({ findings: [finding] })).ok).toBe(true)
  expect([(await brief()).reason, (await review.reviewer("plain/sec").brief()).reason]).toEqual(["notes-missing", "notes-missing"])
  await report({ done })
  const sealing = await review.seal({}, [id])
  expect(sealing.reason).toBe("notes-missing")
  await review.notes(); await review.decide({ present: [id] })
  expect((await brief()).handed_in).toEqual([{ id, title: finding.title }])
  const path = join(review.repo.root, ".corvus", review.reviewRoot, "candidate.json"), staged = fs.readFileSync(path), saved = await sealing.again()
  expect(saved).toMatchObject({ full: true, round: 1 })
  expect([saved.candidate_refreshed, fs.readFileSync(path)]).toEqual([undefined, staged])
}))

test("a brief comes in pages, only its first page gives the unit to a session, and a late note voids nothing", () => withReview(async review => {
  const texts = Array.from({ length: 40 }, (_, index) => note("fact", null, `${index} `.padEnd(1_000, "x")))
  for (let index = 0; index < 40; index += 5) await review.notes(texts.slice(index, index + 5))
  await review.plan()
  const { read, brief, report } = review.reviewer("plain/std"), other = review.reviewer("plain/std", "other")
  expect([(await other.brief(2)).reason, (await review.unit("plain/std")).status]).toEqual(["brief-required", "not-started"])
  const { pages, notes, unit } = await read(), rest = await Promise.all(Array.from({ length: pages - 1 }, (_, index) => brief(index + 2)))
  expect([pages > 1, rest.every(page => page.unit === unit), [notes, ...rest.map(page => page.notes)].flat()]).toEqual([true, true, texts])
  expect([(await brief(pages + 1)).reason, (await brief(0.5)).reason]).toEqual(["page-out-of-range", "invalid-input:page"])
  expect((await review.state({ id: "notes", page: 2 })).notes.length).toBeGreaterThan(0)
  await review.plan({ passes: { conventions: false } })
  await brief(2); await report({ done })
  expect((await review.unit("plain/std")).status).toBe("open")
  await brief(); await report({ done }); await review.notes([note("fact", null, "Late.")])
  expect((await review.unit("plain/std")).status).toBe("completed")
}))

test("notes are bounded, stored whole or not at all, and file notes leave room for the other kinds", () => withReview(async review => {
  const files = (from: number, count: number) => Array.from({ length: count }, (_, index) => note("file", "a.ts", `${from + index}`))
  expect((await review.pr({ op: "notes", evidence_id: review.evidence_id })).reason).toBe("invalid-field")
  for (const refused of [files(0, 51), [note("fact"), note("unit")]]) expect((await review.notes(refused)).reason).toBe("invalid-field")
  expect((await review.notes(Array(6).fill(note("fact", null, "x".repeat(1_000))))).reason).toBe("notes-too-large")
  expect((await review.notes([note("rule", null, "x".repeat(4_001))])).reason).toBe("invalid-field")
  for (let from = 0; from < 500; from += 50) await review.notes(files(from, 50))
  expect(await review.notes([note("rule"), ...files(500, 1)])).toMatchObject({ reason: "too-many-notes", field: "file" })
  expect(await review.notes([note("rule", null, "規".repeat(4_000)), ...files(0, 1)])).toMatchObject({ ok: true, added: 1, stored: 501 })
  expect((await review.pr({ op: "notes", evidence_id: "f".repeat(64), notes: [] })).reason).toBe("evidence-unknown")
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
  for (let index = 0; index < 200; index++) await report({ findings: [{ ...finding, line_start: index + 1, title: "x".repeat(200) }] })
  expect((await report({ findings: [finding] })).reason).toBe("too-many-findings")
  await report({ done })
  const { pages } = await review.state(), last = (await review.state({ page: pages })).rows.at(-1)
  expect([pages > 1, last.id]).toEqual([true, "logic-standards-plain-std-200"])
  expect(await review.state({ id: last.id })).toMatchObject({ severity: 3, finding: { body: finding.body, line_start: 200 } })
  expect(await review.state({ id: "plain/std" })).toMatchObject({ reports: [{ done }] })
  const all = Array.from({ length: 200 }, (_, index) => `logic-standards-plain-std-${`${index + 1}`.padStart(3, "0")}`)
  for (let index = 0; index < 200; index += 50) await review.decide({ drop: [{ reason: "below-threshold", ids: all.slice(index, index + 50) }] })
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
  expect([(await partial.again()).reason, (await review.state()).phase]).toEqual(["attempt-already-published", "reviewing"])
  fs.writeFileSync(join(review.repo.root, "a.ts"), "drift\n")
  expect((await brief()).workspace).toBeNull()
  const next = review.reviewer("plain/std", "next")
  await next.brief()
  expect(await next.report({ findings: [finding] })).toMatchObject({ ok: true, ids: ["logic-standards-plain-std-201"] })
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
  fs.mkdirSync(join(root, "reports-closed"))
  expect([(await review.workspace("release")).ok, fs.existsSync(join(root, "reports"))]).toEqual([false, false])
  fs.rmdirSync(join(root, "reports-closed"))
  await review.notes(); await brief(); await report({ findings: [finding] })
  fs.mkdirSync(join(root, "snapshots", "stray"), { recursive: true, mode: 0o700 })
  expect((await review.workspace("release")).ok).toBe(false)
  for (const refused of [await report({ findings: [finding] }), await review.notes(), await review.decide({})]) expect(refused.reason).toBe("run-closed")
  expect(fs.existsSync(join(root, "reports"))).toBe(false)
  fs.rmdirSync(join(root, "snapshots", "stray"))
  expect(await review.workspace("release")).toMatchObject({ ok: true })
  expect(fs.existsSync(root)).toBe(false)
}))

test.each([true, false])("the cleanup closes an old run whose folder a snapshot keeps; saved before: %s", saved => withReview(async review => {
  const { evidence_id } = review, { root } = locateIdentityArea(review.repo.root, evidence_id)!, owner = join(root, "owner.json")
  const state = (args: Value = {}) => review.state({ evidence_id, ...args })
  await review.workspace("acquire", "isolated"); await review.plan()
  const { read, report, brief } = review.reviewer("plain/std"), seal = saved ? await review.seal() : undefined
  await read(); await report({ findings: [finding], done })
  fs.writeFileSync(owner, JSON.stringify({ ...JSON.parse(fs.readFileSync(owner, "utf8")), created: "2020-01-01T00:00:00.000Z" }))
  await review.pr({ op: "capture", mode: "local", name: "project", runId: "later" })
  expect([fs.existsSync(root), fs.existsSync(join(root, "reports"))]).toEqual([true, false])
  for (const refused of [report({ done }), brief(), review.notes(), review.decide({ present: ["logic-standards-plain-std-001"] }), review.plan(),
    state({ retry: ["plain/std"] }), state({ id: "notes" }), state({ id: "findings" }), state({ id: "reports" })]) expect((await refused).reason).toBe("run-closed")
  expect(await state()).toMatchObject(seal ? { phase: "sealed", sealed: { generation_id: seal.generation_id } } : { ok: false, reason: "run-closed" })
  if (seal) expect(await seal.again()).toMatchObject({ state: "recovered", generation_id: seal.generation_id })
  expect((await review.seal()).reason).toBe("run-closed")
  expect(await review.workspace("release")).toMatchObject({ ok: true })
}))

test("an unfinished row names files of the unit, and anything else is refused whole and belongs in limitations", () => withReview(async review => {
  await review.plan({ groups: { m001: ["b.ts#*"], m002: ["a.ts#*"], q001: ["a.ts#*"] } })
  const { read, report } = review.reviewer("v3/m002"), row = { axis: "standards", dimension: "correctness", reason: "The schema was not at hand." }
  await read()
  for (const extra of [{}, { files: [] }, { files: ["b.ts"] }, { files: ["a.ts", "gone.ts"] }])
    expect(await report({ findings: [finding], done: { ...done, unfinished: [{ ...row, ...extra }] } }))
      .toMatchObject({ ok: false, reason: "invalid-field", expected: expect.stringContaining("limitations") })
  expect(await review.unit("v3/m002")).toMatchObject({ status: "open", findings: 0 })
  expect((await report({ done: { ...done, limitations: [row.reason] } })).ok).toBe(true)
  expect((await review.unit("v3/m002")).status).toBe("completed")
}, true))

const distinct = (count: number, extra: Value = {}) => Array.from({ length: count }, (_, index) => ({ ...finding, title: `Finding ${index}`, ...extra }))
const fates = async (review: { state: () => Promise<Value> }) => Object.fromEntries((await review.state()).rows.filter((row: Value) => row.id)
  .map((row: Value) => [row.id, [row.decision, row.reason, row.into].filter(Boolean).join(" ")]))

test("a fresh session sees every decision: the newest wins, chains end at one finding, only present revives a dropped one", () => withReview(async review => {
  await review.plan()
  const [a, b, c, d, e] = await review.finish("plain/std", distinct(5))
  expect(await review.decide({ present: [], merge: [], drop: [] })).toEqual({ ok: true, undecided: 5, ids: [a, b, c, d, e], api_calls: 0 })
  expect(await review.decide({ merge: [{ into: b, ids: [a, a] }] })).toMatchObject({ undecided: 3 })
  await review.decide({ merge: [{ into: c, ids: [b] }] })
  expect(await fates(review)).toEqual({ [a]: `merged ${c}`, [b]: `merged ${c}`, [c]: "presented", [d]: "none", [e]: "none" })
  await review.decide({ drop: [{ reason: "suppressed", ids: [c], note: "Known." }] }); await review.decide({ merge: [{ into: c, ids: [d] }] })
  const dropped = `dropped suppressed ${c}`
  expect(await fates(review)).toEqual({ [a]: dropped, [b]: dropped, [c]: "dropped suppressed", [d]: dropped, [e]: "none" })
  for (const [args, reason, ids] of [
    [{ merge: [{ into: a, ids: [c] }] }, "decision-conflict", [a, b, c, d]],
    [{ merge: [{ into: e, ids: [e] }] }, "decision-conflict", [e]],
    [{ merge: [{ into: e, ids: [c, d] }] }, "decision-conflict", [c, d]],
    [{ present: [e], drop: [{ reason: "suppressed", ids: [e] }] }, "decision-conflict", [e]],
    [{ present: [e, "logic-standards-plain-std-099"] }, "id-unknown", ["logic-standards-plain-std-099"]],
  ] as const) expect(await review.decide(args)).toMatchObject({ ok: false, reason, ids })
  for (const bad of [{ merge: [{ into: a, ids: [] }] }, { drop: [{ reason: "x", ids: [a] }] }]) expect((await review.decide(bad)).reason).toBe("invalid-field")
  expect(await review.decide({ present: [c, e] })).toMatchObject({ undecided: 0 })
  expect(await fates(review)).toEqual({ [a]: `merged ${c}`, [b]: `merged ${c}`, [c]: "presented", [d]: `merged ${c}`, [e]: "presented" })
  const rows = [50, 50, 50, 20].map(count => ({ reason: "suppressed", ids: Array(count).fill(e) }))
  const sized = (note: string) => ({ drop: [...rows, { reason: "suppressed", ids: [d], note }] })
  const room = 6_000 - JSON.stringify({ op: "decide", evidence_id: review.evidence_id, ...sized("") }).length
  expect([(await review.decide(sized("x".repeat(room + 1)))).reason, (await review.decide(sized("x".repeat(room)))).ok]).toEqual(["decide-too-large", true])
  const merge = (into: string) => review.decide({ merge: [{ into, ids: [e] }] }) // d and e are dropped now, c is shown.
  expect([(await merge(d)).ok, (await merge(d)).ok, (await merge(c)).ids]).toEqual([true, true, [e]])
  expect([(await review.decide({ present: [e] })).ok, (await merge(c)).ok, (await fates(review))[e]]).toEqual([true, true, `merged ${c}`])
}))

test("only findings equal in every field share a decision, also late ones, and a corrected merge reopens its first target", () => withReview(async review => {
  await review.plan()
  const rows = distinct(5, { label: "minor", confidence: 0.3 }), late = review.reviewer("v3/m001")
  const [low, shown, c, d, gone] = await review.finish("plain/std", rows)
  await review.decide({ present: [shown], drop: [{ reason: "low-confidence", ids: [low] }, { reason: "removed-by-user", ids: [gone] }] })
  await late.read()
  const [copy, removed, major, sure, other] = (await late.report({ done, findings: [
    { ...rows[0], line_end: 1, suggestion: null },
    rows[4],
    { ...rows[0], label: "major" },
    { ...rows[0], confidence: 0.9 },
    { ...rows[1], label: "major" },
  ] })).ids
  expect(await fates(review)).toEqual({ [low]: "dropped low-confidence", [shown]: "presented", [c]: "none", [d]: "none", [gone]: "dropped removed-by-user",
    [copy]: `dropped low-confidence ${low}`, [removed]: `dropped removed-by-user ${gone}`, [major]: "none", [sure]: "none", [other]: "none" })
  expect(await review.decide({ merge: [{ into: c, ids: [other, major] }] })).toMatchObject({ undecided: 2, ids: [d, sure] })
  expect(await review.decide({ merge: [{ into: d, ids: [other, major] }] })).toMatchObject({ undecided: 2, ids: [c, sure] })
  expect(await fates(review)).toMatchObject({ [low]: "dropped low-confidence", [shown]: "presented", [d]: "presented", [other]: `merged ${d}` })
  expect(await review.seal({}, [shown, d])).toMatchObject({ ok: false, reason: "findings-undecided", total: 2, ids: [c, sure] })
}))

test("a seal names each disagreement in turn, then takes more than 64 aliases, and a later decision leaves the round alone", () => withReview(async review => {
  const { dispatch } = await review.plan(), ids: string[] = []
  for (const { unit } of dispatch) ids.push(...await review.finish(unit, unit === "plain/std" ? distinct(71) : []))
  await review.plan({ groups: { q001: [] } })
  const [shown, dropped, late, ...merged] = ids, unknown = "logic-standards-plain-std-099", sealing = await review.seal({}, [dropped, unknown])
  expect(sealing.reason).toBe("plan-not-accepted")
  await review.plan()
  expect(await sealing.again()).toMatchObject({ ok: false, reason: "findings-undecided", total: 71, ids: ids.slice(0, 50) })
  const merge = [{ into: shown, ids: merged.slice(0, 50) }, { into: shown, ids: merged.slice(50) }]
  await review.decide({ present: [shown], merge, drop: [{ reason: "not-confirmed", ids: [dropped] }] })
  await review.decide({ present: [late] })
  expect(await sealing.again()).toMatchObject({ reason: "presented-finding-missing", total: 2, ids: [shown, late] })
  expect(await sealing.again({}, [...ids.slice(0, 4), unknown])).toMatchObject({ reason: "merged-or-dropped-finding-shown", ids: [dropped, merged[0]] })
  expect(await sealing.again({}, [shown, late, unknown])).toMatchObject({ reason: "unreported-finding-shown", ids: [unknown] })
  const full = await sealing.again({}, [shown, late])
  const key = { op: "read_generation", reviewRoot: review.reviewRoot, name: "project", pr: null, branch: "main", code_head: review.captured.evidence.code_head }
  expect(full).toMatchObject({ ok: true, state: "published", round: 1, full: true, coverage: [] })
  let controls = ""
  for (let part = 0, parts = 1; part < parts; part++) {
    const page = await review.call("corvus_review_persist", { ...key, generation_id: full.generation_id, field: "controls", part })
    controls += page.text
    parts = page.parts
  }
  expect(JSON.parse(controls).analysis.aliases).toHaveLength(68)
  await review.decide({ drop: [{ reason: "removed-by-user", ids: [shown] }] })
  expect([(await review.state()).phase, await sealing.again()]).toMatchObject(["sealed", { state: "recovered", generation_id: full.generation_id }])
}), 30_000)

test("the first save lists every merged finding under the shown one, and a later save keeps the user's text", () => withReview(async review => {
  await review.plan()
  const cause = { ...finding, file: "b.ts", line_start: 4, line_end: 9, title: "Empty  input\nfails" }, id = "logic-standards-plain-std-001"
  const [shown, inline, next, linked, merged, special, other, again] = await review.finish("plain/std", [...distinct(3), cause, { ...finding, line_start: 2, line_end: 2, title: "Second cause" },
    { ...finding, line_start: 3, title: `Read \`<input>\` as <input>, see ${id}` }, { ...finding, file: "a`b.ts", title: "Odd path" }, { ...finding, file: "a`b.ts", title: "Odd path", label: "minor" }])
  const [spec] = await review.finish("plain/sec", [{ ...finding, axis: "spec", title: "Requirement lost" }])
  await review.finish("v3/m001", [cause]) // An exact duplicate adds no line.
  await review.decide({ present: [shown, inline, next], merge: [{ into: merged, ids: [linked] }, { into: shown, ids: [merged, spec] }, { into: inline, ids: [special, other, again] }] })
  const start = `${"text\n\n".repeat(8_000)}${presented(shown)}\nIt also breaks b.ts:4-9.\nAlso at: a.ts:2\n<!--\n- \`a.ts:2\`: Second cause\n-->\n\`\`\`suggestion\n- \`a.ts:1\`: Requirement lost\n\`\`\`\n<details>\nMore\n</details>\n`
  const end = `\n${presented(next)}\n- \`b.ts:4-9\`: Empty input fails\n\n## Review limits\nNone.`
  const list = "\nAlso reported:\n- `b.ts:4-9`: Empty input fails\n- `a.ts:2`: Second cause\n- `a.ts:1`: Requirement lost\n"
  const comment = (body: string) => [{ path: "a.ts", line: 1, side: "RIGHT", body: `${presented(inline)}${body}` }]
  const inlineList = "\n\nAlso reported:\n- `a.ts:3`: Read `<input>` as &lt;input>, see another finding\n- ``a`b.ts:1``: Odd path"
  const root = join(review.repo.root, ".corvus", review.reviewRoot), staged = () => fs.readFileSync(join(root, "candidate.json"), "utf8")
  const saved = ({ generation_id }: Value) => fs.readFileSync(join(root, fs.readdirSync(root, { recursive: true }).map(String).find(path => path.endsWith(`${generation_id}/candidate.json`))!), "utf8")
  const sealing = await review.seal()
  await review.candidate(1, start + end, comment(""))
  const first = await sealing.again(), text = staged(), { body, comments } = JSON.parse(text)
  expect(body.slice(body.indexOf("\n\n") + 2)).toBe(start + list + end)
  expect(comments).toEqual(comment(inlineList))
  expect([first.counts.standards.major, first.counts.spec.major]).toEqual([3, 0])
  expect([saved(first), first.candidate_refreshed.to]).toEqual([text, first.inputs.candidate])
  const parts = splitReview(JSON.parse(text)), posted = parts.flatMap(part => [part.body, ...part.comments.map(row => row.body)]).join("\n")
  expect([parts.length > 1, `${list}${inlineList}`.split("\n").every(line => posted.includes(line))]).toEqual([true, true])
  const repeated = await sealing.again()
  expect([repeated.state, repeated.candidate_refreshed, staged()]).toEqual(["recovered", undefined, text])
  const edited = list.replace("- `a.ts:2`: Second cause\n", "").replace("Requirement lost", "Reworded"), revised = await review.revise(first, start + edited + end, comment(""))
  const user = JSON.parse(staged())
  expect([revised.revision, revised.candidate_refreshed, saved(revised)]).toEqual([2, undefined, staged()])
  expect([user.body.endsWith(start + edited + end), user.comments]).toEqual([true, comment("")])
}), 30_000)

const APPROVED = { config: { action_override: "APPROVE" } }, was = (file: string, line_start: number, extra: Value = {}) => ({ ...finding, origin: "pre-existing", file, line_start, ...extra })
// Title, stored findings with the shown one first, shown label, origin line shown; then expected: on the base, clean, approved.
const ORIGINS: [string, Value[], string, boolean, boolean, boolean, boolean][] = [
  ["base minor", [was("old.ts", 1, { label: "minor" })], "minor", true, true, true, true],
  ["base major", [was("c.ts", 1), was("old.ts", 3)], "major", true, true, true, true],
  ["base critical", [was("old.ts", 1, { label: "critical" })], "critical", true, true, false, false],
  ["unclear major", [was("old.ts", 1, { origin: "unclear" })], "major", true, false, false, false],
  ["introduced major on an unchanged line", [was("old.ts", 1, { origin: "pr-code" })], "major", true, false, false, false],
  ["false claim on an added line", [was("c.ts", 1, { line_end: 2 })], "major", true, false, false, false],
  ["merged pair with different origins", [was("old.ts", 1), was("old.ts", 1, { origin: "review-fix" })], "major", true, false, false, false],
  ["merged copy on an added line", [was("old.ts", 1), was("c.ts", 2)], "major", true, false, false, false],
  ["base major without the line", [was("old.ts", 1)], "major", false, false, false, false],
  ...([["gone.ts", 1], ["from.ts", 1], ["data.bin", 1], ["to.bin", 1], ["b.ts", 9_000], ["dir", 1], ["dir/typo.ts", 1], ["old.ts", 4], ["c.ts", 3]] as const).map(([file, line]): typeof ORIGINS[number] => [`unsettled at ${file}:${line}`, [was(file, line)], "major", true, false, false, false]),
  ["merged copy at a place that is nowhere", [was("old.ts", 1), was("old.ts", 1, { line_end: 4 })], "major", true, false, false, false],
  ["major shown as minor", [was("old.ts", 1, { origin: "pr-code" })], "minor", false, false, true, false],
  ["minor with a merged major", [was("old.ts", 1, { label: "minor" }), was("old.ts", 1, { origin: "pr-code" })], "minor", true, false, true, false],
  ["base critical shown as minor", [was("old.ts", 1, { label: "critical" })], "minor", true, true, true, false],
  ["base major shown as minor", [was("old.ts", 1)], "minor", true, true, true, true],
]
const MOVED = "same line\n".repeat(20), withOrigins = (use: Parameters<typeof withReview>[0], staged = false) => withReview(use, staged, true,
  { "c.ts": "one\ntwo\n", "old.ts": "old\nolder\nlast", "dir/file.ts": "old\n", "gone.ts": "gone\n", "from.ts": MOVED, "data.bin": "\0a", "from.bin": `\0${MOVED}` }, { "c.ts": "one\nTWO\n", "gone.ts": null, "from.ts": null, "to.ts": MOVED, "data.bin": "\0b", "from.bin": null, "to.bin": `\0${MOVED}` })
async function reviewed(review: Parameters<Parameters<typeof withReview>[0]>[0], findings: Value[]) {
  const ids: string[] = []
  for (const { unit } of (await review.plan({ groups: { m001: ["#*"], q001: ["a.ts#*"] } })).dispatch) ids.push(...await review.finish(unit, unit === "plain/std" ? findings : []))
  return ids
}

test("what was on the base neither blocks convergence nor an approval, and only the tool says what was", () => withOrigins(async review => {
  const ids = await reviewed(review, ORIGINS.flatMap(([title, findings]) => findings.map((row, index) => ({ ...row, title: `${title} ${index}` }))))
  await review.decide({ drop: [{ reason: "suppressed", ids }] })
  let before = false
  for (const [index, [title, findings, label, line, onBase, clean, approved]] of ORIGINS.entries()) {
    const [shown, ...merged] = ids.splice(0, findings.length)
    await review.decide({ present: [shown, ...merged] }); if (merged.length) await review.decide({ merge: [{ into: shown, ids: merged }] })
    const sealing = await review.seal()
    const { path } = await review.candidate(index + 1, shownAs(shown, label, line), [], "APPROVE"), text = fs.readFileSync(path, "utf8")
    let saved = await sealing.again()
    if (!approved) {
      const refused = { ok: false, reason: "approval-not-justified", total: 1, ids: [shown], expected: expect.stringContaining("COMMENT") }
      expect([saved, fs.readFileSync(path, "utf8")], title).toMatchObject([refused, text])
      saved = await sealing.again(APPROVED)
      const again = await sealing.again(), revise = (base: Value, config = {}) => review.revise(base, `Edited.\n\n${shownAs(shown, label, line)}`, [], "APPROVE", config), edited = await revise(saved, APPROVED.config)
      expect([edited.revision, again, await revise(saved), await revise(edited)], title).toMatchObject([2, ...[saved, edited, edited].map(({ generation_id }) => ({ ...refused, round: index + 1, generation_id }))])
    }
    expect(saved, title).toMatchObject({ ok: true, state: "published", round: index + 1, complete: true, clean, on_base: onBase ? [shown] : [], converged: before && clean,
      origin_available: true, counts: { total: { [label]: 1 }, by_origin: { on_base: { [label]: Number(onBase) } } } })
    before = clean
    await review.decide({ drop: [{ reason: "suppressed", ids: [shown] }] })
  }
}), 60_000)

test("a revision only loses base findings, is checked again and takes another event only by the override; an unreadable view settles nothing", () => withOrigins(async review => {
  const [id] = await reviewed(review, [was("old.ts", 1)]), text = shownAs(id, "major", true), refused = { ok: false, reason: "approval-not-justified", ids: [id] }
  await review.decide({ present: [id] }); const sealing = await review.seal(); await review.candidate(1, text, [], "APPROVE")
  const first = await review.revise(await sealing.again(), `Edited.\n\n${text}`, [], "APPROVE")
  expect(first).toMatchObject({ revision: 2, on_base: [id], clean: true })
  expect(await review.revise(first, presented(id), [], "APPROVE")).toMatchObject(refused)
  const lost = await review.revise(first, presented(id))
  expect(lost).toMatchObject({ revision: 3, on_base: [], clean: false })
  for (const [event, config] of [["APPROVE", {}], ["REQUEST_CHANGES", APPROVED.config]] as const) expect((await review.revise(lost, text, [], event, config)).reason).toBe("event-action-mismatch")
  const approved = await review.revise(lost, text, [], "APPROVE", APPROVED.config), relabelled = await review.revise(approved, shownAs(id, "minor", true), [], "APPROVE")
  expect([approved, relabelled]).toMatchObject([{ revision: 4, on_base: [], clean: false }, refused])
  const next = await review.seal(), incomplete = { reason: "approval-not-justified", total: 0, ids: [], expected: expect.stringContaining("coverage-invalid") }
  fs.appendFileSync(join(locateIdentityArea(review.repo.root, review.evidence_id)!.root, "captures", review.captured.staged_capture.slice(-32), "patch"), "x")
  await review.candidate(2, text, [], "APPROVE")
  expect(await next.again(APPROVED)).toMatchObject(incomplete)
  await review.candidate(2, text); const saved = await next.again()
  expect(saved).toMatchObject({ ok: true, on_base: [], complete: false, clean: false })
  expect(await review.revise(saved, text, [], "APPROVE", APPROVED.config)).toMatchObject(incomplete)
}, true), 30_000)
