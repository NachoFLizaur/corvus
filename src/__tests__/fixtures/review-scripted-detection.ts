import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { compileRules } from "../../evaluate-rules"
import { isReviewCallerAllowed } from "../../review-callers"
import { readCoverageRecord, readRunCoverage } from "../../review-evidence-coverage"
import { auditPersistedReviewInput } from "../../review-input-schema"
import { createLockExecutor } from "../../review-lock"
import { createPersistExecutor } from "../../review-persist"
import { createPrExecutor, type PrOptions } from "../../review-pr"
import { createWorktreeExecutor } from "../../review-worktree"
import { enforceProtected } from "../../v2/enforce-protected"
import { registerAgents } from "../../v2/register-agents"
import { createFakeContext, fakeModel } from "../fake-context"
import { diffFingerprints, fingerprintRepository } from "./review-repo-preservation"

type Value = Record<string, any>

function assertHostAllowed(effect: "allow" | "ask" | "deny" | undefined): asserts effect is "allow" | "ask" | undefined {
  assert.notEqual(effect, "deny")
}

export async function createScriptedReview(root: string, storage: string, exec?: PrOptions["exec"]) {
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
    corvus_review_pr: createPrExecutor({ cwd: root, stateDirectory: root, exec }),
    corvus_review_worktree: createWorktreeExecutor({ cwd: root, stateDirectory: root }),
    corvus_review_persist: createPersistExecutor(storage, { stateDirectory: root }),
    corvus_review_lock: createLockExecutor(storage),
  }
  const calls: string[] = []
  const call = async (agent: string, tool: keyof typeof executors, input: Value, mode = "direct"): Promise<Value> => {
    assert(isReviewCallerAllowed(tool, agent, input), `${agent}:${tool}:${input.op}`)
    const host = compileRules(fake.agents.get(agent)!.permissions)(tool, input.op)
    assertHostAllowed(host)
    const decision = await fake.evaluate({ agent, action: tool, resources: [input.op], effect: host ?? "allow" })
    assert.equal(decision.effect, "allow")
    await fake.beforeTool({ agent, tool, input })
    const result = JSON.parse(await (tool === "corvus_review_pr" ? createPrExecutor({ cwd: root, stateDirectory: root, exec, agent, sessionId: `session-${agent}` })(input) : executors[tool](input, agent)))
    calls.push(`${mode}:${agent}:${tool}:${input.op}`)
    return result
  }
  return { fake, call, calls, cleanup }
}

export async function scriptedDetection(root: string, storage: string, captureInput: Value, exec?: PrOptions["exec"]) {
  const before = fingerprintRepository(root), tools = await createScriptedReview(root, storage, exec)
  const primary = "corvus-review", gatherer = "pr-context-gatherer", reviewRoot = "reviews/local-fixture", runId = captureInput.runId
  const call = tools.call
  assert((await call(primary, "corvus_review_lock", { op: "acquire", reviewRoot, runId })).ok)
  const captured = await call(primary, "corvus_review_pr", captureInput)
  assert(captured.ok, JSON.stringify(captured))
  const workspace = await call(primary, "corvus_review_worktree", { op: "acquire", runId, evidence_id: captured.evidence_id, mode: "isolated" })
  assert(workspace.ok && workspace.kind === "snapshot", JSON.stringify(workspace))
  const assigned: { capture: string; coordinates: string[] }[] = []
  const inventories: Value[] = []
  for (const capture of [captured.capture, captured.staged_capture].filter(Boolean)) {
    const inventory = await call(gatherer, "corvus_review_pr", { op: "inventory", capture })
    assert(inventory.ok && inventory.complete)
    inventories.push(inventory)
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
  const primaryGroup = assigned.find(group => group.capture === captured.capture)!, primaryUnit = "primary-only"
  const primaryPage = await call("pr-code-reviewer", "corvus_review_pr", { op: "evidence", ...primaryGroup, unit: primaryUnit, page: 1 })
  await Promise.all(Array.from({ length: primaryPage.pages - 1 }, (_, index) => call("pr-code-reviewer", "corvus_review_pr", { op: "evidence", ...primaryGroup, unit: primaryUnit, page: index + 2 })))
  const primaryCoverage = await call(primary, "corvus_review_pr", { op: "coverage", units: [{ unit: primaryUnit, assigned: [primaryGroup] }] })
  const primaryStored = readCoverageRecord(root, primaryCoverage.coverage_id), primaryRun = readRunCoverage(root, captured.evidence_id)
  assert(primaryStored.ok && primaryRun.ok)
  const primaryCoverageRecord = primaryStored.record, primaryRunCoverageRecord = primaryRun.record
  const units: { unit: string; assigned: typeof assigned }[] = [], texts: { capture: string; text: string }[] = []
  for (const [index, detector] of ["pr-code-reviewer", "security-reviewer"].entries()) {
    const unit = index ? "security" : "standards"
    units.push({ unit, assigned })
    for (const group of assigned) {
      const inventory = await call(detector, "corvus_review_pr", { op: "inventory", capture: group.capture }, "code-mode")
      const first = await call(detector, "corvus_review_pr", { op: "evidence", ...group, unit, page: 1 }, "code-mode")
      assert(inventory.ok && inventory.complete && first.ok)
      const pages = [first, ...await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => call(detector, "corvus_review_pr", { op: "evidence", ...group, unit, page: index + 2 }, "code-mode")))]
      for (const evidence of pages) {
        assert(evidence.ok)
        assert.deepEqual(evidence.errors, [])
        texts.push({ capture: group.capture, text: evidence.items.map((item: Value) => item.text ?? "").join("") })
      }
      assert(pages.at(-1)!.receipt)
    }
  }
  const coverage = await call(primary, "corvus_review_pr", { op: "coverage", units })
  assert(coverage.ok && coverage.complete && coverage.totals.covered_units === units.length)
  const storedCoverage = readCoverageRecord(root, coverage.coverage_id)
  assert(storedCoverage.ok)
  const coverageRecord = storedCoverage.record
  const run = readRunCoverage(root, captured.evidence_id)
  assert(run.ok)
  const runCoverageRecord = run.record
  assert(coverageRecord.captures.every(view => view.evidence_id === captured.evidence_id))
  assert.equal(coverageRecord.captures.find(view => view.capture === captured.capture)?.view, "primary")
  if (captured.staged_capture) assert.equal(coverageRecord.captures.find(view => view.capture === captured.staged_capture)?.view, "staged")
  const input = { schema: "review-input/1", mode: captureInput.mode === "local" ? "local" : "pr", repo: "project", pr_number: captureInput.mode === "local" ? null : 1,
    evidence: { evidence_id: captured.evidence_id }, description: { source: captureInput.mode === "local" ? "local" : "pr-body", text: "Quoted `code`" } }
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
  if (captured.staged_capture) {
    assert(assigned.some(group => group.capture === captured.staged_capture && group.coordinates.includes("file.txt#*")))
    assert(texts.some(item => item.capture === captured.staged_capture && item.text.includes("+B")))
    assert(primaryCoverage.summary.captures.find((view: Value) => view.capture === captured.staged_capture).covered_hunks === 0)
  }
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
  return { captured, assigned, inventories, coverage, coverageRecord, runCoverageRecord, texts, primaryCoverage, primaryCoverageRecord, primaryRunCoverageRecord, calls: tools.calls, changes, persisted: JSON.parse(bytes.toString()), workspace }
}
