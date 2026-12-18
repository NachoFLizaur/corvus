import { describe, expect, test } from "bun:test"
import yaml from "js-yaml"
import { isUnitPlan, parseReviewCheckpoint, reviewDocumentError, type UnitTuple } from "../review-document-shape"
import { dualFinding, dualPassDocument, tupleKey } from "./fixtures/review-dual-pass"

describe("numbered review unit namespaces", () => {
  test.each(["b", "x", "i"].flatMap(prefix => ["001", "002", "004", "1000"].map(n => prefix + n)))(
    "%s works in plans, finding IDs and kind-labelled contribution rows", unit => {
      const kind = { b: "boundary", x: "config_docs", i: "inventory" }[unit[0] as "b" | "x" | "i"]
      const finding = dualFinding("standards", "v3", "correctness")
      finding.id = finding.id.replace("m001", unit)
      finding.body = finding.body.replace("module:m001", `${kind}:${unit}`)
      const root = ".corvus/reviews/pr42", head = "a".repeat(40)
      const document = dualPassDocument({ head, root, findings: [finding] })
      const units = document.unit_results
      units[tupleKey("v3", unit, "standards", "correctness")] = units[tupleKey("v3", "m001", "standards", "correctness")]
      delete units[tupleKey("v3", "m001", "standards", "correctness")]
      const plan: UnitTuple[] = Object.keys(units).map(key => JSON.parse(key))
      const input = { reviewRoot: root, code_head: head, owner: "example", name: "project", pr: 42, unit_plan: plan }
      expect(isUnitPlan(plan)).toBe(true)
      expect(reviewDocumentError(document, input)).toBeUndefined()
      finding.body = finding.body.replace(`${kind}:${unit}`, `module:${unit}`)
      expect(reviewDocumentError(document, input)).toBe("invalid-unit-contributions")
    },
  )
  test.each(["b01", "x02", "i00", "b002x", "X002", "h001"])("rejects malformed unit %s", unit => {
    expect(isUnitPlan([["v3", unit, "standards", "correctness"]])).toBe(false)
  })
})

const head = "a".repeat(40), root = ".corvus/reviews/pr42"
const input = { reviewRoot: root, code_head: head, owner: "example", name: "project", pr: 42 }
const fixture = () => dualPassDocument({ head, root, findings: [dualFinding("standards", "plain", "correctness")] })
const row = (document: ReturnType<typeof fixture>) => document.unit_results[tupleKey("plain", "std", "standards", "correctness")]
const error = (document: ReturnType<typeof fixture>) => reviewDocumentError(document, input)
const edit = (item: ReturnType<typeof dualFinding>, after: unknown = item) => ({ operation: after ? "modify" : "remove",
  finding_id: item.id, axis: item.axis, dimension: item.dimension, before: item, after })

describe("compact unit, provenance, log and status invariants", () => {
  test("compact direct YAML and wrapped checkpoints decode without raw source evidence", () => {
    const document = fixture()
    expect(error(document)).toBeUndefined()
    expect(Object.hasOwn(document, "source_findings")).toBe(false)
    expect(parseReviewCheckpoint({ frontmatterYaml: yaml.dump(document), sections: [] })).toEqual(document)
    expect(parseReviewCheckpoint({ frontmatterYaml: null, sections: [{ heading: "REVIEW_DOCUMENT",
      body: `\`\`\`yaml\n${yaml.dump(document)}\`\`\`` }] })).toEqual(document)
  })

  test.each(["presented", "suppressed", "merge alias", "filtered", "dedup", "edit-removed"] as const)("unit IDs may resolve through %s", destination => {
    const document = fixture(), item = document.findings[0]
    if (destination === "suppressed") item.suppressed = true
    if (destination === "merge alias") {
      const retained = dualFinding("spec", "v3", "correctness")
      const both = dualPassDocument({ head, root, findings: [item, retained] })
      Object.assign(document, both, { findings: [retained] })
      document.merge_log.push({ kind: "cross_axis", axes: ["standards", "spec"], finding_ids: [item.id, retained.id],
        retained_id: retained.id, disposition: "merged", reason: "same defect/fix" })
    }
    if (["filtered", "dedup", "edit-removed"].includes(destination)) {
      document.findings = []
      if (destination === "filtered") document.filtered_log.push({ finding_id: item.id, axis: item.axis, dimension: item.dimension, reason: "below_threshold" })
      if (destination === "dedup") document.dedup_log.push({ finding_id: item.id, axis: item.axis, dimension: item.dimension, reason: "exact_duplicate" })
      if (destination === "edit-removed") document.edit_history.push(edit(item, null))
    }
    expect(error(document)).toBeUndefined()
  })

  test.each(["dangling", "duplicate in row", "duplicate across rows", "wrong stem", "non-completed"] as const)("unit settlement rejects %s", mutation => {
    const document = fixture(), item = document.findings[0]
    if (mutation === "dangling") row(document).finding_ids.push(item.id.replace(/001$/, "999"))
    if (mutation === "duplicate in row") row(document).finding_ids.push(item.id)
    if (mutation === "duplicate across rows") document.unit_results[tupleKey("plain", "sec", "spec", "correctness")].finding_ids.push(item.id)
    if (mutation === "wrong stem") item.id = row(document).finding_ids[0] = item.id.replace("logic-", "arch-")
    if (mutation === "non-completed") row(document).status = "error"
    expect(error(document)).toBe("invalid-unit-contributions")
  })

  test.each(["missing row reference", "wrong body label", "wrong tier label", "unmatched edit"] as const)("presented provenance rejects %s", mutation => {
    const item = dualFinding("standards", "v3", "correctness")
    const document = dualPassDocument({ head, root, findings: [item] })
    if (mutation === "missing row reference" || mutation === "unmatched edit") document.unit_results[tupleKey("v3", "m001", "standards", "correctness")].finding_ids = []
    if (mutation === "wrong body label") item.body = item.body.replace("module:m001", "module:m002")
    if (mutation === "wrong tier label") item.body = item.body.replace("tier:production", "tier:tests")
    if (mutation === "unmatched edit") document.edit_history.push(edit(item, { ...item, title: "Different after" }))
    expect(error(document)).toBe(mutation.includes("label") ? "invalid-unit-contributions" : "invalid-finding-provenance")
  })

  test.each([false, true])("an exact edit after permits changed presentation with or without a unit reference (%s)", removeReference => {
    const document = fixture(), item = document.findings[0], before = structuredClone(item)
    item.body = "User-authored replacement body."
    document.edit_history.push({ ...edit(item), before })
    if (removeReference) row(document).finding_ids = []
    expect(error(document)).toBeUndefined()
    Object.assign(document.edit_history[0], { axis: "spec" })
    expect(error(document)).toBe(removeReference ? "invalid-finding-provenance" : "invalid-unit-contributions")
  })

  test.each(["same_axis", "cross_axis"] as const)("merged %s aliases cannot also be presented", kind => {
    const first = dualFinding("standards", "plain", "correctness")
    const other = dualFinding(kind === "same_axis" ? "standards" : "spec", "v3", "conventions")
    const document = dualPassDocument({ head, root, findings: [first, other] })
    document.merge_log.push({ kind, axes: kind === "same_axis" ? ["standards"] : ["standards", "spec"], finding_ids: [first.id, other.id],
      retained_id: first.id, disposition: "merged", reason: "same trigger and compatible fix" })
    expect(error(document)).toBe("invalid-finding-provenance")
    document.findings = [first]
    expect(error(document)).toBeUndefined()
  })

  test.each(["filtered", "dedup", "merge"] as const)("logged dual-pass %s IDs need completed rows or edits", log => {
    const document = fixture(), item = document.findings[0], id = item.id.replace(/001$/, "999")
    if (log === "filtered") document.filtered_log.push({ finding_id: id })
    if (log === "dedup") document.dedup_log.push({ finding_id: id, into: item.id })
    if (log === "merge") document.merge_log.push({ kind: "same_axis", axes: ["standards"], finding_ids: [item.id, id], retained_id: item.id,
      disposition: "merged", reason: "same defect/fix" })
    expect(error(document)).toBe("invalid-unit-contributions")
    document.edit_history.push(edit({ ...item, id }, null))
    expect(error(document)).toBeUndefined()
  })

  test.each(["presented", "filtered", "edit-removed", "dangling", "dedup-only"] as const)("merge representative may be %s", location => {
    const document = fixture(), item = document.findings[0]
    document.merge_log.push({ kind: "same_axis", axes: ["standards"], finding_ids: [item.id], retained_id: item.id,
      disposition: "singleton", reason: "no equivalent copy" })
    if (location !== "presented") document.findings = []
    if (location === "filtered") document.filtered_log.push({ finding_id: item.id })
    if (location === "edit-removed") document.edit_history.push(edit(item, null))
    if (location === "dedup-only") document.dedup_log.push({ finding_id: item.id })
    expect(error(document)).toBe(["dangling", "dedup-only"].includes(location) ? "invalid-finding-provenance" : undefined)
  })

  test.each(["axis", "pass", "reviewability"] as const)("status reductions reject a false %s aggregate", aggregate => {
    const document = fixture()
    expect(error(document)).toBeUndefined()
    if (aggregate === "axis") document.axis_status.standards.correctness.status = "skipped"
    if (aggregate === "pass") document.pass_results.correctness.status = "skipped"
    if (aggregate === "reviewability") document.reviewability = "partial"
    expect(error(document)).toBe(aggregate === "axis" ? "invalid-unit-contributions" : aggregate === "pass" ? "invalid-projection" : "invalid-coverage")
  })

  test.each(["completed", "error", "skipped"] as const)("status-only maps accept honest %s reductions", status => {
    const document = dualPassDocument({ head, root, sparse: status === "skipped",
      ...(status === "error" ? { failed: { pass_style: "v3", axis: "standards", dimension: "correctness" } as const } : {}) })
    if (status === "skipped") document.reviewability = "skipped"
    expect(error(document)).toBeUndefined()
    Object.assign(document.pass_results.correctness, { findings: [] })
    expect(error(document)).toBe("invalid-document")
  })

  test("status-only axis maps reject Finding copies too; optional supersedes stays optional", () => {
    const document = fixture()
    Reflect.deleteProperty(row(document), "supersedes")
    expect(error(document)).toBeUndefined()
    Object.assign(document.axis_status.standards.correctness, { findings: [] })
    expect(error(document)).toBe("invalid-document")
  })

  test("inline records contain only anchors, not another finding body", () => {
    const document = fixture(), item = document.findings[0]
    const anchor = { finding_id: item.id, axis: item.axis, dimension: item.dimension, path: item.file, line: 1, side: "RIGHT" }
    Object.assign(document, { inline_comments: [anchor] })
    expect(error(document)).toBeUndefined()
    Object.assign(anchor, { body: item.body })
    expect(error(document)).toBe("invalid-document")
  })
})
