import { describe, expect, test } from "bun:test"
import { addReported, candidateFindingIdentities, candidateMarkdownWarnings, findingsShownOnBase, scanReviewMarkdown } from "../review-markdown"

const finding = (id = "logic-standards-001") => `**major** (standards/correctness, ${id}): Validate input`
const ids = (body: string) => scanReviewMarkdown(body).identities.map(identity => identity.finding_id)

describe("review Markdown blocks", () => {
  test.each(["```typescript", "```` text", "~~~markdown `literal`", "   ~~~~ info"])("protects %s until a matching fence of sufficient length", opening => {
    const marker = opening.trim().match(/^[`~]+/)![0]
    const wrong = marker[0] === "`" ? "~~~~~~" : "``````"
    const body = [finding(), opening, finding("logic-standards-002"), marker.slice(1), wrong,
      finding("logic-standards-003"), marker + marker[0] + " \t", finding("logic-standards-004")].join("\n")
    expect(ids(body)).toEqual(["logic-standards-001", "logic-standards-004"])
    expect(scanReviewMarkdown(body).unbalanced).toEqual([])
  })

  test("invalid backtick info strings and indented delimiters do not open fences", () => {
    expect(ids(["```bad`info", finding(), "    ~~~", finding("logic-standards-002"),
      "\t```", finding("logic-standards-003"), "   \t```", finding("logic-standards-004")].join("\n")))
      .toEqual(["logic-standards-001", "logic-standards-002", "logic-standards-003", "logic-standards-004"])
  })

  test.each([
    ["<script type='text/plain'>", "</script>"], ["<PRE>", "</PRE>"], ["<style>", "</style>"], ["<textarea>", "</textarea>"],
    ["<!-- hidden", "-->"], ["<?processing", "?>"], ["<!DOCTYPE", ">"], ["<![CDATA[", "]]>"],
  ])("protects HTML from %s through %s, including blank lines", (opening, closing) => {
    const body = [finding(), opening, "", finding("logic-standards-002"), "~~~", closing, finding("logic-standards-003")].join("\n")
    expect(ids(body)).toEqual(["logic-standards-001", "logic-standards-003"])
    expect(scanReviewMarkdown(body).unbalanced).toEqual([])
  })

  test.each(["<div>", "</TABLE>", "   <section class='review'>", "<custom-element data-name=review>", "</custom-element>"])("blank lines terminate the HTML block opened by %s", opening => {
    const body = ["", opening, finding(), "</div>", finding("logic-standards-002"), "", finding("logic-standards-003")].join("\n")
    expect(ids(body)).toEqual(["logic-standards-003"])
  })

  test("complete generic tags cannot interrupt paragraphs; block tags and comments can", () => {
    expect(ids(["Paragraph", "<custom-element>", finding(), "<div>", finding("logic-standards-002"), "",
      "Paragraph", "<!--", finding("logic-standards-003"), "-->", finding("logic-standards-004")].join("\n")))
      .toEqual(["logic-standards-001", "logic-standards-004"])
    expect(ids(["<custom-element", finding(), "<!-- closed -->", finding("logic-standards-002")].join("\n")))
      .toEqual(["logic-standards-001", "logic-standards-002"])
  })

  test.each(["> Quoted paragraph", "> > Nested paragraph", "> - Quoted list paragraph", "- List paragraph"])("protects lazy continuation after %s until a blank line", opening => {
    expect(ids([opening, finding(), "continued", finding("logic-standards-002"), "", finding("logic-standards-003")].join("\n")))
      .toEqual(["logic-standards-003"])
  })

  test("quoted headings, empty paragraphs and fenced code do not claim following root paragraphs", () => {
    for (const quoted of ["> # Heading", "> Heading\n> ===", "> Paragraph\n>", "> ```text\n> Literal\n> ```", "> <!-- hidden -->", "> - - -"]) {
      expect(ids(`${quoted}\n${finding()}`)).toEqual(["logic-standards-001"])
    }
    expect(ids(["> Paragraph", "## Standards", finding()].join("\n"))).toEqual(["logic-standards-001"])
    expect(ids(["> Paragraph", "```", finding(), "```", finding("logic-standards-002")].join("\n")))
      .toEqual(["logic-standards-002"])
  })

  test("thematic breaks take precedence over list markers and terminate quoted lazy continuations", () => {
    for (const marker of ["- - -", "* * *", "_ _ _"]) {
      expect(ids([marker, finding()].join("\n"))).toEqual(["logic-standards-001"])
      expect(ids(["> Paragraph", marker, finding()].join("\n"))).toEqual(["logic-standards-001"])
    }
  })

  test("ordered list markers other than one do not interrupt existing paragraphs", () => {
    expect(ids(["Paragraph", "2. still a paragraph", finding()].join("\n"))).toEqual(["logic-standards-001"])
    expect(ids(["> Paragraph", "2. still quoted", finding()].join("\n"))).toEqual([])
    expect(ids(["> Paragraph", "> 2. ~~~", finding()].join("\n"))).toEqual([])
    expect(ids(["Paragraph", "1. list paragraph", finding()].join("\n"))).toEqual([])
  })

  test("list indentation preserves closed fenced examples without treating indented code as a fence", () => {
    for (const example of ["- ```text\n  literal\n  ```", "1. ~~~text\n   literal\n   ~~~", "> - ```text\n>   literal\n>   ```", "-     ```"]) {
      expect(scanReviewMarkdown(`${example}\n${finding()}`)).toMatchObject({ ok: true, identities: [{ finding_id: "logic-standards-001" }], unbalanced: [] })
    }
  })

  test("requires column zero and matching identity tags while preserving source order and line numbers", () => {
    const body = [" " + finding(), "    " + finding(), "\t" + finding(), finding("logic-standards-002"),
      finding("logic-standards-plain-whole-003"), finding("logic-spec-004"), finding("logic-standards-002")].join("\r\n")
    expect(scanReviewMarkdown(body)).toMatchObject({ ok: true, identities: [
      { finding_id: "logic-standards-002", line: 4 }, { finding_id: "logic-standards-plain-whole-003", line: 5 },
      { finding_id: "logic-standards-002", line: 7 },
    ], duplicates: ["logic-standards-002"], unbalanced: [] })
  })

  test.each([["~~~info", "fence"], ["```", "fence"], ["<!--", "html-comment"], ["<script>", "html-block"]])
    ("rejects counting for an unclosed %s while explicit protect-rest keeps the earlier prefix", (opening, kind) => {
      const body = [finding(), finding(), opening, finding("logic-standards-002")].join("\n")
      expect(scanReviewMarkdown(body)).toMatchObject({ ok: false, identities: [], duplicates: ["logic-standards-001"], unbalanced: [{ kind, line: 3 }] })
      expect(scanReviewMarkdown(body, { unbalanced: "protect-rest" }).identities.map(identity => identity.finding_id))
        .toEqual(["logic-standards-001", "logic-standards-001"])
    })

  test.each(["F@\n\nReview limits\n---\nNone.", "F@\n\nReview\n    limits\n===\nNone.", "F\ntext\n---\nmore@\n\n## Next",
    "F\n===@\n\nNext\n---", "F@\n\n---\nmore", "F@\n\ntext\nG\n---"])("lists merged findings at @, never inside an underlined heading: %j", template => {
    const reported = new Map([["logic-standards-001", [{ finding: { file: "a.ts", line_start: 1, title: "Cause" } }]]])
    const body = (list: string) => template.replace("F", finding()).replace("G", finding("logic-standards-002")).replace("@", list)
    expect(addReported(body(""), reported)).toBe(body("\n\nAlso reported:\n- `a.ts:1`: Cause"))
  })

  test.each([["\n@", "1"], ["\r\n\n  @ \r", "1"], [" of `<a>` at a < 1\n@", "1"], [`\n${finding("logic-standards-002")}\n@`, "2"], ["\n> @", ""], ["\n```\n@\n```", ""], ["\n<!--\n@\n-->", ""], ["\nText\n@", ""], ["\n@!", ""],
    [" <!--\n@\n-->", ""], [" <i\n@\n>", ""], [" `open\n@\n`", ""], [" \\` <!-- \\`\n@\n-->", ""], [" \\<b \\`x\\`\n@", "1"], [` <!--\n${finding("logic-standards-002")}\n@\n-->`, ""]])("the origin line counts only where readers see it right below its finding: %j", (text, id) => {
    const body = finding() + text.replace("@", "Origin: already on the base")
    for (const candidate of [{ body, comments: [] }, { body: "", comments: [{ body }] }]) expect([...findingsShownOnBase(candidate)].join()).toBe(id && `logic-standards-00${id}`)
  })

  test("HTML blocks ending at a blank line may also end at the document boundary", () => {
    expect(scanReviewMarkdown(`<div>\n${finding()}`)).toMatchObject({ ok: true, identities: [], unbalanced: [] })
  })

  test("scans bodies and inline bodies separately and detects duplicates across documents", () => {
    const candidate = { body: finding(), comments: [{ body: finding("logic-standards-v3-input-002") }, { body: finding() }] }
    expect(candidateFindingIdentities(candidate)).toMatchObject({ ok: true, identities: [
      { finding_id: "logic-standards-001", document: 0, line: 1 }, { finding_id: "logic-standards-v3-input-002", document: 1, line: 1 },
      { finding_id: "logic-standards-001", document: 2, line: 1 },
    ], duplicates: ["logic-standards-001"], unbalanced: [] })
    expect(candidateMarkdownWarnings(candidate)).toEqual(["duplicate-finding"])
    expect(candidateFindingIdentities({ body: "~~~", comments: [{ body: `~~~\n${finding()}` }] }))
      .toMatchObject({ ok: false, identities: [], unbalanced: [{ document: 0, kind: "fence", line: 1 }, { document: 1, kind: "fence", line: 1 }] })
    expect(candidateFindingIdentities({ body: "> Paragraph", comments: [{ body: finding() }] }).identities)
      .toMatchObject([{ finding_id: "logic-standards-001", document: 1 }])
  })
})
