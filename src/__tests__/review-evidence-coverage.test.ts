import { expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { chmodSync, existsSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary } from "../review-evidence-capture"
import { readRunCoverage } from "../review-detection"
import { aggregateCaptures, DELIVERY_MAX_REQUEST_BYTES, handIn, identityCaptures, recordDelivery, recordSession, sessionGaps, watchRequest, type CoverageRecord } from "../review-evidence-coverage"
import { sealEvidenceIdentity } from "../review-evidence-identity"
import { captureEvidence, EVIDENCE_RESPONSE_MAX_BYTES, resolveEvidenceRecord } from "../review-evidence-ops"
import { createPrExecutor } from "../review-pr"
import { captureDirectory, createRunArea, locateCaptureArea, newCaptureId, openEvidenceStore, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { createGitRunner, type GitExec } from "../review-git"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

type Value = Record<string, any>
type Assigned = { capture: string; coordinates: string[] }[]
type Fixture = { capture: string; stagedCapture: string; evidenceId: string; root: string
  call: (input: Value, session?: string | null, agent?: string) => Promise<Value>
  deliver: (session: string, coordinates: string[], capture?: string) => Promise<Value[]>
  run: () => CoverageRecord }

async function withFixture(verify: (fixture: Fixture) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "mixed.txt": "before\nshared\n", "mode.sh": "echo ok\n", "old.txt": "rename me\n", "binary": Buffer.from([0, 1]) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "mixed.txt": "after\nshared\n", "old.txt": null, "renamed.txt": "rename me\n", "binary": Buffer.from([0, 2]), "large.txt": `${"x".repeat(30000)}\n${"line with valid text\n".repeat(8000)}` })
    for (const name of ["mode.sh", "mixed.txt"]) chmodSync(join(repo.root, name), 0o755)
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const call: Fixture["call"] = async (input, session = "parent", agent = "pr-code-reviewer") =>
        JSON.parse(await createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, ...(session === null ? {} : { sessionId: session }), agent, callId: JSON.stringify(input) })(input))
      const captured = await call({ op: "capture", mode: "local", name: "project", runId: "coverage", base })
      expect(captured.staged_capture).toBeString()
      const { capture, staged_capture: stagedCapture, evidence_id: evidenceId } = captured
      await verify({ capture, stagedCapture, evidenceId, root: repo.root, call,
        deliver: (session, coordinates, from = capture) => deliver(repo.root, call, from, session, coordinates),
        run: () => {
          const result = readRunCoverage(repo.root, evidenceId)
          if (!result.ok) throw new Error(result.reason)
          return result.record
        } })
    }))
  } finally { repo.cleanup() }
}

/** Reads every page in one session that owns the unit "unit" and hands them in from the following request. */
async function deliver(root: string, call: Fixture["call"], capture: string, session: string, coordinates: string[]): Promise<Value[]> {
  recordSession(areaOf(root, capture).root, { session, unit: "unit" })
  const input = { op: "evidence", capture, coordinates, unit: "unit" }, first = await call({ ...input, page: 1 }, session)
  const pages = [first, ...await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call({ ...input, page: index + 2 }, session)))]
  watchRequest({ sessionID: session, agent: "pr-code-reviewer", messages: [{ content: pages.map((page, index) => ({ type: "tool-result", id: JSON.stringify({ ...input, page: index + 1 }), result: { value: JSON.stringify(page) } })) }] })
  handIn(areaOf(root, capture).root, session)
  return pages
}
const areaOf = (root: string, capture: string) => locateCaptureArea(root, capture)!

function scopesOf(root: string, evidenceId: string, capture: string) {
  const found = resolveEvidenceRecord(root, evidenceId)
  if (!found.ok) throw new Error(found.reason)
  return identityCaptures(root, found.identity, areaOf(root, capture))
}
function gapsOf(root: string, evidenceId: string, session: string, assigned: Assigned): Record<string, number> {
  const measure = sessionGaps(scopesOf(root, evidenceId, assigned[0].capture), areaOf(root, assigned[0].capture).root, { stateDirectory: root })
  if ("ok" in measure) throw new Error(measure.reason)
  return measure(session, assigned).gaps
}
const viewsOf = (root: string, evidenceId: string, capture: string, ...units: string[][]) => aggregateCaptures(scopesOf(root, evidenceId, capture), units.map(coordinates => ({ status: "covered", assigned: [{ capture, coordinates }] })))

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

test("indexed evidence matches cursor pages, and only one session's own complete pages count", () => withFixture(async ({ capture, evidenceId, root, call, deliver }) => {
  const input = { op: "evidence", capture, coordinates: ["large.txt#*"], unit: "unit" }, assigned = [{ capture, coordinates: ["mixed.txt#*", "large.txt#*"] }]
  const pages = await deliver("first", input.coordinates)
  await deliver("second", ["mixed.txt#*"])
  for (const session of ["first", "second"]) expect(gapsOf(root, evidenceId, session, assigned)).toEqual({ "not-retrieved": 1 })
  await deliver("first", ["mixed.txt#*"])
  expect(gapsOf(root, evidenceId, "first", assigned)).toEqual({})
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

test("only content reads by the reviewer that owns the unit are recorded", () => withFixture(async ({ capture, root, call }) => {
  const input = { op: "evidence", capture, coordinates: ["mixed.txt#*"], unit: "unit" }
  recordSession(areaOf(root, capture).root, { session: "owner", unit: "unit" })
  for (const agent of ["corvus-review", "pr-context-gatherer"]) await call(input, "owner", agent)
  for (const session of [null, "stranger"]) await call(input, session)
  for (const change of [{ unit: "other" }, { unit: undefined }, { resolve_only: true }]) await call({ ...input, ...change }, "owner")
  expect(existsSync(join(areaOf(root, capture).root, "delivery"))).toBe(false)
  await call(input, "owner")
  expect(readdirSync(join(areaOf(root, capture).root, "delivery", "deliveries"))).toHaveLength(1)
}))

test("side slices need both hunk sides", () => withFixture(async ({ capture, evidenceId, root }) => {
  for (const [units, uncovered] of [[[["mixed.txt#1:L1-2"]], ["head-side-uncovered"]], [[["mixed.txt#1:L1-2"], ["mixed.txt#1:R1-1", "mixed.txt#1:R2-2"]], []], [[["mixed.txt#1:L1-1", "mixed.txt#1:R1-1"]], ["base-side-uncovered", "head-side-uncovered"]]] as [string[][], string[]][]) {
    const [view] = viewsOf(root, evidenceId, capture, ...units)
    expect(view.uncovered.filter(row => row.coordinate === "mixed.txt#1").map(row => row.reason)).toEqual(uncovered as typeof view.uncovered[number]["reason"][])
    expect(view.covered_hunks).toBe(uncovered.length ? 0 : 1)
  }
}))

test("coordinate errors and undecodable bytes are explicit gaps", async () => {
  const repo = createFixtureRepository({ files: { "latin.txt": Buffer.from("caf\xe9 before\n", "latin1") } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), coordinates = ["missing#*", "#*"]
    commitFiles(repo, { "latin.txt": Buffer.from("caf\xe9 after\n", "latin1") })
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const call: Fixture["call"] = async (input, session) => JSON.parse(await createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, sessionId: session ?? "parent", agent: "pr-code-reviewer", callId: JSON.stringify(input) })(input))
      const { capture, evidence_id } = await call({ op: "capture", mode: "local", name: "project", runId: "utf8", base })
      const [evidence] = await deliver(repo.root, call, capture, "child", coordinates)
      expect(JSON.stringify(evidence)).not.toContain("�")
      expect(evidence.items).toContainEqual(expect.objectContaining({ unavailable: "non-utf8-content" }))
      expect(gapsOf(repo.root, evidence_id, "child", [{ capture, coordinates }])).toEqual({ "coordinate-error": 1, unavailable: 1 })
    }))
  } finally { repo.cleanup() }
})

test("API evidence stays limited", () => withFixture(async ({ root, call }) => {
  const { capture, evidenceId } = await apiCapture(root, "api")
  await deliver(root, call, capture, "child", ["#*"])
  expect(gapsOf(root, evidenceId, "child", [{ capture, coordinates: ["#*"] }])).toEqual({ limitation: 1 })
  expect(viewsOf(root, evidenceId, capture, ["#*"])[0]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1, uncovered: [{ reason: "limitation" }] })
}))

test("a delivery that cannot be recorded returns no evidence", () => withFixture(async ({ capture, root, call }) => {
  recordSession(areaOf(root, capture).root, { session: "child", unit: "unit" })
  expect(recordDelivery({ capture, coordinates: ["x".repeat(DELIVERY_MAX_REQUEST_BYTES)], unit: "unit" }, 1, 1, "", { stateDirectory: root, agent: "pr-code-reviewer", sessionId: "child", callId: "call" })).toEqual({ ok: false, reason: "ledger-limit" })
  writeFileSync(join(areaOf(root, capture).root, "delivery"), "not a directory")
  expect(await call({ op: "evidence", capture, coordinates: ["mixed.txt#*"], unit: "unit" }, "child")).toMatchObject({ ok: false, reason: "ledger-unavailable" })
}))

test("whole-file selection covers gitlinks symlinks type transitions and empty records", async () => {
  const fixture = createEvidenceTrees(), root = fixture.repo.root
  try {
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...fixture.repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const area = createRunArea(root, "records"), runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(root, ".git") }), capture = newCaptureId(area)
      expect((await captureTrees({ runner, profile: store.read, base: fixture.oldTree, head: fixture.newTree, directory: captureDirectory(area, capture), captureId: capture, ceilingBytes: 1024 * 1024 })).ok).toBe(true)
      const evidenceId = registerCapture(root, "records", capture)
      const call = async (input: Value) => JSON.parse(await createPrExecutor({ stateDirectory: root, sessionId: `child-${input.unit}`, agent: "pr-code-reviewer" })(input))
      const coordinates = ["binary.dat#*", "mode.txt#*", "gitlink-add#*", "link-add#*", "empty-added.txt#*", "file-to-link#*"], evidence = await call({ op: "evidence", capture, coordinates, unit: "records" })
      expect(evidence).toMatchObject({ ok: true, complete: true, errors: [] })
      expect(new Set(evidence.items.map((item: Value) => item.kind))).toEqual(new Set(["binary", "mode-only", "gitlink", "symlink", "empty", "type-change"]))
      const mode = (await call({ op: "inventory", capture })).files.find((file: Value) => file.path === "mode.txt")
      expect(mode).toMatchObject({ old_mode: "100644", new_mode: "100755", old_oid: mode.new_oid })
      expect(evidence.items).toContainEqual(expect.objectContaining({ path: "mode.txt", old_mode: mode.old_mode, new_mode: mode.new_mode, old_oid: mode.old_oid, new_oid: mode.new_oid }))
      expect(viewsOf(root, evidenceId, capture, coordinates)[0].uncovered.some(row => coordinates.includes(row.coordinate))).toBe(false)
      expect(viewsOf(root, evidenceId, capture, ["gitlink-add#1"])[0].uncovered).toContainEqual(expect.objectContaining({ coordinate: "gitlink-add#*", reason: "not-covered" }))
    }))
  } finally { fixture.repo.cleanup() }
})

test("coverage is read from live runs only, and an altered read rejects its own run", () => withFixture(async ({ capture, evidenceId, root, run, deliver }) => {
  expect(run()).toMatchObject({ units: [], captures: [{ view: "primary", covered_hunks: 0 }, { view: "staged", covered_hunks: 0 }] })
  const other = await apiCapture(root, "other"), directory = join(areaOf(root, capture).root, "delivery", "deliveries")
  await deliver("child", ["mixed.txt#*"])
  const path = join(directory, readdirSync(directory)[0])
  writeFileSync(path, readFileSync(path, "utf8").replace('"page":1', '"page":2'))
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
  expect(readRunCoverage(root, other.evidenceId).ok).toBe(true)
  expect(readRunCoverage(root, "0".repeat(64))).toEqual({ ok: false, reason: "coverage-unknown" })
  releaseRunArea(root, "coverage")
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-released" })
}))

test("an unread or missing staged view stays listed uncovered, and an altered one rejects", () => withFixture(async ({ capture, stagedCapture, evidenceId, root, run }) => {
  const area = areaOf(root, capture).root, manifest = join(area, "captures", stagedCapture.slice(-32), "manifest.json"), original = readFileSync(manifest, "utf8"), hidden = [join(area, "capture-views"), join(manifest, "..")]
  for (const path of hidden) renameSync(path, `${path}-away`)
  expect(run().captures[1]).toMatchObject({ view: "staged", covered_hunks: 0, uncovered: [{ coordinate: "#*", reason: "unavailable", detail: "capture-unavailable" }] })
  for (const path of hidden) renameSync(`${path}-away`, path)
  const check = (reason: string) => {
    const view = run().captures[1]
    expect(view).toMatchObject({ capture: stagedCapture, evidence_id: evidenceId, covered_hunks: 0, uncovered_hunks: 2 })
    expect(view.uncovered.every(row => row.reason === reason)).toBe(true)
  }
  check("not-covered")
  writeFileSync(manifest, JSON.stringify({ ...JSON.parse(original), head: "0".repeat(40) }))
  expect(readRunCoverage(root, evidenceId)).toEqual({ ok: false, reason: "coverage-invalid" })
  unlinkSync(manifest)
  check("unavailable")
}))

test("a staged capture that failed stays declared across recapture", async () => {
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
      const run = readRunCoverage(root, first.evidence_id)
      expect(run.ok && run.record.captures[1]).toMatchObject({ capture: first.staged_capture, view: "staged", covered_hunks: 0 })
      expect(run.ok && run.record.captures[1].uncovered.map(row => row.reason)).toContain("unavailable")
    })
  } finally { fixture.cleanup() }
})
