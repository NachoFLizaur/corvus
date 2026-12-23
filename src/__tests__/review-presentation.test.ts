import { describe, expect, test } from "bun:test"
import { fullReviewPresentation, stripReviewProvenance } from "../review-presentation"
import { measure } from "../review-payload"

const plain = "[pass:plain][unit:whole_diff:std]"
const v3 = "[pass:v3][unit:module:m001][tier:production]"

describe("full-review presentation", () => {
  test("strips only line-start pass/unit and optional tier prefixes and their horizontal separator", () => {
    const body = `${plain} **minor** (standards/correctness, logic-standards-plain-std-001): Fix\n${v3}\tEvidence\n[pass:plain][unit:whole_diff:sec][tier:tests] Spec evidence`
    const expected = "**minor** (standards/correctness, logic-standards-plain-std-001): Fix\nEvidence\nSpec evidence"
    expect(stripReviewProvenance(body)).toBe(expected)
    expect(stripReviewProvenance(expected)).toBe(expected)
  })

  test.each(["```typescript", "~~~~markdown", "   ````"])("preserves fenced provenance with %s, including shorter and wrong-kind closers", opening => {
    const marker = opening.trim().match(/^[`~]+/)![0]
    const wrong = marker[0] === "`" ? "~~~~~" : "`````"
    const fenced = [opening, `${v3} example`, marker.slice(1), wrong, `${plain} still fenced`, marker + marker[0]].join("\n")
    expect(stripReviewProvenance(`${v3} before\n${fenced}\n${plain} after`)).toBe(`before\n${fenced}\nafter`)
  })

  test("unclosed and provenance-prefixed opening fences protect their remaining examples", () => {
    expect(stripReviewProvenance(`~~~\n${v3} example`)).toBe(`~~~\n${v3} example`)
    expect(stripReviewProvenance(`${plain} \`\`\`text\n${v3} example\n\`\`\`\n${v3} prose`))
      .toBe(`\`\`\`text\n${v3} example\n\`\`\`\nprose`)
  })

  test.each([["<!-- hidden", "-->"], ["<script>", "</script>"], ["<div>", ""], ["<custom-element>", ""]])
    ("preserves provenance in HTML opened by %s until its terminator", (opening, closing) => {
      const example = `${opening}\n${v3} literal\n${closing}`
      expect(stripReviewProvenance(`${example}\n${plain} visible`)).toBe(`${example}\nvisible`)
    })

  test("preserves unclosed HTML comments and provenance-prefixed HTML openers", () => {
    expect(stripReviewProvenance(`${plain} before\n<!--\n${v3} literal`)).toBe(`before\n<!--\n${v3} literal`)
    expect(stripReviewProvenance(`${plain} <!--\n${v3} literal\n-->\n${plain} after`))
      .toBe(`<!--\n${v3} literal\n-->\nafter`)
  })

  test("preserves mid-line, indented, malformed and unrelated labels byte-for-byte", () => {
    const body = [`Evidence ${v3} literal`, ` ${plain} indented`, `[pass:other][unit:whole_diff:std] text`,
      "[pass:plain] text", "[unit:whole_diff:std][pass:plain] text", "[tier:production] text"].join("\n")
    expect(stripReviewProvenance(body)).toBe(body)
  })

  test("preserves CRLF, trailing newlines, controls, Unicode and no-final-LF strings", () => {
    const body = `${v3} 😀\ud800\u0000\r\n\`\`\`\r\n${plain} example\r\n\`\`\`\r\n${plain} last`
    const expected = `😀\ud800\u0000\r\n\`\`\`\r\n${plain} example\r\n\`\`\`\r\nlast`
    expect(stripReviewProvenance(body)).toBe(expected)
    expect(stripReviewProvenance(body + "\r\n")).toBe(expected + "\r\n")
  })

  test("projects review and inline bodies without changing source objects, identities, anchors or unknown fields", () => {
    const candidate = { commit_id: "a".repeat(40), event: "COMMENT", body: `${plain} Review`, extra: "invalid",
      comments: [{ path: "src/example.ts", line: 9, start_line: 7, side: "RIGHT", start_side: "RIGHT", body: `${v3} Inline`, finding_id: "invalid" }] }
    const before = structuredClone(candidate)
    const projected = fullReviewPresentation(candidate)
    expect(projected).toEqual({ ...candidate, body: "Review", comments: [{ ...candidate.comments[0], body: "Inline" }] })
    expect(candidate).toEqual(before)
    expect(measure(projected)).toMatchObject({ reason: "unknown-field" })
  })

  test.each([[null], [[]], ["text"], [{ body: 2 }], [{ body: `${plain} Review`, comments: "invalid" }],
    [{ body: `${plain} Review`, comments: [null, 1, { body: false }] }]])("does not repair malformed candidate fields: %j", (candidate: unknown) => {
    const projected = fullReviewPresentation(candidate)
    expect(measure(projected)).toHaveProperty("reason")
    if (candidate && typeof candidate === "object" && "comments" in candidate) expect(projected).toMatchObject({ comments: candidate.comments })
  })
})
