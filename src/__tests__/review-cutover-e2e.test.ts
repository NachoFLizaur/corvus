import { expect, test } from "bun:test"
import { join } from "node:path"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { scriptedDetection } from "./fixtures/review-scripted-detection"

test.each(["both-views", "primary-only"] as const)("scripted %s review settles its planned units over two frozen views without repository mutation", async pattern => {
  const fixture = createLocalState("staged-original-disk"), both = pattern === "both-views"
  if (both) for (const text of ["S\n", "D\n"]) { await Bun.write(join(fixture.repo.root, "inside/a.txt"), text); if (text === "S\n") fixture.repo.git(["add", "inside/a.txt"]) }
  try {
    await withTemporaryDirectory(async directory => withLocalEnvironment({ ...fixture.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const result = await scriptedDetection(fixture.repo.root, join(directory, "state"), { op: "capture", mode: "local", name: "project", runId: "two-view", base: "HEAD" }, pattern)
      const { captured, dispatched, coverage, runCoverageRecord: run } = result, count = both ? 13 : 1
      expect(result.assigned).toContainEqual({ capture: captured.staged_capture, coordinates: ["file.txt#*", ...(both ? ["inside/a.txt#*"] : [])] })
      expect(new Set(result.unitPlan.map(([pass, unit]) => `${pass}/${unit}`))).toEqual(new Set(dispatched.map(unit => unit.unit)))
      expect(result.settlements).toHaveLength(both ? 5 : 1)
      expect(run.totals).toEqual({ units: count, covered_units: count, units_with_gaps: 0, units_without_delivery: 0 })
      expect(run.units.map(({ unit, settled_session: session }) => ({ unit, session }))).toEqual(dispatched.map(({ unit, session }) => ({ unit, session })))
      expect(coverage.run).toMatchObject({ coverage_id: run.coverage_id, totals: run.totals })
      for (const record of [result.coverageRecord, run]) expect(record.captures.map(({ capture, evidence_id, view }) => ({ capture, evidence_id, view }))).toEqual([
        { capture: captured.capture, evidence_id: captured.evidence_id, view: "primary" }, { capture: captured.staged_capture, evidence_id: captured.evidence_id, view: "staged" }])
      expect(run.captures[1].uncovered).toEqual(both ? [] : [{ coordinate: "file.txt#1", reason: "not-covered", detail: "not-retrieved" }])
      expect(run.captures[1].covered_hunks).toBe(both ? 2 : 0)
      for (const text of ["+B", "+S", "+D"]) expect(result.texts.some(item => item.text.includes(text) && (item.capture === captured.capture) === (text === "+D"))).toBe(both)
      expect(result.persisted.evidence).toEqual(captured.evidence)
      expect(result.calls.at(-1)).toEndWith("corvus_review_lock:release")
    }))
  } finally { fixture.cleanup() }
})
