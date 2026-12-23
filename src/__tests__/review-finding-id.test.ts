import { describe, expect, test } from "bun:test"
import { findingIdsInText, parseFindingId, parseFindingIdentityPrefix } from "../review-finding-id"

describe("presented finding identities", () => {
  test.each([
    ["logic-standards-001", "standards", "correctness"],
    ["arch-spec-plain-whole-diff-012", "spec", "architecture"],
    ["sec-standards-v3-security-boundary-1234", "standards", "security"],
    ["conv-spec-v3-style-007", "spec", "conventions"],
  ])("validates legacy and pass-bearing identities: %s", (id, axis, dimension) => {
    expect(parseFindingIdentityPrefix(`**major** (${axis}/${dimension}, ${id}): Title`))
      .toEqual({ ...parseFindingId(id)!, label: "major" })
  })

  test.each(["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"])("accepts the %s label", label => {
    expect(parseFindingIdentityPrefix(`**${label}** (standards/correctness, logic-standards-001):`)).toHaveProperty("label", label)
  })

  test.each([
    " **major** (standards/correctness, logic-standards-001): Title",
    "> **major** (standards/correctness, logic-standards-001): Title",
    "- **major** (standards/correctness, logic-standards-001): Title",
    "Mention **major** (standards/correctness, logic-standards-001): Title",
    "**issue** (standards/correctness, logic-standards-001): Title",
    "**major** (spec/correctness, logic-standards-001): Title",
    "**major** (standards/security, logic-standards-001): Title",
    "**major** (standards/correctness, logic-standards-v3-MODULE-001): Title",
    "**major** (standards/correctness, logic-standards-001-extra): Title",
    "**major** (standards/correctness, logic-standards-01): Title",
  ])("rejects a nonidentity prefix: %s", line => {
    expect(parseFindingIdentityPrefix(line)).toBeUndefined()
  })

  test("keeps thread-lineage extraction independent of Markdown blocks", () => {
    expect(findingIdsInText("```\nlogic-standards-001\n```\n> sec-spec-v3-boundary-002\nlogic-spec-003-extra"))
      .toEqual(["logic-standards-001", "sec-spec-v3-boundary-002"])
  })
})
