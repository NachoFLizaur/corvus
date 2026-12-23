import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { compileRules } from "../../evaluate-rules"
import { isReviewCallerAllowed } from "../../review-callers"
import type { UnitTuple } from "../../review-document-shape"
import { readRunCoverage } from "../../review-detection"
import { auditPersistedReviewInput } from "../../review-input-schema"
import { createLockExecutor } from "../../review-lock"
import { createPersistExecutor } from "../../review-persist"
import { createPrExecutor } from "../../review-pr"
import { createWorktreeExecutor } from "../../review-worktree"
import { enforceProtected } from "../../v2/enforce-protected"
import { registerAgents } from "../../v2/register-agents"
import { registerHooks } from "../../v2/register-hooks"
import { createFakeContext, fakeModel } from "../fake-context"
import { diffFingerprints, fingerprintRepository } from "./review-repo-preservation"
import { createReviewer, done } from "./review-reviewer"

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
  await registerHooks(fake.ctx)
  const executors = {
    corvus_review_pr: createPrExecutor({ cwd: root, stateDirectory: root }),
    corvus_review_worktree: createWorktreeExecutor({ cwd: root, stateDirectory: root }),
    corvus_review_persist: createPersistExecutor(storage, { stateDirectory: root }),
    corvus_review_lock: createLockExecutor(storage),
  }
  const calls: string[] = []
  const call = async (agent: string, tool: keyof typeof executors, input: Value, mode = "direct", sessionId = `session-${agent}`, callId?: string): Promise<Value> => {
    assert(isReviewCallerAllowed(tool, agent, input), `${agent}:${tool}:${input.op}`)
    const host = compileRules(fake.agents.get(agent)!.permissions)(tool, input.op)
    assertHostAllowed(host)
    const decision = await fake.evaluate({ agent, action: tool, resources: [input.op], effect: host ?? "allow" })
    assert.equal(decision.effect, "allow")
    await fake.beforeTool({ agent, tool, input })
    const result = JSON.parse(await (tool === "corvus_review_pr" ? createPrExecutor({ cwd: root, stateDirectory: root, agent, sessionId, callId })(input) : executors[tool](input, agent)))
    calls.push(`${mode}:${agent}:${tool}:${input.op}`)
    return result
  }
  const reviewer = (evidenceId: string) => createReviewer(fake, async (tool, args, agent, session, id) => JSON.stringify(await call(agent, tool as keyof typeof executors, args, "code-mode", session, id)), evidenceId)
  return { call, calls, cleanup, reviewer }
}

export async function scriptedDetection(root: string, storage: string, captureInput: Value) {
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
  const units = ["plain/std", "plain/sec", "v3/security", ...Array.from({ length: 9 }, (_, index) => `v3/${index < 5 ? "m" : "q"}00${index + 1}`)].map(unit => ({ unit, agent: /sec|q/.test(unit) ? "security-reviewer" : "pr-code-reviewer" }))
  const unitPlan: UnitTuple[] = [], dimensions: UnitTuple[3][] = ["architecture", "correctness", "conventions", "security"]
  for (const { unit, agent } of units) {
    if (unit === "plain/std") for (const dimension of dimensions.slice(0, 3)) unitPlan.push(["plain", "std", "standards", dimension])
    else if (unit === "plain/sec") {
      for (const dimension of dimensions) unitPlan.push(["plain", "sec", "spec", dimension])
      unitPlan.push(["plain", "sec", "standards", "security"])
    } else unitPlan.push(["v3", unit.split("/")[1], unit === "v3/security" || agent === "pr-code-reviewer" ? "standards" : "spec", unit === "v3/security" ? "security" : "correctness"])
  }
  const evidence_id: string = captured.evidence_id
  const write = (final: boolean) => call(primary, "corvus_review_persist", { op: "write_meta", reviewRoot, headSha: captured.evidence.code_head, name: "unit-plan.yaml",
    meta: { unit_plan: unitPlan, evidence_id, groups: Object.fromEntries(units.slice(3).map(({ unit }) => [unit.slice(3), ["inside/a.txt#*"]])),
      focus: Object.fromEntries(units.filter(({ unit }) => unit.startsWith("v3/q")).map(({ unit }) => [unit.slice(3), "Keep the value."])), final } })
  assert.deepEqual((await write(false)).items, [{ kind: "missing", view: "staged", coordinate: "file.txt#*", lines: 2 }])
  const { items: [{ row }], dispatch } = await write(true)
  unitPlan.push(row); units.push({ unit: row.slice(0, 2).join("/"), agent: "pr-code-reviewer" })
  assert.deepEqual(dispatch.map(({ unit, agent }: Value) => ({ unit, agent })), units)
  const texts: { capture: string; text: string }[] = [], reviewer = tools.reviewer(evidence_id)
  for (const { unit, agent } of units) {
    const { read, report } = reviewer(unit, detectorSession(agent, unit), agent)
    for (const evidence of (await read()).read) {
      assert(evidence.ok)
      assert.deepEqual(evidence.errors, [])
      texts.push({ capture: evidence.capture, text: evidence.items.map((item: Value) => item.text ?? "").join("") })
    }
    assert((await report({ done })).ok)
  }
  const state = await call(primary, "corvus_review_pr", { op: "state" }), run = readRunCoverage(root, evidence_id)
  assert(run.ok)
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
  const releasedRun = readRunCoverage(root, captured.evidence_id)
  assert(!releasedRun.ok && releasedRun.reason === "coverage-released")
  assert.equal((await call(primary, "corvus_review_persist", { op: "write_input", reviewRoot, input })).reason, "evidence-unknown")
  assert((await call(primary, "corvus_review_lock", { op: "release", reviewRoot, runId, mode: "delete" })).ok)
  await tools.cleanup?.()
  const changes = diffFingerprints(before, fingerprintRepository(root), { objectMtimes: "strict" })
  assert.deepEqual(changes, [])
  return { captured, assigned, units, state, run: run.record, texts, calls: tools.calls, persisted: JSON.parse(bytes.toString()) }
}
