import { describe, expect, spyOn, test } from "bun:test"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { canonicalize, freeze, measure, type CandidateRequest } from "../review-payload"
import { REVIEW_CALLER_POLICY } from "../review-callers"
import { splitReview } from "../review-split"
import { registerAgents } from "../v2/register-agents"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"

const loadRegisteredAgentNames = async (): Promise<string[]> => {
  const fake = createFakeContext()
  const cleanup = await registerAgents(fake.ctx)
  try {
    return [...fake.agents.keys()]
  } finally { await cleanup?.() }
}

type ReviewToolName = "corvus_review_payload" | "corvus_review_post" | "corvus_review_persist" | "corvus_review_lock" | "corvus_review_pr" | "corvus_review_verdict" | "corvus_review_sync" | "corvus_review_worktree"
type ToolCall = (name: ReviewToolName, args: Record<string, unknown>, agent?: unknown) => Promise<Record<string, unknown>>
type RawToolCall = (name: ReviewToolName, args: Record<string, unknown>, agent?: unknown) => Promise<string>
async function withReviewTools(run: (directory: string, call: ToolCall, rawCall: RawToolCall) => Promise<void>) {
  const directory = realpathSync(mkdtempSync(join(tmpdir(), "corvus-tool-hooks-")))
  let cleanup: (() => Promise<void> | void) | void = undefined
  try {
    mkdirSync(join(directory, ".corvus/reviews/pr1"), { recursive: true })
    const fake = createFakeContext(directory)
    cleanup = await registerTools(fake.ctx)
    expect(fake.registrations.map(registration => registration.kind)).toEqual(["tool.transform"])
    const rawCall: RawToolCall = async (name, args, agent) => {
      const tool = fake.tools.get(name)
      if (!tool) throw new Error(`Unknown review tool: ${name}`)
      const output = await tool.execute(args, { agent } as Parameters<typeof tool.execute>[1])
      expect(typeof output.content).toBe("string")
      return output.content as string
    }
    await run(directory, async (name, args, agent) => JSON.parse(await rawCall(name, args, agent)), rawCall)
  } finally {
    await cleanup?.()
    rmSync(directory, { recursive: true, force: true })
  }
}

describe("review tool hooks", () => {
  test.each([
    ["no workspace", ""],
    ["a relative workspace path", "relative/dir"],
  ])("rejects payload and post execution with %s", async (_label, directory) => {
    const fake = createFakeContext(directory)
    const cleanup = await registerTools(fake.ctx)
    try {
      const post = fake.tools.get("corvus_review_post")!
      const descriptor = { artifactPath: "/workspace/.corvus/reviews/pr/post-request.json", expectedSha256: "0".repeat(64), repo: { owner: "o", name: "r" }, prNumber: 1, headSha: "a".repeat(40), event: "COMMENT" }
      expect(JSON.parse((await post.execute(descriptor, { agent: "pr-comment-writer" } as Parameters<typeof post.execute>[1])).content as string))
        .toEqual({ outcome: "rejected", reason: "invalid-review-state-root", tool_api_calls: 0 })
      const payload = fake.tools.get("corvus_review_payload")!
      expect(JSON.parse((await payload.execute({ op: "measure", candidatePath: ".corvus/reviews/candidate.json" }, { agent: "corvus-review" } as Parameters<typeof payload.execute>[1])).content as string))
        .toEqual({ ok: false, reason: "invalid-workspace-directory" })
    } finally { await cleanup?.() }
  })

  test("rejects payload and post execution for an absent absolute workspace path", async () => {
    const temp = realpathSync(mkdtempSync(join(tmpdir(), "corvus-tool-hooks-")))
    const directory = join(temp, "missing")
    let cleanup: (() => Promise<void> | void) | void = undefined
    try {
      expect(existsSync(directory)).toBe(false)
      const fake = createFakeContext(directory)
      cleanup = await registerTools(fake.ctx)
      const post = fake.tools.get("corvus_review_post")!
      const descriptor = { artifactPath: "/workspace/.corvus/reviews/pr/post-request.json", expectedSha256: "0".repeat(64), repo: { owner: "o", name: "r" }, prNumber: 1, headSha: "a".repeat(40), event: "COMMENT" }
      expect(JSON.parse((await post.execute(descriptor, { agent: "pr-comment-writer" } as Parameters<typeof post.execute>[1])).content as string))
        .toEqual({ outcome: "rejected", reason: "invalid-review-state-root", tool_api_calls: 0 })
      const payload = fake.tools.get("corvus_review_payload")!
      expect(JSON.parse((await payload.execute({ op: "measure", candidatePath: ".corvus/reviews/candidate.json" }, { agent: "corvus-review" } as Parameters<typeof payload.execute>[1])).content as string))
        .toEqual({ ok: false, reason: "invalid-workspace-directory" })
    } finally {
      await cleanup?.()
      rmSync(temp, { recursive: true, force: true })
    }
  })

  test("requires verdict intent without a legacy head argument and keeps caller history advisory", async () => {
    const fake = createFakeContext()
    const cleanup = await registerTools(fake.ctx)
    try {
      const input = fake.tools.get("corvus_review_verdict")!.input
      expect(input).toHaveProperty("required", ["op", "reviewRoot", "config", "intent"])
      expect(input).toHaveProperty("properties.priorReviews")
      expect(input).not.toHaveProperty("properties.headSha")
      expect(input).toMatchObject({ additionalProperties: false, properties: {
        intent: { type: "string", enum: ["history", "fresh", "revision"] }, runId: { type: "string", minLength: 1 }, attempt_id: { type: "string" },
        round: { type: "integer", minimum: 1 }, base_generation: { type: "string" },
      } })
      expect(fake.tools.get("corvus_review_persist")!.input).toMatchObject({ properties: {
        legacy_root: { type: "string" }, owner: { type: "string" }, name: { type: "string" }, pr: { type: ["integer", "null"] }, branch: { type: "string" },
      } })
    } finally { await cleanup?.() }
  })

  test("full intent dispatch validates sealing arguments before network while light sealing is denied", async () => {
    await withReviewTools(async (directory, call) => {
      mkdirSync(join(directory, ".corvus/reviews/pr42"), { recursive: true })
      const args = { op: "compute", reviewRoot: ".corvus/reviews/pr42", owner: "example", name: "project", pr: 42, config: {}, intent: "fresh" }
      for (const agent of ["corvus-review", "corvus-review-auto"]) {
        expect(await call("corvus_review_verdict", args, agent)).toEqual({ ok: false, reason: "invalid-arguments" })
      }
      for (const intent of ["fresh", "revision"]) expect(await call("corvus_review_verdict", { ...args, intent }, "corvus-review-light"))
        .toEqual({ ok: false, reason: "caller-not-allowed" })
      expect(existsSync(join(directory, ".corvus/reviews/pr42/controls.json"))).toBe(false)
    })
  })

  test("light can request explicit read-only LOCAL history but cannot request a fresh allocation", async () => {
    await withReviewTools(async (directory, call) => {
      const args = { op: "compute", reviewRoot: ".corvus/reviews/local-topic", name: "project", pr: null, branch: "topic", config: {}, intent: "history" }
      for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light"]) {
        expect(await call("corvus_review_verdict", args, agent)).toMatchObject({ ok: true, intent: "history", round: 1, history_source: "local", gaps: [] })
      }
      expect(existsSync(join(directory, ".corvus/reviews/local-topic"))).toBe(false)
      expect(await call("corvus_review_verdict", { ...args, intent: "fresh" }, "corvus-review-light"))
        .toEqual({ ok: false, reason: "caller-not-allowed" })
    })
  })

  test("describes relative and absolute paths for payload and post tools", async () => {
    const fake = createFakeContext()
    const cleanup = await registerTools(fake.ctx)
    try {
      for (const name of ["corvus_review_payload", "corvus_review_post"]) {
        expect(fake.tools.get(name)!.description).toContain("Paths are relative to the main working tree (light: selected repository/session) or absolute")
      }
    } finally { await cleanup?.() }
  })

  test("allows nested objects in persistence input, metadata and candidates", async () => {
    const fake = createFakeContext()
    const cleanup = await registerTools(fake.ctx)
    try {
      expect(fake.tools.get("corvus_review_persist")!.input).toMatchObject({
        properties: {
          input: { type: "object", additionalProperties: true },
          meta: { type: "object", additionalProperties: true },
          candidate: { type: "object", additionalProperties: true },
        },
      })
    } finally { await cleanup?.() }
  })

  test("verdict without intent rejects before transport or state access", async () => {
    await withReviewTools(async (directory, call) => {
      const bin = join(directory, "bin"), reviewRoot = ".corvus/reviews/pr42"
      mkdirSync(bin)
      writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf "called\\n" >> "$0.calls"\nexit 99\n', { mode: 0o755 })
      const beforePath = process.env.PATH
      process.env.PATH = `${bin}:${beforePath ?? ""}`
      try {
        const args = { reviewRoot, owner: "example", name: "project", pr: 42, config: {} }
        for (const agent of ["corvus-review", "corvus-review-auto"]) {
          for (const extra of [{}, { code_head: "a".repeat(40) }, { headSha: "a".repeat(40), priorReviews: { ok: true } },
            { reviewRoot: "../outside" }]) {
            expect(await call("corvus_review_verdict", { op: "compute", ...args, ...extra }, agent))
              .toEqual({ ok: false, reason: "intent-required" })
          }
        }
        expect(await call("corvus_review_verdict", { op: "compute", ...args }, "corvus-review-light"))
          .toEqual({ ok: false, reason: "caller-not-allowed" })
        expect(existsSync(join(bin, "gh.calls"))).toBe(false)
        expect(existsSync(join(directory, reviewRoot))).toBe(false)
      } finally {
        if (beforePath === undefined) delete process.env.PATH
        else process.env.PATH = beforePath
      }
    })
  })

  test("history intent discloses fetch failure and keeps LOCAL offline", async () => {
    await withReviewTools(async (directory, call) => {
      const bin = join(directory, "bin")
      mkdirSync(bin)
      writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf "%s\\n" "$*" >> "$0.calls"\nprintf "HTTP 503: unavailable\\n" >&2\nexit 1\n', { mode: 0o755 })
      const beforePath = process.env.PATH
      process.env.PATH = `${bin}:${beforePath ?? ""}`
      try {
        const args = { op: "compute", intent: "history", reviewRoot: ".corvus/reviews/pr42", owner: "example", name: "project", pr: 42, config: { force_delta: true } }
        for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light"]) {
          const result = await call("corvus_review_verdict", args, agent)
          expect(result).toMatchObject({ ok: true, round: 1, missing_history: true, refuse_delta: true, history_source: "unavailable",
            history_diagnostic: { reason: "server-error", http_status: 503, api_calls: 1 } })
          expect(result.refuse_reason).toBe("history-unavailable")
          expect(await call("corvus_review_verdict", { ...args, forceDelta: true }, agent))
            .toMatchObject({ ok: true, missing_history: true, refuse_delta: false, history_source: "unavailable", history_diagnostic: result.history_diagnostic })
        }
        const beforeCalls = readFileSync(join(bin, "gh.calls"), "utf8")
        for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light"]) {
          const local = { op: "compute", intent: "history", reviewRoot: ".corvus/reviews/local-topic", name: "project", branch: "topic", pr: null, config: {} }
          expect(await call("corvus_review_verdict", local, agent))
            .toMatchObject({ ok: true, intent: "history", round: 1, missing_history: false, refuse_delta: false, history_source: "local" })
        }
        expect(readFileSync(join(bin, "gh.calls"), "utf8")).toBe(beforeCalls)
        expect(await call("corvus_review_verdict", args, "pr-light-reviewer")).toEqual({ ok: false, reason: "caller-not-allowed" })
        expect(readFileSync(join(bin, "gh.calls"), "utf8")).toBe(beforeCalls)
      } finally {
        if (beforePath === undefined) delete process.env.PATH
        else process.env.PATH = beforePath
      }
    })
  })

  test("returns PR additions/deletions to light and full consumers", async () => {
    await withReviewTools(async (directory, call) => {
      const bin = join(directory, "bin"), head = "a".repeat(40)
      mkdirSync(bin)
      const data = { number: 42, url: "https://github.com/example/project/pull/42", title: "Line counts", body: "",
        author: { login: "contributor" }, state: "OPEN", isDraft: false, isCrossRepository: false, mergeable: "MERGEABLE",
        baseRefName: "main", baseRefOid: "b".repeat(40), headRefName: "feature", headRefOid: head,
        changedFiles: 2, additions: 137, deletions: 19, labels: [], closingIssuesReferences: [], latestReviews: [], reviewDecision: null }
      writeFileSync(join(bin, "gh.metadata"), JSON.stringify(data))
      writeFileSync(join(bin, "gh.commits"), JSON.stringify([{ sha: head, parents: [], commit: { message: "Product change" }, files: [] }]))
      writeFileSync(join(bin, "gh"), '#!/bin/sh\nif [ "$1" = "pr" ]; then exec /bin/cat "$0.metadata"; else exec /bin/cat "$0.commits"; fi\n', { mode: 0o755 })
      const beforePath = process.env.PATH
      process.env.PATH = `${bin}:${beforePath ?? ""}`
      try {
        for (const agent of ["corvus-review-light", "corvus-review", "corvus-review-auto", "pr-context-gatherer"])
          expect(await call("corvus_review_pr", { op: "metadata", owner: "example", name: "project", pr: 42 }, agent))
            .toEqual({ ok: true, ...data, head_sha: head, code_head: head, api_calls: 2 })
      } finally {
        if (beforePath === undefined) delete process.env.PATH
        else process.env.PATH = beforePath
      }
    })
  })

  test("filters complete PR patches and keeps unfiltered JSON byte-identical", async () => {
    await withReviewTools(async (directory, call, rawCall) => {
      const bin = join(directory, "bin")
      mkdirSync(bin)
      const anchor = { filename: "src/anchor.ts", status: "added", additions: 2, deletions: 0, patch: "@@ -0,0 +1,2 @@\n+first\n+second" }
      const binary = { filename: "image.png", status: "added", additions: 0, deletions: 0 }
      const state = { filename: ".corvus/reviews/pr15/input.md", status: "modified", additions: 1, deletions: 0, patch: "+state" }
      writeFileSync(join(bin, "gh.files"), JSON.stringify([anchor]) + "\n" + JSON.stringify([binary, state]) + "\n")
      writeFileSync(join(bin, "gh"), '#!/bin/sh\nexec /bin/cat "$0.files"\n', { mode: 0o755 })
      const beforePath = process.env.PATH
      process.env.PATH = `${bin}:${beforePath ?? ""}`
      try {
        const input = { op: "files", owner: "example", name: "project", pr: 15, paginate: true }
        const snapshots: Array<[Record<string, boolean>, string]> = [
          [{}, '{"ok":true,"files":[{"filename":"src/anchor.ts","status":"added","additions":2,"deletions":0,"has_patch":true,"patch":"@@ -0,0 +1,2 @@\\n+first\\n+second"},{"filename":"image.png","status":"added","additions":0,"deletions":0,"has_patch":false}],"excluded_corvus":1,"complete_pagination":true,"api_calls":2}'],
          [{ names_only: true }, '{"ok":true,"files":["src/anchor.ts","image.png"],"excluded_corvus":1,"complete_pagination":true,"api_calls":2}'],
          [{ include_corvus: true }, '{"ok":true,"files":["src/anchor.ts","image.png",".corvus/reviews/pr15/input.md"],"excluded_corvus":0,"complete_pagination":true,"api_calls":2}'],
          [{ include_corvus: true, names_only: false }, '{"ok":true,"files":["src/anchor.ts","image.png",".corvus/reviews/pr15/input.md"],"excluded_corvus":0,"complete_pagination":true,"api_calls":2}'],
        ]
        for (const [flags, before] of snapshots) {
          expect(await rawCall("corvus_review_pr", { ...input, ...flags }, "pr-comment-writer")).toBe(before)
        }
        expect(await call("corvus_review_pr", { ...input, paths: [anchor.filename, "missing.ts", anchor.filename] }, "pr-comment-writer")).toEqual({
          ok: true, files: [{ ...anchor, has_patch: true, diff_anchor: `diff-${createHash("sha256").update(anchor.filename).digest("hex")}` }], excluded_corvus: 1,
          missing_paths: ["missing.ts"], complete_pagination: true, api_calls: 2,
        })
        const anchors = [{ path: anchor.filename, line: 2, start_line: 1 }, { path: anchor.filename, line: 3 }, { path: "missing.ts", line: 1 }]
        for (const caller of ["pr-comment-writer", "corvus-review-light"]) {
          const result = await call("corvus_review_pr", { ...input, anchors }, caller)
          expect(result).toEqual({ ok: true, excluded_corvus: 1, anchors: anchors.map((item, index) => ({ ...item,
            postable: index === 0, source: "api", ...(index ? { reason: index === 1 ? "outside-hunk" : "path-not-in-pr" } : {}),
            diff_anchor: `diff-${createHash("sha256").update(item.path).digest("hex")}`,
          })), complete_pagination: true, api_calls: 2 })
          expect(result).not.toHaveProperty("files")
        }
      } finally {
        if (beforePath === undefined) delete process.env.PATH
        else process.env.PATH = beforePath
      }
    })
  })

  test("rejects invalid file selectors before PR I/O", async () => {
    await withReviewTools(async (_directory, call) => {
      const input = { op: "files", owner: "o", name: "r", pr: 1, paginate: true }
      for (const extra of [
        { paths: ["./src/anchor.ts"] }, { paths: ["src/../anchor.ts"] }, { paths: ["/src/anchor.ts"] },
        { paths: ["src\\anchor.ts"] }, { paths: ["src/\0anchor.ts"] }, { paths: ["a".repeat(1_025)] },
        { paths: Array.from({ length: 51 }, () => "a.ts") }, { paths: ["a.ts"], names_only: true },
        { paths: ["a.ts"], include_corvus: true },
      ]) {
        expect(await call("corvus_review_pr", { ...input, ...extra }, "pr-comment-writer")).toEqual({
          ok: false, reason: "invalid-input:paths", complete_pagination: false, api_calls: 0,
        })
      }
      for (const anchors of [[{ path: "./x.ts", line: 1 }], [{ path: "x.ts", line: 0 }], [{ path: "x.ts", start_line: 2, line: 1 }],
        [{ path: "x.ts", line: 1, side: "LEFT" }], Array.from({ length: 51 }, () => ({ path: "x.ts", line: 1 }))]) {
        expect(await call("corvus_review_pr", { ...input, anchors }, "pr-comment-writer")).toEqual({
          ok: false, reason: "invalid-input:anchors", complete_pagination: false, api_calls: 0,
        })
      }
    })
  })

  test("describes the anchor verifier and every read operation within the description budget", async () => {
    const fake = createFakeContext()
    const cleanup = await registerTools(fake.ctx)
    try {
      const description = fake.tools.get("corvus_review_pr")!.description
      expect(description.length).toBeLessThanOrEqual(3_600)
      const operations = new Set(Object.values(REVIEW_CALLER_POLICY.corvus_review_pr).flat())
      expect(operations.size).toBe(21)
      for (const op of operations) expect(description).toMatch(new RegExp(`\\b${op}\\b`))
      expect(description).toContain("paths selects intact patches, missing_paths")
      expect(description).toContain("anchors:[{path,line,start_line?}] verifies RIGHT added/context spans in one complete hunk")
      expect(description).toContain("no patches or files unless paths also supplied")
      expect(description).toContain("diff_anchor=diff-<SHA256(path)>")
      expect(description).toContain("Files-tab #<diff_anchor>R<line> or R<start>-R<end>")
      expect(description).toContain("both reject names_only/include_corvus true")
    } finally { await cleanup?.() }
  })

  test("treats corvus_review_verify calls as unknown tools", async () => {
    await withReviewTools(async (directory, call) => {
      const name = "corvus_review_verify" as ReviewToolName
      const args = { op: "verify", artifactPath: join(directory, ".corvus/reviews/pr/post-request.json"), expectedSha256: "0".repeat(64) }
      for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light", "pr-comment-writer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "unknown", undefined]) {
        await expect(call(name, args, agent)).rejects.toThrow("Unknown review tool: corvus_review_verify")
      }
    })
  })

  test("gates payload, post, persist and lock on host identity for every op", async () => {
    await withReviewTools(async (_directory, call) => {
      const orchestrators = ["corvus-review", "corvus-review-auto", "corvus-review-light"]
      const policies = [
        { name: "corvus_review_payload", ops: ["measure", "freeze", "preview"], allowed: orchestrators },
        { name: "corvus_review_post", ops: [undefined], allowed: ["pr-comment-writer"] },
        { name: "corvus_review_persist", ops: ["write_input", "write_meta", "write_candidate", "write_facts", "read_facts",
          "read_generation", "write_delivery", "read_delivery", "begin", "append", "finalize", "abort", "status"], allowed: ["corvus-review", "corvus-review-auto"] },
        { name: "corvus_review_lock", ops: ["acquire", "release", "status"], allowed: orchestrators },
      ] as const
      const agents = [...new Set([...await loadRegisteredAgentNames(), "corvus-review-light", "pr-light-reviewer"]), "unknown", "", undefined, null, { agent: "corvus-review" }]
      for (const { name, ops, allowed } of policies) {
        for (const agent of agents) {
          for (const op of ops) {
            const args = op === undefined ? {} : { op }
            const result = await call(name, args, agent)
            if (typeof agent === "string" && (allowed.some(name => name === agent)
              || (name === "corvus_review_persist" && agent === "corvus-review-light" && op === "write_candidate"))) {
              expect(result.reason).toMatch(/^(?:invalid-|missing-field)/)
            } else {
              const rejected = name === "corvus_review_post"
                ? { outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 }
                : { ok: false, reason: "caller-not-allowed" }
              expect(result).toEqual(rejected)
              expect(await call(name, { ...args, agent: allowed[0], caller: allowed[0], ctx: { agent: allowed[0] } }, agent)).toEqual(rejected)
            }
          }
        }
      }
    })
  })

  test("rejects light force before mutation and preserves full force on fresh current/legacy locks", async () => {
    await withReviewTools(async (directory, call) => {
      for (const leaf of ["lock.yaml", ".lock"]) {
        const reviewRoot = join(directory, ".corvus/reviews", leaf === "lock.yaml" ? "pr15" : "pr16")
        const input = { op: "acquire", reviewRoot, runId: "light", force: true }
        const rejected = { ok: false, reason: "invalid-arguments" }
        expect(await call("corvus_review_lock", input, "corvus-review-light")).toEqual(rejected)
        expect(existsSync(reviewRoot)).toBe(false)
        expect(await call("corvus_review_lock", { ...input, runId: "full", force: false }, "corvus-review")).toMatchObject({ ok: true, state: "acquired" })
        const current = join(reviewRoot, "lock.yaml"), target = join(reviewRoot, leaf)
        if (leaf === ".lock") {
          const bytes = readFileSync(current)
          expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "full", mode: "delete" }, "corvus-review")).toMatchObject({ ok: true })
          writeFileSync(target, bytes)
        }
        const before = readFileSync(target)
        expect(await call("corvus_review_lock", input, "corvus-review-light")).toEqual(rejected)
        expect(readFileSync(target)).toEqual(before)
        expect(existsSync(join(reviewRoot, ".light"))).toBe(false)
        for (const force of [undefined, false]) {
          expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "light", ...(force === undefined ? {} : { force }) }, "corvus-review-light"))
            .toMatchObject({ ok: false, state: "held", holder: { run_id: "full" } })
          expect(readFileSync(target)).toEqual(before)
        }
        for (const caller of ["corvus-review", "corvus-review-auto"]) {
          expect(await call("corvus_review_lock", { ...input, runId: caller }, caller)).toMatchObject({ ok: true, state: "acquired" })
        }
        expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "corvus-review-auto", mode: "complete" }, "corvus-review-auto"))
          .toMatchObject({ ok: true, state: "completed" })
      }
    })
  })

  test("limits light persist to candidate staging before state I/O", async () => {
    await withReviewTools(async (directory, call) => {
      const reviewRoot = join(directory, ".corvus/reviews/pr2")
      const candidate = { commit_id: "a".repeat(40), event: "COMMENT", body: "Light review", comments: [] }
      const rejected = { ok: false, reason: "caller-not-allowed" }
      const light = "corvus-review-light"
      for (const op of ["write_document", "write_input", "write_meta", "read_document", "write_facts", "read_facts", "read_generation", "write_delivery", "read_delivery"]) {
        expect(await call("corvus_review_persist", { op, reviewRoot }, light)).toEqual(rejected)
      }
      for (const target of ["document", "input", "controls"]) {
        expect(await call("corvus_review_persist", { op: "begin", reviewRoot, target }, light)).toEqual(rejected)
      }
      expect(await call("corvus_review_persist", { op: "begin", reviewRoot, target: "candidate",
        base: { round: 1, generation_id: "a".repeat(36) } }, light)).toEqual(rejected)
      expect(existsSync(reviewRoot)).toBe(false)
      for (const op of ["append", "finalize", "abort", "status"]) for (const staging_id of ["input:id", "document:id"]) {
        expect(await call("corvus_review_persist", { op, reviewRoot, staging_id }, light)).toEqual(rejected)
      }
      const candidatePath = join(reviewRoot, ".light/candidate.json"), artifactPath = join(reviewRoot, ".light/post-request.json")
      expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate }, light)).toMatchObject({ ok: true, path: candidatePath })
      const started = await call("corvus_review_persist", { op: "begin", reviewRoot, target: "candidate", commit_id: candidate.commit_id, event: candidate.event }, light)
      expect(started.ok).toBe(true)
      expect(started.staging_id).toMatch(/^candidate:/)
      expect(existsSync(join(reviewRoot, ".light/.staging/candidate/manifest.json"))).toBe(true)
      expect(existsSync(join(reviewRoot, ".staging"))).toBe(false)
      const session = { reviewRoot, staging_id: started.staging_id }
      expect(await call("corvus_review_persist", { op: "append", ...session, field: "body", text: "Light review", part: 0, parts: 1 }, light)).toMatchObject({ ok: true })
      expect(await call("corvus_review_persist", { op: "status", ...session }, light)).toMatchObject({ ok: true })
      expect(await call("corvus_review_persist", { op: "finalize", ...session, expected_comments: 0 }, light)).toMatchObject({ ok: true, path: candidatePath })
      const open = await call("corvus_review_persist", { op: "begin", reviewRoot, target: "candidate", commit_id: candidate.commit_id, event: candidate.event }, light)
      expect(await call("corvus_review_persist", { op: "abort", reviewRoot, staging_id: open.staging_id }, light)).toMatchObject({ ok: true })
      expect(await call("corvus_review_payload", { op: "measure", candidatePath }, light)).toMatchObject({ ok: true })
      const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, light)
      expect(frozen).toMatchObject({ ok: true, artifactPath })
      expect(await call("corvus_review_payload", { op: "preview", artifactPath, expectedSha256: frozen.sha256 }, light)).toMatchObject({ ok: true, body: candidate.body })
      expect(await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath: join(reviewRoot, "post-request.json") }, light)).toMatchObject({ ok: false, reason: "path-outside-root" })
      expect(existsSync(join(reviewRoot, "post-request.json"))).toBe(false)
      expect(existsSync(join(reviewRoot, "candidate.json"))).toBe(false)
      expect(await call("corvus_review_payload", { op: "measure", candidatePath }, "corvus-review")).toMatchObject({ ok: false, reason: "candidate-path-not-allowed" })
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "light" }, light)).toMatchObject({ ok: true })
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "full" }, "corvus-review")).toMatchObject({ ok: false, state: "held" })
      expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "light", mode: "complete" }, light)).toMatchObject({ ok: false, reason: "invalid-arguments" })
      expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "light", mode: "delete" }, light)).toMatchObject({ ok: true })
      expect(existsSync(join(reviewRoot, "lock.yaml"))).toBe(false)
    })
  })

  test("enforces light no-APPROVE at persist, staged finalize, freeze and post, leaving full APPROVE valid", async () => {
    await withReviewTools(async (directory, call) => {
      const light = "corvus-review-light", full = "corvus-review", head = "a".repeat(40)
      const candidate = { commit_id: head, event: "APPROVE", body: "Review", comments: [] }
      const rejected = { ok: false, reason: "artifact-event-not-allowed" }
      const bin = join(directory, "bin")
      mkdirSync(bin)
      writeFileSync(join(bin, "gh"), '#!/bin/sh\nprintf "call\\n" >> "$0.calls"\nif [ "$3" = "GET" ]; then\n  if [ "$4" = "repos/o/r/pulls/1" ]; then exec /bin/cat "$0.head"; else exec /bin/cat "$0.commit"; fi\nelse exec /bin/cat "$0.post"; fi\n', { mode: 0o755 })
      writeFileSync(join(bin, "gh.head"), JSON.stringify({ head: { sha: head } }))
      writeFileSync(join(bin, "gh.commit"), JSON.stringify([{ sha: head, parents: [], commit: { message: "Product change" }, files: [] }]))
      writeFileSync(join(bin, "gh.post"), JSON.stringify({ html_url: "https://github.com/o/r/pull/1#pullrequestreview-1" }))
      const beforePath = process.env.PATH
      process.env.PATH = `${bin}:${beforePath ?? ""}`
      try {
        for (const namespace of ["reviews/pr1", "tasks/example/reviews/pr1"]) {
          const reviewRoot = join(directory, ".corvus", namespace)
          const classPath = join(reviewRoot, ".light"), candidatePath = join(classPath, "candidate.json"), artifactPath = join(classPath, "post-request.json")
          expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate }, light)).toEqual(rejected)
          expect(existsSync(candidatePath)).toBe(false)
          expect(await call("corvus_review_persist", { op: "begin", reviewRoot, target: "candidate", commit_id: head, event: "APPROVE" }, light)).toEqual(rejected)
          expect(existsSync(join(classPath, ".staging/candidate/manifest.json"))).toBe(false)
          const started = await call("corvus_review_persist", { op: "begin", reviewRoot, target: "candidate", commit_id: head, event: "COMMENT" }, light)
          expect(started.ok).toBe(true)
          const session = { reviewRoot, staging_id: started.staging_id }
          expect(await call("corvus_review_persist", { op: "append", ...session, field: "body", text: "Review", part: 0, parts: 1 }, light)).toMatchObject({ ok: true })
          const manifestPath = join(classPath, ".staging/candidate/manifest.json")
          const manifest = JSON.parse(readFileSync(manifestPath, "utf8"))
          writeFileSync(manifestPath, JSON.stringify({ ...manifest, event: "APPROVE" }))
          expect(await call("corvus_review_persist", { op: "finalize", ...session, expected_comments: 0 }, light)).toEqual(rejected)
          expect(existsSync(candidatePath)).toBe(false)
          expect(existsSync(manifestPath)).toBe(true)
          writeFileSync(candidatePath, canonicalize(candidate as CandidateRequest))
          expect(await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, light)).toEqual(rejected)
          expect(existsSync(artifactPath)).toBe(false)
          const bytes = canonicalize(candidate as CandidateRequest)
          writeFileSync(artifactPath, bytes)
          expect(await call("corvus_review_post", { artifactPath, expectedSha256: createHash("sha256").update(bytes).digest("hex"),
            repo: { owner: "o", name: "r" }, prNumber: 1, headSha: head, event: "APPROVE" }, "pr-comment-writer"))
            .toEqual({ outcome: "rejected", reason: "artifact-event-not-allowed", tool_api_calls: 0 })
          expect(existsSync(join(bin, "gh.calls"))).toBe(namespace !== "reviews/pr1")
          expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate }, full)).toMatchObject({ ok: true })
          const fullCandidate = join(reviewRoot, "candidate.json"), fullArtifact = join(reviewRoot, "post-request.json")
          const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath: fullCandidate, artifactPath: fullArtifact }, full)
          expect(frozen).toMatchObject({ ok: true })
          expect(await call("corvus_review_post", { artifactPath: fullArtifact, expectedSha256: frozen.sha256, repo: { owner: "o", name: "r" },
            prNumber: 1, headSha: head, event: "APPROVE" }, "pr-comment-writer"))
            .toMatchObject({ outcome: "posted", tool_api_calls: 3 })
        }
        expect(readFileSync(join(bin, "gh.calls"), "utf8").trim().split("\n")).toHaveLength(6)
      } finally {
        if (beforePath === undefined) delete process.env.PATH
        else process.env.PATH = beforePath
      }
    })
  })

  test("a review in three parts reaches gh through stdin in order, with the approved event last", async () => {
    await withReviewTools(async (directory, call) => {
      const candidatePath = ".corvus/reviews/pr1/candidate.json", artifactPath = ".corvus/reviews/pr1/post-request.json", gh = join(directory, "gh"), headSha = "a".repeat(40), path = process.env.PATH
      const candidate: CandidateRequest = { commit_id: headSha, event: "APPROVE", body: "text\n\n".repeat(17_000), comments: [] }, parts = splitReview(candidate)
      writeFileSync(join(directory, candidatePath), canonicalize(candidate))
      writeFileSync(gh, `#!/bin/sh\ncase "$*" in *POST*) /bin/cat >> "$0.posts"; echo '{"html_url":"https://github.com/o/r/pull/1#last"}';; */reviews*|*/comments*) echo '[]';;
        */commits/*) echo '[{"sha":"${headSha}","parents":[],"commit":{"message":"Change"},"files":[]}]';; *) echo '{"head":{"sha":"${headSha}"}}';; esac\n`, { mode: 0o755 })
      const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, "corvus-review")
      const timer = globalThis.setTimeout, pause = spyOn(globalThis, "setTimeout").mockImplementation(((run: () => void, ms: number) => timer(run, ms === 1_000 ? 0 : ms)) as typeof setTimeout)
      process.env.PATH = `${directory}:${path}`
      try {
        expect(await call("corvus_review_post", { artifactPath, expectedSha256: frozen.sha256, repo: { owner: "o", name: "r" }, prNumber: 1, headSha, event: "APPROVE" }, "pr-comment-writer"))
          .toEqual({ outcome: "posted", review_url: "https://github.com/o/r/pull/1#last", inline_comments_posted: 0, tool_api_calls: 11 })
      } finally { process.env.PATH = path; pause.mockRestore() }
      expect([parts.map(part => part.event), readFileSync(`${gh}.posts`, "utf8")]).toEqual([["COMMENT", "COMMENT", "APPROVE"], parts.map(canonicalize).join("")])
    })
  })

  test("rejects unauthorized valid requests without altering review state", async () => {
    await withReviewTools(async (directory, call) => {
      const reviewRoot = join(directory, ".corvus/reviews/pr1")
      const candidatePath = join(reviewRoot, "candidate.json"), artifactPath = join(reviewRoot, "post-request.json")
      const candidate = { commit_id: "a".repeat(40), event: "COMMENT", body: "Review", comments: [] }
      const source = JSON.stringify(candidate)
      writeFileSync(candidatePath, source)
      const frozen = freeze(candidatePath, artifactPath, { reviewStateRoot: join(directory, ".corvus") })
      if (!frozen.ok) throw new Error("Expected a frozen artifact")
      const artifact = readFileSync(artifactPath)
      const rejected = { ok: false, reason: "caller-not-allowed" }
      for (const agent of ["pr-comment-writer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", undefined]) {
        expect(await call("corvus_review_payload", { op: "measure", candidatePath }, agent)).toEqual(rejected)
        expect(await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath: join(reviewRoot, "unauthorized.json") }, agent)).toEqual(rejected)
        expect(await call("corvus_review_payload", { op: "preview", artifactPath, expectedSha256: frozen.sha256 }, agent)).toEqual(rejected)
        expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { ...candidate, body: "Changed" } }, agent)).toEqual(rejected)
        expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "unauthorized" }, agent)).toEqual(rejected)
      }
      const descriptor = { artifactPath, expectedSha256: frozen.sha256, repo: { owner: "o", name: "r" }, prNumber: 1, headSha: "b".repeat(40), event: "COMMENT" }
      for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", undefined]) {
        expect(await call("corvus_review_post", descriptor, agent)).toEqual({ outcome: "rejected", reason: "caller-not-allowed", tool_api_calls: 0 })
      }
      expect(await call("corvus_review_lock", { op: "status", reviewRoot }, "corvus-review")).toMatchObject({ held: false, holders: [] })
      expect(existsSync(join(reviewRoot, "unauthorized.json"))).toBe(false)
      expect(readFileSync(candidatePath, "utf8")).toBe(source)
      expect(readFileSync(artifactPath)).toEqual(artifact)
    })
  })

  test("routes persist and lock through the host root and preserves op arguments", async () => {
    await withReviewTools(async (directory, call) => {
      const reviewRoot = join(directory, ".corvus/reviews/pr1")
      const headSha = "a".repeat(40)
      const sections = [{ heading: "", body: "# Review\n" }, { heading: "Findings", body: "No findings.\n" }]
      expect(await call("corvus_review_persist", { op: "write_document", reviewRoot, headSha, sections }, "corvus-review")).toEqual({ ok: false, reason: "invalid-op" })
      expect(await call("corvus_review_persist", { op: "read_document", reviewRoot, headSha }, "corvus-review")).toEqual({ ok: false, reason: "invalid-op" })
      const input = { schema: "review-input/1", mode: "local", repo: "fixture", pr_number: null,
        evidence: { unavailable: "repository-unavailable" }, description: { source: "local" }, verified_facts: { nested: { evidence: ["preserved"] } } }
      expect(await call("corvus_review_persist", { op: "write_input", reviewRoot, input }, "corvus-review")).toMatchObject({ ok: true })
      expect(JSON.parse(readFileSync(join(reviewRoot, "review-input.json"), "utf8"))).toEqual(input)
      expect(await call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha, meta: { posted: false } }, "corvus-review"))
        .toEqual({ ok: false, reason: "missing-field", field: "name" })
      expect(await call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha, name: "meta.yaml", meta: { posted: false } }, "corvus-review"))
        .toEqual({ ok: false, reason: "unknown-record" })
      expect(await call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha, name: "decision.yaml", meta: { decision: "local_only" } }, "corvus-review"))
        .toMatchObject({ ok: true, path: join(reviewRoot, headSha, "decision.yaml") })
      const facts = { facts: [], open_questions: ["Unresolved"], config_absent_at_base: false }
      expect(await call("corvus_review_persist", { op: "write_facts", reviewRoot, facts }, "corvus-review")).toMatchObject({ ok: true })
      expect(await call("corvus_review_persist", { op: "read_facts", reviewRoot }, "corvus-review")).toMatchObject({ ok: true, facts })
      expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: headSha, event: "COMMENT", body: "Review", comments: [] } }, "corvus-review")).toMatchObject({ ok: true })
      expect(await call("corvus_review_payload", { op: "measure", candidatePath: join(reviewRoot, "candidate.json") }, "corvus-review")).toMatchObject({ ok: true })
      const stagedRoot = join(reviewRoot, "staged")
      const started = await call("corvus_review_persist", { op: "begin", reviewRoot: stagedRoot, target: "candidate", commit_id: headSha, event: "COMMENT" }, "corvus-review")
      expect(started.ok).toBe(true)
      expect(typeof started.staging_id).toBe("string")
      expect(started.staging_id).toMatch(/^candidate:/)
      const session = { reviewRoot: stagedRoot, staging_id: started.staging_id }
      const anchor = { line: 10, side: "LEFT" as const, start_line: 5, start_side: "LEFT" as const }
      for (const fields of [
        { field: "body", text: "Review ", part: 0, parts: 2 },
        { field: "body", text: '"body"', part: 1, parts: 2 },
        { comment: 0, field: "path", text: "src/", anchor, part: 0, parts: 2 },
        { comment: 0, field: "path", text: 'a"b.ts', part: 1, parts: 2 },
        { comment: 0, field: "body", text: "Finding", part: 0, parts: 1 },
      ]) {
        const appendArgs = { op: "append", ...session, ...fields }
        expect(JSON.stringify(appendArgs).length).toBeLessThanOrEqual(6_000)
        expect(await call("corvus_review_persist", appendArgs, "corvus-review")).toMatchObject({ ok: true })
      }
      const finalized = await call("corvus_review_persist", { op: "finalize", ...session, expected_comments: 1 }, "corvus-review")
      expect(finalized.ok).toBe(true)
      expect(finalized.path).toBe(join(stagedRoot, "candidate.json"))
      expect(typeof finalized.sha256).toBe("string")
      expect(readFileSync(join(stagedRoot, "candidate.json"), "utf8")).toBe(canonicalize({
        commit_id: headSha, event: "COMMENT", body: 'Review "body"', comments: [{ ...anchor, path: 'src/a"b.ts', body: "Finding" }],
      }))
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "run-1" }, "corvus-review")).toMatchObject({ ok: true, state: "acquired" })
      expect(await call("corvus_review_lock", { op: "status", reviewRoot }, "corvus-review")).toMatchObject({ held: true, holders: expect.arrayContaining([expect.objectContaining({ run_id: "run-1" })]) })
      expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "run-1", mode: "complete" }, "corvus-review")).toMatchObject({ ok: true })
      expect(await call("corvus_review_lock", { op: "status", reviewRoot }, "corvus-review")).toMatchObject({ held: false })
      for (const name of ["corvus_review_persist", "corvus_review_lock"] as const) {
        const args = name === "corvus_review_persist" ? { op: "write_input", reviewRoot, input } : { op: "status", reviewRoot }
        expect(await call(name, { ...args, reviewStateRoot: directory }, "corvus-review")).toMatchObject({ ok: false, reason: "invalid-arguments" })
        expect(await call(name, { ...args, reviewRoot: directory }, "corvus-review")).toMatchObject({ ok: false, reason: "path-outside-root" })
        expect(await call(name, { op: "post" }, "corvus-review")).toMatchObject({ ok: false, reason: "invalid-op" })
      }
    })
  })

  test("gates every PR op on host caller identity before transport", async () => {
    await withReviewTools(async (_directory, call) => {
      const ops = ["metadata", "head", "files", "diff", "reviews", "checks", "identity", "config", "repo", "find", "local", "capture", "inventory", "evidence", "content", "history", "blame", "lineage", "brief", "report", "state"]
      for (const agent of ["pr-comment-writer", "corvus-review", "corvus-review-auto", "corvus-review-light", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "researcher", "unknown", "", undefined, null]) {
        for (const op of ops) {
          const args = { op, owner: "!", name: "r", pr: 1, paginate: true }
          const allowed = agent === "pr-comment-writer" ? ["head", "diff", "files", "reviews"].includes(op)
            : agent === "pr-code-reviewer" || agent === "security-reviewer" || agent === "pr-light-reviewer"
              ? ["metadata", "head", "files", "diff", "reviews", "checks"].includes(op) || agent !== "pr-light-reviewer" && ["inventory", "evidence", "content", "history", "blame", "lineage", "brief", "report"].includes(op)
              : !["brief", "report"].includes(op) && (["corvus-review", "corvus-review-auto"].includes(agent as string) || agent === "corvus-review-light" && !["capture", "inventory", "evidence", "content", "history", "blame", "lineage", "state"].includes(op) || agent === "pr-context-gatherer" && !["capture", "state"].includes(op))
          const result = await call("corvus_review_pr", args, agent)
          expect(result).toMatchObject({ ok: false, api_calls: 0 })
          expect(result.reason === "caller-not-allowed").toBe(!allowed)
          if (allowed) expect(result.reason).toMatch(/^invalid-/)
        }
      }
      expect(await call("corvus_review_pr", { op: "identity", agent: "corvus-review" }, "pr-comment-writer"))
        .toEqual({ ok: false, reason: "caller-not-allowed", api_calls: 0 })
      expect(await call("corvus_review_pr", { op: "head", owner: "o", name: "r", pr: 1 }))
        .toEqual({ ok: false, reason: "caller-not-allowed", api_calls: 0 })
      const verdictArgs = { op: "compute", intent: "history", reviewRoot: ".corvus/reviews/local-topic", name: "r", pr: null, branch: "topic", config: {} }
      for (const agent of ["corvus-review", "corvus-review-auto", "corvus-review-light", "corvus", "corvus-auto", "pr-comment-writer", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "pr-light-reviewer", "code-explorer", "code-implementer", "code-quality", "plan-reviewer", "requirements-analyst", "researcher", "task-planner", "ux-dx-quality", "unknown", undefined]) {
        for (const op of ["resolve", "pull", "push"]) {
          const sync = await call("corvus_review_sync", { op, cwd: "relative" }, agent)
          const allowed = ["corvus-review", "corvus-review-auto"].includes(agent as string) || (agent === "corvus-review-light" && op === "resolve")
          expect(sync.reason).toBe(allowed ? "invalid-cwd" : "caller-not-allowed")
          expect(sync.git_calls).toBe(0)
        }
        const result = await call("corvus_review_verdict", verdictArgs, agent)
        expect(result).toMatchObject(["corvus-review", "corvus-review-auto", "corvus-review-light"].includes(agent as string)
          ? { ok: true, intent: "history", round: 1, refuse_delta: false, missing_history: false, history_source: "local" }
          : { ok: false, reason: "caller-not-allowed" })
      }
      expect(await call("corvus_review_verdict", { ...verdictArgs, agent: "corvus-review", forceDelta: true }, "pr-comment-writer"))
        .toEqual({ ok: false, reason: "caller-not-allowed" })
      expect(await call("corvus_review_verdict", { ...verdictArgs, reviewRoot: "../outside" }, "corvus-review"))
        .toMatchObject({ ok: false })
    })
  })

  test("routes local namespaces through persist, lock and history-only verdict", async () => {
    await withReviewTools(async (directory, call) => {
      const reviewRoot = ".corvus/tasks/topic/reviews/local-topic-B"
      const headSha = "a".repeat(40)
      const sections = [{ heading: "", body: "# Local review\n" }]
      expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId: "local-run" }, "corvus-review")).toMatchObject({ ok: true })
      expect(await call("corvus_review_verdict", { op: "compute", intent: "history", reviewRoot, name: "repo", pr: null, branch: "topic/B", config: {} }, "corvus-review"))
        .toMatchObject({ ok: true, intent: "history", round: 1, refuse_delta: false, missing_history: false, history_source: "local" })
      expect(await call("corvus_review_persist", { op: "write_document", reviewRoot, headSha, sections }, "corvus-review"))
        .toEqual({ ok: false, reason: "invalid-op" })
      expect(await call("corvus_review_persist", { op: "read_document", reviewRoot, headSha }, "corvus-review")).toEqual({ ok: false, reason: "invalid-op" })
      expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId: "local-run", mode: "complete" }, "corvus-review")).toMatchObject({ ok: true })
      for (const name of ["corvus_review_persist", "corvus_review_lock"] as const) {
        const args = name === "corvus_review_persist" ? { op: "write_input", input: {} } : { op: "acquire", runId: "local-run" }
        expect(await call(name, { ...args, reviewRoot: `${reviewRoot}/../../outside` }, "corvus-review")).toMatchObject({ ok: false, reason: "path-outside-root" })
      }
    })
  })

  test("routes measure and freeze to the shared core", async () => {
    await withReviewTools(async (directory, call) => {
      const candidatePath = ".corvus/reviews/pr1/candidate.json", artifactPath = ".corvus/reviews/pr1/post-request.json"
      mkdirSync(join(directory, ".corvus/reviews/pr1"), { recursive: true })
      const absoluteCandidate = join(directory, candidatePath), absoluteArtifact = join(directory, artifactPath)
      const opts = { reviewStateRoot: join(directory, ".corvus/reviews") }
      const candidate: CandidateRequest = { commit_id: "a".repeat(40), event: "COMMENT", body: "Résumé 🚀\n", comments: [] }
      const source = JSON.stringify(candidate)
      writeFileSync(absoluteCandidate, source)
      const measured = measure(candidate)
      if (!("canonical" in measured)) throw new Error("Expected a valid candidate")
      const { canonical: _canonical, ...compact } = measured
      expect(await call("corvus_review_payload", { op: "measure", candidatePath }, "corvus-review")).toEqual(compact)
      expect(existsSync(absoluteArtifact)).toBe(false)
      const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath: absoluteCandidate, artifactPath }, "corvus-review")
      expect(frozen).toEqual({ ...freeze(absoluteCandidate, absoluteArtifact, opts), candidate_sha256: createHash("sha256").update(source).digest("hex"),
        sealed: "unknown", sealed_reason: "candidate-marker-unavailable" })
      expect(readFileSync(absoluteArtifact, "utf8")).toBe(canonicalize(candidate))
      const beforePost = readFileSync(absoluteArtifact)
      expect(process.cwd()).not.toBe(directory)
      const postArtifactPath = ".corvus/reviews/pr1/post-request.json"
      mkdirSync(join(directory, ".corvus/reviews/pr1"), { recursive: true })
      writeFileSync(join(directory, postArtifactPath), beforePost)
      expect(await call("corvus_review_post", {
        artifactPath: postArtifactPath, expectedSha256: frozen.sha256,
        repo: { owner: "o", name: "r" }, prNumber: 1, headSha: "b".repeat(40), event: "COMMENT",
      }, "pr-comment-writer")).toEqual({ outcome: "rejected", reason: "artifact-head-mismatch", tool_api_calls: 0 })
      expect(readFileSync(join(directory, postArtifactPath))).toEqual(beforePost)
      expect(readFileSync(absoluteArtifact)).toEqual(beforePost)
      expect(readFileSync(absoluteCandidate, "utf8")).toBe(source)
    })
  })

  test("routes read-only preview through the host directory for both orchestrators", async () => {
    await withReviewTools(async (directory, call) => {
      expect(process.cwd()).not.toBe(directory)
      for (const reviewRoot of [".corvus/reviews/pr1", ".corvus/tasks/topic/reviews/pr1"]) {
        mkdirSync(join(directory, reviewRoot), { recursive: true })
        const candidatePath = join(directory, reviewRoot, "candidate.json")
        const artifactPath = `${reviewRoot}/post-request.json`
        const absoluteArtifact = join(directory, artifactPath)
        for (const overLimit of [false, true]) {
          const candidate: CandidateRequest = {
            commit_id: "a".repeat(40), event: "COMMENT", body: "Résumé 🚀\n" + (overLimit ? "x".repeat(24001) : "Short body"),
            comments: [{ path: "src/example.ts", line: 10, side: "RIGHT", start_line: 8, start_side: "RIGHT", body: 'Inline\n"body"' }],
          }
          const source = canonicalize(candidate)
          writeFileSync(candidatePath, source)
          const frozen = await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, "corvus-review")
          expect(frozen).toMatchObject({ ok: true, parts: 1 })
          const before = readFileSync(absoluteArtifact)
          const decoded = JSON.parse(before.toString("utf8"))
          for (const agent of ["corvus-review", "corvus-review-auto"]) {
            for (const path of [artifactPath, absoluteArtifact]) {
              const result = await call("corvus_review_payload", { op: "preview", artifactPath: path, expectedSha256: frozen.sha256 }, agent)
              expect(result).toEqual({ ok: true, ...decoded, ...candidate, sha256: frozen.sha256, measurements: frozen.measurements, part: 1, parts: 1 })
              expect(readFileSync(absoluteArtifact)).toEqual(before)
            }
          }
          expect(readFileSync(candidatePath, "utf8")).toBe(source)
        }
      }
    })
  })

  test("rejects missing, cross-op and invalid preview arguments without text", async () => {
    await withReviewTools(async (directory, call) => {
      const artifactPath = ".corvus/reviews/pr1/post-request.json"
      const sentinel = "PREVIEW_HOST_BODY_MUST_NOT_LEAK"
      const source = canonicalize({ commit_id: "a".repeat(40), event: "COMMENT", body: sentinel, comments: [] })
      writeFileSync(join(directory, artifactPath), source)
      const args = { op: "preview", artifactPath, expectedSha256: "0".repeat(64) }
      for (const [input, reason, field] of [
        [{ op: "preview" }, "missing-field", "artifactPath"],
        [{ op: "preview", artifactPath }, "missing-field", "expectedSha256"],
        [{ ...args, expectedSha256: "" }, "invalid-field", "expectedSha256"],
        [{ ...args, expectedSha256: 1 }, "invalid-field", "expectedSha256"],
        [{ ...args, artifactPath: "" }, "invalid-field", "artifactPath"],
        [{ ...args, candidatePath: "candidate.json" }, "unknown-field", "candidatePath"],
        [{ ...args, reviewStateRoot: directory }, "unknown-field", "reviewStateRoot"],
        [{ op: "measure", candidatePath: "candidate.json", expectedSha256: args.expectedSha256 }, "unknown-field", "expectedSha256"],
        [{ op: "freeze", candidatePath: "candidate.json", artifactPath, expectedSha256: args.expectedSha256 }, "unknown-field", "expectedSha256"],
      ] as const) {
        const result = await call("corvus_review_payload", input, "corvus-review")
        expect(result).toEqual({ ok: false, reason, field })
        expect(JSON.stringify(result)).not.toContain(sentinel)
      }
      for (const [input, reason] of [
        [args, "sha256-mismatch"],
        [{ ...args, artifactPath: "../x.json" }, "path-outside-root"],
      ] as const) {
        const result = await call("corvus_review_payload", input, "corvus-review")
        expect(result).toMatchObject({ ok: false, reason })
        expect(result).not.toHaveProperty("body")
        expect(result).not.toHaveProperty("comments")
        expect(JSON.stringify(result)).not.toContain(sentinel)
      }
      expect(readFileSync(join(directory, artifactPath), "utf8")).toBe(source)
    })
  })

  test("rejects root overrides, path escapes and cross-tool operations before writing", async () => {
    await withReviewTools(async (directory, call) => {
      const candidatePath = ".corvus/reviews/pr1/candidate.json", artifactPath = ".corvus/reviews/pr1/post-request.json"
      const post = { artifactPath: join(directory, artifactPath), expectedSha256: "0".repeat(64), repo: { owner: "o", name: "r" }, prNumber: 1, headSha: "a".repeat(40), event: "COMMENT" }
      for (const extra of [{ reviewStateRoot: directory }, { op: "freeze" }]) {
        expect(await call("corvus_review_post", { ...post, ...extra }, "pr-comment-writer"))
          .toEqual({ outcome: "rejected", reason: "invalid-input:arguments", tool_api_calls: 0 })
      }
      expect(await call("corvus_review_payload", { op: "freeze", candidatePath }, "corvus-review"))
        .toEqual({ ok: false, reason: "missing-field", field: "artifactPath" })
      writeFileSync(join(directory, candidatePath), JSON.stringify({ commit_id: "a".repeat(40), event: "COMMENT", body: "Review", comments: [] }))
      for (const args of [
        { op: "verify", artifactPath, expectedSha256: "0".repeat(64) },
        { op: "freeze", candidatePath, artifactPath, reviewStateRoot: directory },
      ]) expect((await call("corvus_review_payload", args, "corvus-review")).ok).toBe(false)
      for (const [escaped, reason] of [[join(directory, "outside.json"), "path-outside-root"], [".corvus/reviews/pr1/../candidate.json", "artifact-path-not-allowed"]]) {
        expect((await call("corvus_review_payload", { op: "measure", candidatePath: escaped }, "corvus-review")).reason).toBe("path-outside-root")
        expect((await call("corvus_review_payload", { op: "freeze", candidatePath, artifactPath: escaped }, "corvus-review")).reason).toBe("path-outside-root")
        expect(await call("corvus_review_post", { ...post, artifactPath: escaped }, "pr-comment-writer"))
          .toEqual({ outcome: "rejected", reason: `artifact-verify-failed:${reason}`, tool_api_calls: 0 })
      }
      expect(existsSync(join(directory, artifactPath))).toBe(false)
    })
  })

  test("measures files with the core's strict parsing and compact budget failures", async () => {
    await withReviewTools(async (directory, call) => {
      const candidatePath = ".corvus/reviews/pr1/candidate.json"
      for (const [bytes, reason] of [["{", "candidate-parse-error"], ['{"body":"x","body":"y"}', "candidate-duplicate-key"], ["\ufeff{}", "candidate-bom"]]) {
        writeFileSync(join(directory, candidatePath), bytes)
        expect(await call("corvus_review_payload", { op: "measure", candidatePath }, "corvus-review")).toEqual({ ok: false, reason })
      }
      writeFileSync(join(directory, candidatePath), JSON.stringify({ commit_id: "a".repeat(40), event: "COMMENT", body: "x".repeat(48001), comments: [] }))
      const result = await call("corvus_review_payload", { op: "measure", candidatePath }, "corvus-review")
      expect(result.ok).toBe(false)
      expect(result.violations).toMatchObject([{ field: "total", unit: "codePoints", limit: 48000 }, { field: "total", unit: "utf8Bytes", limit: 48000 }])
      expect(result).not.toHaveProperty("canonical")
    })
  })
})
