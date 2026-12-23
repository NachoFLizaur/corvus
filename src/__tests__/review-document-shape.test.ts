import { describe, expect, test } from "bun:test"
import { isUnitPlan } from "../review-document-shape"

describe("numbered review unit namespaces", () => {
  test.each(["b", "x", "i"].flatMap(prefix => ["001", "002", "004", "1000"].map(n => prefix + n)))(
    "%s works in unit plans", unit => {
      expect(isUnitPlan([["v3", unit, "standards", "correctness"]])).toBe(true)
    },
  )
  test.each(["b01", "x02", "i00", "b002x", "X002", "h001"])("rejects malformed unit %s", unit => {
    expect(isUnitPlan([["v3", unit, "standards", "correctness"]])).toBe(false)
  })
})
