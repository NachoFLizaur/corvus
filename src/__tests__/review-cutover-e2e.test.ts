import { expect, test } from "bun:test"
import { writeFileSync } from "node:fs"
import { join } from "node:path"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { scriptedDetection } from "./fixtures/review-scripted-detection"

test.each(["one", "five", "focused", "primary"] as const)("scripted %s settlement reconciles both frozen views without repository mutation", async pattern => {
  const fixture = createLocalState("staged-original-disk")
  try {
    if (pattern === "focused") {
      writeFileSync(join(fixture.repo.root, "extra-one.txt"), "first\n")
      writeFileSync(join(fixture.repo.root, "extra-two.txt"), "second\n")
    }
    await withTemporaryDirectory(async directory => withLocalEnvironment({ ...fixture.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const result = await scriptedDetection(fixture.repo.root, join(directory, "state"), { op: "capture", mode: "local", name: "project", runId: "two-view", base: "HEAD" }, undefined, pattern)
      expect(result.captured.staged_capture).toBeString()
      expect(result.assigned).toContainEqual({ capture: result.captured.staged_capture, coordinates: ["file.txt#*"] })
      expect(result.coverage.run.totals.covered_units).toBe(pattern === "primary" ? 1 : 12)
      expect(result.planned.every(unit => /^(plain|v3)\/[^/]+\/(standards|spec)$/.test(unit.unit))).toBe(true)
      expect(new Set(result.planned.map(unit => unit.session)).size).toBe(result.planned.length)
      expect(result.runCoverageRecord.units.every(unit => unit.settled_session === result.planned.find(planned => planned.unit === unit.unit)?.session)).toBe(true)
      expect(result.settlements).toHaveLength(pattern === "five" ? 5 : pattern === "focused" ? 2 : 1)
      expect(result.calls.filter(call => call.endsWith("corvus_review_pr:coverage"))).toHaveLength(result.settlements.length)
      expect(result.coverageRecord.coverage_id).toBe(result.coverage.coverage_id)
      expect(result.coverageRecord.captures).toContainEqual(expect.objectContaining({ capture: result.captured.capture, evidence_id: result.captured.evidence_id, view: "primary" }))
      expect(result.coverageRecord.captures).toContainEqual(expect.objectContaining({ capture: result.captured.staged_capture, evidence_id: result.captured.evidence_id, view: "staged" }))
      expect(result.runCoverageRecord.captures.map(capture => capture.view)).toEqual(["primary", "staged"])
      if (pattern === "primary") {
        expect(result.coverage.run.captures[1]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1 })
        expect(result.coverage.summary.captures[1]).toMatchObject({ covered_hunks: 0, uncovered_hunks: 1 })
        expect(result.runCoverageRecord.captures[1].uncovered).toEqual([{ coordinate: "file.txt#1", reason: "not-covered", detail: "not-retrieved" }])
      } else {
        expect(result.coverage.run.captures.every((capture: { uncovered_hunks: number; uncovered_records: number }) => capture.uncovered_hunks === 0 && capture.uncovered_records === 0)).toBe(true)
        expect(result.runCoverageRecord.totals).toMatchObject({ units: 12, covered_units: 12 })
        expect(result.runCoverageRecord.captures[1].covered_hunks).toBe(1)
      }
      if (pattern === "focused") expect(result.coverage.summary.captures.some((capture: { uncovered_hunks: number }) => capture.uncovered_hunks > 0)).toBe(true)
      expect(result.persisted.evidence).toEqual(result.captured.evidence)
      expect(result.changes).toEqual([])
      expect(result.calls.at(-1)).toEndWith("corvus_review_lock:release")
    }))
  } finally { fixture.cleanup() }
})
