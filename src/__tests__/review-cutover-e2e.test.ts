import { expect, test } from "bun:test"
import { join } from "node:path"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { scriptedDetection } from "./fixtures/review-scripted-detection"

test("scripted detectors reconcile staged-only evidence and persist the sink-resolved identity without repository mutation", async () => {
  const fixture = createLocalState("staged-original-disk")
  try {
    await withTemporaryDirectory(async directory => withLocalEnvironment({ ...fixture.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const result = await scriptedDetection(fixture.repo.root, join(directory, "state"), { op: "capture", mode: "local", name: "project", runId: "two-view", base: "HEAD" })
      expect(result.captured.staged_capture).toBeString()
      expect(result.assigned).toContainEqual({ capture: result.captured.staged_capture, coordinates: ["file.txt#*"] })
      expect(result.coverage.totals.covered_units).toBe(2)
      expect(result.coverageRecord.coverage_id).toBe(result.coverage.coverage_id)
      expect(result.coverageRecord.captures).toContainEqual(expect.objectContaining({ capture: result.captured.capture, evidence_id: result.captured.evidence_id, view: "primary" }))
      expect(result.coverageRecord.captures).toContainEqual(expect.objectContaining({ capture: result.captured.staged_capture, evidence_id: result.captured.evidence_id, view: "staged" }))
      expect(result.coverage.summary.captures).toContainEqual(expect.objectContaining({ capture: result.captured.staged_capture, covered_hunks: 1, uncovered_hunks: 0 }))
      expect(result.primaryCoverage.summary.captures).toContainEqual(expect.objectContaining({ capture: result.captured.staged_capture, covered_hunks: 0, uncovered_hunks: 1 }))
      for (const record of [result.primaryCoverageRecord, result.primaryRunCoverageRecord]) {
        expect(record.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
        expect(record.captures[1]).toMatchObject({ capture: result.captured.staged_capture, covered_hunks: 0, uncovered_hunks: 1 })
        expect(record.captures[1].uncovered).toEqual([{ coordinate: "file.txt#1", reason: "not-covered", detail: "not-retrieved" }])
        expect(record.units.every(unit => unit.assigned.every(group => group.capture === result.captured.capture))).toBe(true)
      }
      expect(result.runCoverageRecord.totals).toMatchObject({ units: 3, covered_units: 3 })
      expect(result.runCoverageRecord.captures[1].covered_hunks).toBe(1)
      expect(result.persisted.evidence).toEqual(result.captured.evidence)
      expect(result.changes).toEqual([])
      expect(result.calls.at(-1)).toEndWith("corvus_review_lock:release")
    }))
  } finally { fixture.cleanup() }
})
