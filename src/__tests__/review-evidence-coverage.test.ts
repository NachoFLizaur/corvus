import { expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { spawnSync } from "node:child_process"
import { chmodSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary } from "../review-evidence-capture"
import { COVERAGE_MAX_ARGUMENT_BYTES, COVERAGE_RECORD_SCHEMA, DELIVERY_MAX_REQUEST_BYTES, readCoverageRecord, readRunCoverage, recordDelivery, validCoverageInput, type CoverageRecord } from "../review-evidence-coverage"
import { canonicalEvidenceJson, sealEvidenceIdentity } from "../review-evidence-identity"
import { captureEvidence, EVIDENCE_RESPONSE_MAX_BYTES } from "../review-evidence-ops"
import { createPrExecutor } from "../review-pr"
import { captureDirectory, createRunArea, locateCapture, newCaptureId, openEvidenceStore, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { createGitRunner, type GitExec } from "../review-git"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
type Fixture = { capture: string; stagedCapture: string; evidenceId: string; root: string
  call: (input: Value, session?: string | null, agent?: string) => Promise<Value>
  deliver: (unit: string, coordinates: string[], session?: string, capture?: string) => Promise<Value[]>
  settle: (...units: Value[]) => Promise<Value>
  run: () => CoverageRecord }

/** Units default to this capture and the `child-<unit>` session that `deliver` uses. */
async function withFixture(verify: (fixture: Fixture) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "mixed.txt": "before\nshared\n", "mode.sh": "echo ok\n", "old.txt": "rename me\n", "binary": Buffer.from([0, 1]) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "mixed.txt": "after\nshared\n", "old.txt": null, "renamed.txt": "rename me\n", "binary": Buffer.from([0, 2]), "large.txt": `${"x".repeat(30000)}\n${"line with valid text\n".repeat(8000)}` })
    for (const name of ["mode.sh", "mixed.txt"]) chmodSync(join(repo.root, name), 0o755)
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const call: Fixture["call"] = async (input, session = "parent", agent = "pr-code-reviewer") =>
        JSON.parse(await createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, ...(session === null ? {} : { sessionId: session }), agent })(input))
      const captured = await call({ op: "capture", mode: "local", name: "project", runId: "coverage", base })
      expect(captured.staged_capture).toBeString()
      const { capture, staged_capture: stagedCapture, evidence_id: evidenceId } = captured
      await verify({ capture, stagedCapture, evidenceId, root: repo.root, call,
        deliver: async (unit, coordinates, session = `child-${unit}`, from = capture) => {
          const input = { op: "evidence", capture: from, coordinates, unit }, first = await call({ ...input, page: 1 }, session)
          expect(first.ok).toBe(true)
          return [first, ...await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 }, session)))]
        },
        settle: async (...units) => {
          const response = await call(coverage(capture, ...units))
          expect(response.ok).toBe(true)
          return response
        },
        run: () => {
          const result = readRunCoverage(repo.root, evidenceId)
          if (!result.ok) throw new Error(result.reason)
          return result.record
        } })
    }))
  } finally { repo.cleanup() }
}
const coverage = (capture: string, ...units: Value[]) => ({ op: "coverage", units: units.map(({ unit, session = `child-${unit}`, coordinates, assigned = [{ capture, coordinates }] }) => ({ unit, ...(session ? { session } : {}), assigned })) })

function expectedRun(record: CoverageRecord) {
  return { coverage_id: record.coverage_id, totals: record.totals, captures: record.captures.map(({ evidence_id, uncovered, excluded, ...capture }) => {
    const uncovered_by_reason = { "not-covered": 0, "base-side-uncovered": 0, "head-side-uncovered": 0, unavailable: 0, limitation: 0 }
    for (const row of uncovered) uncovered_by_reason[row.reason]++
    return { ...capture, uncovered_by_reason, limitation: capture.source === "api-bracketed" ? "api-bracketed" : null }
  }) }
}

function areaRoot(root: string, capture: string): string {
  const located = locateCapture(root, capture)
  if (!located.ok) throw new Error(located.reason)
  return located.area.root
}

async function apiCapture(root: string, runId: string): Promise<{ capture: string; evidenceId: string }> {
  const area = createRunArea(root, runId), capture = newCaptureId(area), directory = captureDirectory(area, capture), head = "a".repeat(40), base = "b".repeat(40)
  expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [{ filename: "file", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new\n" }] }) },
    expected: { head, base }, directory, captureId: capture, ceilingBytes: 4096, gaps: [] })).ok).toBe(true)
  return { capture, evidenceId: registerCapture(root, runId, capture) }
}

function registerCapture(root: string, runId: string, capture: string): string {
  const area = createRunArea(root, runId), manifest = openCapture(captureDirectory(area, capture)).manifest
  const identity = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 1, observed_head: manifest.head, code_head: manifest.head, requested_base: manifest.base,
    merge_base: manifest.base, merge_base_source: manifest.source === "api-bracketed" ? "api-compare" : "local", local_snapshot: null, patch: patchSummary(manifest) })
  writeIdentityRecord(area, identity)
  return identity.evidence_id
}

test("indexed evidence matches cursor pages and missing pages stay gaps until all arrive", () => withFixture(async ({ capture, call, deliver, settle }) => {
  const input = { op: "evidence", capture, coordinates: ["large.txt#*"], unit: "parallel" }, assigned = { unit: "parallel", coordinates: input.coordinates }
  await call({ ...input, page: 1 }, "child-parallel")
  expect((await settle(assigned)).summary.units[0]).toMatchObject({ status: "gaps", gaps: { "not-retrieved": 1 } })
  const pages = await deliver("parallel", input.coordinates)
  expect((await settle(assigned)).summary.units[0].status).toBe("covered")
  let cursor: string | undefined
  for (const page of pages) {
    expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    expect(await call({ ...input, ...(cursor ? { cursor } : {}) })).toEqual(page)
    cursor = page.next
  }
  expect(cursor).toBeUndefined()
  expect(await call({ ...input, page: pages.length + 1 })).toMatchObject({ ok: false, reason: "page-out-of-range", pages: pages.length })
  expect((await call({ ...input, page: 1, cursor: pages[0].next })).reason).toBe("invalid-arguments")
}))

test("a settlement publishes one deterministic record that matches its response rows", () => withFixture(async ({ capture, root, deliver, settle }) => {
  const coordinates = ["mixed.txt#*", "mode.sh#*"]
  await deliver("stored", coordinates)
  const response = await settle({ unit: "stored", coordinates }), stored = readCoverageRecord(root, response.coverage_id)
  if (!stored.ok) throw new Error(stored.reason)
  const { coverage_id, settled_at, ...body } = stored.record
  expect(coverage_id).toBe(createHash("sha256").update(canonicalEvidenceJson(body)).digest("hex").slice(0, 24))
  expect(body).toMatchObject({ schema: COVERAGE_RECORD_SCHEMA, totals: response.totals, units: [{ unit: "stored", status: "covered", assigned: [{ capture, coordinates }], assigned_count: 2, covered_count: 2, gaps: {}, settled_session: "child-stored",
    sessions: [{ session: "child-stored", agent: "pr-code-reviewer", status: "covered", covered_count: 2, gaps: [] }] }] })
  expect(Object.keys(stored.record).sort().join(",")).toBe("captures,coverage_id,schema,settled_at,totals,units")
  expect(response.summary.units).toEqual([{ unit: "stored", status: "covered", sessions: 1, assigned: 2, covered: 2, gaps: {}, other_sessions: [], other_sessions_omitted: 0 }])
  expect(response.summary.captures).toEqual(expectedRun(stored.record).captures)
  expect(response.details).toEqual([{ unit: "stored", session: "child-stored", agent: "pr-code-reviewer", status: "covered", assigned: 2, covered: 2, gaps: [] },
    ...body.captures.flatMap(view => [...view.uncovered.map(row => ({ capture: view.capture, ...row })), ...view.excluded.map(row => ({ capture: view.capture, coordinate: row.coordinate, excluded: row.reason }))])])
  const repeated = await settle({ unit: "stored", coordinates })
  expect(repeated).toEqual(response)
  expect(readCoverageRecord(root, coverage_id)).toEqual(stored)
}))

test("continuations accumulate in one session without pooling others", () => withFixture(async ({ deliver, settle }) => {
  const query = { unit: "split", session: "first", coordinates: ["mixed.txt#*", "large.txt#*"] }
  await deliver("split", ["mixed.txt#*"], "first")
  await deliver("split", ["large.txt#*"], "second")
  expect((await settle(query)).summary.units[0]).toMatchObject({ status: "gaps", sessions: 2, covered: 1, gaps: { "not-retrieved": 1 }, other_sessions: ["second"] })
  await deliver("split", ["large.txt#*"], "first")
  expect((await settle(query)).summary.units[0]).toMatchObject({ status: "covered", sessions: 2, covered: 2 })
}))

test("only labelled content reads by detectors are recorded", () => withFixture(async ({ capture, call, settle }) => {
  const input = { op: "evidence", capture, coordinates: ["mixed.txt#*"] }
  for (const agent of ["corvus-review", "pr-context-gatherer"]) await call({ ...input, unit: agent }, `child-${agent}`, agent)
  await call({ ...input, unit: "unattributed" }, null)
  await call(input, "child-unlabelled")
  await call({ ...input, unit: "resolved", resolve_only: true }, "child-resolved")
  const result = await settle(...["corvus-review", "pr-context-gatherer", "unattributed", "unlabelled", "resolved"].map(unit => ({ unit, coordinates: input.coordinates })))
  expect(result.totals).toEqual({ units: 5, covered_units: 0, units_with_gaps: 0, units_without_delivery: 5 })
  expect(result.summary.units.every((unit: Value) => unit.sessions === 0)).toBe(true)
}))

test("side slices need both hunk sides and superseded units lose their contribution", () => withFixture(async ({ capture, run, deliver, settle }) => {
  const reasons = () => run().captures[0].uncovered.filter(row => row.coordinate === "mixed.txt#1").map(row => row.reason)
  const steps: [string, string[], string[]][] = [["left", ["mixed.txt#1:L1-2"], ["head-side-uncovered"]], ["right", ["mixed.txt#1:R1-1", "mixed.txt#1:R2-2"], []],
    ["left", ["mixed.txt#1:L1-1"], ["base-side-uncovered"]], ["right", ["mixed.txt#1:R1-1"], ["base-side-uncovered", "head-side-uncovered"]]]
  for (const [unit, coordinates, uncovered] of steps) {
    await deliver(unit, coordinates)
    const response = await settle({ unit, coordinates })
    expect(response.summary.units[0].status).toBe("covered")
    expect(response.summary.captures[0].covered_hunks).toBe(0)
    expect(reasons()).toEqual(uncovered as ReturnType<typeof reasons>)
    expect(response.run.captures[0].covered_hunks).toBe(uncovered.length ? 0 : 1)
  }
  expect(run().captures[0].capture).toBe(capture)
}))

test("coordinate errors and undecodable bytes are explicit gaps in the unit and its captures", async () => {
  const repo = createFixtureRepository({ files: { "latin.txt": Buffer.from("caf\xe9 before\n", "latin1") } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), coordinates = ["missing#*", "#*"]
    commitFiles(repo, { "latin.txt": Buffer.from("caf\xe9 after\n", "latin1") })
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, sessionId: "child-utf8", agent: "pr-code-reviewer" }), call = async (input: Value) => JSON.parse(await executor(input))
      const { capture } = await call({ op: "capture", mode: "local", name: "project", runId: "utf8", base })
      const evidence = await call({ op: "evidence", capture, coordinates, unit: "utf8" })
      expect(JSON.stringify(evidence)).not.toContain("�")
      expect(evidence.items).toContainEqual(expect.objectContaining({ unavailable: "non-utf8-content" }))
      const result = await call(coverage(capture, { unit: "utf8", coordinates }))
      expect(result.summary.units[0]).toMatchObject({ status: "gaps", covered: 0, gaps: { "coordinate-error": 1, unavailable: 1 } })
      expect(result.details.flatMap((detail: Value) => detail.gaps ?? [])).toEqual([{ capture, coordinate: "#*", reason: "unavailable", unavailable: "non-utf8-content" }, { capture, coordinate: "missing#*", reason: "coordinate-error", error: "unknown-path" }])
      expect(result.details).toContainEqual({ capture, coordinate: "latin.txt#1", reason: "unavailable", detail: "non-utf8-content" })
    }))
  } finally { repo.cleanup() }
})

test("API evidence stays limited in empty and settled runs", () => withFixture(async ({ root, deliver, settle }) => {
  const { capture, evidenceId } = await apiCapture(root, "api"), empty = readRunCoverage(root, evidenceId)
  expect(empty.ok && empty.record.captures[0].uncovered[0].reason).toBe("limitation")
  await deliver("limited", ["#*"], undefined, capture)
  const response = await settle({ unit: "limited", assigned: [{ capture, coordinates: ["#*"] }] })
  expect(response.summary.units[0]).toMatchObject({ status: "gaps", covered: 0, gaps: { limitation: 1 } })
  expect(response.run.captures[0]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1, limitation: "api-bracketed", uncovered_by_reason: { limitation: 1 } })
}))

test("another capture earns no credit and one settlement cannot span run areas", () => withFixture(async ({ capture, stagedCapture, root, call, deliver, settle }) => {
  await deliver("wrong", ["#*"], undefined, stagedCapture)
  expect((await settle({ unit: "wrong", coordinates: ["#*"] })).summary.units[0]).toMatchObject({ status: "gaps", sessions: 1, covered: 0, gaps: { "not-retrieved": 1 } })
  const other = await apiCapture(root, "separate")
  expect((await call(coverage(capture, { unit: "multi-run", assigned: [capture, other.capture].map(capture => ({ capture, coordinates: ["#*"] })) }))).reason).toBe("invalid-input:units")
}))

test("later pages repeat their own settlement after others settle and never settle themselves", () => withFixture(async ({ capture, call, run, deliver, settle }) => {
  for (let index = 0; index < 40; index++) await deliver("many", ["mixed.txt#*"], `child-${index}`)
  const many = { unit: "many", session: "child-0", coordinates: ["mixed.txt#*", ...Array.from({ length: 20 }, (_, index) => `missing-${index}#*`)] }, input = coverage(capture, many)
  expect(await call({ ...input, page: 2 })).toMatchObject({ ok: false, reason: "coverage-record-unavailable" })
  expect(run().units).toEqual([])
  const first = await settle(many)
  expect(first).toMatchObject({ settled: true, page: 1, details_complete: false, summary_complete: true })
  await settle({ unit: "later", coordinates: ["mode.sh#*"] })
  const latest = run()
  expect(latest.coverage_id).not.toBe(first.run.coverage_id)
  const details = [...first.details]
  for (let page = 2; page <= first.pages; page++) {
    const result = await call({ ...input, page })
    expect(result).toEqual({ ...first, page, details: result.details, details_complete: page === first.pages })
    expect(Buffer.byteLength(JSON.stringify(result))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    details.push(...result.details)
  }
  expect(details.filter((detail: Value) => detail.unit)).toHaveLength(800)
  expect(details.filter((detail: Value) => detail.capture)).toHaveLength(9)
  expect(await call({ ...input, page: first.pages + 1 })).toMatchObject({ ok: false, reason: "page-out-of-range", pages: first.pages })
  expect(run()).toEqual(latest)
}))

test("arguments and labels are bounded and unavailable captures are named", () => withFixture(async ({ capture, root, call, run, settle }) => {
  const group = { capture, coordinates: ["#*"] }, reason = async (...units: Value[]) => (await call({ op: "coverage", units })).reason
  expect(validCoverageInput({ units: Array.from({ length: 64 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })) })).toBe(true)
  for (const units of [[], [{ unit: "x\n", assigned: [group] }], [{ unit: "x", assigned: [group], unexpected: true }], ...["", "x".repeat(257), "a\nb", "a\u007fb", 12, null].map(session => [{ unit: "x", session, assigned: [group] }])]) expect(await reason(...units)).toBe("invalid-input:units")
  expect(await reason(...Array.from({ length: 65 }, (_, index) => ({ unit: `unit-${index}`, assigned: [group] })))).toBe("coverage-too-many-units")
  expect(await reason({ unit: "unknown", assigned: [{ capture: "missing", coordinates: ["#*"] }] })).toBe("capture-unknown")
  const large = Array.from({ length: 64 }, (_, index) => ({ unit: `part-${index}`, session: "s".repeat(256), coordinates: Array.from({ length: 50 }, (_, coordinate) => `missing-${coordinate}#*`) }))
  expect(Buffer.byteLength(JSON.stringify(coverage(capture, ...large)))).toBeGreaterThan(COVERAGE_MAX_ARGUMENT_BYTES)
  expect((await call(coverage(capture, ...large))).reason).toBe("coverage-arguments-too-large")
  expect(await reason(...Array.from({ length: 64 }, (_, index) => ({ unit: "界".repeat(125) + index, assigned: [group] })))).toBe("coverage-result-limit")
  expect(run().units).toEqual([])
  for (const half of [large.slice(0, 32), large.slice(32)]) await settle(...half)
  const widest = await settle(...Array.from({ length: 64 }, (_, index) => ({ unit: "u".repeat(125) + String(index).padStart(3, "0"), session: "s".repeat(256), coordinates: ["#*"] })))
  expect(widest.summary.units).toHaveLength(64)
  expect(Buffer.byteLength(JSON.stringify(widest))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
  releaseRunArea(root, "coverage")
  expect(await reason({ unit: "released", assigned: [group] })).toBe("capture-released")
}))

test("a delivery that cannot be recorded returns no evidence", () => withFixture(async ({ capture, root, call, settle }) => {
  expect(recordDelivery({ capture, coordinates: ["x".repeat(DELIVERY_MAX_REQUEST_BYTES)], unit: "bounded" }, 1, 1, { stateDirectory: root, agent: "pr-code-reviewer", sessionId: "child-bounded" })).toEqual({ ok: false, reason: "ledger-limit" })
  expect((await settle({ unit: "bounded", coordinates: ["#*"] })).summary.units[0]).toMatchObject({ status: "no-delivery", sessions: 0 })
  writeFileSync(join(areaRoot(root, capture), "delivery"), "not a directory")
  expect(await call({ op: "evidence", capture, coordinates: ["mixed.txt#*"], unit: "blocked" })).toMatchObject({ ok: false, reason: "ledger-unavailable" })
}))

test("registered tools credit the host's session and agent", () => withFixture(async ({ capture, root }) => {
  const fake = createFakeContext(root), cleanup = await registerTools(fake.ctx)
  try {
    const tool = fake.tools.get("corvus_review_pr")!, input = { op: "evidence", capture, coordinates: ["mixed.txt#*"] }
    const execute = async (input: Value, sessionID: string, agent: string) => JSON.parse((await tool.execute(input, { sessionID, agent } as Parameters<typeof tool.execute>[1])).content as string)
    expect((await execute({ ...input, unit: "host" }, "child-host", "security-reviewer")).ok).toBe(true)
    const query = coverage(capture, { unit: "host", coordinates: input.coordinates }), response = await execute(query, "parent-host", "corvus-review")
    expect(response.summary.units[0].status).toBe("covered")
    expect(response.details).toContainEqual(expect.objectContaining({ session: "child-host", agent: "security-reviewer" }))
    expect((await execute(query, "child-host", "security-reviewer")).reason).toBe("caller-not-allowed")
    expect((await execute({ ...input, sessionId: "forged" }, "child-host", "security-reviewer")).reason).toBe("invalid-arguments")
  } finally { await cleanup?.() }
}))

test("whole-file delivery covers gitlinks symlinks type transitions and empty records", async () => {
  const fixture = createEvidenceTrees(), root = fixture.repo.root
  try {
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...fixture.repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const area = createRunArea(root, "records"), runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(root, ".git") }), capture = newCaptureId(area)
      expect((await captureTrees({ runner, profile: store.read, base: fixture.oldTree, head: fixture.newTree, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 1024 * 1024 })).ok).toBe(true)
      registerCapture(root, "records", capture)
      const call = async (input: Value) => JSON.parse(await createPrExecutor({ stateDirectory: root, sessionId: `child-${input.unit}`, agent: "pr-code-reviewer" })(input))
      const coordinates = ["binary.dat#*", "mode.txt#*", "gitlink-add#*", "link-add#*", "empty-added.txt#*", "file-to-link#*"], evidence = await call({ op: "evidence", capture, coordinates, unit: "records" })
      expect(evidence).toMatchObject({ ok: true, complete: true, errors: [] })
      expect(new Set(evidence.items.map((item: Value) => item.kind))).toEqual(new Set(["binary", "mode-only", "gitlink", "symlink", "empty", "type-change"]))
      const mode = (await call({ op: "inventory", capture })).files.find((file: Value) => file.path === "mode.txt")
      expect(mode).toMatchObject({ old_mode: "100644", new_mode: "100755", old_oid: mode.new_oid })
      expect(evidence.items).toContainEqual(expect.objectContaining({ path: "mode.txt", old_mode: mode.old_mode, new_mode: mode.new_mode, old_oid: mode.old_oid, new_oid: mode.new_oid }))
      const whole = await call(coverage(capture, { unit: "records", coordinates }))
      expect(whole.summary.units[0]).toMatchObject({ status: "covered", covered: 6 })
      expect(whole.details.some((detail: Value) => detail.capture && coordinates.includes(detail.coordinate))).toBe(false)
      await call({ op: "evidence", capture, coordinates: ["gitlink-add#1"], unit: "hunk-only" })
      const partial = await call(coverage(capture, { unit: "hunk-only", coordinates: ["gitlink-add#1"] }))
      expect(partial.summary.units[0].status).toBe("covered")
      expect(partial.details).toContainEqual(expect.objectContaining({ coordinate: "gitlink-add#*", reason: "not-covered" }))
    }))
  } finally { fixture.repo.cleanup() }
})

test("reads count only when settled, and repeating an identical settlement makes it the latest again", () => withFixture(async ({ root, run, deliver, settle }) => {
  const covered = { unit: "ordered", coordinates: ["mixed.txt#1"] }, wider = { unit: "ordered", coordinates: ["mixed.txt#1", "mode.sh#*"] }
  const undelivered = await settle(covered)
  await deliver("ordered", ["mixed.txt#1"])
  expect(run().units[0].status).toBe("no-delivery")
  const first = await settle(covered), before = run(), second = await settle(wider)
  expect(run().units[0].status).toBe("gaps")
  await Bun.sleep(5)
  expect(await settle(covered)).toEqual(first)
  expect(run()).toEqual({ ...before, settled_at: run().settled_at })
  expect(run().settled_at > before.settled_at).toBe(true)
  for (const [response, status] of [[undelivered, "no-delivery"], [first, "covered"], [second, "gaps"]] as const) for (const id of [response.coverage_id, response.run.coverage_id]) {
    const record = readCoverageRecord(root, id)
    expect(record.ok && record.record.units[0].status).toBe(status)
  }
}))

test("both readers resolve live runs only", () => withFixture(async ({ evidenceId, root, run, settle }) => {
  expect(run()).toMatchObject({ units: [], totals: { units: 0, covered_units: 0, units_with_gaps: 0, units_without_delivery: 0 } })
  expect(run().captures.map(({ view, covered_hunks, hunks, uncovered_hunks }) => [view, covered_hunks, uncovered_hunks === hunks])).toEqual([["primary", 0, true], ["staged", 0, true]])
  const response = await settle({ unit: "readable", coordinates: ["#*"] })
  expect(readCoverageRecord(root, response.run.coverage_id)).toEqual({ ok: true, record: run() })
  expect(readRunCoverage(root, "0".repeat(64))).toEqual({ ok: false, reason: "coverage-unknown" })
  expect(readCoverageRecord(root, "0".repeat(24))).toEqual({ ok: false, reason: "coverage-unknown" })
  for (const id of ["../record", `../${response.coverage_id}`, `${response.coverage_id}.json`, "A".repeat(24)]) expect(readCoverageRecord(root, id)).toEqual({ ok: false, reason: "coverage-invalid" })
  await withTemporaryDirectory(directory => expect(readCoverageRecord(directory, response.coverage_id)).toEqual({ ok: false, reason: "coverage-unknown" }))
  releaseRunArea(root, "coverage")
  for (const id of [response.coverage_id, response.run.coverage_id]) expect(readCoverageRecord(root, id)).toEqual({ ok: false, reason: "coverage-released" })
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-released" })
}))

test("altered records are rejected, never republished, and do not affect another run", () => withFixture(async ({ capture, evidenceId, root, call, run, settle }) => {
  const input = coverage(capture, { unit: "tampered", coordinates: ["#*"] }), response = await call(input), other = await apiCapture(root, "other")
  await settle({ unit: "foreign", assigned: [{ capture: other.capture, coordinates: ["#*"] }] })
  expect(run().units.map(unit => unit.unit)).toEqual(["tampered"])
  const area = areaRoot(root, capture), files = (readdirSync(area, { recursive: true }) as string[]).filter(name => name.endsWith(".json"))
  for (const id of [response.coverage_id, response.run.coverage_id]) {
    const path = join(area, files.find(name => JSON.parse(readFileSync(join(area, name), "utf8")).coverage_id === id)!), record = JSON.parse(readFileSync(path, "utf8"))
    record.totals.covered_units++
    writeFileSync(path, JSON.stringify(record))
    expect(readCoverageRecord(root, id)).toEqual({ ok: false, reason: "coverage-invalid" })
    expect((await call(input)).reason).toBe("coverage-record-invalid")
  }
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
  expect(readRunCoverage(root, other.evidenceId).ok).toBe(true)
}))

test("a run merges the latest unit per label across split, superseding and retried calls", () => withFixture(async ({ capture, stagedCapture, root, run, deliver, settle }) => {
  const units = Array.from({ length: 80 }, (_, index) => ({ unit: `scope-${index}`, coordinates: [index === 0 ? "large.txt#1" : "mixed.txt#1"] }))
  for (const { unit, coordinates } of units) await deliver(unit, coordinates)
  const check = async (group: Value[], totals: Value, hunks: number) => {
    const response = await settle(...group)
    expect(response.run).toEqual(expectedRun(run()))
    expect(readCoverageRecord(root, response.run.coverage_id)).toEqual({ ok: true, record: run() })
    expect(run().totals).toMatchObject(totals)
    expect(run().captures[0].covered_hunks).toBe(hunks)
    return response
  }
  await check(units.slice(0, 40), { units: 40, covered_units: 40 }, 2)
  expect((await check(units.slice(40), { units: 80, covered_units: 80 }, 2)).summary.captures[0].covered_hunks).toBe(1)
  await check([{ unit: "scope-0", coordinates: ["large.txt#*"] }], { units: 80, covered_units: 79, units_with_gaps: 1 }, 1)
  const assigned = [capture, stagedCapture].map(capture => ({ capture, coordinates: ["#*"] }))
  for (const view of [capture, stagedCapture]) await deliver("scope-0#2", ["#*"], undefined, view)
  await check([{ unit: "scope-0#2", assigned }], { units: 81, covered_units: 80, units_with_gaps: 1 }, 2)
  expect(run().units.map(unit => unit.unit)).toEqual([...units.map(unit => unit.unit), "scope-0#2"])
  expect(run().captures.every(view => view.uncovered_hunks === 0 && view.uncovered_records === 0)).toBe(true)
}))

test("an unnamed or missing staged view stays listed uncovered, and an altered one rejects", () => withFixture(async ({ capture, stagedCapture, evidenceId, root, call, run, deliver, settle }) => {
  await deliver("primary", ["#*"])
  const primary = { unit: "primary", coordinates: ["#*"] }, manifest = join(areaRoot(root, capture), "captures", stagedCapture.slice(-32), "manifest.json"), original = readFileSync(manifest, "utf8")
  const check = async (reason: "not-covered" | "unavailable") => {
    const response = await settle(primary), stored = readCoverageRecord(root, response.coverage_id)
    expect(response.summary.units[0].status).toBe("covered")
    expect(response.run).toEqual(expectedRun(run()))
    for (const record of [stored.ok && stored.record, run()]) {
      expect(record && record.captures.map(view => view.view)).toEqual(["primary", "staged"])
      expect(record && record.captures[1]).toMatchObject({ capture: stagedCapture, evidence_id: evidenceId, covered_hunks: 0, uncovered_hunks: 2 })
      expect(record && record.captures[1].uncovered.every(row => row.reason === reason)).toBe(true)
    }
  }
  const area = areaRoot(root, capture), hidden = [join(area, "capture-views"), join(manifest, "..")]
  for (const path of hidden) renameSync(path, `${path}-away`)
  expect(run().captures[1]).toMatchObject({ view: "staged", covered_hunks: 0, uncovered: [{ coordinate: "#*", reason: "unavailable", detail: "capture-unavailable" }] })
  for (const path of hidden) renameSync(`${path}-away`, path)
  await check("not-covered")
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), head: "0".repeat(40) }))
  expect((await call(coverage(capture, primary))).reason).toBe("coverage-identity-unavailable")
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
  unlinkSync(manifest)
  await check("unavailable")
}))

test("a staged capture that failed stays declared across recapture and in both readers", async () => {
  const fixture = createLocalState("staged-original-disk"), root = fixture.repo.root
  try {
    await withLocalEnvironment(fixture.env, async () => {
      let patches = 0
      const options = { cwd: root, stateDirectory: root, gitExec: async (argv: string[], settings: Parameters<GitExec>[1]) => {
        if (argv.includes("--unified=3") && ++patches === 2) return { code: 1, stdout: Buffer.alloc(0), stderr: "unavailable" }
        const result = spawnSync("git", argv, { cwd: settings.cwd, env: settings.env, input: settings.input, timeout: settings.timeoutMs, maxBuffer: settings.maxBytes + 1024 * 1024 })
        return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
      } }
      const input = { mode: "local" as const, name: "project", runId: "failed-stage", base: "HEAD" }, first = await captureEvidence(input, options), second = await captureEvidence(input, options)
      if (!first.ok || !first.capture || !second.ok) throw new Error("Capture unavailable")
      expect([second.evidence_id, second.capture, second.staged_capture]).toEqual([first.evidence_id, first.capture, first.staged_capture])
      const executor = createPrExecutor({ ...options, agent: "pr-code-reviewer", sessionId: "child-primary" })
      await executor({ op: "evidence", capture: first.capture, coordinates: ["#*"], unit: "primary" })
      const response = JSON.parse(await executor(coverage(first.capture, { unit: "primary", coordinates: ["#*"] }))), run = readRunCoverage(root, first.evidence_id)
      expect(response.summary.units[0].status).toBe("covered")
      expect(readCoverageRecord(root, response.run.coverage_id)).toEqual(run)
      expect(run.ok && run.record.captures[1]).toMatchObject({ capture: first.staged_capture, view: "staged", covered_hunks: 0 })
      expect(response.details.filter((detail: Value) => detail.capture === first.staged_capture).map((detail: Value) => detail.reason)).toEqual(run.ok ? run.record.captures[1].uncovered.map(() => "unavailable") : [])
      expect(response.run.captures[1].uncovered_by_reason.unavailable).toBeGreaterThan(0)
    })
  } finally { fixture.cleanup() }
})

test("a unit with a thousand coordinates settles", () => withFixture(async ({ deliver, settle }) => {
  const coordinates = Array.from({ length: 1000 }, (_, index) => `mixed.txt#1:R1-${index + 1}`)
  for (let index = 0; index < coordinates.length; index += 50) await deliver("wide", coordinates.slice(index, index + 50))
  expect((await settle({ unit: "wide", coordinates })).summary.units[0]).toMatchObject({ status: "covered", assigned: 1000, covered: 1000 })
}))

test("another session's reads earn no credit and naming the right session corrects it", () => withFixture(async ({ deliver, settle }) => {
  const victim = { unit: "victim", coordinates: ["mixed.txt#*"] }
  await deliver("victim", victim.coordinates, "other-child")
  for (const session of ["victim-child", ""]) expect((await settle({ ...victim, session })).summary.units[0]).toMatchObject({ status: "no-delivery", covered: 0, other_sessions: ["other-child"], other_sessions_omitted: 0 })
  expect((await settle({ ...victim, session: "other-child" })).summary.units[0].status).toBe("covered")
}))

/** Runs one script per argument in its own process, released together. */
async function race(root: string, module: string, body: string, inputs: Value[]): Promise<Value[]> {
  const url = new URL(`../${module}.ts`, import.meta.url).href, start = Date.now() + 1500
  const children = inputs.map(input => Bun.spawn([process.execPath, "--eval", `const m = await import(${JSON.stringify(url)}), input = ${JSON.stringify(input)}, stateDirectory = ${JSON.stringify(root)}, results = []
    while (Date.now() < ${start}); ${body}; console.log(JSON.stringify(results))`], { env: process.env, stdout: "pipe", stderr: "inherit" }))
  return (await Promise.all(children.map(child => new Response(child.stdout).json()))).flat()
}

test("a session is credited only under its first label, also when processes race for it", () => withFixture(async ({ capture, root, deliver, settle }) => {
  const coordinates = ["mixed.txt#*"], units = ["first", "second"].map(unit => ({ unit, session: "shared", coordinates }))
  for (const { unit } of units) await deliver(unit, coordinates, "shared")
  expect((await settle(...units)).summary.units.map((unit: Value) => unit.status)).toEqual(["covered", "no-delivery"])
  const racing = ["left", "right"].map(unit => ({ unit, session: "racing", coordinates }))
  const reads = await race(root, "review-evidence-ops", `results.push(m.readEvidence(input, { stateDirectory, agent: "pr-code-reviewer", sessionId: "racing" }))`, racing.map(({ unit }) => ({ capture, coordinates, unit })))
  expect(reads.map(read => read.ok)).toEqual([true, true])
  expect((await settle(...racing)).summary.units.map((unit: Value) => unit.status).sort()).toEqual(["covered", "no-delivery"])
}))

test("settlements racing in separate processes lose no unit", () => withFixture(async ({ capture, root, run, deliver }) => {
  const groups = Array.from({ length: 6 }, (_, process) => Array.from({ length: 8 }, (_, index) => ({ unit: `p${process}-${index}`, coordinates: ["mixed.txt#1"] })))
  for (const { unit, coordinates } of groups.flat()) await deliver(unit, coordinates)
  const responses = await race(root, "review-evidence-coverage", `for (const units of input.calls) results.push(m.coverageEvidence({ units }, { stateDirectory }))`, groups.map(group => ({ calls: group.map(unit => coverage(capture, unit).units) })))
  expect(responses.map(response => response.ok)).toEqual(Array(48).fill(true))
  expect(new Set(run().units.map(unit => unit.unit))).toEqual(new Set(groups.flat().map(unit => unit.unit)))
  expect(run().totals).toMatchObject({ units: 48, covered_units: 48 })
  expect(responses.map(response => response.run.totals.units).sort((a, b) => a - b)).toEqual(Array.from({ length: 48 }, (_, index) => index + 1))
  expect(responses.every(response => readCoverageRecord(root, response.run.coverage_id).ok)).toBe(true)
}), 30_000)
