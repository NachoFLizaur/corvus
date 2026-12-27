import { describe, expect, test } from "bun:test"
import { postReadBodies } from "./fixtures/review-post-reads"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { LIMITS, canonicalize, createReviewToolExecutors, freeze, measure, measureFile, preview, verify } from "../review-payload"
import type { CandidateRequest, FreezeResult, PreviewResult, ReviewPayloadFs, ReviewPayloadOptions } from "../review-payload"
import { post } from "../review-post"

type Comment = CandidateRequest["comments"][number]

const comment = (body = "Inline body"): Comment => ({ path: "src/example.ts", line: 10, side: "RIGHT", body })
const candidate = (body = "Review body", comments: Comment[] = []): CandidateRequest => ({
  commit_id: "a".repeat(40), event: "COMMENT", body, comments,
})
const sha256 = (bytes: string | Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

function measured(req: unknown) {
  const result = measure(req)
  if (!("measurements" in result)) throw new Error(`Expected measurements, got ${JSON.stringify(result)}`)
  return result
}

type Fixture = {
  opts: ReviewPayloadOptions
  candidatePath: string
  artifactPath: string
  outsidePath: string
}

function withFixture(run: (fixture: Fixture) => void): void {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-payload-")))
  try {
    const root = join(tempRoot, "review-state")
    fs.mkdirSync(root)
    run({
      opts: { reviewStateRoot: fs.realpathSync(root) },
      candidatePath: join(root, "candidate.json"),
      artifactPath: join(root, "artifact.json"),
      outsidePath: join(tempRoot, "outside.json"),
    })
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true })
  }
}

function readbackFs(artifactPath: string, change: (bytes: Buffer) => Buffer): ReviewPayloadFs {
  let written = false
  return {
    renameSync: fs.renameSync,
    unlinkSync: fs.unlinkSync,
    realpathSync: fs.realpathSync,
    statSync: fs.statSync,
    lstatSync: fs.lstatSync,
    writeFileSync(path, bytes, options) {
      fs.writeFileSync(path, bytes, options)
      if (path.endsWith(".tmp")) written = true
    },
    readFileSync(path) {
      const bytes = fs.readFileSync(path)
      return written && (path === artifactPath || path.endsWith(".tmp")) ? change(bytes) : bytes
    },
  }
}

describe("atomic freeze I/O reasons", () => {
  test("oversized prior artifacts are replaced without reading their inode", () => withFixture(f => {
    fs.writeFileSync(f.candidatePath, canonicalize(candidate()))
    fs.writeFileSync(f.artifactPath, "x".repeat(LIMITS.total + 1))
    const prior = fs.statSync(f.artifactPath).ino
    let priorReads = 0
    const io: ReviewPayloadFs = { ...fs, readFileSync(path) {
      if (path === f.artifactPath && fs.statSync(path).ino === prior || path.endsWith(".previous")) priorReads++
      return fs.readFileSync(path)
    } }
    expect(freeze(f.candidatePath, f.artifactPath, { ...f.opts, fs: io })).toMatchObject({ ok: true })
    expect(priorReads).toBe(0)
    expect(fs.readFileSync(f.artifactPath, "utf8")).toBe(canonicalize(candidate()))
    expect(fs.readdirSync(f.opts.reviewStateRoot).sort()).toEqual(["artifact.json", "candidate.json"])
  }))

  test("unexpected seal callback I/O is disclosed without blocking a valid frozen artifact", () => withFixture(f => {
    const root = join(f.opts.reviewStateRoot, "reviews/pr42"), candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
    fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(candidatePath, canonicalize(candidate()))
    expect(freeze(candidatePath, artifactPath, { ...f.opts, storageClass: "full", sealStatus() {
      throw Object.assign(new Error("denied"), { code: "EIO" })
    } })).toMatchObject({ ok: true, sealed: "unknown", sealed_reason: "seal-read-error" })
  }))
})

function totalBoundary(): CandidateRequest {
  const req = candidate("x", Array.from({ length: 6 }, () => comment("c".repeat(4000))))
  const filler = 48000 - [...canonicalize(req)].length
  expect(filler).toBeGreaterThan(0)
  req.body += "x".repeat(filler)
  return req
}

const escapeCases = ["parent traversal", "absolute outside root", "symlink outside root"] as const

describe("caller-selected payload storage", () => {
  test.each(["reviews/pr42", "tasks/example/reviews/pr42"])("class routing in %s agrees for relative, absolute and host-alias spellings", namespace => withFixture(({ opts }) => {
    const directory = join(opts.reviewStateRoot, "workspace"), alias = join(opts.reviewStateRoot, "alias")
    const root = join(directory, ".corvus", namespace)
    fs.mkdirSync(join(root, ".light"), { recursive: true })
    fs.symlinkSync(directory, alias)
    const bytes = canonicalize(candidate())
    for (const leaf of ["candidate.json", ".light/candidate.json"]) fs.writeFileSync(join(root, leaf), bytes)
    const { payload } = createReviewToolExecutors(alias)
    for (const light of [false, true]) {
      const suffix = `${namespace}/${light ? ".light/" : ""}`
      const caller = light ? "corvus-review-light" : "corvus-review"
      const call = (args: object) => JSON.parse(payload(args, caller))
      for (const prefix of [".corvus/", `${directory}/.corvus/`, `${alias}/.corvus/`]) {
        const candidatePath = `${prefix}${suffix}candidate.json`, artifactPath = `${prefix}${suffix}post-request.json`
        expect(call({ op: "measure", candidatePath })).toMatchObject({ ok: true })
        const frozen = call({ op: "freeze", candidatePath, artifactPath })
        expect(frozen).toMatchObject({ ok: true, artifactPath: join(root, light ? ".light/post-request.json" : "post-request.json") })
        expect(call({ op: "preview", artifactPath, expectedSha256: frozen.sha256 })).toMatchObject({ ok: true, body: candidate().body })
      }
    }
  }))

  test("legacy namespaces remain readable while artifact creation stays refused", () => withFixture(({ opts }) => {
    const state = join(opts.reviewStateRoot, ".corvus"), bytes = canonicalize(candidate())
    for (const namespace of ["reviews/owner__repo__pr42", "tasks/example/reviews/local__repo__feature"]) {
      const root = join(state, namespace), candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
      fs.mkdirSync(root, { recursive: true })
      fs.writeFileSync(candidatePath, bytes)
      expect(measureFile(candidatePath, { reviewStateRoot: state })).toMatchObject({ ok: true })
      expect(freeze(candidatePath, artifactPath, { reviewStateRoot: state })).toMatchObject({ ok: false, reason: "path-outside-root" })
      expect(fs.existsSync(artifactPath)).toBe(false)
      expect(fs.readFileSync(candidatePath, "utf8")).toBe(bytes)
    }
  }))

  test("light APPROVE cannot freeze or overwrite an artifact even without a library class option; full APPROVE stays valid", () => withFixture(({ opts }) => {
    const directory = join(opts.reviewStateRoot, "workspace")
    const state = join(directory, ".corvus"), root = join(state, "reviews/pr42")
    fs.mkdirSync(join(root, ".light"), { recursive: true })
    const lightCandidate = join(root, ".light/candidate.json"), lightArtifact = join(root, ".light/post-request.json")
    const fullCandidate = join(root, "candidate.json"), fullArtifact = join(root, "post-request.json")
    const bytes = canonicalize({ ...candidate(), event: "APPROVE" })
    for (const path of [lightCandidate, fullCandidate]) fs.writeFileSync(path, bytes)
    const rejected = { ok: false, reason: "artifact-event-not-allowed" } as const
    expect(freeze(lightCandidate, lightArtifact, { reviewStateRoot: state })).toEqual(rejected)
    expect(fs.existsSync(lightArtifact)).toBe(false)
    fs.writeFileSync(lightArtifact, "preserved artifact\n")
    const { payload } = createReviewToolExecutors(directory)
    expect(JSON.parse(payload({ op: "freeze", candidatePath: lightCandidate, artifactPath: lightArtifact }, "corvus-review-light"))).toEqual(rejected)
    expect(fs.readFileSync(lightArtifact, "utf8")).toBe("preserved artifact\n")
    // Both candidate and destination class are checked at the shared freeze decision.
    expect(freeze(fullCandidate, lightArtifact, { reviewStateRoot: state })).toEqual(rejected)
    const frozen = freeze(fullCandidate, fullArtifact, { reviewStateRoot: state })
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) throw new Error(JSON.stringify(frozen))
    expect(preview(fullArtifact, frozen.sha256, { reviewStateRoot: state })).toMatchObject({ ok: true, event: "APPROVE" })
  }))
  test.each(["sealed", "unsealed", "unknown"] as const)("a full APPROVE freezes only when sealed and keeps the artifact otherwise: %s", sealed => withFixture(({ opts }) => {
    const root = join(opts.reviewStateRoot, "reviews/pr42"), [candidatePath, artifactPath] = ["candidate.json", "post-request.json"].map(leaf => join(root, leaf)); fs.mkdirSync(root, { recursive: true })
    for (const event of ["APPROVE", "COMMENT", "REQUEST_CHANGES"] as const) {
      fs.writeFileSync(candidatePath, canonicalize({ ...candidate(), event })); fs.writeFileSync(artifactPath, "preserved\n")
      const refused = event === "APPROVE" && sealed !== "sealed", seal = { sealed, sealed_reason: "reason" }
      const result = freeze(candidatePath, artifactPath, { ...opts, storageClass: "full", sealStatus: () => ({ ...seal, generation_id: "g", manifest_digest: "f".repeat(64) }) as never })
      expect([result, fs.readFileSync(artifactPath, "utf8") === "preserved\n"]).toMatchObject([refused ? { ok: false, reason: "approval-not-saved", ...seal, expected: expect.stringContaining("COMMENT") } : { ok: true, ...seal }, refused])
    }
  }))

  test("light measure/freeze/preview stay in the class; full cannot enter it or redirect its bytes", () => withFixture(({ opts }) => {
    const directory = join(opts.reviewStateRoot, "workspace")
    const root = join(directory, ".corvus/tasks/example/reviews/pr42")
    fs.mkdirSync(join(root, ".light"), { recursive: true })
    const bytes = canonicalize(candidate())
    const fullCandidate = join(root, "candidate.json"), lightCandidate = join(root, ".light/candidate.json")
    const lightArtifact = join(root, ".light/post-request.json"), fullArtifact = join(root, "post-request.json")
    for (const target of [fullCandidate, lightCandidate]) fs.writeFileSync(target, bytes)
    const { payload } = createReviewToolExecutors(directory)
    const call = (args: object, caller = "corvus-review-light") => JSON.parse(payload(args, caller))
    expect(call({ op: "measure", candidatePath: lightCandidate })).toMatchObject({ ok: true })
    const frozen = call({ op: "freeze", candidatePath: lightCandidate, artifactPath: lightArtifact })
    expect(frozen).toMatchObject({ ok: true, artifactPath: lightArtifact })
    expect(call({ op: "preview", artifactPath: lightArtifact, expectedSha256: frozen.sha256 })).toMatchObject({ ok: true, body: candidate().body })
    for (const args of [
      { op: "measure", candidatePath: fullCandidate },
      { op: "freeze", candidatePath: lightCandidate, artifactPath: fullArtifact },
      { op: "freeze", candidatePath: fullCandidate, artifactPath: lightArtifact },
      { op: "preview", artifactPath: fullCandidate, expectedSha256: frozen.sha256 },
      { op: "preview", artifactPath: `${root}/.light/../candidate.json`, expectedSha256: frozen.sha256 },
    ]) expect(call(args)).toMatchObject({ ok: false, reason: "path-outside-root" })
    for (const args of [
      { op: "measure", candidatePath: lightCandidate },
      { op: "freeze", candidatePath: lightCandidate, artifactPath: lightArtifact },
      { op: "preview", artifactPath: lightArtifact, expectedSha256: frozen.sha256 },
    ]) expect(call(args, "corvus-review")).toMatchObject({ ok: false,
      reason: args.op === "preview" ? "artifact-path-not-allowed" : "candidate-path-not-allowed" })
    expect(fs.existsSync(fullArtifact)).toBe(false)
    const alias = join(root, ".light/alias.json")
    fs.symlinkSync(fullCandidate, alias)
    expect(call({ op: "measure", candidatePath: alias })).toMatchObject({ ok: false, reason: "path-outside-root" })
    expect(call({ op: "freeze", candidatePath: lightCandidate, artifactPath: alias })).toMatchObject({ ok: false, reason: "path-outside-root" })
    expect(call({ op: "preview", artifactPath: alias, expectedSha256: frozen.sha256 })).toMatchObject({ ok: false, reason: "path-outside-root" })
    expect(fs.readFileSync(fullCandidate, "utf8")).toBe(bytes)
  }))
})

function escapedPath(kind: typeof escapeCases[number], fixture: Fixture): string {
  if (kind === "parent traversal") return "../x.json"
  if (kind === "absolute outside root") return fixture.outsidePath
  const link = join(fixture.opts.reviewStateRoot, "escape.json")
  fs.symlinkSync(fixture.outsidePath, link)
  return link
}

describe("review payload measure and canonicalize", () => {
  test("measures ASCII bodies and the complete canonical serialization", () => {
    const req = candidate("ASCII", [comment("inline")])
    const expected = JSON.stringify(req, null, 2) + "\n"
    const result = measured(req)

    expect(result.ok).toBe(true)
    expect(result.violations).toEqual([])
    expect(canonicalize(req)).toBe(expected)
    expect(result.canonical).toBe(expected)
    expect(result.measurements).toEqual({
      body: { codePoints: 5, utf8Bytes: 5 },
      total: { codePoints: expected.length, utf8Bytes: Buffer.byteLength(expected, "utf8") },
    })
  })

  test("counts non-ASCII é ü ñ as code points rather than UTF-8 bytes", () => {
    const result = measured(candidate("éüñ", [comment("éüñ")]))
    expect(result.ok).toBe(true)
    expect(result.measurements.body).toEqual({ codePoints: 3, utf8Bytes: 6 })
    expect(result.measurements.total.utf8Bytes).toBe(result.measurements.total.codePoints + 6)
    expect(result.canonical).toContain("éüñ")
  })

  test("distinguishes code points, UTF-16 length and UTF-8 bytes for surrogate pairs and ZWJ emoji", () => {
    const body = "👍👩‍💻"
    const result = measured(candidate(body, [comment(body)]))
    expect(result.ok).toBe(true)
    expect(result.measurements.body).toEqual({ codePoints: 4, utf8Bytes: 15 })
    expect(body.length).toBe(7)
    expect(result.measurements.body.codePoints).not.toBe(body.length)
    expect(body.length).not.toBe(result.measurements.body.utf8Bytes)
    expect(result.measurements.body.codePoints).not.toBe(result.measurements.body.utf8Bytes)
    expect(result.measurements.total).toEqual({
      codePoints: [...result.canonical].length,
      utf8Bytes: Buffer.byteLength(result.canonical, "utf8"),
    })
    expect(result.canonical.length).not.toBe(result.measurements.total.codePoints)
    expect(result.canonical.length).not.toBe(result.measurements.total.utf8Bytes)
  })

  test("measures JSON escapes as decoded data and counts their canonical spelling in the total", () => {
    const body = '"\\\n\t\u0000'
    const result = measured(candidate(body, [comment(body)]))
    const baseline = measured(candidate("x", [comment("x")]))
    const encoded = '"\\\"\\\\\\n\\t\\u0000"'

    expect(result.ok).toBe(true)
    expect(result.measurements.body).toEqual({ codePoints: 5, utf8Bytes: 5 })
    expect(result.canonical).toContain(`"body": ${encoded}`)
    expect(JSON.parse(result.canonical).body).toBe(body)
    expect(result.measurements.total).toEqual({
      codePoints: baseline.measurements.total.codePoints + 2 * (14 - 1),
      utf8Bytes: baseline.measurements.total.utf8Bytes + 2 * (14 - 1),
    })
  })

  test("preserves CRLF body data, uses only LF formatting and counts the final LF", () => {
    const req = candidate("a\r\nb")
    const result = measured(req)
    const withoutFinalLf = JSON.stringify(req, null, 2)

    expect(result.measurements.body).toEqual({ codePoints: 4, utf8Bytes: 4 })
    expect(JSON.parse(result.canonical).body).toBe("a\r\nb")
    expect(result.canonical).toContain('"body": "a\\r\\nb"')
    expect(result.canonical).not.toContain("\r")
    expect(result.canonical).toBe(withoutFinalLf + "\n")
    expect(result.measurements.total).toEqual({
      codePoints: [...withoutFinalLf].length + 1,
      utf8Bytes: Buffer.byteLength(withoutFinalLf, "utf8") + 1,
    })
  })

  test("orders request and comment keys and omits absent optional comment keys", () => {
    const req: CandidateRequest = {
      comments: [
        { body: "Range", start_side: "RIGHT", side: "RIGHT", start_line: 8, line: 10, path: "src/example.ts" },
        { body: "Single", side: "LEFT", line: 3, path: "src/other.ts" },
      ],
      body: "Review body", event: "COMMENT", commit_id: "a".repeat(40),
    }
    const canonical = canonicalize(req)
    const parsed = JSON.parse(canonical)
    expect(Object.keys(parsed)).toEqual(["commit_id", "event", "body", "comments"])
    expect(Object.keys(parsed.comments[0])).toEqual(["path", "line", "side", "start_line", "start_side", "body"])
    expect(Object.keys(parsed.comments[1])).toEqual(["path", "line", "side", "body"])
    expect(canonical).toBe(JSON.stringify(candidate("Review body", [
      { path: "src/example.ts", line: 10, side: "RIGHT", start_line: 8, start_side: "RIGHT", body: "Range" },
      { path: "src/other.ts", line: 3, side: "LEFT", body: "Single" },
    ]), null, 2) + "\n")
    expect(measured(req).canonical).toBe(canonical)
  })

  test("rejects an unknown top-level key", () => {
    const req = { ...candidate(), extra: true }
    expect(measure(req)).toEqual({ ok: false, reason: "unknown-field", field: "extra" })
    expect(() => canonicalize(req)).toThrow(TypeError)
  })

  test("rejects an unknown comment key", () => {
    const req = { ...candidate(), comments: [{ ...comment(), extra: true }] }
    expect(measure(req)).toEqual({ ok: false, reason: "unknown-field", field: "comments[0].extra" })
    expect(() => canonicalize(req)).toThrow(TypeError)
  })

  test("rejects an invalid review event", () => {
    const req = { ...candidate(), event: "DISMISS" }
    expect(measure(req)).toEqual({ ok: false, reason: "invalid-field", field: "event" })
    expect(() => canonicalize(req as CandidateRequest)).toThrow(TypeError)
  })

  test("hashes the exact canonical UTF-8 including its final LF with SHA-256", () => {
    const req = candidate("é 👍 👩‍💻\n", [comment('Quote: "')])
    const expected = Buffer.from(JSON.stringify(req, null, 2) + "\n", "utf8")
    const result = measured(req)
    expect(Buffer.from(result.canonical, "utf8").equals(expected)).toBe(true)
    expect(result.sha256).toBe(createHash("sha256").update(expected).digest("hex"))
    expect(result.sha256).not.toBe(sha256(expected.subarray(0, -1)))
  })
})

describe("review payload limits", () => {
  test("accepts a computed canonical total of exactly 48,000 code points", () => {
    const result = measured(totalBoundary())
    expect(result.measurements.total.codePoints).toBe(48000)
    expect(result.measurements.total.utf8Bytes).toBe(48000)
    expect(result.ok).toBe(true)
    expect(result.violations).toEqual([])
  })

  test("rejects one extra code point beyond a computed canonical total of 48,000", () => {
    const req = totalBoundary()
    expect(measured(req).measurements.total.codePoints).toBe(48000)
    const result = measured({ ...req, body: req.body + "x" })
    expect(result.ok).toBe(false)
    expect(result.measurements.total.codePoints).toBe(48001)
    expect(result.violations).toEqual((["codePoints", "utf8Bytes"] as const).map(unit => ({
      field: "total", unit, limit: 48000, actual: 48001, reason: "limit-exceeded",
    })))
  })
})

describe("review payload freeze", () => {
  test.each(["absent", "EXDEV", "ENOSYS", "ENOTSUP", "EPERM"])("hard-link capability %s falls back to rename-aside without copying prior bytes", code => withFixture(f => {
    fs.writeFileSync(f.candidatePath, canonicalize(candidate()))
    fs.writeFileSync(f.artifactPath, "x".repeat(LIMITS.total + 1))
    const io = { ...fs, linkSync: code === "absent" ? undefined : () => { throw Object.assign(new Error("Unsupported link"), { code }) },
      readFileSync(path: string) {
        if (path.endsWith(".previous")) throw new Error("Prior backup must not be read")
        return fs.readFileSync(path)
      }, writeFileSync(path: string, bytes: Uint8Array, options?: { flag: "wx"; mode: number }) {
        if (path.endsWith(".previous")) throw new Error("Prior backup must not be copied")
        fs.writeFileSync(path, bytes, options)
      } }
    expect(freeze(f.candidatePath, f.artifactPath, { ...f.opts, fs: io })).toMatchObject({ ok: true })
    expect(fs.readFileSync(f.artifactPath, "utf8")).toBe(canonicalize(candidate()))
    expect(fs.readdirSync(f.opts.reviewStateRoot).sort()).toEqual(["artifact.json", "candidate.json"])
  }))

  test.each(["hard-link", "rename-aside"].flatMap(mode => ["backup", "install", "readback"].flatMap(boundary =>
    [false, true].map(after => ({ mode, boundary, after })))))
  ("$mode preserves the previous inode at $boundary, after side effect=$after", ({ mode, boundary, after }) => withFixture(f => {
    fs.writeFileSync(f.candidatePath, canonicalize(candidate("Replacement")))
    fs.writeFileSync(f.artifactPath, "Previous artifact bytes\n")
    const prior = fs.statSync(f.artifactPath).ino
    let interrupted = false
    const interrupt = <T>(stage: string, operation: () => T): T => {
      if (!interrupted && stage === boundary) {
        interrupted = true
        if (after) operation()
        throw Object.assign(new Error("Interrupted"), { code: "EIO" })
      }
      return operation()
    }
    const io = { ...fs, linkSync(from: string, to: string) {
      if (mode === "rename-aside") throw Object.assign(new Error("Unsupported link"), { code: "EXDEV" })
      return interrupt("backup", () => fs.linkSync(from, to))
    }, renameSync(from: string, to: string) {
      const stage = from === f.artifactPath && to.endsWith(".previous") ? "backup"
        : from.endsWith(".tmp") && to === f.artifactPath ? "install" : "restore"
      return interrupt(stage, () => fs.renameSync(from, to))
    }, readFileSync(path: string) {
      return interrupt(path === f.artifactPath ? "readback" : "input", () => fs.readFileSync(path))
    } }
    expect(freeze(f.candidatePath, f.artifactPath, { ...f.opts, fs: io }).ok).toBe(false)
    expect(interrupted).toBe(true)
    expect(fs.statSync(f.artifactPath).ino).toBe(prior)
    expect(fs.readFileSync(f.artifactPath, "utf8")).toBe("Previous artifact bytes\n")
    expect(fs.readdirSync(f.opts.reviewStateRoot).sort()).toEqual(["artifact.json", "candidate.json"])
  }))

  test.each(["hard-link", "rename-aside"])("failed %s restoration reports rollback error and retains the previous inode backup", mode => withFixture(f => {
    fs.writeFileSync(f.candidatePath, canonicalize(candidate()))
    fs.writeFileSync(f.artifactPath, "Previous artifact bytes\n")
    const prior = fs.statSync(f.artifactPath).ino
    const io = { ...fs, linkSync(from: string, to: string) {
      if (mode === "rename-aside") throw Object.assign(new Error("Unsupported link"), { code: "EXDEV" })
      fs.linkSync(from, to)
    }, readFileSync(path: string) {
      if (path === f.artifactPath) throw Object.assign(new Error("Unreadable replacement"), { code: "EIO" })
      return fs.readFileSync(path)
    }, renameSync(from: string, to: string) {
      if (from.endsWith(".previous")) throw Object.assign(new Error("Restore denied"), { code: "EACCES" })
      fs.renameSync(from, to)
    } }
    expect(freeze(f.candidatePath, f.artifactPath, { ...f.opts, fs: io })).toEqual({ ok: false, reason: "artifact-rollback-error" })
    const backups = fs.readdirSync(f.opts.reviewStateRoot).filter(name => name.endsWith(".previous"))
    expect(backups).toHaveLength(1)
    expect(fs.statSync(join(f.opts.reviewStateRoot, backups[0])).ino).toBe(prior)
    expect(fs.readFileSync(join(f.opts.reviewStateRoot, backups[0]), "utf8")).toBe("Previous artifact bytes\n")
    expect(fs.readdirSync(f.opts.reviewStateRoot).some(name => name.endsWith(".tmp"))).toBe(false)
  }))

  test("requires atomic rename support without changing an existing artifact", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    fs.writeFileSync(candidatePath, canonicalize(candidate()))
    fs.writeFileSync(artifactPath, "Previous artifact")
    const io: ReviewPayloadFs = { ...fs, renameSync: undefined }
    expect(freeze(candidatePath, artifactPath, { ...opts, fs: io })).toEqual({ ok: false, reason: "atomic-rename-unavailable" })
    expect(fs.readFileSync(artifactPath, "utf8")).toBe("Previous artifact")
  }))

  test.each([false, true])("backup removal confirms completion or restores prior bytes, after side effect=%s", after => withFixture(({ opts, candidatePath, artifactPath }) => {
    fs.writeFileSync(candidatePath, canonicalize(candidate("New presentation")))
    fs.writeFileSync(artifactPath, "Previous artifact bytes\n")
    let interrupted = false
    const io: ReviewPayloadFs = { ...fs, unlinkSync(path) {
      if (!interrupted && path.endsWith(".previous")) {
        interrupted = true
        if (after) fs.unlinkSync(path)
        throw new Error("Interrupted cleanup")
      }
      fs.unlinkSync(path)
    } }
    const result = freeze(candidatePath, artifactPath, { ...opts, fs: io })
    expect(result).toMatchObject(after ? { ok: true } : { ok: false, reason: "artifact-write-error" })
    expect(fs.readFileSync(artifactPath, "utf8")).toBe(after ? canonicalize(candidate("New presentation")) : "Previous artifact bytes\n")
    expect(fs.readdirSync(opts.reviewStateRoot).sort()).toEqual(["artifact.json", "candidate.json"])
  }))

  test("every read/write/rename interruption preserves previous artifact bytes and removes sibling temporaries", () => {
    const events: string[] = []
    const instrument = (failAt = -1, after = false): ReviewPayloadFs => {
      let index = 0
      return new Proxy({ ...fs }, { get(target, key) {
        const fn = Reflect.get(target, key)
        if (typeof fn !== "function" || !["readFileSync", "writeFileSync", "linkSync", "renameSync"].includes(String(key))) return fn
        return (...args: unknown[]) => {
          const fail = index++ === failAt
          if (failAt === -1) events.push(String(key))
          if (fail && !after) throw new Error("Interrupted")
          const value = fn(...args)
          if (fail) throw new Error("Interrupted")
          return value
        }
      } })
    }
    const prepare = (candidatePath: string, artifactPath: string) => {
      fs.writeFileSync(candidatePath, canonicalize(candidate("New presentation")))
      fs.writeFileSync(artifactPath, "Previous artifact bytes\n")
    }
    withFixture(({ opts, candidatePath, artifactPath }) => {
      prepare(candidatePath, artifactPath)
      expect(freeze(candidatePath, artifactPath, { ...opts, fs: instrument() }).ok).toBe(true)
    })
    expect(events).toContain("renameSync")
    for (let index = 0; index < events.length; index++) for (const after of [false, true]) withFixture(({ opts, candidatePath, artifactPath }) => {
      prepare(candidatePath, artifactPath)
      const previous = fs.readFileSync(artifactPath)
      expect(freeze(candidatePath, artifactPath, { ...opts, fs: instrument(index, after) }).ok).toBe(false)
      expect(fs.readFileSync(artifactPath)).toEqual(previous)
      expect(fs.readdirSync(opts.reviewStateRoot).sort()).toEqual(["artifact.json", "candidate.json"])
    })
  })

  test.each([0, 24_134, 26_436])("a review that fits one post keeps its bytes, also with a body of %s characters", length => withFixture(fixture => {
    const { opts, candidatePath, artifactPath } = fixture
    const req = candidate("é 👍\r\nReview".padEnd(length, "x"), [comment("Inline")])
    fs.writeFileSync(candidatePath, JSON.stringify(req, null, 4))
    const reads: string[] = []
    const io: ReviewPayloadFs = {
      ...fs,
      readFileSync(path) {
        reads.push(path)
        return fs.readFileSync(path)
      },
    }
    const result = freeze(candidatePath, artifactPath, { ...opts, fs: io })
    const bytes = fs.readFileSync(artifactPath)

    expect(bytes.equals(Buffer.from(canonicalize(req), "utf8"))).toBe(true)
    expect(result).toEqual({
      ok: true, artifactPath, sha256: sha256(bytes), measurements: measured(req).measurements, parts: 1,
    })
    expect(reads).toEqual([candidatePath, expect.stringMatching(/\.tmp$/), artifactPath])
    expect(fs.readFileSync(candidatePath, "utf8")).toBe(JSON.stringify(req, null, 4))
  }))

  test("rejects a candidate BOM", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    fs.writeFileSync(candidatePath, "\ufeff" + JSON.stringify(candidate()))
    expect(freeze(candidatePath, artifactPath, opts)).toEqual({ ok: false, reason: "candidate-bom" })
    expect(fs.existsSync(artifactPath)).toBe(false)
  }))

  test("rejects a candidate JSON parse error", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    fs.writeFileSync(candidatePath, '{"commit_id":')
    expect(freeze(candidatePath, artifactPath, opts)).toEqual({ ok: false, reason: "candidate-parse-error" })
    expect(fs.existsSync(artifactPath)).toBe(false)
  }))

  test("rejects truncated read-back with expected and actual byte counts", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    const req = candidate("é 👍")
    fs.writeFileSync(candidatePath, JSON.stringify(req))
    const expectedBytes = Buffer.byteLength(canonicalize(req), "utf8")
    const io = readbackFs(artifactPath, bytes => bytes.subarray(0, bytes.length - 1))
    expect(freeze(candidatePath, artifactPath, { ...opts, fs: io })).toEqual({
      ok: false, reason: "readback-mismatch", expectedBytes, actualBytes: expectedBytes - 1,
    })
  }))

  test("rejects unequal read-back even when the byte count is unchanged", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    const req = candidate()
    fs.writeFileSync(candidatePath, JSON.stringify(req))
    const expectedBytes = Buffer.byteLength(canonicalize(req), "utf8")
    const io = readbackFs(artifactPath, bytes => {
      const changed = Buffer.from(bytes)
      changed[0] ^= 1
      return changed
    })
    expect(freeze(candidatePath, artifactPath, { ...opts, fs: io })).toEqual({
      ok: false, reason: "readback-mismatch", expectedBytes, actualBytes: expectedBytes,
    })
  }))

  for (const kind of escapeCases) {
    for (const position of ["candidate", "artifact"] as const) {
      test(`rejects ${kind} in the ${position} position`, () => withFixture(fixture => {
        const { opts, candidatePath, artifactPath, outsidePath } = fixture
        const bytes = canonicalize(candidate())
        fs.writeFileSync(candidatePath, bytes)
        fs.writeFileSync(outsidePath, bytes)
        const escape = escapedPath(kind, fixture)
        const result = position === "candidate"
          ? freeze(escape, artifactPath, opts)
          : freeze(candidatePath, escape, opts)
        expect(result).toEqual({ ok: false, reason: "path-outside-root", path: escape })
        expect(fs.existsSync(artifactPath)).toBe(false)
        expect(fs.readFileSync(outsidePath, "utf8")).toBe(bytes)
      }))
    }
  }
})

describe("review payload verify", () => {
  test("accepts a canonical artifact with the expected hash", () => withFixture(({ opts, artifactPath }) => {
    const req = candidate("é 👍\r\nReview", [comment()])
    const bytes = Buffer.from(JSON.stringify(req, null, 2) + "\n", "utf8")
    fs.writeFileSync(artifactPath, bytes)
    expect(verify(artifactPath, sha256(bytes), opts)).toEqual({
      ok: true, sha256Match: true, canonical: true, violations: [], measurements: measured(req).measurements,
    })
  }))

  test("rejects a hash mismatch while recognizing canonical bytes", () => withFixture(({ opts, artifactPath }) => {
    const canonical = canonicalize(candidate())
    fs.writeFileSync(artifactPath, canonical)
    expect(verify(artifactPath, sha256(canonical + "x"), opts)).toMatchObject({
      ok: false, sha256Match: false, canonical: true, reason: "sha256-mismatch", violations: [],
    })
  }))

  const formattingCases: Array<{ name: string; content: (req: CandidateRequest) => string; reason: string }> = [
    { name: "four-space indentation", content: req => JSON.stringify(req, null, 4) + "\n", reason: "non-canonical" },
    { name: "CRLF formatting", content: req => canonicalize(req).replaceAll("\n", "\r\n"), reason: "artifact-crlf" },
    { name: "a BOM", content: req => "\ufeff" + canonicalize(req), reason: "artifact-bom" },
    { name: "a missing final LF", content: req => canonicalize(req).slice(0, -1), reason: "missing-final-lf" },
    {
      name: "wrong key order",
      content: req => JSON.stringify({ body: req.body, event: req.event, comments: req.comments, commit_id: req.commit_id }, null, 2) + "\n",
      reason: "non-canonical",
    },
  ]
  for (const { name, content, reason } of formattingCases) {
    test(`rejects ${name} as non-canonical even with a matching hash`, () => withFixture(({ opts, artifactPath }) => {
      const bytes = Buffer.from(content(candidate()), "utf8")
      fs.writeFileSync(artifactPath, bytes)
      expect(verify(artifactPath, sha256(bytes), opts)).toMatchObject({
        ok: false, sha256Match: true, canonical: false, reason,
      })
      expect(fs.readFileSync(artifactPath).equals(bytes)).toBe(true)
    }))
  }

  test("rejects an artifact with an unknown key", () => withFixture(({ opts, artifactPath }) => {
    const bytes = JSON.stringify({ ...candidate(), extra: true }, null, 2) + "\n"
    fs.writeFileSync(artifactPath, bytes)
    expect(verify(artifactPath, sha256(bytes), opts)).toMatchObject({
      ok: false, sha256Match: true, canonical: false, reason: "unknown-field", field: "extra",
    })
  }))

  for (const kind of escapeCases) {
    test(`rejects ${kind} when verifying an artifact`, () => withFixture(fixture => {
      const bytes = canonicalize(candidate())
      fs.writeFileSync(fixture.outsidePath, bytes)
      const escape = escapedPath(kind, fixture)
      expect(verify(escape, sha256(bytes), fixture.opts)).toEqual({
        ok: false, sha256Match: false, canonical: false, violations: [], measurements: null,
        reason: "path-outside-root", path: escape,
      })
    }))
  }
})

describe("review payload preview", () => {
  const marker = (task = "t") => `<!-- corvus-review v2 path=.corvus/tasks/${task}/reviews/pr42 head=${"a".repeat(40)} round=3 -->`
  const findings = Array.from({ length: 57 }, (_, index) => `**major** S${index}: Title\n${"detail ".repeat(140)}\n`).join("\n"), large = { ...comment("B".repeat(60_000)), start_line: 8, start_side: "RIGHT" as const }
  test.each<[string, string, string, Comment[]?]>([
    ["findings with unknown ids", marker(), findings], ["inline comments", marker(), "Summary\r\n", Array.from({ length: 40 }, (_, index) => ({ ...comment("d".repeat(2_500)), line: index + 1 }))],
    ["one huge line", "", "z".repeat(150_000)], ["an unclosed fence", marker(), "Intro\n\n```ts\n" + "const x = 1\n".repeat(9_000)],
    ["emoji and control characters", marker(), "😀\u0000\ud83d👩‍💻é\r\n".repeat(5_000)], ["a marker that is too long to move", "", marker("t".repeat(600)) + "\ntext\n".repeat(12_000)],
    ["a comment that fits no post", marker(), "Summary\n", [comment("First"), large, comment("Last")]],
  ])("a review above one post is previewed in parts without losing anything: %s", (_name, opening, text, comments = []) => withFixture(({ opts, candidatePath, artifactPath }) => {
    fs.writeFileSync(candidatePath, canonicalize({ ...candidate(opening + (opening && "\n") + text, comments), event: "REQUEST_CHANGES" }))
    const frozen = freeze(candidatePath, artifactPath, opts) as Extract<FreezeResult, { ok: true }>, inline: Comment[] = [], shown: string[] = []
    expect(frozen.parts).toBeGreaterThan(1)
    for (let part = 1; part <= frozen.parts; part++) {
      const post = preview(artifactPath, frozen.sha256, opts, part) as Extract<PreviewResult, { ok: true }>, last = part === frozen.parts
      expect(Buffer.byteLength(JSON.stringify(post))).toBeLessThanOrEqual(51_200)
      const [first, label, blank, ...rest] = post.body.split("\n")
      expect({ ...post, first, label, blank }).toMatchObject({ part, parts: frozen.parts, event: last ? "REQUEST_CHANGES" : "COMMENT", label: `**Part ${part} of ${frozen.parts}**`, blank: "",
        first: last && opening ? opening : expect.stringMatching(/^<!-- corvus-review part=[a-f0-9]{64} -->$/) })
      shown.push(rest.join("\n")); inline.push(...post.comments)
    }
    expect([shown.join("") === text + (comments.includes(large) ? "`src/example.ts:8-10` (RIGHT)\n\n" + large.body : ""), inline]).toEqual([true, comments.filter(item => item !== large)])
    expect(preview(artifactPath, frozen.sha256, opts, frozen.parts + 1)).toEqual({ ...verify(artifactPath, frozen.sha256, opts), ok: false, reason: "part-out-of-range" })
  }))

  test("previews a one-post artifact with decoded body, all comment anchors and bodies in order", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    const req: CandidateRequest = { ...candidate('Résumé 🚀\r\n"Review"\\', [
      { ...comment('Range\n"body"'), start_line: 8, start_side: "RIGHT" },
      { path: 'src/quoted"name.ts', line: 3, side: "LEFT", body: "Other\t👍" },
    ]), event: "REQUEST_CHANGES" }
    fs.writeFileSync(candidatePath, JSON.stringify(req))
    const frozen = freeze(candidatePath, artifactPath, opts)
    expect(frozen).toMatchObject({ ok: true, parts: 1 })
    if (!frozen.ok) throw new Error("Expected frozen artifact")
    const before = fs.readFileSync(artifactPath)

    expect(preview(artifactPath, frozen.sha256, opts)).toEqual({
      ok: true, ...req, sha256: sha256(before), measurements: frozen.measurements, part: 1, parts: 1,
    })
    expect(fs.readFileSync(artifactPath)).toEqual(before)
  }))

  test("decodes only the captured verified read and never writes", () => withFixture(({ opts, artifactPath }) => {
    const req = candidate("VERIFIED_BODY", [comment("VERIFIED_COMMENT")])
    const bytes = Buffer.from(canonicalize(req))
    fs.writeFileSync(artifactPath, bytes)
    const reads: string[] = []
    let writes = 0
    const io: ReviewPayloadFs = {
      ...fs,
      readFileSync(path) {
        reads.push(path)
        return reads.length === 1 ? bytes : Buffer.from(canonicalize(candidate("UNCHECKED_REPLACEMENT")))
      },
      writeFileSync() { writes++ },
    }

    expect(preview(artifactPath, sha256(bytes), { ...opts, fs: io })).toEqual({
      ok: true, ...req, sha256: sha256(bytes), measurements: measured(req).measurements, part: 1, parts: 1,
    })
    expect(reads).toEqual([artifactPath])
    expect(writes).toBe(0)
    expect(fs.readFileSync(artifactPath)).toEqual(bytes)
  }))

  test("rejects a wrong digest with verify's failure shape and no review text", () => withFixture(({ opts, artifactPath }) => {
    const sentinel = "PREVIEW_BODY_MUST_NOT_LEAK"
    const bytes = canonicalize(candidate(sentinel, [comment(sentinel)]))
    fs.writeFileSync(artifactPath, bytes)
    const wrongDigest = sha256(bytes + "x")
    const result = preview(artifactPath, wrongDigest, opts)

    const failed = verify(artifactPath, wrongDigest, opts)
    expect(failed.ok).toBe(false)
    expect(result).toEqual({ ...failed, ok: false })
    expect(result).toMatchObject({ ok: false, reason: "sha256-mismatch" })
    expect(result).not.toHaveProperty("body")
    expect(result).not.toHaveProperty("comments")
    expect(JSON.stringify(result)).not.toContain(sentinel)
    expect(fs.readFileSync(artifactPath, "utf8")).toBe(bytes)
  }))

  for (const kind of escapeCases) {
    test(`rejects ${kind} before reading or writing and without review text`, () => withFixture(fixture => {
      const sentinel = "PREVIEW_ESCAPED_BODY_MUST_NOT_LEAK"
      const bytes = canonicalize(candidate(sentinel, [comment(sentinel)]))
      fs.writeFileSync(fixture.outsidePath, bytes)
      const escape = escapedPath(kind, fixture)
      let reads = 0, writes = 0
      const io: ReviewPayloadFs = {
        ...fs,
        readFileSync() { reads++; return Buffer.from(bytes) },
        writeFileSync() { writes++ },
      }
      const result = preview(escape, sha256(bytes), { ...fixture.opts, fs: io })

      expect(result).toEqual({
        ok: false, sha256Match: false, canonical: false, violations: [], measurements: null,
        reason: "path-outside-root", path: escape,
      })
      expect(JSON.stringify(result)).not.toContain(sentinel)
      expect(reads).toBe(0)
      expect(writes).toBe(0)
      expect(fs.readFileSync(fixture.outsidePath, "utf8")).toBe(bytes)
    }))
  }
})

describe("review payload result hygiene", () => {
  test("does not expose body text in measurement diagnostics, freeze or verify results", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    const sentinel = "BODY_TEXT_MUST_NOT_APPEAR_IN_RESULTS"
    for (const overLimit of [false, true]) {
      const req = candidate(sentinel + (overLimit ? "x".repeat(48001) : ""), [comment(sentinel)])
      const { canonical, ...diagnostics } = measured(req)
      expect(canonical).toContain(sentinel)
      expect(JSON.stringify(diagnostics)).not.toContain(sentinel)
      expect(JSON.stringify(diagnostics.violations)).not.toContain(sentinel)

      fs.writeFileSync(candidatePath, JSON.stringify(req))
      const fileMeasurement = measureFile(candidatePath, opts)
      expect(fileMeasurement.ok).toBe(!overLimit)
      expect(JSON.stringify(fileMeasurement)).not.toContain(sentinel)
      const frozen = freeze(candidatePath, artifactPath, opts)
      expect(frozen).toMatchObject({ ok: true, parts: overLimit ? 2 : 1 })
      expect(JSON.stringify(frozen)).not.toContain(sentinel)

      fs.writeFileSync(artifactPath, canonical)
      const verified = verify(artifactPath, sha256(canonical), opts)
      expect(JSON.stringify(verified)).not.toContain(sentinel)
    }
  }))

  test("does not expose body text in measure or freeze parsing, schema and I/O failures", () => withFixture(({ opts, candidatePath, artifactPath }) => {
    const sentinel = "FAILED_BODY_TEXT_MUST_NOT_APPEAR_IN_RESULTS"
    const req = candidate(sentinel, [comment(sentinel)])
    const cases = [
      [JSON.stringify(req).slice(0, -1), "candidate-parse-error"],
      [JSON.stringify({ ...req, event: "INVALID" }), "invalid-field"],
      ["\ufeff" + canonicalize(req), "candidate-bom"],
    ] as const
    for (const [bytes, reason] of cases) {
      fs.writeFileSync(candidatePath, bytes)
      for (const result of [measureFile(candidatePath, opts), freeze(candidatePath, artifactPath, opts)]) {
        expect(result).toMatchObject({ ok: false, reason })
        expect(JSON.stringify(result)).not.toContain(sentinel)
      }
      expect(fs.existsSync(artifactPath)).toBe(false)
    }
    fs.writeFileSync(candidatePath, canonicalize(req))
    const readFailure: ReviewPayloadFs = { ...fs, readFileSync() { throw new Error(sentinel) } }
    const writeFailure: ReviewPayloadFs = { ...fs, writeFileSync() { throw new Error(sentinel) } }
    for (const [result, reason] of [
      [measureFile(candidatePath, { ...opts, fs: readFailure }), "candidate-read-error"],
      [freeze(candidatePath, artifactPath, { ...opts, fs: readFailure }), "candidate-read-error"],
      [freeze(candidatePath, artifactPath, { ...opts, fs: writeFailure }), "artifact-write-error"],
      [freeze(candidatePath, artifactPath, { ...opts, fs: readbackFs(artifactPath, bytes => bytes.subarray(0, -1)) }), "readback-mismatch"],
    ] as const) {
      expect(result).toMatchObject({ ok: false, reason })
      expect(JSON.stringify(result)).not.toContain(sentinel)
    }
  }))

  test("does not expose body text in post verification or transport failures", async () => {
    const root = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-payload-post-hygiene-")))
    try {
      const sentinel = "POST_BODY_TEXT_MUST_NOT_APPEAR_IN_RESULTS"
      const inline = "POST_INLINE_TEXT_MUST_NOT_APPEAR_IN_RESULTS"
      const req = candidate(sentinel, [comment(inline)])
      const bytes = canonicalize(req)
      const artifactPath = join(root, "artifact.json")
      fs.writeFileSync(artifactPath, bytes)
      const input = { artifactPath, expectedSha256: sha256(bytes), repo: { owner: "o", name: "r" }, prNumber: 1, headSha: req.commit_id, event: req.event }
      const calls: string[][] = [], responses = postReadBodies(req.commit_id)
      const opts = { reviewStateRoot: root, exec: async (argv: string[]) => {
        calls.push(argv)
        return argv[3] === "GET"
          ? { code: 0, stdout: argv.includes(`repos/o/r/commits/${req.commit_id}`) ? responses.commit : responses.head, stderr: "" }
          : { code: 1, stdout: JSON.stringify({ status: 422, message: sentinel + inline, body: sentinel, comments: req.comments }), stderr: "" }
      } }
      const verificationFailure = await post({ ...input, expectedSha256: sha256(bytes + "x") }, opts)
      expect(verificationFailure).toEqual({ outcome: "rejected", reason: "artifact-verify-failed:sha256-mismatch", tool_api_calls: 0 })
      expect(calls).toEqual([])
      const transportFailure = await post(input, opts)
      expect(transportFailure).toEqual({ outcome: "rejected", http_status: 422, reason: "HTTP 422: remote message redacted", tool_api_calls: 3 })
      expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST"])
      for (const result of [verificationFailure, transportFailure]) {
        expect(JSON.stringify(result)).not.toContain(sentinel)
        expect(JSON.stringify(result)).not.toContain(inline)
      }
      expect(fs.readFileSync(artifactPath, "utf8")).toBe(bytes)
    } finally {
      fs.rmSync(root, { recursive: true, force: true })
    }
  })
})
