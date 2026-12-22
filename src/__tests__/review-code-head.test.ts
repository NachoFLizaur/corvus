import { describe, expect, test } from "bun:test"
import { gitCommitReader, githubCommitReader, isReviewStatePath, resolveCodeHead, STATE_COMMIT_SUBJECT_PREFIX, type CommitHeader, type CommitReader } from "../review-code-head"
import { reviewNamespaceOf } from "../review-storage-class"
import { parseReviewMarker } from "../review-pr"
import { commitFiles, createFixtureRepository, createShallowClone, diffFingerprints, fingerprintRepository, type FixtureRepository } from "./fixtures/review-repo-preservation"

const CODE = "a".repeat(40), TIP = "b".repeat(40), OTHER = "c".repeat(40)
const state = `${STATE_COMMIT_SUBJECT_PREFIX} saved review`
type Commit = CommitHeader & { paths: string[] }
const product: Commit = { sha: CODE, parents: [], subject: "Product change", paths: ["src/file.ts"] }
const paths = (count: number) => Array.from({ length: count }, (_, index) => `.corvus/reviews/pr7/${index}.json`)
const commit = (overrides: Partial<Commit> = {}): Commit => ({ sha: TIP, parents: [CODE], subject: state, paths: paths(1), ...overrides })
const rawCommit = (value: CommitHeader) => `tree ${OTHER}\n${value.parents.map(parent => `parent ${parent}\n`).join("")}author Fixture <fixture@example.invalid> 0 +0000\ncommitter Fixture <fixture@example.invalid> 0 +0000\n\n${value.subject}\n`
const page = (value: Commit, files: { filename: string; previous_filename?: string }[] = value.paths.map(filename => ({ filename }))) => ({ sha: value.sha, parents: value.parents.map(sha => ({ sha })), commit: { message: value.subject }, files })
function fakeReader(provider: "git" | "github", commits: Commit[]) {
  const calls: string[][] = []
  const bySha = new Map(commits.map(value => [value.sha, value]))
  const reader: CommitReader = provider === "git" ? gitCommitReader(async args => {
    calls.push(args)
    const isHeader = args.includes("cat-file"), value = bySha.get(args.at(isHeader ? -1 : -2)!)
    if (!value) return { code: 1, stdout: "" }
    return { code: 0, stdout: isHeader ? rawCommit(value) : value.paths.map(path => `${path}\0`).join("") }
  }) : githubCommitReader(async argv => {
    calls.push(argv)
    const value = bySha.get(argv.find(arg => arg.startsWith("repos/"))!.split("/").at(-1)!)
    if (!value) return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
    const pages = []
    for (let from = 0; from < Math.max(1, value.paths.length); from += 300) pages.push(page(value, value.paths.slice(from, from + 300).map(filename => ({ filename }))))
    return { code: 0, stdout: JSON.stringify(pages), stderr: "" }
  }, { owner: "example", name: "project" })
  return { reader, calls, append: (value: Commit) => bySha.set(value.sha, value) }
}

describe.each(["git", "github"] as const)("code identity through %s objects", provider => {
  test.each([
    { name: "subject alone cannot hide a code path", value: commit({ paths: ["src/file.ts"] }), code: TIP, skipped: 0 },
    { name: "mixed state and code changes stay code", value: commit({ paths: [...paths(1), "src/file.ts"] }), code: TIP, skipped: 0 },
    { name: "ordinary subjects never skip namespace changes", value: commit({ subject: "Save review state" }), code: TIP, skipped: 0 },
    { name: "a prefix inside the subject is not a state subject", value: commit({ subject: `Mention ${state}` }), code: TIP, skipped: 0 },
    { name: "merge commits stay code", value: commit({ parents: [CODE, OTHER] }), code: TIP, skipped: 0 },
    { name: "root commits stay code", value: commit({ parents: [] }), code: TIP, skipped: 0 },
    { name: "empty commits stay code", value: commit({ paths: [] }), code: TIP, skipped: 0 },
    { name: "global PR namespaces are state", value: commit(), code: CODE, skipped: 1 },
    { name: "task LOCAL namespaces are state", value: commit({ paths: [".corvus/tasks/a.b-_/reviews/local-a.b-_/review.json"] }), code: CODE, skipped: 1 },
    { name: "light artifacts and namespace locks are state", value: commit({ paths: [".corvus/reviews/pr7/.light/post-request.json", ".corvus/tasks/task/reviews/pr7/lock.yaml", ".corvus/reviews/local-feature/.lock"] }), code: CODE, skipped: 1 },
    { name: "changed files are verified across pages", value: commit({ paths: paths(301) }), code: CODE, skipped: 1 },
    { name: "a code path on the second page is not hidden", value: commit({ paths: [...paths(300), "src/file.ts"] }), code: TIP, skipped: 0 },
  ])("$name", async ({ value, code, skipped }) => {
    const { reader } = fakeReader(provider, [product, value])
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: code, skipped })
  })

  test("exhaustion and unavailable ancestors cannot establish identity", async () => {
    const { reader } = fakeReader(provider, [commit(), product])
    expect(await resolveCodeHead(TIP, reader, { maxCommits: 1 })).toEqual({ ok: false, reason: "code-head-unverified", at: CODE })
    const missing = fakeReader(provider, [commit()]).reader
    expect(await resolveCodeHead(TIP, missing)).toMatchObject({ ok: false, reason: "code-head-unverified", at: provider === "git" ? TIP : CODE })
  })

  test("the default traversal limit refuses an unverified ancestor", async () => {
    const chain = Array.from({ length: 1_001 }, (_, index) => commit({ sha: (index + 1).toString(16).padStart(40, "0"), parents: [(index + 2).toString(16).padStart(40, "0")] }))
    const { reader } = fakeReader(provider, chain)
    expect(await resolveCodeHead(chain[0].sha, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: chain[1_000].sha })
  })

  test("a later state tip does not substitute for the observed commit", async () => {
    const { reader, calls, append } = fakeReader(provider, [product, commit()])
    const observed: CommitReader = { ...reader, header: async sha => {
      const result = await reader.header(sha)
      append(commit({ sha: OTHER, parents: [TIP] }))
      return result
    } }
    expect(await resolveCodeHead(TIP, observed)).toEqual({ ok: true, code_head: CODE, skipped: 1 })
    expect(calls.some(argv => argv.some(arg => arg.includes(OTHER)))).toBe(false)
  })
})

test("namespace descendants agree with storage and review-marker grammar", () => {
  for (const root of [".corvus/reviews/pr1", ".corvus/reviews/local-a.b-_", ".corvus/tasks/a.b-_/reviews/pr987654321", ".corvus/tasks/.light/reviews/local-.."]) {
    expect(parseReviewMarker(`<!-- corvus-review v2 path=${root} head=${CODE} round=1 -->`)?.path).toBe(root)
    expect(isReviewStatePath(root)).toBe(false)
    for (const leaf of ["review.json", ".lock", ".light/post-request.json", "a b/quoted\"name", "line\nbreak"]) {
      expect(reviewNamespaceOf(`${root}/${leaf}`.slice(".corvus/".length))).toBe(root.slice(".corvus/".length))
      expect(isReviewStatePath(`${root}/${leaf}`)).toBe(true)
    }
  }
  for (const path of [".corvus/tasks/../reviews/pr1/x", ".corvus/reviews/pr1/../x", ".corvus/reviews/pr1//x", ".corvus/reviews/pr1/", ".corvus/reviews/pr01/x", ".corvus/reviews/legacy/x", ".corvus/tasks/task/notes.md", "other/.corvus/reviews/pr1/x"]) expect(isReviewStatePath(path)).toBe(false)
})

test("incomplete path evidence is never classified as state-only", async () => {
  const header = commit()
  const reader: CommitReader = { header: async () => ({ ok: true, commit: header }), paths: async () => ({ ok: true, value: { paths: header.paths, complete: false } }) }
  expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
})

test("local failures and unterminated path records cannot establish identity", async () => {
  for (const result of [{ code: 1, stdout: "" }, { code: 0, stdout: ".corvus/reviews/pr7/review.json" }]) {
    const reader = gitCommitReader(async args => args[1] === "cat-file" ? { code: 0, stdout: rawCommit(args.at(-1) === TIP ? commit() : product) } : result)
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
  }
})

describe("single-commit API completeness", () => {
  const unverified = { ok: false, reason: "code-head-unverified", at: TIP } as const
  function response(stdout: string, code = 0, stderr = "") {
    return githubCommitReader(async () => ({ code, stdout, stderr }), { owner: "example", name: "project" })
  }

  test("renames include the source path in classification", async () => {
    const reader = response(JSON.stringify([page(commit(), [{ filename: paths(1)[0], previous_filename: "src/file.ts" }])]))
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: TIP, skipped: 0 })
  })

  test("a listing at the API file limit cannot prove completeness", async () => {
    expect(await resolveCodeHead(TIP, response(JSON.stringify([page(commit({ paths: paths(3_000) }))])))).toEqual(unverified)
  })

  test.each(["", "[]", JSON.stringify([page(commit()), {}]), JSON.stringify([{ ...page(commit()), files: null }]), JSON.stringify([page(commit({ sha: OTHER, subject: "Product change" }))])])("malformed or mismatched pages fail closed: %s", async stdout => {
    expect(await resolveCodeHead(TIP, response(stdout))).toEqual(unverified)
  })

  test("failed file pagination verifies an ordinary header but never a state commit", async () => {
    const failed = (subject: string) => response(JSON.stringify([page(commit({ subject }))]), 1, "gh: Request failed (HTTP 503)")
    expect(await resolveCodeHead(TIP, failed(state))).toEqual({ ...unverified, http_status: 503 })
    expect(await resolveCodeHead(TIP, failed("Product change"))).toEqual({ ok: true, code_head: TIP, skipped: 0 })
  })

  test.each([
    { name: "an ordinary commit", header: page(commit({ subject: "Product change" })), verified: true },
    { name: "a state commit", header: page(commit()), verified: false },
    { name: "a mismatched commit", header: page(commit({ sha: OTHER, subject: "Product change" })), verified: false },
  ])("unparseable pagination permits one header-only read of $name", async ({ header, verified }) => {
    let calls = 0
    const reader = githubCommitReader(async argv => {
      calls++
      return argv.includes("--paginate") ? { code: 1, stdout: "[truncated", stderr: "HTTP 503" } : { code: 0, stdout: JSON.stringify(header), stderr: "" }
    }, { owner: "example", name: "project" })
    expect(await resolveCodeHead(TIP, reader)).toEqual(verified ? { ok: true, code_head: TIP, skipped: 0 } : { ...unverified, http_status: 503 })
    expect(calls).toBe(2)
  })
})

describe("raw commit identity", () => {
  function readerFor(repo: FixtureRepository) {
    return gitCommitReader(async args => {
      try { return { code: 0, stdout: repo.git(args).toString() } }
      catch { return { code: 128, stdout: "" } }
    })
  }

  async function withShallow(depth: number, run: (source: FixtureRepository, clone: () => FixtureRepository) => Promise<void>) {
    const source = createFixtureRepository()
    let shallow: FixtureRepository | undefined
    try { await run(source, () => shallow = createShallowClone(source, depth)) }
    finally { shallow?.cleanup(); source.cleanup() }
  }

  test("local object reads preserve repository bytes while skipping large state commits", async () => {
    const repo = createFixtureRepository()
    try {
      const code = repo.git(["rev-parse", "HEAD"]).toString().trim()
      commitFiles(repo, { [paths(1)[0]]: "Review\n" }, state)
      const tip = commitFiles(repo, Object.fromEntries(paths(301).map(path => [path, "301\n"])), state)
      const before = fingerprintRepository(repo.root)
      expect(await resolveCodeHead(tip, readerFor(repo))).toEqual({ ok: true, code_head: code, skipped: 2 })
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    } finally { repo.cleanup() }
  })

  test("a shallow state tip with an unavailable true parent cannot establish identity", () => withShallow(1, async (source, clone) => {
    const tip = commitFiles(source, { [paths(1)[0]]: "Review\n" }, state)
    expect(await resolveCodeHead(tip, readerFor(clone()))).toEqual({ ok: false, reason: "code-head-unverified", at: tip })
  }))

  test("a code commit at the shallow boundary resolves directly and below a state tip", () => withShallow(2, async (source, clone) => {
    const code = commitFiles(source, { "file.txt": "Product change\n" }, "Product change")
    const tip = commitFiles(source, { [paths(1)[0]]: "Review\n" }, state)
    const reader = readerFor(clone())
    expect(await resolveCodeHead(code, reader)).toEqual({ ok: true, code_head: code, skipped: 0 })
    expect(await resolveCodeHead(tip, reader)).toEqual({ ok: true, code_head: code, skipped: 1 })
  }))

  test.each(["tip", "parent"])("replacement refs on the %s cannot alter identity or changed paths", async replaced => {
    const repo = createFixtureRepository()
    try {
      const root = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const code = commitFiles(repo, { "file.txt": "Product change\n" }, "Product change")
      const tip = commitFiles(repo, { [paths(1)[0]]: "Review\n" }, state)
      const replacement = repo.git(["commit-tree", `${root}^{tree}`, "-m", "Replacement product"]).toString().trim()
      repo.git(["replace", replaced === "tip" ? tip : code, replacement])
      expect(await resolveCodeHead(tip, readerFor(repo))).toEqual({ ok: true, code_head: code, skipped: 1 })
    } finally { repo.cleanup() }
  })

  test("missing and malformed raw commit objects fail closed", async () => {
    for (const stdout of ["", "tree invalid\n\nSubject\n", `tree ${OTHER}\nparent invalid\n\n${state}\n`]) {
      const reader = gitCommitReader(async () => ({ code: 0, stdout }))
      expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
    }
  })

  test("unavailable parent objects can be retried after history becomes readable", async () => {
    const { reader, append } = fakeReader("git", [commit()])
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
    append(product)
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: CODE, skipped: 1 })
  })
})
