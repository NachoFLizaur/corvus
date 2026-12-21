import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { REVIEW_CALLER_POLICY } from "../review-callers"
import { createPrExecutor, type PrExec } from "../review-pr"

const head = "a".repeat(40), base = "b".repeat(40), locator = { owner: "example", name: "project", pr: 1 }
const patch = "@@ -1 +1 @@\n-before\n+after\n"
const metadata = { number: 1, url: "https://github.com/example/project/pull/1", title: "Change", body: "Quoted source\n```ts\nvalue()\n```", labels: [], closingIssuesReferences: [], latestReviews: [], reviewDecision: null, state: "OPEN", isDraft: false, mergeable: "MERGEABLE", author: { login: "contributor" }, baseRefName: "main", baseRefOid: base, headRefName: "feature", headRefOid: head, isCrossRepository: false, changedFiles: 2, additions: 1, deletions: 1 }
const exec: PrExec = async argv => {
  const endpoint = argv.find(value => value.startsWith("repos/")) ?? ""
  let output: unknown = {}
  if (argv[1] === "repo") return { code: 0, stdout: "example/project\n", stderr: "" }
  if (argv.includes("user")) return { code: 0, stdout: "reviewer\n", stderr: "" }
  if (argv.includes("checks")) output = [{ name: "CI", state: "SUCCESS", link: "https://example.invalid/check" }]
  else if (argv.includes("list")) output = [{ number: 1, url: metadata.url, state: "OPEN", headRefName: "feature" }]
  else if (argv.includes("view")) output = argv.includes("1") ? metadata : { number: 1, url: metadata.url, state: "OPEN", headRefName: "feature" }
  else if (endpoint.endsWith("/files")) output = [{ filename: "file.ts", status: "modified", additions: 1, deletions: 1, patch }, { filename: ".corvus/reviews/state.json", status: "added", additions: 1, deletions: 0 }]
  else if (endpoint.includes("/commits/")) output = [{ sha: head, parents: [{ sha: base }], commit: { message: "Change" }, files: [] }]
  else if (endpoint.endsWith("/reviews") || endpoint.endsWith("/comments")) output = []
  else if (endpoint.includes("/contents/")) return { code: 0, stdout: "state_sync: false\n", stderr: "" }
  else if (argv.includes("Accept: application/vnd.github.v3.diff")) return { code: 0, stdout: `diff --git a/file.ts b/file.ts\n${patch}diff --git a/.corvus/reviews/state.json b/.corvus/reviews/state.json\nstate\n`, stderr: "" }
  else output = { number: 1, html_url: metadata.url, head: { sha: head }, base: { sha: base } }
  return { code: 0, stdout: JSON.stringify(output), stderr: "" }
}

const cases = [
  { op: "metadata", ...locator }, { op: "head", ...locator }, { op: "files", ...locator, paginate: true },
  { op: "files", ...locator, paginate: true, names_only: true }, { op: "files", ...locator, paginate: true, include_corvus: true },
  { op: "files", ...locator, paginate: true, paths: ["file.ts", "missing.ts", "file.ts"] },
  { op: "files", ...locator, paginate: true, anchors: [{ path: "file.ts", line: 1 }, { path: "missing.ts", line: 1 }] },
  { op: "files", ...locator, paginate: true, paths: ["file.ts"], anchors: [{ path: "file.ts", line: 1 }] },
  ...["diff", "reviews", "checks"].map(op => ({ op, ...locator })), { op: "identity" },
  { op: "config", owner: locator.owner, name: locator.name, ref: base }, { op: "repo" }, { op: "find" }, { op: "find", branch: "feature" },
]
const snapshots = [
  "42370138f9ab56d76028c6363f486e63c9715bb144ce418f7b3eca08ff97400e", "2c3a3c6722f11c56bd2dc56ab0b73024770310694af43eb3e08e8bec981dbadd",
  "8b72c34e87e955dd66e61987cd2d884ab19989c755ede9e5bc4204aa92c16a35", "70439e4e973b06617c2ca2b8fecba53541f56c3326b8cfd00d153ce89ddcb826",
  "b2810f425b11cfcaffa2d5507c51654a41bee1ed251d5ed844fdfd17edd0effa", "df675b2008f65cb3b04e5e521aa8e23fb94b7739986a691e89370a22ab2952cc",
  "c20d3685dafcaf8997d3309c6d3702ad5d64157412cbf2cc30fa0ef656bcd34b", "b95ec2c0e56f48451c0e844a0dc295ecddfc191ef4b5f47f4f961f236391c978",
  "0f425d1a5d376356f05ae73f874fa9dac5487dae4eaf5a8071e483081bef98cc", "9e9205867ab99a01d14e404382181660cc58cb75074a789752519b6634038afc",
  "bd1ec52ef9b4d833f391204577118fe7dc4fc58182a9a706896d9d43ec20fa95", "ed012088f9be44a6923adffd7ac333ec131e83814ae454715dc1f7c72b2aaf71",
  "97e4f46911c64024d075cf9e65c5798d710ff88e5ed1b33eb0f9afa498753d2e", "8045c0e2abe34dccc4af83494201de0428fd259ff880e90de36a3422457de491",
  "5947d079ae34685c07ff855bf10c0fa039274e40da1ff733ae4197ca9de7f841", "5947d079ae34685c07ff855bf10c0fa039274e40da1ff733ae4197ca9de7f841",
]

describe("PR read compatibility", () => {
  test.each(cases.map((input, index) => ({ input, snapshot: snapshots[index] })))("preserves serialized $input.op data", async ({ input, snapshot }) => {
    const result = await createPrExecutor({ exec })(input)
    expect(JSON.parse(result).ok).toBe(true)
    expect(createHash("sha256").update(result).digest("hex")).toBe(snapshot)
  })

  test("keeps light detector and writer operation rosters unchanged", () => {
    expect(REVIEW_CALLER_POLICY.corvus_review_pr["pr-light-reviewer"]).toEqual(["metadata", "head", "files", "diff", "reviews", "checks"])
    expect(REVIEW_CALLER_POLICY.corvus_review_pr["pr-comment-writer"]).toEqual(["head", "diff", "files", "reviews"])
    expect(REVIEW_CALLER_POLICY.corvus_review_pr["corvus-review-light"]).toEqual(["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local"])
  })
})
