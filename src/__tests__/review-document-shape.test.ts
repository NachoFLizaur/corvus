import { describe, expect, test } from "bun:test"
import { isUnitPlan, reviewDocumentError, type UnitTuple } from "../review-document-shape"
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
      const units = document.review_context.module_map.unit_results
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
