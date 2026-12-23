import { afterAll, beforeAll, describe, expect, mock, spyOn, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { createHash } from "node:crypto"
import { join, relative } from "node:path"
import { canonicalize, freeze, type CandidateRequest } from "../review-payload"
import { createPostExecutor, post, type PostExec, type PostExecResult, type PostInput, type PostOptions } from "../review-post"
import { splitReview } from "../review-split"

const HEAD_SHA = "a".repeat(40)
const OTHER_SHA = "b".repeat(40)
const BODY = "REVIEW_BODY_MUST_NOT_APPEAR_IN_RESULTS"
const INLINE_BODY = "INLINE_BODY_MUST_NOT_APPEAR_IN_RESULTS"
const REVIEW_URL = "https://github.com/example/project/pull/42#pullrequestreview-123"
const request: CandidateRequest = {
  commit_id: HEAD_SHA,
  event: "COMMENT",
  body: BODY,
  comments: [{ path: "src/example.ts", line: 10, side: "RIGHT", body: INLINE_BODY }],
}
const headResponse: PostExecResult = { code: 0, stdout: JSON.stringify({ head: { sha: HEAD_SHA } }), stderr: "" }
const commitResponse: PostExecResult = { code: 0, stdout: JSON.stringify([{ sha: HEAD_SHA, parents: [], commit: { message: "Product change" }, files: [] }]), stderr: "" }
const postedResponse: PostExecResult = {
  code: 0,
  stdout: JSON.stringify({ html_url: REVIEW_URL, body: BODY, comments: request.comments }),
  stderr: "",
}

type Fixture = {
  directory: string
  opts: PostOptions
  input: PostInput
  outsidePath: string
}

async function withFixture(run: (fixture: Fixture) => Promise<void>, symlinked = false): Promise<void> {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-post-")))
  const alias = `${tempRoot}-link`
  try {
    if (symlinked) fs.symlinkSync(tempRoot, alias)
    const directory = symlinked ? join(alias, "ws") : tempRoot
    fs.mkdirSync(directory, { recursive: true })
    const root = join(directory, "review-state")
    fs.mkdirSync(root)
    const opts: PostOptions = { reviewStateRoot: symlinked ? root : fs.realpathSync(root) }
    const candidatePath = join(root, "candidate.json")
    fs.writeFileSync(candidatePath, JSON.stringify(request))
    const frozen = freeze(candidatePath, join(root, "artifact.json"), opts)
    if (!frozen.ok) throw new Error(`Expected a frozen artifact, got ${JSON.stringify(frozen)}`)
    await run({
      directory,
      opts,
      input: {
        artifactPath: frozen.artifactPath,
        expectedSha256: frozen.sha256,
        repo: { owner: "example", name: "project" },
        prNumber: 42,
        headSha: HEAD_SHA,
        event: "COMMENT",
      },
      outsidePath: join(directory, "outside.json"),
    })
  } finally {
    if (symlinked) fs.rmSync(alias, { force: true })
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

function recordingExec(...responses: Array<PostExecResult | Promise<PostExecResult>>) {
  const calls: string[][] = []
  const exec: PostExec = async argv => {
    const response = responses[calls.length]
    calls.push([...argv])
    if (!response) throw new Error("Unexpected exec call")
    return response
  }
  return { calls, exec }
}

function mismatchedDigest(input: PostInput): PostInput {
  const first = input.expectedSha256[0] === "0" ? "1" : "0"
  return { ...input, expectedSha256: first + input.expectedSha256.slice(1) }
}

describe("review post transport", () => {
  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("artifact realpath I/O %s rejects before transport instead of being ignored", code => withFixture(async f => {
    const reviewStateRoot = join(f.directory, ".corvus"), root = join(reviewStateRoot, "reviews/pr42"), artifactPath = join(root, "post-request.json")
    fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(artifactPath, canonicalize(request))
    const io = { ...fs, realpathSync(path: string) {
      if (path === artifactPath) throw Object.assign(new Error("denied"), { code })
      return fs.realpathSync(path)
    } }
    const { exec, calls } = recordingExec()
    expect(await post({ ...f.input, artifactPath }, { reviewStateRoot, fs: io, exec }))
      .toMatchObject({ outcome: "rejected", reason: "artifact-verify-failed:artifact-read-error", tool_api_calls: 0 })
    expect(calls).toEqual([])
  }))

  test.each(["tasks/.light/reviews/pr42", "tasks/.staging/reviews/pr42"])("task names in %s do not change full or direct-light artifact decisions", namespace => withFixture(async ({ directory, input }) => {
    const opts = { reviewStateRoot: join(directory, ".corvus"), directory }
    const root = join(opts.reviewStateRoot, namespace)
    const bytes = canonicalize({ ...request, event: "APPROVE" })
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex")
    for (const suffix of ["post-request.json", `${HEAD_SHA}/.light/post-request.json`]) {
      const artifactPath = join(root, suffix)
      fs.mkdirSync(join(artifactPath, ".."), { recursive: true })
      fs.writeFileSync(artifactPath, bytes)
      const allowed = recordingExec(headResponse, commitResponse, postedResponse)
      expect(await post({ ...input, artifactPath, expectedSha256, event: "APPROVE" }, { ...opts, exec: allowed.exec }))
        .toEqual(suffix === "post-request.json" ? { outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 3 }
          : { outcome: "rejected", reason: "artifact-verify-failed:artifact-path-not-allowed", tool_api_calls: 0 })
      expect(allowed.calls).toHaveLength(suffix === "post-request.json" ? 3 : 0)
    }
    const artifactPath = join(root, ".light/post-request.json")
    fs.mkdirSync(join(root, ".light"))
    fs.writeFileSync(artifactPath, bytes)
    const denied = recordingExec()
    expect(await post({ ...input, artifactPath, expectedSha256, event: "APPROVE" }, { ...opts, exec: denied.exec }))
      .toEqual({ outcome: "rejected", reason: "artifact-event-not-allowed", tool_api_calls: 0 })
    expect(denied.calls).toEqual([])
  }))

  test.each(["reviews/pr42", "tasks/example/reviews/pr42"])("light APPROVE in %s rejects verified pre-upgrade artifacts before any API call; full APPROVE still posts", namespace => withFixture(async ({ directory, input }) => {
    const opts = { reviewStateRoot: join(directory, ".corvus"), directory }
    const root = join(opts.reviewStateRoot, namespace)
    fs.mkdirSync(join(root, ".light"), { recursive: true })
    const bytes = canonicalize({ ...request, event: "APPROVE" })
    const expectedSha256 = createHash("sha256").update(bytes).digest("hex")
    const lightArtifact = join(root, ".light/post-request.json"), fullArtifact = join(root, "post-request.json")
    fs.writeFileSync(lightArtifact, bytes)
    const unused = recordingExec()
    for (const artifactPath of [lightArtifact, relative(directory, lightArtifact)]) {
      expect(await post({ ...input, artifactPath, expectedSha256, event: "APPROVE" }, { ...opts, exec: unused.exec }))
        .toEqual({ outcome: "rejected", reason: "artifact-event-not-allowed", tool_api_calls: 0 })
    }
    expect(unused.calls).toEqual([])
    expect(fs.readFileSync(lightArtifact, "utf8")).toBe(bytes)
    fs.writeFileSync(fullArtifact, bytes)
    const allowed = recordingExec(headResponse, commitResponse, postedResponse)
    expect(await post({ ...input, artifactPath: fullArtifact, expectedSha256, event: "APPROVE" }, { ...opts, exec: allowed.exec }))
      .toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 3 })
    expect(allowed.calls).toHaveLength(3)
  }))
  test.each(["reviews/pr42", "tasks/example/reviews/pr42"].flatMap(namespace => [false, true].map(symlinked => ({ namespace, symlinked }))))("writer accepts only the light PR post-request leaf in $namespace (symlinked=$symlinked) for every path spelling", ({ namespace, symlinked }) => withFixture(async ({ directory, input }) => {
    const root = join(directory, ".corvus", namespace)
    const classPath = join(root, ".light")
    fs.mkdirSync(classPath, { recursive: true })
    const candidatePath = join(classPath, "candidate.json"), artifactPath = join(classPath, "post-request.json")
    fs.writeFileSync(candidatePath, JSON.stringify(request))
    const opts = { reviewStateRoot: join(directory, ".corvus"), directory }
    const frozen = freeze(candidatePath, artifactPath, opts)
    if (!frozen.ok) throw new Error("Expected light artifact")
    const descriptor = { ...input, artifactPath: relative(directory, artifactPath), expectedSha256: frozen.sha256 }
    const spellings = (target: string) => [relative(directory, target), target,
      join(fs.realpathSync(directory), relative(directory, target))]
    for (const target of spellings(artifactPath)) {
      const { exec, calls } = recordingExec(headResponse, commitResponse, postedResponse)
      expect(await post({ ...descriptor, artifactPath: target }, { ...opts, exec }))
        .toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 3 })
      expect(calls[2]).toContain(fs.realpathSync(artifactPath))
    }
    const execute = createPostExecutor(opts.reviewStateRoot, directory)
    for (const caller of ["corvus-review-light", "pr-light-reviewer"]) expect(JSON.parse(await execute(descriptor, caller)))
      .toEqual({ outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 })
    const rejected = recordingExec()
    const rejectEverySpelling = async (target: string) => {
      for (const spelling of spellings(target)) expect(await post({ ...descriptor, artifactPath: spelling }, { ...opts, exec: rejected.exec }))
        .toEqual({ outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0 })
      expect(rejected.calls).toEqual([])
    }
    for (const target of [candidatePath, join(classPath, "other.json"), join(classPath, "nested/post-request.json"), `${artifactPath}\n`,
      artifactPath.replace("pr42", "pr43"), artifactPath.replace("pr42", "local-feature")]) {
      fs.mkdirSync(join(target, ".."), { recursive: true })
      fs.writeFileSync(target, fs.readFileSync(artifactPath))
      await rejectEverySpelling(target)
    }
    const fullAlias = join(root, "alias.json")
    fs.symlinkSync(fs.realpathSync(artifactPath), fullAlias)
    await rejectEverySpelling(fullAlias)
    const full = join(root, "post-request.json")
    fs.writeFileSync(full, fs.readFileSync(artifactPath))
    for (const target of spellings(full)) {
      const { exec, calls } = recordingExec(headResponse, commitResponse, postedResponse)
      expect(await post({ ...descriptor, artifactPath: target }, { ...opts, exec }))
        .toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 3 })
      expect(calls[2]).toContain(fs.realpathSync(full))
    }
    fs.unlinkSync(artifactPath)
    fs.symlinkSync(full, artifactPath)
    await rejectEverySpelling(artifactPath)
    expect(rejected.calls).toEqual([])
  }, symlinked))

  test.each(["absolute", "workspace-relative"] as const)("posts %s artifacts using GET then POST with the artifact realpath when process cwd differs from the host directory", kind => withFixture(async ({ directory, opts, input }) => {
    expect(process.cwd()).not.toBe(directory)
    const alias = join(opts.reviewStateRoot, "artifact-link.json")
    fs.symlinkSync(input.artifactPath, alias)
    const artifactPath = kind === "absolute" ? alias : relative(directory, alias)
    const { exec, calls } = recordingExec(headResponse, commitResponse, postedResponse)

    const result = await post({ ...input, artifactPath }, { ...opts, directory, exec })

    expect(result).toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 3 })
    expect(calls.map(argv => argv.slice(1))).toEqual([
      ["api", "--method", "GET", "repos/example/project/pulls/42", "-H", "Accept: application/vnd.github+json"],
      ["api", "--method", "GET", "--paginate", "--slurp", `repos/example/project/commits/${HEAD_SHA}`, "-H", "Accept: application/vnd.github+json"],
      ["api", "--method", "POST", "repos/example/project/pulls/42/reviews", "--input", fs.realpathSync(alias), "-H", "Accept: application/vnd.github+json"],
    ])
    expect(JSON.stringify(result)).not.toContain(BODY)
    expect(JSON.stringify(result)).not.toContain(INLINE_BODY)
  }))

  test("retains cwd-based verification for relative artifacts without a directory option", () => withFixture(async ({ directory, opts, input }) => {
    expect(process.cwd()).not.toBe(directory)
    expect(opts.directory).toBeUndefined()
    const { exec, calls } = recordingExec()

    expect(await post({ ...input, artifactPath: relative(directory, input.artifactPath) }, { ...opts, exec })).toEqual({
      outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  test.each(["../x.json", ".corvus/../../x.json", "review-state/../review-state/artifact.json"])("rejects workspace-relative traversal %s before exec without normalizing it", artifactPath => withFixture(async ({ directory, opts, input }) => {
    const { exec, calls } = recordingExec()

    expect(await post({ ...input, artifactPath }, { ...opts, directory, exec })).toEqual({
      outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  test("rejects a workspace-relative symlink outside the review root before exec", () => withFixture(async ({ directory, opts, input, outsidePath }) => {
    fs.copyFileSync(input.artifactPath, outsidePath)
    const alias = join(opts.reviewStateRoot, "outside-link.json")
    fs.symlinkSync(outsidePath, alias)
    const { exec, calls } = recordingExec()

    expect(await post({ ...input, artifactPath: relative(directory, alias) }, { ...opts, directory, exec })).toEqual({
      outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  test("rejects HTTP 422 with the diagnostic message but no body text", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec(headResponse, commitResponse, {
      code: 1,
      stdout: JSON.stringify({ body: BODY, errors: [{ message: INLINE_BODY }] }),
      stderr: `gh: Validation Failed (HTTP 422)\n${BODY}\n${INLINE_BODY}`,
    })

    const result = await post(input, { ...opts, exec })

    expect(result).toEqual({
      outcome: "rejected", http_status: 422, reason: expect.stringContaining("Validation Failed"), tool_api_calls: 3,
    })
    expect(calls).toHaveLength(3)
    expect(JSON.stringify(result)).not.toContain(BODY)
    expect(JSON.stringify(result)).not.toContain(INLINE_BODY)
  }))

  test("rejects a moved head after GET without issuing POST", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec({ ...headResponse, stdout: JSON.stringify({ head: { sha: OTHER_SHA } }) },
      { ...commitResponse, stdout: JSON.stringify([{ sha: OTHER_SHA, parents: [], commit: { message: "New product change" }, files: [] }]) })

    expect(await post(input, { ...opts, exec })).toEqual({ outcome: "rejected", reason: "head-moved", tool_api_calls: 2 })
    expect(calls).toHaveLength(2)
    expect(calls[0][3]).toBe("GET")
    expect(calls.some(argv => argv.includes("POST"))).toBe(false)
  }))

  test("retries HTTP 429 once without repeating identity reads", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec(headResponse, commitResponse, {
      code: 1, stdout: "", stderr: "gh: Too Many Requests (HTTP 429)",
    }, postedResponse)

    expect(await post(input, { ...opts, exec })).toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 4 })
    expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST", "POST"])
    expect(calls[3]).toEqual(calls[2])
  }))

  test("returns unknown when POST never resolves within a 50 ms timeout", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec(headResponse, commitResponse, new Promise<PostExecResult>(() => {}))

    const result = await post(input, { ...opts, exec, timeoutMs: 50 })

    expect(result).toEqual({ outcome: "unknown", reason: "timeout", tool_api_calls: 3 })
    expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST"])
  }))

  test("returns unknown for HTTP 503 without retrying", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec(headResponse, commitResponse, {
      code: 1, stdout: "", stderr: "gh: Service Unavailable (HTTP 503)",
    })

    expect(await post(input, { ...opts, exec })).toEqual({
      outcome: "unknown", http_status: 503, reason: expect.stringContaining("Service Unavailable"), tool_api_calls: 3,
    })
    expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST"])
  }))

  test("rejects a digest mismatch before exec", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec()

    expect(await post(mismatchedDigest(input), { ...opts, exec })).toEqual({
      outcome: "rejected", reason: "artifact-verify-failed:sha256-mismatch", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  test("rejects an artifact commit_id different from headSha before exec", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec()

    expect(await post({ ...input, headSha: OTHER_SHA }, { ...opts, exec })).toEqual({
      outcome: "rejected", reason: "artifact-head-mismatch", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  for (const kind of ["parent traversal", "absolute outside root"] as const) {
    test(`rejects ${kind} before exec`, () => withFixture(async ({ opts, input, outsidePath }) => {
      fs.copyFileSync(input.artifactPath, outsidePath)
      const artifactPath = kind === "parent traversal" ? "../x.json" : outsidePath
      const { exec, calls } = recordingExec()

      expect(await post({ ...input, artifactPath }, { ...opts, exec })).toEqual({
        outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0,
      })
      expect(calls).toEqual([])
    }))
  }

  test("rejects an artifact event different from the descriptor before exec", () => withFixture(async ({ opts, input }) => {
    const { exec, calls } = recordingExec()

    expect(await post({ ...input, event: "APPROVE" }, { ...opts, exec })).toEqual({
      outcome: "rejected", reason: "artifact-event-mismatch", tool_api_calls: 0,
    })
    expect(calls).toEqual([])
  }))

  test("omits review and inline body text echoed in remote error messages", () => withFixture(async ({ opts, input }) => {
    for (const body of [BODY, INLINE_BODY]) {
      const { exec, calls } = recordingExec(headResponse, commitResponse, {
        code: 1,
        stdout: JSON.stringify({ message: `Validation Failed: ${body}` }),
        stderr: "gh: Validation Failed (HTTP 422)",
      })

      const result = await post(input, { ...opts, exec })

      expect(result).toMatchObject({ outcome: "rejected", http_status: 422, tool_api_calls: 3 })
      expect(calls).toHaveLength(3)
      expect(JSON.stringify(result)).not.toContain(BODY)
      expect(JSON.stringify(result)).not.toContain(INLINE_BODY)
    }
  }))
})

describe("a review sent in parts", () => {
  const timer = globalThis.setTimeout, refusal = (status: number) => ({ code: 1, stdout: "", stderr: `gh: Refused (HTTP ${status})` })
  beforeAll(() => { spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => timer(run, ms <= 2_000 ? 0 : ms)) as typeof setTimeout) })
  afterAll(() => { mock.restore() })
  let prNumber = 100
  /** Three parts on a PR of their own, because the tool remembers sent parts for the whole process. The review list shows only what a test puts there. */
  function prepare({ opts, input }: Fixture, marker = `<!-- corvus-review v1 head:${HEAD_SHA} -->\n`) {
    const pr = ++prNumber, bytes = canonicalize({ ...request, event: "REQUEST_CHANGES", body: marker + "text\n\n".repeat(17_000) }), parts = splitReview(JSON.parse(bytes))
    const gh = { sent: [] as number[], listed: [] as number[], others: [] as object[], page: "", head: HEAD_SHA, user: "me", answer: async (_part: number): Promise<PostExecResult | void> => {} }
    const exec: PostExec = async (argv, stdin) => {
      const target = argv.join(" "), part = parts.findIndex(part => canonicalize(part) === stdin) + 1, answer = part && await gh.answer(part)
      if (answer) return answer; if (part) gh.sent.push(part)
      const value = part ? { html_url: REVIEW_URL + part } : target.includes("/comments") ? [] : target.includes("/reviews") ? gh.others.concat(gh.listed.map(part => ({ id: part, user: { login: "me" },
        state: part < 3 ? "COMMENTED" : "CHANGES_REQUESTED", commit_id: HEAD_SHA, submitted_at: null, html_url: REVIEW_URL + part, body: parts[part - 1].body })))
        : target.includes("/commits/") ? [{ sha: gh.head, parents: [], commit: { message: "Product change" }, files: [] }] : { head: { sha: gh.head } }
      return { code: 0, stdout: argv[2] === "user" ? gh.user : JSON.stringify(value) + (target.includes("/reviews") ? gh.page : ""), stderr: "" }
    }
    fs.writeFileSync(input.artifactPath, bytes)
    return { gh, parts, send: () => post({ ...input, prNumber: pr, event: "REQUEST_CHANGES", expectedSha256: createHash("sha256").update(bytes).digest("hex") }, { ...opts, exec }) }
  }
  const posted = { outcome: "posted", review_url: REVIEW_URL + 3 }, stopped = (reason: string) => ({ outcome: "unknown", reason: `partial: ${reason}` }), unverified = { outcome: "unknown", reason: expect.stringMatching(/^parts unverified: /) }
  test.each([[2, 422, "HTTP 422: Refused"], [3, 422, "HTTP 422: Refused"], [2, 429, "head-moved"]])("a stop at part %i after HTTP %i reports the count and cause, and identical calls send only what is missing", (stop, status, cause) => withFixture(async f => {
    const { gh, send } = prepare(f)
    gh.answer = async part => { if (part === stop) { gh.answer = async () => {}; if (status === 429) gh.head = OTHER_SHA; return refusal(status) } }
    expect(await send()).toMatchObject({ ...stopped(`${stop - 1} of 3 posted; part ${stop}: ${cause}`), inline_comments_posted: 0 })
    gh.head = HEAD_SHA
    expect(await send()).toMatchObject({ ...posted, inline_comments_posted: 1 })
    expect(await send()).toEqual({ ...posted, inline_comments_posted: 0, tool_api_calls: 0 } as object)
    expect(gh.sent).toEqual([1, 2, 3])
  }))
  test("a part without a settled outcome, or still being sent, is not sent again until the list shows it", () => withFixture(async f => {
    const { gh, send } = prepare(f), other = prepare(f), begun = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
    const unlisted = stopped("1 of 3 posted; part 2 unconfirmed: sent earlier, not listed yet")
    gh.answer = async part => part === 2 ? refusal(503) : undefined
    expect([await send(), await send()]).toMatchObject([stopped("1 of 3 posted; part 2 unconfirmed: HTTP 503: Refused"), unlisted])
    gh.listed = [2]
    expect([await send(), gh.sent]).toMatchObject([posted, [1, 3]])
    other.gh.answer = async part => { if (part === 2) { begun.resolve(); await held.promise } }
    const running = other.send(); await begun.promise
    expect(await other.send()).toMatchObject(unlisted)
    held.resolve(); expect([await running, other.gh.sent]).toMatchObject([posted, [1, 2, 3]])
    const lost = prepare(f); lost.gh.answer = async () => refusal(503); await lost.send(); lost.gh.page = "["
    expect(await lost.send()).toMatchObject(stopped("0 of 3 posted; parts unverified: invalid-response"))
  }))
  test("a refusal does not forget a part that another call has meanwhile found in the list", () => withFixture(async f => {
    const { gh, send } = prepare(f), begun = Promise.withResolvers<void>(), held = Promise.withResolvers<void>()
    gh.answer = async part => { if (part === 2) { begun.resolve(); await held.promise } if (part > 1) return refusal(422) }
    const running = send(); await begun.promise; gh.listed = [2]; await send()
    gh.listed = []; held.resolve(); await running; gh.answer = async () => {}
    expect([await send(), gh.sent]).toMatchObject([posted, [1, 3]])
  }))
  test("an edited review stops at its earlier version instead of counting that as posted", () => withFixture(async f => {
    const round = `<!-- corvus-review v2 path=.corvus/reviews/pr42 head=${HEAD_SHA} round=2 -->\n`
    const { gh, parts, send } = prepare(f, round), body = parts[2].body.replaceAll("\n", "\r\n")
    // What GitHub kept has another verdict and another last text, and none of the earlier parts is listed.
    const version = (text: string, state: string, login = "me") =>
      ({ id: 9, user: { login }, state, commit_id: HEAD_SHA, submitted_at: null, html_url: REVIEW_URL + 9, body: text })
    gh.others = [version(`${body}Before the edit.`, "COMMENTED")]
    expect(await send()).toMatchObject({ outcome: "unknown", reason: expect.stringContaining(REVIEW_URL + 9), inline_comments_posted: 0 })
    expect(gh.sent).toEqual([])
    gh.others.unshift({ ...version(body, "CHANGES_REQUESTED"), html_url: REVIEW_URL + 3 })
    expect([await send(), gh.sent]).toMatchObject([posted, []])
    // Neither a stranger's copy nor another review under a marker without a round, which names only the head, is an earlier version or our post.
    for (const [marker, state, login] of [[round, "COMMENTED", "someone"], [undefined, "COMMENTED"], [undefined, "CHANGES_REQUESTED"]] as const) {
      const other = prepare(f, marker); other.gh.others = [version(`${other.parts[2].body}Other text.`, state, login)]
      expect([await other.send(), other.gh.sent]).toMatchObject([posted, [1, 2, 3]])
    }
  }))
  test.each([undefined, ""].flatMap(marker => ([[{ listed: [1, 2] }, [3], posted], [{ listed: [1, 2, 3] }, [], posted], [{ listed: [1, 2, 3], user: "copied-from" }, [1, 2, 3], posted],
    [{ page: "[" }, [], unverified], [{ listed: [1], user: "" }, [], unverified]] as const).map(row => [marker, ...row] as const)))(
    "without memory of earlier calls the account's own complete list decides: marker=%p %j", (marker, github, sent, outcome) => withFixture(async f => {
      const { gh, send } = prepare(f, marker); Object.assign(gh, github)
      expect([await send(), gh.sent]).toMatchObject([outcome, sent as unknown as number[]])
    }))
})

describe("review post executor", () => {
  test("returns JSON that parses to the direct transport result shape", () => withFixture(async ({ opts, input }) => {
    const invalid = mismatchedDigest(input)
    const { exec, calls } = recordingExec()
    const expected = await post(invalid, { ...opts, exec })

    const output = await createPostExecutor(opts.reviewStateRoot)(invalid, "pr-comment-writer")

    expect(typeof output).toBe("string")
    expect(JSON.parse(output)).toEqual(expected)
    expect(expected).toEqual({ outcome: "rejected", reason: "artifact-verify-failed:sha256-mismatch", tool_api_calls: 0 })
    expect(calls).toEqual([])
  }))

  test("rejects a non-absolute review-state root", () => withFixture(async ({ input }) => {
    const output = await createPostExecutor("relative/review-state")(input, "pr-comment-writer")

    expect(JSON.parse(output)).toEqual({ outcome: "rejected", reason: "invalid-review-state-root", tool_api_calls: 0 })
  }))

  test("rejects non-writers before inspecting input and cannot be authorized by tool arguments", () => withFixture(async ({ opts, input }) => {
    let inspected = 0
    const descriptor = new Proxy({ ...mismatchedDigest(input), agent: "pr-comment-writer", caller: "pr-comment-writer" }, {
      ownKeys(target) { inspected++; return Reflect.ownKeys(target) },
    })
    const expected = { outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 }
    for (const root of [opts.reviewStateRoot, "relative/review-state"]) {
      const execute = createPostExecutor(root)
      for (const caller of ["corvus-review", "corvus-review-auto", "corvus-review-light", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "researcher", "unknown", "", null, undefined, { agent: "pr-comment-writer" }]) {
        expect(JSON.parse(await execute(descriptor, caller))).toEqual(expected)
      }
      expect(JSON.parse(await execute(descriptor))).toEqual(expected)
    }
    expect(inspected).toBe(0)
  }))
})

test("post verifies complete namespace paths from the observed tip before accepting its code parent", () => withFixture(async ({ opts, input }) => {
  const state = { sha: OTHER_SHA, parents: [{ sha: HEAD_SHA }], commit: { message: "corvus(review-state): saved review" } }
  const { exec, calls } = recordingExec({ ...headResponse, stdout: JSON.stringify({ head: { sha: OTHER_SHA } }) },
    { code: 0, stdout: JSON.stringify([{ ...state, files: [{ filename: ".corvus/reviews/pr42/.light/post-request.json" }] },
      { ...state, files: [{ filename: ".corvus/reviews/pr42/lock.yaml" }] }]), stderr: "" }, commitResponse, postedResponse)
  expect(await post(input, { ...opts, exec })).toEqual({ outcome: "posted", review_url: REVIEW_URL, tool_api_calls: 4 })
  expect(calls[1]).toEqual(["gh", "api", "--method", "GET", "--paginate", "--slurp", `repos/example/project/commits/${OTHER_SHA}`, "-H", "Accept: application/vnd.github+json"])
  expect(calls[2]).toContain(`repos/example/project/commits/${HEAD_SHA}`)
  expect(calls[3]).toContain("POST")
}))

test("post rejects unverified commit identity without issuing POST", () => withFixture(async ({ opts, input }) => {
  const commit = { sha: HEAD_SHA, parents: [{ sha: OTHER_SHA }], commit: { message: "corvus(review-state): saved review" }, files: [{ filename: ".corvus/reviews/pr42/review.json" }] }
  for (const stdout of ["", "[[", "null", "[]", "[[]]", JSON.stringify([{ sha: HEAD_SHA, commit: {} }]),
    JSON.stringify([commit, { error: "invalid page" }]), JSON.stringify([commit, { ...commit, files: [{}] }]),
    JSON.stringify([{ ...commit, files: undefined }]), JSON.stringify([{ ...commit, sha: OTHER_SHA }])]) {
    const headerOnly = ["", "[[", "null", "[]"].includes(stdout), expectedCalls = headerOnly ? 3 : 2
    const { exec, calls } = recordingExec(headResponse, { code: 0, stdout, stderr: "" }, { code: 0, stdout, stderr: "" })
    expect(await post(input, { ...opts, exec }), stdout).toEqual({ outcome: "rejected", reason: "code-head-unverified", tool_api_calls: expectedCalls })
    expect(calls).toHaveLength(expectedCalls)
    if (headerOnly) expect(calls[2]).toEqual(["gh", "api", "--method", "GET", `repos/example/project/commits/${HEAD_SHA}`, "-H", "Accept: application/vnd.github+json"])
    expect(calls[0][3]).toBe("GET")
    expect(calls.some(argv => argv.includes("POST"))).toBe(false)
  }
}))
