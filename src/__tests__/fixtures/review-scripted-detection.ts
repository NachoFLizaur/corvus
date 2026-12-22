import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { compileRules } from "../../evaluate-rules"
import { isReviewCallerAllowed } from "../../review-callers"
import type { UnitTuple } from "../../review-document-shape"
import { readCoverageRecord, readRunCoverage } from "../../review-evidence-coverage"
import { auditPersistedReviewInput } from "../../review-input-schema"
import { createLockExecutor } from "../../review-lock"
import { createPersistExecutor } from "../../review-persist"
import { createPrExecutor } from "../../review-pr"
import { createWorktreeExecutor } from "../../review-worktree"
import { enforceProtected } from "../../v2/enforce-protected"
import { registerAgents } from "../../v2/register-agents"
import { createFakeContext, fakeModel } from "../fake-context"
import { diffFingerprints, fingerprintRepository } from "./review-repo-preservation"

type Value = Record<string, any>
const detectorSession = (agent: string, unit: string) => `session-${agent}-${unit}`

function assertHostAllowed(effect: "allow" | "ask" | "deny" | undefined): asserts effect is "allow" | "ask" | undefined {
  assert.notEqual(effect, "deny")
}

async function createScriptedReview(root: string, storage: string) {
  const fake = createFakeContext(root)
  await registerAgents(fake.ctx)
  await fake.ctx.agent.transform(draft => {
    for (const name of ["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer"]) draft.update(name, agent => {
      agent.permissions.push({ action: "shell", resource: "*", effect: "allow" })
      agent.model = fakeModel("user", "chosen")
    })
  })
  const cleanup = await enforceProtected(fake.ctx)
  const executors = {
    corvus_review_pr: createPrExecutor({ cwd: root, stateDirectory: root }),
    corvus_review_worktree: createWorktreeExecutor({ cwd: root, stateDirectory: root }),
    corvus_review_persist: createPersistExecutor(storage, { stateDirectory: root }),
    corvus_review_lock: createLockExecutor(storage),
  }
  const calls: string[] = []
  const call = async (agent: string, tool: keyof typeof executors, input: Value, mode = "direct", sessionId?: string): Promise<Value> => {
    assert(isReviewCallerAllowed(tool, agent, input), `${agent}:${tool}:${input.op}`)
    const host = compileRules(fake.agents.get(agent)!.permissions)(tool, input.op)
    assertHostAllowed(host)
    const decision = await fake.evaluate({ agent, action: tool, resources: [input.op], effect: host ?? "allow" })
    assert.equal(decision.effect, "allow")
    await fake.beforeTool({ agent, tool, input })
    const hostSession = sessionId ?? (input.op === "evidence" && typeof input.unit === "string" ? detectorSession(agent, input.unit) : `session-${agent}`)
    const result = JSON.parse(await (tool === "corvus_review_pr" ? createPrExecutor({ cwd: root, stateDirectory: root, agent, sessionId: hostSession })(input) : executors[tool](input, agent)))
    calls.push(`${mode}:${agent}:${tool}:${input.op}`)
    return result
  }
  return { call, calls, cleanup }
}

export async function scriptedDetection(root: string, storage: string, captureInput: Value, pattern: "both-views" | "primary-only") {
  const before = fingerprintRepository(root), tools = await createScriptedReview(root, storage)
  const primary = "corvus-review", gatherer = "pr-context-gatherer", reviewRoot = "reviews/local-fixture", runId = captureInput.runId
  const call = tools.call
  assert((await call(primary, "corvus_review_lock", { op: "acquire", reviewRoot, runId })).ok)
  const captured = await call(primary, "corvus_review_pr", captureInput)
  assert(captured.ok, JSON.stringify(captured))
  const workspace = await call(primary, "corvus_review_worktree", { op: "acquire", runId, evidence_id: captured.evidence_id, mode: "isolated" })
  assert(workspace.ok && workspace.kind === "snapshot", JSON.stringify(workspace))
  const assigned: { capture: string; coordinates: string[] }[] = []
  for (const capture of [captured.capture, captured.staged_capture].filter(Boolean)) {
    const inventory = await call(gatherer, "corvus_review_pr", { op: "inventory", capture })
    assert(inventory.ok && inventory.complete)
    const coordinates = inventory.files.filter((file: Value) => !file.excluded).map((file: Value) => `${file.path}#*`)
    assigned.push({ capture, coordinates: coordinates.length ? coordinates : ["#*"] })
    assert((await call(gatherer, "corvus_review_pr", { op: "evidence", capture, coordinates: assigned.at(-1)!.coordinates, resolve_only: true })).ok)
  }
  const contextCapture = captured.staged_capture ?? captured.capture
  for (const input of [
    { op: "content", path: "file.txt", side: "head" }, { op: "content", path: "file.txt", side: "base" },
    { op: "history", path: "file.txt", limit: 5 }, { op: "blame", path: "file.txt", side: "base", start_line: 1, end_line: 1 },
    { op: "lineage", reviewed_head: captured.evidence.code_head },
  ]) assert((await call(gatherer, "corvus_review_pr", { ...input, capture: contextCapture })).ok)
  const whole = assigned.map(group => ({ capture: group.capture, coordinates: ["#*"] })), focused = assigned.find(group => group.coordinates[0] !== "#*") ?? assigned[0]
  const units = pattern === "primary-only" ? [{ unit: "plain/std", agent: "pr-code-reviewer", assigned: [whole[0]] }] : [
    { unit: "plain/std", agent: "pr-code-reviewer", assigned: whole },
    { unit: "plain/sec", agent: "security-reviewer", assigned: whole },
    { unit: "v3/security", agent: "security-reviewer", assigned: whole },
    ...Array.from({ length: 9 }, (_, index) => ({ unit: `v3/m${String(index + 1).padStart(3, "0")}`, agent: index < 5 ? "pr-code-reviewer" : "security-reviewer",
      assigned: [{ capture: focused.capture, coordinates: [focused.coordinates[0]] }] })),
  ]
  const unitPlan: UnitTuple[] = [], dimensions: UnitTuple[3][] = ["architecture", "correctness", "conventions", "security"]
  for (const { unit, agent } of units) {
    if (unit === "plain/std") for (const dimension of dimensions.slice(0, 3)) unitPlan.push(["plain", "std", "standards", dimension])
    else if (unit === "plain/sec") {
      for (const dimension of dimensions) unitPlan.push(["plain", "sec", "spec", dimension])
      unitPlan.push(["plain", "sec", "standards", "security"])
    } else unitPlan.push(["v3", unit.split("/")[1], unit === "v3/security" || agent === "pr-code-reviewer" ? "standards" : "spec", unit === "v3/security" ? "security" : "correctness"])
  }
  // Reading one of two views is an incomplete assignment on purpose, which the checked write cannot produce.
  const planned = pattern === "both-views", evidence_id: string = captured.evidence_id
  if (planned) {
    const write = (final: boolean) => call(primary, "corvus_review_persist", { op: "write_meta", reviewRoot, headSha: captured.evidence.code_head, name: "unit-plan.yaml",
      meta: { unit_plan: unitPlan, evidence_id, groups: Object.fromEntries(units.slice(3).map(({ unit }) => [unit.slice(3), ["inside/a.txt#*"]])), final } })
    assert.deepEqual((await write(false)).items, [{ kind: "missing", view: "staged", coordinate: "file.txt#*", lines: 2 }])
    const { row } = (await write(true)).items[0]
    unitPlan.push(row); units.push({ unit: row.slice(0, 2).join("/"), agent: "pr-code-reviewer", assigned: whole })
  }
  const texts: { capture: string; text: string }[] = []
  for (const { unit, agent, assigned } of units) {
    const session = detectorSession(agent, unit)
    for (const group of planned ? whole.map(({ capture }) => ({ capture })) : assigned) {
      const inventory = await call(agent, "corvus_review_pr", { op: "inventory", capture: group.capture }, "code-mode", session)
      const first = await call(agent, "corvus_review_pr", { op: "evidence", ...group, unit, page: 1 }, "code-mode", session)
      if (planned && unit === "v3/x900" && group.capture === captured.capture) { assert.equal(first.reason, "nothing-assigned"); continue }
      assert(inventory.ok && inventory.complete && first.ok)
      const pages = [first, ...await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call(agent, "corvus_review_pr", { op: "evidence", ...group, unit, page: index + 2 }, "code-mode", session)))]
      for (const evidence of pages) {
        assert(evidence.ok)
        assert.deepEqual(evidence.errors, [])
        texts.push({ capture: group.capture, text: evidence.items.map((item: Value) => item.text ?? "").join("") })
      }
    }
  }
  const dispatched = units.map(({ agent, assigned, ...unit }) => ({ ...unit, ...(planned ? {} : { assigned }), session: detectorSession(agent, unit.unit) }))
  const groups = pattern === "both-views" ? [[dispatched[0]], [dispatched[1]], [dispatched[2]], dispatched.slice(3, 8), dispatched.slice(8)] : [dispatched]
  const settlements: Value[] = []
  for (const group of groups) {
    const response = await call(primary, "corvus_review_pr", { op: "coverage", ...(planned ? { evidence_id } : {}), units: group, page: 1 })
    assert(response.ok && response.settled && response.summary_complete)
    settlements.push(response)
  }
  const coverage = settlements.at(-1)!, storedCoverage = readCoverageRecord(root, coverage.coverage_id), run = readRunCoverage(root, captured.evidence_id)
  assert(storedCoverage.ok && run.ok)
  const input = { schema: "review-input/1", mode: "local", repo: "project", pr_number: null,
    evidence: { evidence_id: captured.evidence_id }, description: { source: "local", text: "Quoted `code`" } }
  const direct = await call(primary, "corvus_review_persist", { op: "write_input", reviewRoot, input })
  assert(direct.ok, JSON.stringify(direct))
  const bytes = readFileSync(direct.path)
  assert(auditPersistedReviewInput(bytes).ok)
  assert.deepEqual(JSON.parse(bytes.toString()).evidence, captured.evidence)
  const started = await call(primary, "corvus_review_persist", { op: "begin", reviewRoot, target: "input" })
  assert(started.ok)
  for (const [key, value] of Object.entries(input)) assert((await call(primary, "corvus_review_persist", { op: "append", reviewRoot, staging_id: started.staging_id, key, value }, "code-mode")).ok)
  const staged = await call(primary, "corvus_review_persist", { op: "finalize", reviewRoot, staging_id: started.staging_id, expected_keys: Object.keys(input) }, "code-mode")
  assert(staged.ok)
  assert.deepEqual(readFileSync(staged.path), bytes)
  assert((await call(primary, "corvus_review_worktree", { op: "release", runId })).ok)
  const releasedCoverage = readCoverageRecord(root, coverage.coverage_id)
  assert(!releasedCoverage.ok && releasedCoverage.reason === "coverage-released")
  const releasedRun = readRunCoverage(root, captured.evidence_id)
  assert(!releasedRun.ok && releasedRun.reason === "coverage-released")
  assert.equal((await call(primary, "corvus_review_persist", { op: "write_input", reviewRoot, input })).reason, "evidence-unknown")
  assert((await call(primary, "corvus_review_lock", { op: "release", reviewRoot, runId, mode: "delete" })).ok)
  await tools.cleanup?.()
  const changes = diffFingerprints(before, fingerprintRepository(root), { objectMtimes: "strict" })
  assert.deepEqual(changes, [])
  return { captured, assigned, unitPlan, dispatched, settlements, coverage, coverageRecord: storedCoverage.record, runCoverageRecord: run.record, texts, calls: tools.calls, persisted: JSON.parse(bytes.toString()) }
}
