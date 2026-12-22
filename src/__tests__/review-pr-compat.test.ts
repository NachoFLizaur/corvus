import { expect, test } from "bun:test"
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

const file = { filename: "file.ts", status: "modified", patch }, files = { op: "files", ...locator, paginate: true }
const anchor = { path: "file.ts", line: 1 }
const cases = [
  { input: { op: "metadata", ...locator }, expected: { number: 1, body: metadata.body, head_sha: head, code_head: head, baseRefOid: base, changedFiles: 2 } },
  { input: { op: "head", ...locator }, expected: { head_sha: head, code_head: head, base_sha: base } },
  { input: files, expected: { files: [file], excluded_corvus: 1, complete_pagination: true } },
  { input: { ...files, names_only: true }, expected: { files: ["file.ts"], excluded_corvus: 1 } },
  { input: { ...files, include_corvus: true }, expected: { files: ["file.ts", ".corvus/reviews/state.json"], excluded_corvus: 0 } },
  { input: { ...files, paths: ["file.ts", "missing.ts", "file.ts"] }, expected: { files: [file], missing_paths: ["missing.ts"] } },
  { input: { ...files, anchors: [anchor, { path: "missing.ts", line: 1 }] }, expected: { anchors: [{ ...anchor, postable: true }, { path: "missing.ts", postable: false, reason: "path-not-in-pr" }] } },
  { input: { op: "diff", ...locator }, expected: { oversized: false, text: `diff --git a/file.ts b/file.ts\n${patch}`, excluded_corvus: 1 } },
  { input: { op: "reviews", ...locator }, expected: { reviews: [], threads: [], dispositions: [], complete_threads: true } },
  { input: { op: "checks", ...locator }, expected: { checks: [{ name: "CI", state: "SUCCESS" }] } },
  { input: { op: "identity" }, expected: { login: "reviewer" } },
  { input: { op: "config", owner: locator.owner, name: locator.name, ref: base }, expected: { present: true, yaml: "state_sync: false\n" } },
  { input: { op: "repo" }, expected: { owner: "example", name: "project", source: "gh" } },
  { input: { op: "find", branch: "feature" }, expected: { found: true, number: 1, state: "OPEN" } },
]

test.each(cases)("PR read $input.op returns its established data", async ({ input, expected }) => {
  expect(JSON.parse(await createPrExecutor({ exec })(input))).toMatchObject({ ok: true, ...expected })
})
