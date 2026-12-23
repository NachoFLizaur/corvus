import { expect, test } from "bun:test"
import { join } from "node:path"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { scriptedDetection } from "./fixtures/review-scripted-detection"

test("a scripted review completes its planned units over two frozen views without repository mutation", async () => {
  const fixture = createLocalState("staged-original-disk")
  for (const text of ["S\n", "D\n"]) { await Bun.write(join(fixture.repo.root, "inside/a.txt"), text); if (text === "S\n") fixture.repo.git(["add", "inside/a.txt"]) }
  try {
    await withTemporaryDirectory(async directory => withLocalEnvironment({ ...fixture.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const result = await scriptedDetection(fixture.repo.root, join(directory, "state"), { op: "capture", mode: "local", name: "project", runId: "two-view", base: "HEAD" })
      const { captured, units, state, run } = result
      expect(result.assigned).toContainEqual({ capture: captured.staged_capture, coordinates: ["file.txt#*", "inside/a.txt#*"] })
      expect(units).toHaveLength(13)
      expect(run.units.map(({ unit, status, session }) => ({ unit, status, session }))).toEqual(units.map(({ unit, agent }) => ({ unit, status: "covered", session: `session-${agent}-${unit}` })))
      expect(state).toMatchObject({ phase: "synthesis", evidence_id: captured.evidence_id, rows: units.map(({ unit }) => ({ unit, status: "completed" })) })
      expect(run.captures.map(({ capture, evidence_id, view }) => ({ capture, evidence_id, view }))).toEqual([
        { capture: captured.capture, evidence_id: captured.evidence_id, view: "primary" }, { capture: captured.staged_capture, evidence_id: captured.evidence_id, view: "staged" }])
      expect(run.captures[1].uncovered).toEqual([])
      expect(run.captures[1].covered_hunks).toBe(2)
      for (const text of ["+B", "+S", "+D"]) expect(result.texts.some(item => item.text.includes(text) && (item.capture === captured.capture) === (text === "+D"))).toBe(true)
      expect(result.persisted.evidence).toEqual(captured.evidence)
      expect(result.calls.at(-1)).toEndWith("corvus_review_lock:release")
    }))
  } finally { fixture.cleanup() }
})
