import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import type { ReviewControls } from "../review-controls"
import { type ReferenceEvidence } from "../review-evidence-binding"
import { sealEvidenceIdentity } from "../review-evidence-identity"
import type { CandidateRequest } from "../review-payload"
import { deriveRoundEvidence } from "../review-round-evidence"

const HEAD = "a".repeat(40)
const ID = "logic-standards-plain-std-001"
const line = (id = ID, label = "minor", axis = "standards", dimension = "correctness") => `**${label}** (${axis}/${dimension}, ${id}): Finding`
function fixture(): Required<Omit<Parameters<typeof deriveRoundEvidence>[0], "priorCoverage">> {
  const controls: ReviewControls = { schema: "controls/5", attempt_id: "11111111-1111-4111-8111-111111111111", intent: "fresh", code_head: HEAD,
    analysis: { delta_base: null, coverage_record: null, degradation: [], omissions: { aliases: 0, incomplete_units: 0, coverage_gaps: 0 }, local_snapshot_id: null,
      evidence_id: null, mode: "pr", owner: "example", repo: "project", pr_number: 42, branch: null,
      base_sha: "b".repeat(40), observed_head: HEAD, dirty: null,
      action: "COMMENT_ONLY", event: "COMMENT", reviewability: "complete", autonomous: true, delta: { available: false, reviewed_head_sha: null }, scope: "full",
      coverage_gaps: [], unit_results: [{ tuple: ["plain", "std", "standards", "correctness"], status: "completed" }], coverage_complete: true,
      sampled: false, reduced_scope: false, coverage_warning: null, ledger_condensed: false, ledger_limitation: null, max_nits: 3, max_minors: 6,
      history: { source: "local", complete: true, disclosures: [] }, aliases: [] }, presentation: { verdict_claim: "not_converged", converged_opening: false } }
  const identity = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 42, observed_head: HEAD, code_head: HEAD,
    requested_base: "b".repeat(40), merge_base: "b".repeat(40), merge_base_source: "local", local_snapshot: null,
    patch: { policy: "canonical-patch/1", id: "captured", source: "git-objects", sha256: "c".repeat(64), files: 1, reviewable_files: 1, hunks: 1, bytes: 10 } })
  controls.analysis.evidence_id = identity.evidence_id
  const evidence: ReferenceEvidence = { ok: true, identity, member: Buffer.from("evidence"), digest: "e".repeat(64), evidence_id: identity.evidence_id, complete: true }
  const candidate: CandidateRequest = { commit_id: HEAD, event: "COMMENT", body: line(), comments: [] }
  return { candidate, controls, evidence, plan: controls.analysis.unit_results.map(row => row.tuple), round: 1 }
}

describe("candidate-derived round evidence", () => {
  test("counts body and inline documents by label, primary axis and dimension with origin unavailable", () => {
    const value = fixture()
    value.candidate.comments.push({ path: "source.ts", line: 1, side: "RIGHT", body: line("sec-spec-v3-security-001", "major", "spec", "security") })
    value.controls.analysis.unit_results.push({ tuple: ["v3", "security", "spec", "security"], status: "completed" })
    value.plan.push(["v3", "security", "spec", "security"])
    const result = deriveRoundEvidence(value)
    expect(result).toMatchObject({ ok: true, full: true, coverage: [], counts: { standards: { minor: 1 }, spec: { major: 1 }, total: { minor: 1, major: 1 },
      by_dimension: { correctness: { minor: 1 }, security: { major: 1 } }, actionable_total: 2, origin_available: false, by_origin: null } })
  })

  test("fenced, quoted and HTML-hidden identities never count", () => {
    const value = fixture()
    value.candidate.body = [line(), "", "```ts", line(), "```", "", `> ${line()}`, "", "<!--", line(), "-->", "", "<div>", line(), "</div>", ""].join("\n")
    expect(deriveRoundEvidence(value)).toMatchObject({ ok: true, counts: { total: { minor: 1 } }, full: true })
  })

  test("an unplanned plain security contribution remains unmapped and names its missing tuple", () => {
    const value = fixture(), id = "sec-standards-plain-sec-001"
    value.candidate.body = line(id, "major", "standards", "security")
    expect(deriveRoundEvidence(value)).toMatchObject({ ok: true, full: false,
      coverage: [`unmapped-finding:${id}:missing-tuple:["plain","sec","standards","security"]`] })
  })

  test("minor and nitpick caps count every pre-fit identity and delta rounds force a zero nit cap", () => {
    const value = fixture()
    value.controls.analysis.max_minors = 1
    value.candidate.comments.push({ path: "source.ts", line: 1, side: "RIGHT", body: line("logic-standards-plain-std-002") })
    expect(deriveRoundEvidence(value)).toEqual({ ok: false, reason: "presentation-caps-exceeded" })
    value.candidate.comments = []; value.candidate.body = line(ID, "nitpick")
    expect(deriveRoundEvidence(value)).toMatchObject({ ok: true, caps_applied: { max_nits: 3 }, counts: { actionable_total: 0 } })
    value.controls.analysis.scope = "delta"
    expect(deriveRoundEvidence({ ...value, round: 2 })).toEqual({ ok: false, reason: "presentation-caps-exceeded" })
  })
})
