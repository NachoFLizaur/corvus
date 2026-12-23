import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { interpretCoverage, parseUnitLabel, unitLabel, type CoverageRecord } from "../review-coverage"
import type { UnitTuple } from "../review-document-shape"
import { localSnapshotIdOf, sealEvidenceIdentity } from "../review-evidence-identity"
import { createRunArea, newCaptureId, writeIdentityRecord } from "../review-run-area"

const head = "a".repeat(40), patch = "b".repeat(64), label = "plain/std"
const tuple = ["plain", "std", "standards", "correctness"] as const
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "coverage-adapter-"))), previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(directory, "cache")
  const runId = "coverage", area = createRunArea(directory, runId), capture = newCaptureId(area)
  const evidence = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 42,
    observed_head: head, code_head: head, requested_base: head, merge_base: head, merge_base_source: "local", local_snapshot: null,
    patch: { policy: "canonical-patch/1", id: capture, source: "git-objects", sha256: patch, files: 2, reviewable_files: 2, hunks: 1, bytes: 10 } })
  writeIdentityRecord(area, evidence)
  const unit = (name = label): CoverageRecord["units"][number] => ({ unit: name, status: "covered", gaps: {},
    assigned: [{ capture, coordinates: ["#*"] }], assigned_count: 1, covered_count: 1,
    sessions: [{ session: "detector", agent: name.startsWith("plain/sec") || name.startsWith("v3/q") || name.startsWith("v3/security")
      ? "security-reviewer" : "pr-code-reviewer", status: "covered", covered_count: 1, gaps: [] }], settled_session: "detector" })
  const record: CoverageRecord = { schema: "coverage/1", coverage_id: "opaque-record", settled_at: new Date().toISOString(),
    totals: { units: 1, covered_units: 1, units_with_gaps: 0, units_without_delivery: 0 }, units: [unit()],
    captures: [{ capture, evidence_id: evidence.evidence_id, view: "primary", source: "git-objects", reviewable_files: 2, hunks: 1,
      covered_hunks: 1, uncovered_hunks: 0, uncovered_records: 0, uncovered: [], excluded: [] }] }
  return { directory, runId, area, evidence, record, unit,
    assess: (plan: UnitTuple[] = [[...tuple]]) => interpretCoverage(record, plan, evidence, { stateDirectory: directory, runId }),
    cleanup: () => { if (previous === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previous;
      fs.rmSync(directory, { recursive: true, force: true }) } }
}
function using(run: (f: ReturnType<typeof fixture>) => void) { const f = fixture(); try { run(f) } finally { f.cleanup() } }

describe("pair coverage interpretation", () => {
  test("pair parsing rejects axis-bearing labels and preserves numeric redispatches", () => {
    expect(unitLabel([...tuple], 2)).toBe(`${label}#2`)
    expect(parseUnitLabel("v3/q001#12")).toEqual({ label: "v3/q001", pass_style: "v3", unit_id: "q001", attempt: 12 })
    const long = "v3/q" + "1".repeat(124)
    expect(parseUnitLabel(long)).not.toBeNull(); expect(parseUnitLabel(long + "1")).toBeNull()
    for (const invalid of ["plain/sec/spec", "plain/std/standards", "v3/m002/spec#2", `${label}#1`, `${label}#02`, "plain/security", label + "\n"]) {
      expect(parseUnitLabel(invalid)).toBeNull()
    }
  })
  test("an unassigned or failed staged view cannot disappear from certification", () => using(f => {
    const snapshot = { policy: "local-snapshot/1" as const, head, index_tree: head, worktree_tree: "c".repeat(40) }
    const local = sealEvidenceIdentity({ ...f.evidence, mode: "local", owner: null, pr: null,
      local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } })
    const assess = () => interpretCoverage(f.record, [[...tuple]], local, { stateDirectory: f.directory, runId: f.runId })
    f.record.captures[0].evidence_id = local.evidence_id
    expect(assess().reasons).toContain("coverage-incomplete:view-missing:staged")
    f.record.captures.push({ ...f.record.captures[0], capture: newCaptureId(f.area), view: "staged", covered_hunks: 0, uncovered_hunks: 1 })
    expect(assess().reasons).toContain("coverage-incomplete:view-uncovered:staged")
  }))
  test("degraded and foreign captures cannot establish certification", () => using(f => {
    f.record.captures[0].source = "api-bracketed"; expect(f.assess().reasons).toContain("coverage-incomplete:capture-degraded")
    f.record.captures[0].evidence_id = "f".repeat(64); expect(f.assess().reasons).toContain("coverage-incomplete:capture-evidence-mismatch")
    const foreign = createRunArea(f.directory, "foreign")
    f.record.captures.push({ ...f.record.captures[0], capture: newCaptureId(foreign), view: "staged" })
    expect(f.assess().reasons).toContain("coverage-incomplete:capture-foreign")
  }))
  test("superseded broad assignments cannot certify a narrower current attempt", () => using(f => {
    const retry = f.unit(`${label}#2`); retry.assigned[0].coordinates = ["text.txt#1"]; f.record.units.push(retry)
    expect(f.assess().reasons).toContain("coverage-incomplete:superseded-coverage")
    retry.assigned[0].coordinates = ["#*"]; expect(f.assess().reasons).toEqual([])
  }))
})
