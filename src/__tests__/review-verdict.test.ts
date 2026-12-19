import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { createHash } from "node:crypto"
import { tmpdir } from "node:os"
import { join } from "node:path"
import yaml from "js-yaml"
import { write_candidate, write_document, write_meta } from "../review-persist"
import { compute, createVerdictExecutor, type VerdictInput, type VerdictOptions } from "../review-verdict"
import type { PrData, PrResult } from "../review-pr"
import { bindCandidate, dualFinding, dualPassRound, tupleKey, type FixtureFinding } from "./fixtures/review-dual-pass"

const root = ".corvus/tasks/example/reviews/pr42", head = (n: number) => n.toString(16).padStart(40, "0")
type Fixture = { workspace: string; root: string; opts: VerdictOptions }
async function fixture(run: (value: Fixture) => unknown | Promise<unknown>) {
  const workspace = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-verdict-")))
  try { await run({ workspace, root, opts: { reviewStateRoot: join(workspace, ".corvus") } }) }
  finally { fs.rmSync(workspace, { recursive: true, force: true }) }
}
const prior = (n = 0): PrResult<PrData["reviews"]> => ({ ok: true, api_calls: 2, complete_pagination: true, complete_threads: true, threads: [], dispositions: [],
  reviews: Array.from({ length: n }, (_, i) => ({ id: i + 1, user: "corvus-bot", state: "COMMENTED", commit_id: head(i + 1),
    submitted_at: `2026-01-${String(i + 1).padStart(2, "0")}T12:00:00Z`, html_url: `https://github.com/example/project/pull/42#pullrequestreview-${i + 1}`,
    body: `<!-- corvus-review v1 head:${head(i + 1)} -->` })) })
function args(f: Fixture, extra: Partial<VerdictInput> = {}): VerdictInput {
  const local = f.root.endsWith("local-topic")
  return { reviewRoot: f.root, owner: "example", name: "project", pr: local ? null : 42, ...(local ? { branch: "topic" } : {}),
    config: {}, priorReviews: prior(), ...extra }
}
function save(f: Fixture, n: number, findings: FixtureFinding[] = [], local = false) {
  const round = dualPassRound({ head: head(n), root: f.root, round: n, findings, ...(local ? { pr: null, branch: "topic" } : {}) })
  const candidate = write_candidate({ reviewRoot: f.root, candidate: round.candidate }, f.opts)
  expect(candidate).toMatchObject({ ok: true })
  if (!candidate.ok) throw new Error(JSON.stringify(candidate))
  expect(candidate.sha256).toBe(createHash("sha256").update(fs.readFileSync(join(f.workspace, f.root, head(n), "candidate.json"))).digest("hex"))
  round.document.synthesis_controls.candidate_sha256 = candidate.sha256
  expect(write_meta({ reviewRoot: f.root, headSha: head(n), name: "unit-plan.yaml", meta: { unit_plan: Object.keys(round.document.unit_results).map(key => JSON.parse(key)) } }, f.opts)).toMatchObject({ ok: true })
  expect(write_document({ reviewRoot: f.root, headSha: head(n), sections: [{ heading: "REVIEW_DOCUMENT",
    body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: round.document })}\`\`\`` }] }, f.opts)).toMatchObject({ ok: true })
  return round
}
function history(f: Fixture, n: number, findings: FixtureFinding[] = [], local = false) {
  save(f, n, findings, local)
  expect(write_meta({ reviewRoot: f.root, headSha: head(n), meta: { schema_version: 1, head_sha: head(n), series_round: n,
    ...(local ? { mode: "local", repo: "project", pr_number: null, branch: "topic" } : { owner: "example", repo: "project", pr_number: 42 }) } }, f.opts)).toMatchObject({ ok: true })
}
const candidatePath = (f: Fixture, n: number) => join(f.workspace, f.root, head(n), "candidate.json")
const writeControl = (f: Fixture, n: number, document: object) => write_document({ reviewRoot: f.root, headSha: head(n), sections: [{ heading: "REVIEW_DOCUMENT",
  body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }] }, f.opts)

describe("candidate-derived round verdict", () => {
  test.each(["missing", "invalid", "mismatched", "matching"])("control round diagnostic: %s", variant => fixture(f => {
    const round = save(f, 1)
    if (variant === "missing") Reflect.deleteProperty(round.document.synthesis_controls, "series_round")
    if (variant === "invalid") round.document.synthesis_controls.series_round = 0
    if (variant === "mismatched") round.document.synthesis_controls.series_round = 2
    const saved = writeControl(f, 1, round.document)
    expect(saved).toMatchObject({ ok: true })
    expect(saved.ok ? saved.warnings : undefined).toEqual(variant === "matching" ? undefined
      : [variant === "mismatched" ? "invalid-candidate" : "invalid-document"])
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toMatchObject(variant === "matching" ? { ok: true }
      : { ok: false, reason: variant === "mismatched" ? "invalid-candidate" : "invalid-document" })
  }))
  test("counts body and inline labels, not ignored document summaries or indexes", () => fixture(f => {
    const standard = dualFinding("standards", "plain", "correctness", "minor"), spec = dualFinding("spec", "v3", "security", "major")
    const round = save(f, 1, [standard, spec])
    Object.assign(round.document, { findings: [], summary: { stats: { majors: 999 } }, pass_results: "ignored" })
    round.candidate.body = round.candidate.body.split(`**major**`)[0] + `- \`src/example.ts:1\`: major, title (${spec.id})`
    round.candidate.comments = [{ path: spec.file, line: 1, side: "RIGHT", body: `**major** (spec/security, ${spec.id}): Title\nEvidence` }]
    expect(write_candidate({ reviewRoot: f.root, candidate: round.candidate }, f.opts)).toMatchObject({ ok: true })
    bindCandidate(round.document, round.candidate)
    expect(writeControl(f, 1, round.document)).toMatchObject({ ok: true })
    const result = compute(args(f, { code_head: head(1) }), f.opts)
    expect(result).toMatchObject({ ok: true, round: 1, converged: false, counts: { standards: { minor: 1 }, spec: { major: 1 }, total: { major: 1, minor: 1 }, actionable_total: 2 } })
    expect(JSON.stringify(result)).not.toContain("Evidence")
  }))
  test.each(["missing", "JSON", "schema", "commit", "marker head", "marker round", "duplicate", "provenance", "symlink"])("candidate diagnostic: %s", variant => fixture(f => {
    const round = save(f, 1, [dualFinding("standards", "plain", "correctness")]), path = candidatePath(f, 1)
    if (variant === "missing") fs.unlinkSync(path)
    if (variant === "JSON") fs.writeFileSync(path, "{")
    if (variant === "schema") fs.writeFileSync(path, "{}")
    if (variant === "commit") round.candidate.commit_id = head(2)
    if (variant === "marker head") round.candidate.body = round.candidate.body.replace(head(1), head(2))
    if (variant === "marker round") round.candidate.body = round.candidate.body.replace("round=1", "round=2")
    if (variant === "duplicate") round.candidate.body += "\n" + round.candidate.body.split("\n").find(line => line.startsWith("**"))
    if (variant === "provenance") round.candidate.body = round.candidate.body.replace("plain-std", "v3-m999")
    if (["commit", "marker head", "marker round", "duplicate", "provenance"].includes(variant)) fs.writeFileSync(path, JSON.stringify(round.candidate))
    if (variant === "duplicate" || variant === "provenance") {
      round.document.synthesis_controls.candidate_sha256 = createHash("sha256").update(fs.readFileSync(path)).digest("hex")
      writeControl(f, 1, round.document)
    }
    if (variant === "symlink") { fs.unlinkSync(path); fs.symlinkSync(join(f.workspace, f.root, "candidate.json"), path) }
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: variant === "missing" ? "missing-candidate"
      : variant === "duplicate" ? "duplicate-finding" : variant === "provenance" ? "invalid-finding-provenance" : "invalid-candidate" })
    expect(fs.existsSync(join(f.workspace, f.root, head(1), "verdict.yaml"))).toBe(false)
  }))
  test("reproduction replaces the head snapshot and verdict sees only the latest labels", () => fixture(f => {
    const item = dualFinding("standards", "plain", "correctness", "major"), round = save(f, 1, [item])
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toMatchObject({ counts: { total: { major: 1 } } })
    round.candidate.body = round.candidate.body.split("**major**")[0]
    expect(write_candidate({ reviewRoot: f.root, candidate: round.candidate }, f.opts)).toMatchObject({ ok: true })
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: "invalid-candidate" })
    bindCandidate(round.document, round.candidate)
    writeControl(f, 1, round.document)
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toMatchObject({ counts: { total: { major: 0 } } })
  }))
  test.each(["minor", "nitpick"] as const)("aggregate %s presentation cap remains enforced", label => fixture(f => {
    const findings = Array.from({ length: label === "minor" ? 7 : 4 }, (_, i) => {
      const finding = dualFinding(i % 2 ? "spec" : "standards", "plain", "correctness", label)
      return { ...finding, id: finding.id.replace(/001$/, String(i + 1).padStart(3, "0")) }
    })
    save(f, 1, findings)
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: "presentation-caps-exceeded" })
  }))
  test("delta zero-nit policy reads review_context.delta", () => fixture(f => {
    history(f, 1)
    const round = save(f, 2, [dualFinding("standards", "plain", "correctness", "nitpick")])
    round.document.review_context.delta = { available: true }
    writeControl(f, 2, round.document)
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toEqual({ ok: false, reason: "presentation-caps-exceeded" })
  }))
  test.each(["matching", "missing row", "extra row", "malformed"])("parent plan: %s", variant => fixture(f => {
    const round = save(f, 1), plan = Object.keys(round.document.unit_results).map(key => JSON.parse(key))
    if (variant === "missing row") plan.push(["v3", "q002", "spec", "correctness"])
    if (variant === "extra row") plan.pop()
    write_meta({ reviewRoot: f.root, headSha: head(1), name: "unit-plan.yaml", meta: { unit_plan: plan } }, f.opts)
    if (variant === "malformed") fs.writeFileSync(join(f.workspace, f.root, head(1), "unit-plan.yaml"), "unit_plan: null\n")
    const result = compute(args(f, { code_head: head(1) }), f.opts)
    expect(result).toMatchObject(variant === "matching" ? { ok: true } : { ok: false, reason: variant === "missing row" ? "missing-unit-contributions" : "invalid-unit-contributions" })
  }))
  test("verdict.yaml is tool-owned and exactly matches the returned result", () => fixture(f => {
    save(f, 1)
    const result = compute(args(f, { code_head: head(1) }), f.opts)
    if (!result.ok || !("persisted" in result)) throw new Error(JSON.stringify(result))
    const { persisted, ...expected } = result, stored = yaml.load(fs.readFileSync(persisted, "utf8")) as Record<string, unknown>
    expect(Number.isFinite(Date.parse(String(stored.computed_at)))).toBe(true)
    delete stored.computed_at
    expect(stored).toEqual(expected)
    expect(write_meta({ reviewRoot: f.root, headSha: head(1), name: "verdict.yaml", meta: expected }, f.opts)).toMatchObject({ ok: false, reason: "unknown-record" })
  }))
  test("snapshot byte changes reject even when decoded labels are identical", () => fixture(f => {
    const round = save(f, 1)
    fs.writeFileSync(candidatePath(f, 1), JSON.stringify(round.candidate, null, 2))
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: "invalid-candidate" })
  }))
  test.each(["missing", "malformed", "mismatched"])("candidate digest control: %s", variant => fixture(f => {
    const round = save(f, 1)
    if (variant === "missing") Reflect.deleteProperty(round.document.synthesis_controls, "candidate_sha256")
    if (variant === "malformed") round.document.synthesis_controls.candidate_sha256 = "A".repeat(64)
    if (variant === "mismatched") round.document.synthesis_controls.candidate_sha256 = "0".repeat(64)
    expect(writeControl(f, 1, round.document)).toMatchObject({ ok: true, warnings: [variant === "mismatched" ? "invalid-candidate" : "invalid-document"] })
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: variant === "mismatched" ? "invalid-candidate" : "invalid-document" })
  }))
  test.each([undefined, null, [], {}, { available: "false" }].map(delta => [delta]))("malformed delta control %j rejects instead of defaulting scope", delta => fixture(f => {
    const round = save(f, 1)
    if (delta === undefined) Reflect.deleteProperty(round.document.review_context, "delta")
    else Object.assign(round.document.review_context, { delta })
    expect(writeControl(f, 1, round.document)).toMatchObject({ ok: true, warnings: ["invalid-document"] })
    expect(compute(args(f, { code_head: head(1) }), f.opts)).toEqual({ ok: false, reason: "invalid-document" })
  }))
  test("an absent current plan computes counts but prevents full convergence", () => fixture(f => {
    history(f, 1)
    save(f, 2, [dualFinding("standards", "plain", "correctness")])
    fs.unlinkSync(join(f.workspace, f.root, head(2), "unit-plan.yaml"))
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, converged: false, convergence_reason: "incomplete-coverage", counts: { total: { minor: 1 }, origin_available: false,
      by_origin: { "pr-code": { total: { minor: 0 } }, "review-fix": { total: { minor: 0 } } } } })
  }))
})

describe("candidate-backed history and convergence", () => {
  test("candidate-backed rounds recover after foreign prefix heads without resetting series numbering", () => fixture(f => {
    for (const n of [1, 2]) { history(f, n); fs.unlinkSync(candidatePath(f, n)) }
    history(f, 3)
    expect(compute(args(f, { code_head: head(3), priorReviews: prior(2) }), f.opts)).toMatchObject({ ok: true, round: 3, missing_history: true, refuse_delta: true, converged: false })
    save(f, 4)
    expect(compute(args(f, { code_head: head(4), priorReviews: prior(3) }), f.opts)).toMatchObject({ ok: true, round: 4, missing_history: false, refuse_delta: false, converged: true })
  }))
  test("a gap between backed rounds remains missing after newer clean rounds", () => fixture(f => {
    for (let n = 1; n <= 5; n++) history(f, n)
    for (const n of [1, 2, 4]) fs.unlinkSync(candidatePath(f, n))
    save(f, 6)
    expect(compute(args(f, { code_head: head(6), priorReviews: prior(5) }), f.opts)).toMatchObject({ ok: true, missing_history: true, refuse_delta: true, converged: false })
  }))
  test.each(["missing tuple", "unplanned tuple", "malformed", "absent"])("historical plan reconciliation rejects %s as clean history", variant => fixture(f => {
    history(f, 1)
    const path = join(f.workspace, f.root, head(1), "unit-plan.yaml"), stored = yaml.load(fs.readFileSync(path, "utf8")) as { unit_plan: unknown[][] }
    if (variant === "missing tuple") stored.unit_plan.push(["v3", "q900", "spec", "correctness"])
    if (variant === "unplanned tuple") stored.unit_plan.pop()
    if (variant === "absent") fs.unlinkSync(path)
    else fs.writeFileSync(path, variant === "malformed" ? "unit_plan: invalid\n" : yaml.dump(stored))
    save(f, 2)
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, converged: false, missing_history: true, refuse_delta: true })
  }))
  test("two clean full rounds converge; metadata resumes the same head once", () => fixture(f => {
    history(f, 1); history(f, 2, [dualFinding("spec", "plain", "correctness", "minor")])
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, round: 2, converged: true, missing_history: false, refuse_delta: false })
  }))
  test.each(["error", "skipped", "gap", "warning", "coverage control"])("%s closes convergence without discarding valid presented findings", variant => fixture(f => {
    history(f, 1)
    const round = save(f, 2, [dualFinding("standards", "plain", "correctness")])
    if (variant === "error" || variant === "skipped") round.document.unit_results[tupleKey("plain", "std", "standards", "architecture")].status = variant
    if (variant === "gap") round.document.review_context.coverage_gaps.push("Not reviewed")
    if (variant === "warning") round.document.coverage_warning = "Reduced scope"
    if (variant === "coverage control") round.document.synthesis_controls.coverage_complete = false
    writeControl(f, 2, round.document)
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, converged: false, convergence_reason: "incomplete-coverage", counts: { total: { minor: 1 } } })
  }))
  test.each(["missing snapshot", "bad snapshot", "0.11 document"])("earlier %s cleanly becomes missing history", variant => fixture(f => {
    history(f, 1)
    if (variant === "bad snapshot") fs.writeFileSync(candidatePath(f, 1), "{")
    else fs.unlinkSync(candidatePath(f, 1))
    if (variant === "0.11 document") fs.writeFileSync(join(f.workspace, f.root, head(1), "REVIEW_DOCUMENT.md"), "## REVIEW_DOCUMENT\n\n```yaml\nREVIEW_DOCUMENT:\n  source_findings: {}\n```\n")
    expect(() => compute(args(f, { priorReviews: prior(1) }), f.opts)).not.toThrow()
    expect(compute(args(f, { priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, missing_history: true, refuse_delta: true })
    save(f, 2)
    expect(compute(args(f, { code_head: head(2), priorReviews: prior(1) }), f.opts)).toMatchObject({ ok: true, converged: false, convergence_reason: "missing-history" })
  }))
  test("round >=5 with two clean rounds refuses delta unless trusted forceDelta", () => fixture(f => {
    for (let n = 1; n <= 4; n++) history(f, n)
    expect(compute(args(f, { priorReviews: prior(4) }), f.opts)).toMatchObject({ round: 5, refuse_delta: true, missing_history: false })
    expect(compute(args(f, { priorReviews: prior(4), forceDelta: true }), f.opts)).toMatchObject({ round: 5, refuse_delta: false })
  }))
  test("LOCAL candidates snapshot at code_head and use empty remote history without PR I/O", () => fixture(async f => {
    f.root = ".corvus/reviews/local-topic"
    history(f, 1, [], true); save(f, 2, [dualFinding("standards", "plain", "correctness")], true)
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, {}, { exec: async () => { throw new Error("LOCAL must not fetch") } })
    expect(JSON.parse(await execute({ op: "compute", ...args(f, { code_head: head(2) }) }))).toMatchObject({ ok: true, round: 2, history_source: "local", converged: true })
    expect(fs.existsSync(candidatePath(f, 2))).toBe(true)
  }))
  test("history executor fetches authoritative history and never substitutes caller evidence on failure", () => fixture(async f => {
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, {}, { exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 503: unavailable" }) })
    const result = JSON.parse(await execute({ op: "compute", ...args(f, { priorReviews: prior(0), config: { force_delta: true } }) }))
    expect(result).toMatchObject({ ok: true, history_source: "unavailable", missing_history: true, refuse_delta: true, history_diagnostic: { reason: "server-error" } })
    expect(fs.readdirSync(f.workspace)).toEqual([])
  }))
  test("containment and invocation identity reject before evidence reads", () => fixture(f => {
    expect(compute(args(f, { reviewRoot: "../example__project__pr42" }), f.opts)).toEqual({ ok: false, reason: "path-outside-root" })
    expect(compute(args(f, { pr: 43 }), f.opts)).toEqual({ ok: false, reason: "invalid-review-identity" })
    expect(fs.readdirSync(f.workspace)).toEqual([])
  }))
})
