import { describe, expect, test } from "bun:test"
import yaml from "js-yaml"
import { candidateFindingCounts, isUnitPlan, parseReviewCheckpoint, reviewDocumentError, reviewDocumentEvidence, type UnitTuple } from "../review-document-shape"
import { bindCandidate, candidateFor, dualFinding, dualPassRound, tupleKey } from "./fixtures/review-dual-pass"

const head = "a".repeat(40), root = ".corvus/reviews/pr42"
const input = { reviewRoot: root, code_head: head, owner: "example", name: "project", pr: 42 }
const identity = { mode: "pr" as const, owner: "example", repo: "project", pr_number: 42, path: root }
const fixture = () => dualPassRound({ head, root, findings: [dualFinding("standards", "plain", "correctness")] })
const evidence = (round: ReturnType<typeof fixture>, plan: UnitTuple[] = Object.keys(round.document.unit_results).map(key => JSON.parse(key))) => reviewDocumentEvidence(round.document, head, identity, round.candidate, plan)

describe("control checkpoint and candidate evidence", () => {
  test("only controls and status rows are required; former presentation fields are ignored", () => {
    const round = fixture()
    expect(reviewDocumentError(round.document, input)).toBeUndefined()
    for (const key of ["findings", "summary", "pass_results", "axis_status", "merge_log", "inline_comments", "review_body", "edit_history", "source_findings"])
      Object.assign(round.document, { [key]: "ignored" })
    expect(evidence(round)).toMatchObject({ full: true, reviewability: "complete", counts: { standards: { minor: 1 }, total: { minor: 1 } } })
    expect(parseReviewCheckpoint({ sections: [], frontmatterYaml: yaml.dump(round.document) })).toEqual(round.document)
  })
  test.each(["identity", "head", "base_sha", "series_round", "coverage_complete", "candidate_sha256"])("missing required %s is a document fault before candidate comparison", field => {
    const round = fixture(), controls = round.document.synthesis_controls
    if (field === "identity") Reflect.deleteProperty(controls, "pr_number")
    else if (field === "head") { Reflect.deleteProperty(controls, "code_head"); Reflect.deleteProperty(controls, "head_sha") }
    else Reflect.deleteProperty(controls, field)
    expect(reviewDocumentError(round.document, input)).toBe("invalid-document")
    expect(() => evidence(round)).toThrow("invalid-document")
  })
  test.each([0, -1, 1.5, "1", null, false])("invalid required round %j is a document fault", series_round => {
    const round = fixture()
    Object.assign(round.document.synthesis_controls, { series_round })
    expect(reviewDocumentError(round.document, input)).toBe("invalid-document")
    expect(() => evidence(round)).toThrow("invalid-document")
  })
  test.each([true, false])("boolean coverage_complete:%s and legacy head_sha remain valid controls", coverage_complete => {
    const round = fixture()
    Reflect.deleteProperty(round.document.synthesis_controls, "code_head")
    round.document.synthesis_controls.coverage_complete = coverage_complete
    expect(reviewDocumentError(round.document, input)).toBeUndefined()
    expect(evidence(round).full).toBe(coverage_complete)
  })
  test("a valid control round differing from the candidate stays a candidate fault", () => {
    const round = fixture()
    round.document.synthesis_controls.series_round = 2
    expect(reviewDocumentError(round.document, input)).toBeUndefined()
    expect(() => evidence(round)).toThrow("invalid-candidate")
  })
  test.each(["missing", "null", "array", "scalar"])("%s units return missing-unit-contributions", variant => {
    const { document } = fixture()
    Reflect.deleteProperty(document, "unit_results")
    if (variant !== "missing") Object.assign(document, { unit_results: variant === "null" ? null : variant === "array" ? [] : 1 })
    expect(reviewDocumentError(document, input)).toBe("missing-unit-contributions")
  })
  test.each(["bad key", "wrong status", "empty reason", "non-map row", "merge key", "nested merge key"])("invalid row: %s", variant => {
    const { document } = fixture(), key = tupleKey("plain", "std", "standards", "correctness"), row = document.unit_results[key]
    if (variant === "bad key") { delete document.unit_results[key]; document.unit_results["plain:std"] = row }
    if (variant === "wrong status") Object.assign(row, { status: "unknown" })
    if (variant === "empty reason") row.reason = " "
    if (variant === "non-map row") Object.assign(document.unit_results, { [key]: null })
    if (variant === "merge key") Object.assign(document.unit_results, { "<<": row })
    if (variant === "nested merge key") Object.assign(row, { ignored: [{ "<<": {} }] })
    expect(reviewDocumentError(document, input)).toBe("invalid-unit-contributions")
  })
  test.each(["missing", "extra", "matching"])("plan reconciliation: %s", variant => {
    const round = fixture(), plan: UnitTuple[] = Object.keys(round.document.unit_results).map(key => JSON.parse(key))
    if (variant === "missing") plan.push(["v3", "q002", "spec", "correctness"])
    if (variant === "extra") plan.pop()
    if (variant === "matching") expect(evidence(round, plan).full).toBe(true)
    else expect(() => evidence(round, plan)).toThrow(variant === "missing" ? "missing-unit-contributions" : "invalid-unit-contributions")
  })
  test.each(["commit", "marker head", "marker round", "marker path", "no marker", "schema"])("candidate rejects %s mismatch", variant => {
    const round = fixture()
    if (variant === "commit") round.candidate.commit_id = "b".repeat(40)
    if (variant === "marker head") round.candidate.body = round.candidate.body.replace(head, "b".repeat(40))
    if (variant === "marker round") round.candidate.body = round.candidate.body.replace("round=1", "round=2")
    if (variant === "marker path") round.candidate.body = round.candidate.body.replace("pr42", "pr43")
    if (variant === "no marker") round.candidate.body = "No marker"
    if (variant === "schema") Object.assign(round.candidate, { event: "COMMENT_ONLY" })
    expect(() => evidence(round)).toThrow("invalid-candidate")
  })
  test.each(["legacy", "unknown unit", "error row", "skipped row", "wrong axis", "wrong dimension"])("candidate provenance rejects %s", variant => {
    const round = fixture()
    if (variant === "legacy") round.candidate.body = round.candidate.body.replace("plain-std-", "")
    if (variant === "unknown unit") round.candidate.body = round.candidate.body.replace("plain-std-", "v3-m999-")
    if (variant === "error row" || variant === "skipped row") round.document.unit_results[tupleKey("plain", "std", "standards", "correctness")].status = variant === "error row" ? "error" : "skipped"
    if (variant === "wrong axis") round.candidate.body = round.candidate.body.replace("standards/correctness", "spec/correctness")
    if (variant === "wrong dimension") round.candidate.body = round.candidate.body.replace("standards/correctness", "standards/security")
    bindCandidate(round.document, round.candidate)
    expect(() => evidence(round)).toThrow("invalid-finding-provenance")
  })
  test("inline indexes are not identities; body and inline details count once each", () => {
    const round = fixture(), inline = dualFinding("spec", "v3", "security", "major")
    round.document.unit_results[tupleKey("v3", "security", "spec", "security")] = { status: "completed", reason: "reviewed" }
    round.candidate.body += `\n- \`src/example.ts:1\`: major, title (${inline.id})\n> **major** (spec/security, ${inline.id}): quoted\n  **major** (spec/security, ${inline.id}): indented`
    round.candidate.comments.push({ path: inline.file, line: 1, side: "RIGHT", body: `**major** (spec/security, ${inline.id}): Title\nEvidence.` })
    bindCandidate(round.document, round.candidate)
    expect(evidence(round).counts).toMatchObject({ standards: { minor: 1 }, spec: { major: 1 }, actionable_total: 2 })
    round.candidate.body += `\n**major** (spec/security, ${inline.id}): repeated`
    bindCandidate(round.document, round.candidate)
    expect(() => evidence(round)).toThrow("duplicate-finding")
  })
  test.each(["body", "comments"])("duplicate IDs within %s reject", where => {
    const round = fixture(), line = round.candidate.body.split("\n").find(line => line.startsWith("**"))!
    if (where === "body") round.candidate.body += `\n${line}`
    else round.candidate.comments = [0, 1].map(() => ({ path: "x", line: 1, side: "RIGHT", body: line }))
    bindCandidate(round.document, round.candidate)
    expect(() => evidence(round)).toThrow("duplicate-finding")
  })
  test.each(["error", "skipped", "gap", "warning", "incomplete control"])("full coverage closes for %s", variant => {
    const round = fixture()
    if (variant === "error" || variant === "skipped") round.document.unit_results[tupleKey("plain", "std", "standards", "architecture")].status = variant
    if (variant === "gap") round.document.review_context.coverage_gaps.push("missing unit")
    if (variant === "warning") round.document.coverage_warning = "Reduced scope"
    if (variant === "incomplete control") round.document.synthesis_controls.coverage_complete = false
    expect(evidence(round).full).toBe(false)
  })
  test.each(["b", "x", "i"])("numbered %s units remain valid", prefix => {
    const round = fixture(), id = `logic-standards-v3-${prefix}1000-001`, tuple: UnitTuple = ["v3", `${prefix}1000`, "standards", "correctness"]
    round.document.unit_results[JSON.stringify(tuple)] = { status: "completed", reason: "reviewed" }
    round.candidate.body += `\n**note** (standards/correctness, ${id}): Valid numbered unit`
    bindCandidate(round.document, round.candidate)
    expect(isUnitPlan([tuple])).toBe(true)
    expect(candidateFindingCounts(round.candidate).total.note).toBe(1)
    expect(evidence(round).counts.total.note).toBe(1)
  })

  test.each(["empty", "partial"])("completed %s plans cannot claim full coverage", variant => {
    const round = fixture()
    round.document.unit_results = variant === "empty" ? {} : Object.fromEntries(Object.entries(round.document.unit_results).filter(([key]) => JSON.parse(key)[3] === "correctness"))
    round.candidate = candidateFor(round.document, root)
    bindCandidate(round.document, round.candidate)
    expect(evidence(round)).toMatchObject({ full: false, reviewability: variant === "empty" ? "skipped" : "partial" })
  })
  test("missing plan still counts findings but cannot establish full coverage", () => {
    const round = fixture()
    expect(reviewDocumentEvidence(round.document, head, identity, round.candidate)).toMatchObject({ full: false, counts: { total: { minor: 1 } } })
    expect(evidence(round).full).toBe(true)
  })
  test.each([undefined, null, [], {}, { available: "true" }, { available: 1 }].map(delta => [delta]))("malformed delta %j is a document error", delta => {
    const round = fixture()
    if (delta === undefined) Reflect.deleteProperty(round.document.review_context, "delta")
    else Object.assign(round.document.review_context, { delta })
    expect(reviewDocumentError(round.document, input)).toBe("invalid-document")
    expect(() => evidence(round)).toThrow("invalid-document")
  })
  test.each(["", "A".repeat(64), "a".repeat(63), "a".repeat(64) + "\n"])("malformed candidate digest rejects %j", candidate_sha256 => {
    const round = fixture()
    round.document.synthesis_controls.candidate_sha256 = candidate_sha256
    expect(reviewDocumentError(round.document, input)).toBe("invalid-document")
  })
  test("candidate bytes must remain bound even when labels and units do not change", () => {
    const round = fixture()
    round.candidate.body += "\nChanged explanation, unchanged identities."
    expect(() => evidence(round)).toThrow("invalid-candidate")
    bindCandidate(round.document, round.candidate)
    expect(evidence(round).counts.total.minor).toBe(1)
  })
  test("candidate origin accounting is explicitly unavailable", () => {
    const round = fixture()
    round.candidate.body += "\norigin: review-fix"
    const counts = candidateFindingCounts(round.candidate)
    expect(counts).toMatchObject({ origin_available: false, total: { minor: 1 }, actionable_total: 1 })
    expect(Object.values(counts.by_origin).flatMap(group => Object.values(group).flatMap(labels => Object.values(labels))).every(value => value === 0)).toBe(true)
  })
  test.each([
    ["```text", "```", true], ["~~~text", "~~~", true], ["````text", "````", true],
    ["   ~~~text", "   ~~~~", true], ["````text", "```", false], ["~~~text", "```", false], ["```text", "", false],
  ] as const)("fenced candidate examples use %s / %s boundaries", (open, close, closes) => {
    const round = fixture(), duplicate = round.candidate.body.split("\n").find(line => line.startsWith("**"))!
    round.candidate.body += `\n${open}\n${duplicate}\n**major** (spec/security, not-a-unit-id): quoted example\n${close}\n**note** (standards/correctness, logic-standards-plain-std-900): actual note`
    round.candidate.comments.push({ path: "src/example.ts", line: 1, side: "RIGHT", body: "~~~example\n**major** (spec/security, not-a-unit-id): quoted\n~~~" })
    bindCandidate(round.document, round.candidate)
    expect(evidence(round).counts.total).toMatchObject({ minor: 1, major: 0, note: closes ? 1 : 0 })
  })
})
