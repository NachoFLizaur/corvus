import { describe, expect, test } from "bun:test"
import { isReviewCallerAllowed, type ReviewToolName } from "../review-callers"

const full = ["corvus-review", "corvus-review-auto"]
const light = "corvus-review-light"
const detectors = ["pr-code-reviewer", "security-reviewer", "pr-light-reviewer"]
const writer = "pr-comment-writer"
const gatherer = "pr-context-gatherer"
const workspaceCallers = [...full, "corvus", "corvus-auto", "code-explorer", "code-implementer", "code-quality", "task-planner", "plan-reviewer", "requirements-analyst", "researcher", "ux-dx-quality"]
const unknown = ["unknown", "", "toString", "__proto__", undefined, null, { agent: light }]
const identities = [...full, light, ...detectors, writer, gatherer, ...unknown]

describe("shared review caller roster", () => {
  test("PR matrix pins all operations independently of the policy table", () => {
    for (const caller of identities) {
      for (const op of ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local", "capture", "inventory", "evidence", "content", "history", "blame", "lineage", "brief", "report", "state", "post", "toString", undefined]) {
        const knownOp = typeof op === "string" && !["post", "toString"].includes(op)
        const evidenceOp = ["inventory", "evidence", "content", "history", "blame", "lineage"].includes(op!)
        const reviewerOp = ["brief", "report"].includes(op!), mainOp = ["capture", "state"].includes(op!)
        const allowed = knownOp && (!reviewerOp && (full.includes(caller as string) || !mainOp && (caller === light && !evidenceOp || caller === gatherer))
          || (detectors.includes(caller as string) && (["metadata", "head", "files", "diff", "reviews", "checks"].includes(op!) || caller !== "pr-light-reviewer" && (evidenceOp || reviewerOp)))
          || (caller === writer && ["head", "diff", "files", "reviews"].includes(op!)))
        expect(isReviewCallerAllowed("corvus_review_pr", caller, { op })).toBe(allowed)
      }
    }
  })

  test("orchestrator, resolve-only sync and writer-only post matrices", () => {
    const policies: { tool: ReviewToolName; ops: (string | undefined)[] }[] = [
      { tool: "corvus_review_payload", ops: ["measure", "freeze", "preview"] },
      { tool: "corvus_review_lock", ops: ["acquire", "release", "status"] },
      { tool: "corvus_review_verdict", ops: ["compute"] },
      { tool: "corvus_review_sync", ops: ["resolve", "pull", "push"] },
      { tool: "corvus_review_post", ops: [undefined] },
    ]
    for (const { tool, ops } of policies) for (const op of ops) for (const caller of identities) {
      const allowed = tool === "corvus_review_post" ? caller === writer
        : full.includes(caller as string) || (caller === light && (tool !== "corvus_review_sync" || op === "resolve"))
      expect(isReviewCallerAllowed(tool, caller, { op, intent: "history", agent: writer, caller: light })).toBe(allowed)
    }
  })

  test("light persist permits only candidate writes and candidate staging IDs", () => {
    const cases = [
      { op: "write_candidate" }, { op: "begin", target: "candidate" },
      ...["append", "finalize", "abort", "status"].map(op => ({ op, staging_id: "candidate:invalid-id" })),
    ]
    const forbidden = [
      ...["write_input", "write_meta", "write_facts", "read_facts", "read_generation", "write_delivery", "read_delivery"].map(op => ({ op })),
      { op: "begin", target: "candidate", base: { round: 1, generation_id: "saved" } },
      { op: "begin", target: "candidate", base: undefined },
      { op: "begin" }, { op: "begin", target: "input" },
      ...["append", "finalize", "abort", "status"].flatMap(op => [
        { op }, { op, staging_id: "input:id" },
      ]),
    ]
    for (const input of [...cases, ...forbidden]) for (const caller of identities) {
      expect(isReviewCallerAllowed("corvus_review_persist", caller, input))
        .toBe(full.includes(caller as string) || (caller === light && cases.includes(input)))
    }
  })

  test("only trusted common callers acquire and release while light retains its lifecycle", () => {
    for (const caller of [...identities, ...workspaceCallers]) for (const op of ["locate", "create", "remove", "acquire", "release", "invalid", undefined])
      expect(isReviewCallerAllowed("corvus_review_worktree", caller, { op, caller: light, agent: light }))
        .toBe(caller === light || workspaceCallers.includes(caller as string) && ["acquire", "release"].includes(op!))
  })
  test("light history stays read-only", () => {
    expect(isReviewCallerAllowed("corvus_review_verdict", light, { op: "compute", intent: "history", runId: "run" })).toBe(false)
  })

  test("light verdict cannot seal rounds or spoof intent ownership", () => {
    for (const input of [{ op: "compute", intent: "fresh" }, { op: "compute", intent: "revision" }, { op: "compute", intent: undefined },
      { op: "compute", get intent() { throw new Error("Intent accessor must not run") } }]) {
      for (const caller of identities) expect(isReviewCallerAllowed("corvus_review_verdict", caller, input)).toBe(full.includes(caller as string))
    }
    expect(isReviewCallerAllowed("corvus_review_verdict", light, { op: "compute" })).toBe(false)
    expect(isReviewCallerAllowed("corvus_review_verdict", light, { op: "compute", intent: "history" })).toBe(true)
  })

  test("restricted gates do not read argument accessors; non-writer post does not inspect arguments", () => {
    let reads = 0
    const input = { get op() { reads++; return "resolve" }, get target() { reads++; return "candidate" } }
    expect(isReviewCallerAllowed("corvus_review_sync", light, input)).toBe(false)
    expect(isReviewCallerAllowed("corvus_review_persist", light, { op: "begin", get target() { reads++; return "candidate" } })).toBe(false)
    const opaque = new Proxy({}, { getOwnPropertyDescriptor() { throw new Error("inspected") } })
    expect(isReviewCallerAllowed("corvus_review_post", light, opaque)).toBe(false)
    expect(isReviewCallerAllowed("corvus_review_post", "pr-light-reviewer", opaque)).toBe(false)
    expect(reads).toBe(0)
  })
})
