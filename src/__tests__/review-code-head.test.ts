import { describe, expect, test } from "bun:test"
import { gitCommitReader, githubCommitReader, isReviewStatePath, isStateOnlyCommit, resolveCodeHead, STATE_COMMIT_SUBJECT_PREFIX, type CommitHeader, type CommitReader } from "../review-code-head"
import { namespaceRelative, reviewNamespaceOf } from "../review-storage-class"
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
const apiArgv = (sha: string) => ["gh", "api", "--method", "GET", "--paginate", "--slurp", `repos/example/project/commits/${sha}`, "-H", "Accept: application/vnd.github+json"]
const headerArgv = (sha: string) => ["gh", "api", "--method", "GET", `repos/example/project/commits/${sha}`, "-H", "Accept: application/vnd.github+json"]

function fakeReader(provider: "git" | "github", commits: Commit[]) {
  const calls: string[][] = []
  const bySha = new Map(commits.map(value => [value.sha, value]))
  let reader: CommitReader
  if (provider === "git") reader = gitCommitReader(async args => {
    calls.push(args)
    const value = bySha.get(args[1] === "cat-file" ? args.at(-1)! : args.at(-2)!)
    if (!value) return { code: 1, stdout: "" }
    if (args[1] === "cat-file") {
      expect(args).toEqual(["--no-replace-objects", "cat-file", "commit", value.sha])
      return { code: 0, stdout: rawCommit(value) }
    }
    expect(args).toEqual(["--no-replace-objects", "diff-tree", "--no-commit-id", "--name-only", "-r", "-z", ...(value.parents.length ? [value.parents[0]] : ["--root"]), value.sha, "--"])
    return { code: 0, stdout: value.paths.map(path => `${path}\0`).join("") }
  })
  else reader = githubCommitReader(async argv => {
    calls.push(argv)
    const paginated = argv.includes("--paginate"), sha = argv[paginated ? 6 : 4].split("/").at(-1)!
    expect(argv).toEqual(paginated ? apiArgv(sha) : headerArgv(sha))
    const value = bySha.get(sha)
    if (!value) return { code: 1, stdout: "", stderr: "gh: Not Found (HTTP 404)" }
    const pages = []
    for (let from = 0; from < Math.max(1, value.paths.length); from += 300) pages.push(page(value, value.paths.slice(from, from + 300).map(filename => ({ filename }))))
    return { code: 0, stdout: JSON.stringify(paginated ? pages : page(value)), stderr: "" }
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
    { name: "exactly 300 changed files are completely verified", value: commit({ paths: paths(300) }), code: CODE, skipped: 1 },
    { name: "301 changed files are completely verified", value: commit({ paths: paths(301) }), code: CODE, skipped: 1 },
    { name: "601 changed files are completely verified", value: commit({ paths: paths(601) }), code: CODE, skipped: 1 },
  ])("$name", async ({ value, code, skipped }) => {
    const { reader, calls } = fakeReader(provider, [product, value])
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: code, skipped })
    if (value.parents.length !== 1 || !value.subject.startsWith(STATE_COMMIT_SUBJECT_PREFIX)) expect(calls).toHaveLength(1)
    expect(calls.some(argv => argv.some(arg => /pulls\/\d+\/commits/.test(arg)))).toBe(false)
  })

  test("walks a first-parent chain beyond commit-listing limits", async () => {
    const chain = Array.from({ length: 260 }, (_, index) => commit({ sha: (index + 1).toString(16).padStart(40, "0"), parents: [index === 259 ? CODE : (index + 2).toString(16).padStart(40, "0")] }))
    const { reader } = fakeReader(provider, [...chain, product])
    expect(await resolveCodeHead(chain[0].sha, reader)).toEqual({ ok: true, code_head: CODE, skipped: 260 })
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
  for (const task of [null, "task", "a.b-_", ".light", ".staging"])
    for (const namespace of ["pr1", "pr987654321", "local-a", "local-a.b-_", "local-.", "local-.."])
      for (const leaf of ["review.json", "lock.yaml", ".lock", ".light/post-request.json", "abc/.light/file", "a b/quoted\"name", "line\nbreak"]) {
        const root = `.corvus/${task === null ? "reviews" : `tasks/${task}/reviews`}/${namespace}`
        const path = `${root}/${leaf}`, relative = path.slice(".corvus/".length)
        expect(parseReviewMarker(`<!-- corvus-review v2 path=${root} head=${CODE} round=1 -->`)?.path).toBe(root)
        const stored = reviewNamespaceOf(relative)
        expect(stored).toBe(root.slice(".corvus/".length))
        expect(namespaceRelative(stored!, relative)).not.toBeNull()
        expect(isReviewStatePath(path)).toBe(true)
        expect(isReviewStatePath(root)).toBe(false)
      }
  for (const path of [".corvus/tasks/./reviews/pr1/x", ".corvus/tasks/../reviews/pr1/x", ".corvus/reviews/pr1/./x", ".corvus/reviews/pr1/../x", ".corvus/reviews/pr1//x", ".corvus/reviews/pr1/", ".corvus/reviews/pr0/x", ".corvus/reviews/pr01/x", ".corvus/reviews/legacy/x", ".corvus/tasks/task/notes.md", "src/file.ts", "other/.corvus/reviews/pr1/x"]) expect(isReviewStatePath(path)).toBe(false)
})

test("incomplete path evidence is never classified as state-only", async () => {
  const header = commit()
  expect(isStateOnlyCommit(header, { paths: header.paths, complete: false })).toBe(false)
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
  function response(stdout: string, code = 0, stderr = "") {
    const calls: string[][] = []
    const reader = githubCommitReader(async argv => { calls.push(argv); return { code, stdout, stderr } }, { owner: "example", name: "project" })
    return { reader, calls }
  }

  test("caches the paginated request across header and paths reads", async () => {
    const value = commit({ paths: paths(301) })
    const { reader, calls } = response(JSON.stringify([page(value, value.paths.slice(0, 300).map(filename => ({ filename }))), page(value, [{ filename: value.paths[300] }])]))
    expect(await reader.header(TIP)).toMatchObject({ ok: true })
    expect(await reader.paths(TIP)).toEqual({ ok: true, value: { paths: value.paths, complete: true } })
    expect(calls).toEqual([apiArgv(TIP)])
  })

  test("renames include the source path in classification", async () => {
    const { reader } = response(JSON.stringify([page(commit(), [{ filename: paths(1)[0], previous_filename: "src/file.ts" }])]))
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: TIP, skipped: 0 })
  })

  test.each([3_000, 3_001])("a %i-file listing cannot prove completeness", async count => {
    const value = commit({ paths: paths(count) })
    const { reader } = response(JSON.stringify([page(value)]))
    expect(await reader.paths(TIP)).toMatchObject({ ok: true, value: { complete: false } })
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
  })

  test.each(["", "[[", "null", "[]", "[[]]", JSON.stringify([page(commit()), {}]), JSON.stringify([page(commit()), { ...page(commit()), files: [{}] }]), JSON.stringify([{ ...page(commit()), files: null }])])("malformed pages fail closed: %s", async stdout => {
    expect(await resolveCodeHead(TIP, response(stdout).reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
  })

  test.each([403, 404, 422, 503])("failed file pagination retains HTTP %i without establishing identity", async status => {
    const { reader, calls } = response(JSON.stringify([page(commit())]), 1, `gh: Request failed (HTTP ${status})`)
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP, http_status: status })
    expect(await reader.header(TIP)).toMatchObject({ ok: true, commit: { sha: TIP } })
    expect(await reader.paths(TIP)).toMatchObject({ ok: false, http_status: status })
    expect(calls).toHaveLength(1)
  })

  test("missing commit responses distinguish object absence from transport", async () => {
    expect(await response("", 1, "gh: Not Found (HTTP 404)").reader.header(TIP)).toEqual({ ok: false, reason: "objects-unavailable", http_status: 404 })
    expect(await response("", 1, "gh: Service Unavailable (HTTP 503)").reader.header(TIP)).toEqual({ ok: false, reason: "transport", http_status: 503 })
  })

  test.each([{ code: 1, stderr: "" }, { code: 1, stderr: "HTTP 503" }, { code: 0, stderr: "HTTP 503" }])("ordinary first-page headers survive pagination failures: %j", async ({ code, stderr }) => {
    const value = commit({ subject: "Product change" }), { reader, calls } = response(JSON.stringify([page(value)]), code, stderr)
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: TIP, skipped: 0 })
    expect(await reader.paths(TIP)).toMatchObject({ ok: false })
    expect(calls).toEqual([apiArgv(TIP)])
  })

  test("ordinary subjects never consult the path reader", async () => {
    let paths = 0
    const reader: CommitReader = { header: async () => ({ ok: true, commit: commit({ subject: "Product change" }) }),
      paths: async () => { paths++; throw new Error("Paths must not be needed") } }
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: TIP, skipped: 0 })
    expect(paths).toBe(0)
  })

  test.each([false, true])("unparseable pagination permits one cached header-only read (state subject=%s)", async isState => {
    const value = commit({ subject: isState ? state : "Product change" }), calls: string[][] = []
    const reader = githubCommitReader(async argv => {
      calls.push(argv)
      return argv.includes("--paginate") ? { code: 1, stdout: "[truncated", stderr: "HTTP 503" }
        : { code: 0, stdout: JSON.stringify(page(value)), stderr: "" }
    }, { owner: "example", name: "project" })
    const [header, paths, again] = await Promise.all([reader.header(TIP), reader.paths(TIP), reader.header(TIP)])
    expect(header).toMatchObject({ ok: true, commit: { sha: TIP, subject: value.subject } })
    expect(again).toEqual(header)
    expect(paths).toMatchObject({ ok: false, http_status: 503 })
    expect(await resolveCodeHead(TIP, reader)).toEqual(isState ? { ok: false, reason: "code-head-unverified", at: TIP, http_status: 503 } : { ok: true, code_head: TIP, skipped: 0 })
    expect(calls).toEqual([apiArgv(TIP), headerArgv(TIP)])
  })

  test("a failed pagination execution can recover only its header", async () => {
    const calls: string[][] = []
    const reader = githubCommitReader(async argv => {
      calls.push(argv)
      if (argv.includes("--paginate")) throw new Error("No output")
      return { code: 0, stdout: JSON.stringify(page(commit({ subject: "Product change" }))), stderr: "" }
    }, { owner: "example", name: "project" })
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: TIP, skipped: 0 })
    expect(await reader.paths(TIP)).toMatchObject({ ok: false, reason: "transport" })
    expect(calls).toEqual([apiArgv(TIP), headerArgv(TIP)])
  })

  test("a mismatched first-page header is not replaced by another request", async () => {
    const { reader, calls } = response(JSON.stringify([page(commit({ sha: OTHER, subject: "Product change" }))]))
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
    expect(calls).toEqual([apiArgv(TIP)])
  })

  test.each(["malformed", "mismatch", "http", "throw"] as const)("a %s header-only response cannot establish identity or trigger another retry", async mode => {
    const calls: string[][] = []
    const reader = githubCommitReader(async argv => {
      calls.push(argv)
      if (argv.includes("--paginate")) return { code: 1, stdout: "[truncated", stderr: "HTTP 503" }
      if (mode === "throw") throw new Error("No header")
      return { code: mode === "http" ? 1 : 0, stdout: mode === "malformed" ? "{" : JSON.stringify(page(commit({ sha: mode === "mismatch" ? OTHER : TIP, subject: "Product change" }))), stderr: mode === "http" ? "HTTP 404" : "" }
    }, { owner: "example", name: "project" })
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP, http_status: 503 })
    expect(await reader.header(TIP)).toMatchObject({ ok: false })
    expect(calls).toEqual([apiArgv(TIP), headerArgv(TIP)])
  })
})

test("local object reads preserve repository bytes while skipping large state commits", async () => {
  const repo = createFixtureRepository()
  try {
    const code = repo.git(["rev-parse", "HEAD"]).toString().trim()
    for (const count of [300, 301]) {
      const tip = commitFiles(repo, Object.fromEntries(paths(count).map(path => [path, `${count}\n`])), state)
      const before = fingerprintRepository(repo.root)
      const reader = gitCommitReader(async args => ({ code: 0, stdout: repo.git(args).toString() }))
      expect(await resolveCodeHead(tip, reader)).toEqual({ ok: true, code_head: code, skipped: count === 300 ? 1 : 2 })
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    }
  } finally { repo.cleanup() }
})

describe("raw commit identity", () => {
  function readerFor(repo: FixtureRepository, calls: string[][] = []) {
    return gitCommitReader(async args => {
      calls.push(args)
      try { return { code: 0, stdout: repo.git(args).toString() } }
      catch { return { code: 128, stdout: "" } }
    })
  }

  test("a shallow state tip with an unavailable true parent cannot establish identity", async () => {
    const source = createFixtureRepository()
    let shallow: FixtureRepository | undefined
    try {
      const parent = source.git(["rev-parse", "HEAD"]).toString().trim()
      const tip = commitFiles(source, { [paths(1)[0]]: "Review\n" }, state)
      shallow = createShallowClone(source)
      const before = fingerprintRepository(shallow.root), reader = readerFor(shallow)
      expect(await reader.header(tip)).toEqual({ ok: true, commit: { sha: tip, parents: [parent], subject: state } })
      expect(await reader.paths(tip)).toEqual({ ok: false, reason: "objects-unavailable" })
      expect(await resolveCodeHead(tip, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: tip })
      expect(diffFingerprints(before, fingerprintRepository(shallow.root))).toEqual([])
    } finally { shallow?.cleanup(); source.cleanup() }
  })

  test("a shallow code tip resolves without reading its unavailable parent's object", async () => {
    const source = createFixtureRepository()
    let shallow: FixtureRepository | undefined
    try {
      const tip = commitFiles(source, { "file.txt": "Product change\n" }, "Product change")
      shallow = createShallowClone(source)
      const calls: string[][] = []
      expect(await resolveCodeHead(tip, readerFor(shallow, calls))).toEqual({ ok: true, code_head: tip, skipped: 0 })
      expect(calls).toEqual([["--no-replace-objects", "cat-file", "commit", tip]])
    } finally { shallow?.cleanup(); source.cleanup() }
  })

  test("state above a shallow boundary code commit resolves without walking beyond that code commit", async () => {
    const source = createFixtureRepository()
    let shallow: FixtureRepository | undefined
    try {
      const code = commitFiles(source, { "file.txt": "Product change\n" }, "Product change")
      const tip = commitFiles(source, { [paths(1)[0]]: "Review\n" }, state)
      shallow = createShallowClone(source, 2)
      const before = fingerprintRepository(shallow.root)
      expect(await resolveCodeHead(tip, readerFor(shallow))).toEqual({ ok: true, code_head: code, skipped: 1 })
      expect(diffFingerprints(before, fingerprintRepository(shallow.root))).toEqual([])
    } finally { shallow?.cleanup(); source.cleanup() }
  })

  test.each(["tip", "parent"])("replacement refs on the %s cannot alter identity or changed paths", async replaced => {
    const repo = createFixtureRepository()
    try {
      const root = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const code = commitFiles(repo, { "file.txt": "Product change\n" }, "Product change")
      const tip = commitFiles(repo, { [paths(1)[0]]: "Review\n" }, state)
      const replacement = repo.git(["commit-tree", `${root}^{tree}`, "-m", "Replacement product"]).toString().trim()
      repo.git(["replace", replaced === "tip" ? tip : code, replacement])
      const before = fingerprintRepository(repo.root)
      expect(await resolveCodeHead(tip, readerFor(repo))).toEqual({ ok: true, code_head: code, skipped: 1 })
      expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
    } finally { repo.cleanup() }
  })

  test("missing and malformed raw commit objects fail closed", async () => {
    for (const stdout of ["", "tree invalid\n\nSubject\n", `tree ${OTHER}\nparent invalid\n\n${state}\n`]) {
      const reader = gitCommitReader(async () => ({ code: 0, stdout }))
      expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
    }
    const reader = gitCommitReader(async () => ({ code: 128, stdout: "" }))
    expect(await reader.header(TIP)).toEqual({ ok: false, reason: "objects-unavailable" })
  })

  test("unavailable parent objects can be retried after history becomes readable", async () => {
    const { reader, append } = fakeReader("git", [commit()])
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: false, reason: "code-head-unverified", at: TIP })
    append(product)
    expect(await resolveCodeHead(TIP, reader)).toEqual({ ok: true, code_head: CODE, skipped: 1 })
  })
})
