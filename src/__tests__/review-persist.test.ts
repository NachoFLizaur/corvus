import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import yaml from "js-yaml"
import { createReviewToolExecutors, verify, type CandidateRequest } from "../review-payload"
import { freeze } from "../review-payload"
import {
  abort, append, begin, finalize, status, type StagingResult,
  createPersistExecutor, read_document, read_facts, write_candidate, write_document, write_facts, write_input, write_meta,
  type PersistOptions, type ReviewPersistFs, type WriteResult,
} from "../review-persist"
import { candidateFor, dualFinding, dualPassDocument, tupleKey } from "./fixtures/review-dual-pass"

const HEAD_SHA = "a".repeat(40)
const BODY = "PERSIST_BODY_MUST_NOT_APPEAR_IN_RESULTS"
const candidate: CandidateRequest = {
  commit_id: HEAD_SHA, event: "COMMENT", body: BODY,
  comments: [{ path: "src/example.ts", line: 10, side: "RIGHT", body: BODY }],
}
const sha256 = (bytes: Uint8Array): string => createHash("sha256").update(bytes).digest("hex")

type Fixture = { workspace: string; opts: PersistOptions; reviewRoot: string; reviewPath: string; outsidePath: string }

function withFixture(run: (fixture: Fixture) => void, fresh = false): void {
  const workspace = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-persist-")))
  try {
    const root = join(workspace, ".corvus")
    if (!fresh) fs.mkdirSync(root, { recursive: true })
    const reviewRoot = "tasks/example/reviews/pr42"
    run({ workspace, opts: { reviewStateRoot: root }, reviewRoot, reviewPath: join(root, reviewRoot), outsidePath: join(workspace, "outside") })
  } finally {
    fs.rmSync(workspace, { recursive: true, force: true })
  }
}

function written(result: WriteResult) {
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(`Expected write success, got ${JSON.stringify(result)}`)
  expect(JSON.stringify(result)).not.toContain(BODY)
  const bytes = fs.readFileSync(result.path)
  const text = bytes.toString("utf8")
  // These generic persistence fixtures are not resumable REVIEW_DOCUMENT wrappers.
  if (result.warnings) expect(result.warnings).toEqual(["invalid-document"])
  expect(result).toEqual({
    ok: true, path: result.path, sha256: sha256(bytes), bytes: bytes.length,
    lines: text.split("\n").length - Number(text.endsWith("\n")),
    ...(result.warnings ? { warnings: ["invalid-document"] } : {}),
  })
  return { ...result, text }
}

function expectLineLimit(text: string): void {
  expect(Math.max(...text.split("\n").map(line => line.length))).toBeLessThanOrEqual(1_900)
}

describe("head candidate snapshots", () => {
  for (const local of [false, true]) test.each(["single-call", "staged"])(`${local ? "LOCAL" : "PR"} %s snapshots canonical pre-fit bytes and overwrites on edit`, route => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const root = local ? "reviews/local-topic" : reviewRoot
    const directory = local ? join(opts.reviewStateRoot, root) : reviewPath
    const request = { ...candidate, comments: [] }
    const produce = () => {
      if (route === "single-call") return write_candidate({ reviewRoot: root, candidate: request }, opts)
      const started = begin({ reviewRoot: root, target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" }, opts)
      if (!started.ok || !("staging_id" in started)) throw new Error(JSON.stringify(started))
      expect(append({ reviewRoot: root, staging_id: started.staging_id, field: "body", text: request.body, part: 0, parts: 1 }, opts)).toMatchObject({ ok: true })
      return finalize({ reviewRoot: root, staging_id: started.staging_id, expected_comments: 0 }, opts)
    }
    const produced = produce()
    expect(produced).toMatchObject({ ok: true })
    const snapshot = join(directory, HEAD_SHA, "candidate.json")
    const first = fs.readFileSync(snapshot)
    expect(produced.ok && "sha256" in produced ? produced.sha256 : undefined).toBe(sha256(first))
    expect(first).toEqual(fs.readFileSync(join(directory, "candidate.json")))
    request.body += " edited"
    expect(produce()).toMatchObject({ ok: true })
    expect(fs.readFileSync(snapshot)).toEqual(fs.readFileSync(join(directory, "candidate.json")))
    expect(fs.readFileSync(snapshot)).not.toEqual(first)
  }))
  test("snapshot symlink and failed snapshot writes withhold candidate success", () => withFixture(({ opts, reviewRoot, reviewPath, outsidePath }) => {
    fs.mkdirSync(join(reviewPath, HEAD_SHA), { recursive: true })
    fs.writeFileSync(outsidePath, "untouched")
    fs.symlinkSync(outsidePath, join(reviewPath, HEAD_SHA, "candidate.json"))
    expect(write_candidate({ reviewRoot, candidate }, opts)).toMatchObject({ ok: false, reason: "symlink-target" })
    expect(fs.readFileSync(outsidePath, "utf8")).toBe("untouched")
  }))
  test.each(["single-call", "staged"])("light %s produces no head snapshot", route => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const call = createPersistExecutor(opts.reviewStateRoot)
    const run = (input: object) => JSON.parse(call({ reviewRoot, ...input }, "corvus-review-light"))
    const request = { ...candidate, comments: [] }
    if (route === "single-call") expect(run({ op: "write_candidate", candidate: request })).toMatchObject({ ok: true })
    else {
      const started = run({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" })
      expect(run({ op: "append", staging_id: started.staging_id, field: "body", text: request.body, part: 0, parts: 1 })).toMatchObject({ ok: true })
      expect(run({ op: "finalize", staging_id: started.staging_id, expected_comments: 0 })).toMatchObject({ ok: true })
    }
    expect(fs.existsSync(join(reviewPath, HEAD_SHA))).toBe(false)
    expect(fs.existsSync(join(reviewPath, ".light", HEAD_SHA))).toBe(false)
    expect(JSON.parse(fs.readFileSync(join(reviewPath, ".light/candidate.json"), "utf8"))).toEqual(request)
  }))
})

describe("review persist light event rail", () => {
  test("single-call, begin and pre-upgrade staged finalize reject light APPROVE before candidate mutation; full staging still allows it", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    const light = (args: object) => JSON.parse(execute({ reviewRoot, ...args }, "corvus-review-light"))
    const approve = { ...candidate, event: "APPROVE" as const }
    const rejected = { ok: false, reason: "artifact-event-not-allowed" } as const
    expect(light({ op: "write_candidate", candidate: approve })).toEqual(rejected)
    expect(light({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "APPROVE" })).toEqual(rejected)
    const classRoot = join(reviewPath, ".light"), target = join(classRoot, "candidate.json")
    expect(fs.existsSync(target)).toBe(false)
    const started = light({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" })
    const session = { staging_id: started.staging_id }
    expect(light({ op: "append", ...session, field: "body", part: 0, parts: 1, text: BODY })).toMatchObject({ ok: true })
    const path = join(classRoot, ".staging/candidate/manifest.json")
    const manifest = JSON.parse(fs.readFileSync(path, "utf8"))
    fs.writeFileSync(path, JSON.stringify({ ...manifest, event: "APPROVE" }))
    const before = fs.readFileSync(path)
    expect(light({ op: "finalize", ...session, expected_comments: 0 })).toEqual(rejected)
    expect(fs.readFileSync(path)).toEqual(before)
    expect(fs.existsSync(target)).toBe(false)
    expect(write_candidate({ reviewRoot: classRoot, candidate: approve }, opts)).toEqual(rejected)
    const full = begin({ reviewRoot, target: "candidate", commit_id: HEAD_SHA, event: "APPROVE" }, opts)
    if (!full.ok || !("staging_id" in full)) throw new Error(JSON.stringify(full))
    expect(append({ reviewRoot, staging_id: full.staging_id, field: "body", part: 0, parts: 1, text: BODY }, opts)).toMatchObject({ ok: true })
    expect(finalize({ reviewRoot, staging_id: full.staging_id, expected_comments: 0 }, opts)).toMatchObject({ ok: true })
    expect(JSON.parse(fs.readFileSync(join(reviewPath, "candidate.json"), "utf8")).event).toBe("APPROVE")
  }))
})

describe("review persist documents", () => {
  test("writes sections and roundtrips the input with frontmatter and a fenced YAML block preserved", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const frontmatterYaml = 'title: "Review"\nlabels:\n  - correctness'
    const yamlBlock = '```yaml\nsummary: |\n  First line\n  ## Not a section\nitems:\n  - "quoted: value"\n```'
    const sections = [
      { heading: "", body: "# Review" },
      { heading: "Summary", body: BODY },
      { heading: "Findings", body: yamlBlock },
    ]
    const result = written(write_document({ reviewRoot, headSha: HEAD_SHA, sections, frontmatterYaml }, opts))

    expect(result.path).toBe(join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md"))
    expect(result.text).toBe(`---\n${frontmatterYaml}\n---\n\n# Review\n\n## Summary\n\n${BODY}\n\n## Findings\n\n${yamlBlock}\n`)
    expectLineLimit(result.text)
    expect(read_document({ reviewRoot, headSha: HEAD_SHA }, opts)).toEqual({
      ok: true, sections, frontmatterYaml, sha256: result.sha256, lines: result.lines,
    })
  }))

  test("wraps a 5,000-character section body without losing its words or delimiters", () => withFixture(({ opts, reviewRoot }) => {
    const body = "word ".repeat(1_000)
    expect(body).toHaveLength(5_000)
    const result = written(write_document({ reviewRoot, headSha: HEAD_SHA, sections: [{ heading: "Summary", body }] }, opts))
    expectLineLimit(result.text)
    const read = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
    expect(read.ok).toBe(true)
    if (!read.ok) throw new Error("Expected document read success")
    expect(read.sections).toHaveLength(1)
    expect(read.sections[0].heading).toBe("Summary")
    expect(read.sections[0].body).toContain("\n")
    expect(read.sections[0].body.replaceAll("\n", "")).toBe(body)
  }))

  test("rejects a 2,500-character unbreakable token without creating the review directory", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    expect(write_document({ reviewRoot, headSha: HEAD_SHA, sections: [{ heading: "Summary", body: "x".repeat(2_500) }] }, opts))
      .toEqual({ ok: false, reason: "unbreakable-line" })
    expect(fs.existsSync(reviewPath)).toBe(false)
  }))

  test("writes an exclusive sibling temp, atomically replaces the document, then hashes final readback", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const input = { reviewRoot, headSha: HEAD_SHA, sections: [{ heading: "Summary", body: "Original" }] }
    const previous = written(write_document(input, opts))
    const path = join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md")
    const events: string[] = []
    let tempPath = ""
    const io: ReviewPersistFs = {
      ...fs,
      writeFileSync(temp, bytes, options) {
        events.push("write")
        tempPath = temp
        expect(dirname(temp)).toBe(dirname(path))
        expect(basename(temp)).toMatch(/^\.REVIEW_DOCUMENT\.md\.[0-9a-f-]+\.tmp$/)
        expect(options).toEqual({ flag: "wx", mode: 0o600 })
        expect(fs.readFileSync(path, "utf8")).toBe(previous.text)
        fs.writeFileSync(temp, bytes, options)
      },
      renameSync(from, to) {
        events.push("rename")
        expect(from).toBe(tempPath)
        expect(to).toBe(path)
        expect(fs.readFileSync(path, "utf8")).toBe(previous.text)
        fs.renameSync(from, to)
      },
      readFileSync(target) {
        events.push("readback")
        expect(target).toBe(path)
        return fs.readFileSync(target)
      },
    }
    const result = written(write_document({ ...input, sections: [{ heading: "Summary", body: BODY }] }, { ...opts, fs: io }))
    expect(result.text).toBe(`## Summary\n\n${BODY}\n`)
    expect(events).toEqual(["write", "rename", "readback"])
    expect(fs.readdirSync(dirname(path))).toEqual(["REVIEW_DOCUMENT.md"])
  }))

  test("rejects same-length readback corruption without returning body text or a digest", () => withFixture(({ opts, reviewRoot }) => {
    let expectedBytes = 0
    const io: ReviewPersistFs = {
      ...fs,
      readFileSync(path) {
        const bytes = Buffer.from(fs.readFileSync(path))
        expectedBytes = bytes.length
        bytes[0] ^= 1
        return bytes
      },
    }
    const result = write_document({ reviewRoot, headSha: HEAD_SHA, sections: [{ heading: "Summary", body: BODY }] }, { ...opts, fs: io })
    expect(result).toEqual({ ok: false, reason: "readback-mismatch", expectedBytes, actualBytes: expectedBytes })
    expect(JSON.stringify(result)).not.toContain(BODY)
  }))
})

describe("light candidate storage", () => {
  test("LOCAL candidates use the same class without a head checkpoint", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const localRoot = reviewRoot.replace(/pr42$/, "local-feature")
    const localPath = reviewPath.replace(/pr42$/, "local-feature")
    expect(JSON.parse(createPersistExecutor(opts.reviewStateRoot)({ op: "write_candidate", reviewRoot: localRoot, candidate }, "corvus-review-light")))
      .toMatchObject({ ok: true, path: join(localPath, ".light/candidate.json") })
    expect(fs.readdirSync(localPath)).toEqual([".light"])
  }))

  test("routes candidate writes and staging to the caller-owned class without full checkpoints", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    const light = (args: object) => JSON.parse(execute({ reviewRoot, ...args }, "corvus-review-light"))
    expect(light({ op: "write_candidate", candidate })).toMatchObject({ ok: true, path: join(reviewPath, ".light/candidate.json") })
    const started = light({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" })
    expect(started.ok).toBe(true)
    expect(fs.existsSync(join(reviewPath, ".light/.staging/candidate/manifest.json"))).toBe(true)
    const session = { staging_id: started.staging_id }
    expect(light({ op: "append", ...session, field: "body", text: BODY, part: 0, parts: 1 })).toMatchObject({ ok: true })
    expect(light({ op: "status", ...session })).toMatchObject({ ok: true })
    expect(light({ op: "finalize", ...session, expected_comments: 0 })).toMatchObject({ ok: true, path: join(reviewPath, ".light/candidate.json") })
    const other = light({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" })
    expect(light({ op: "abort", staging_id: other.staging_id })).toMatchObject({ ok: true })
    expect(fs.readdirSync(reviewPath)).toEqual([".light"])
    expect(fs.existsSync(join(reviewPath, ".light/.staging/candidate"))).toBe(false)
  }))

  test("rejects non-candidate ops, foreign staging and model-selected class roots before mutation", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    for (const args of [
      ...["write_document", "write_input", "write_meta", "write_facts", "read_document", "read_facts"].map(op => ({ op })),
      ...["input", "document"].map(target => ({ op: "begin", target })),
      ...["append", "status", "finalize", "abort"].map(op => ({ op, staging_id: "input:id" })),
    ]) expect(JSON.parse(execute({ reviewRoot, ...args }, "corvus-review-light"))).toEqual({ ok: false, reason: "caller-not-allowed" })
    for (const root of [`${reviewRoot}/.light`, `${reviewRoot}/nested`, `${reviewRoot}\n`, "reviews/legacy__repo__pr42"]) {
      expect(JSON.parse(execute({ op: "write_candidate", reviewRoot: root, candidate }, "corvus-review-light"))).toMatchObject({ ok: false, reason: "path-outside-root" })
    }
    expect(fs.existsSync(reviewPath)).toBe(false)
    const full = JSON.parse(execute({ op: "begin", reviewRoot, target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" }, "corvus-review"))
    expect(full.ok).toBe(true)
    expect(JSON.parse(execute({ op: "abort", reviewRoot, staging_id: full.staging_id }, "corvus-review-light"))).toMatchObject({ ok: false })
    expect(fs.existsSync(join(reviewPath, ".staging/candidate/manifest.json"))).toBe(true)
    expect(JSON.parse(execute({ op: "write_candidate", reviewRoot: `${reviewRoot}/.light`, candidate }, "corvus-review")))
      .toEqual({ ok: false, reason: "path-outside-root" })
  }))

  test("rejects a class symlink rather than writing through it into full state", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    fs.mkdirSync(reviewPath, { recursive: true })
    fs.mkdirSync(join(reviewPath, "full"))
    fs.symlinkSync(join(reviewPath, "full"), join(reviewPath, ".light"))
    expect(JSON.parse(createPersistExecutor(opts.reviewStateRoot)({ op: "write_candidate", reviewRoot, candidate }, "corvus-review-light")))
      .toMatchObject({ ok: false, reason: "path-outside-root" })
    expect(fs.readdirSync(join(reviewPath, "full"))).toEqual([])
  }))
})

function stagingId(result: StagingResult): string {
  expect(result.ok).toBe(true)
  if (!result.ok || !("staging_id" in result)) throw new Error(`Expected staging session, got ${JSON.stringify(result)}`)
  expect(typeof result.staging_id).toBe("string")
  return result.staging_id
}

function saveShapeSection({ opts, reviewRoot }: Pick<Fixture, "opts" | "reviewRoot">, section: { heading: string; body: string }, staged: boolean): WriteResult | StagingResult {
  if (!staged) return write_document({ reviewRoot, headSha: HEAD_SHA, sections: [section] }, opts)
  const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
  const parts = Math.ceil(section.body.length / 700)
  for (let part = 0; part < parts; part++) expect(append({ ...session, index: 0, part, parts,
    ...(part === 0 ? { heading: section.heading } : {}), body: section.body.slice(part * 700, (part + 1) * 700) }, opts)).toMatchObject({ ok: true })
  return finalize(session, opts)
}

describe("review persist document shape warnings", () => {
  for (const staged of [false, true]) for (const malformed of [false, true]) test.each([
    "synthesis_controls", "owner", "repo", "pr_number", "head", "base_sha", "series_round", "coverage_complete", "candidate_sha256",
  ])(`${staged ? "finalize" : "write_document"} saves with invalid-document for ${malformed ? "invalid" : "missing"} %s`, field => withFixture(({ opts, reviewRoot }) => {
    const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot }), controls = document.synthesis_controls
    if (field === "synthesis_controls") {
      if (malformed) Object.assign(document, { synthesis_controls: [] })
      else Reflect.deleteProperty(document, field)
    } else if (field === "head") {
      Reflect.deleteProperty(controls, "code_head"); Reflect.deleteProperty(controls, "head_sha")
      if (malformed) Object.assign(controls, { code_head: "invalid" })
    } else {
      if (!malformed) Reflect.deleteProperty(controls, field)
      else Object.assign(controls, { [field]: field === "series_round" ? 0 : field === "coverage_complete" ? "false" : field === "pr_number" ? "42" : "invalid/value" })
    }
    const section = { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }
    const result = saveShapeSection({ opts, reviewRoot }, section, staged)
    expect(result).toMatchObject({ ok: true, warnings: ["invalid-document"] })
    const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
    if (!saved.ok) throw new Error(JSON.stringify(saved))
    expect(yaml.load(saved.sections[0].body.slice(8, -3))).toEqual({ REVIEW_DOCUMENT: document })
  }))

  for (const staged of [false, true]) test.each(["absent", "matching", "marker head", "marker round", "changed bytes", "invalid JSON", "symlink"])(
    `${staged ? "finalize" : "write_document"} optionally checks an existing head snapshot: %s`, variant => withFixture(({ opts, reviewRoot, reviewPath, outsidePath }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot }), candidate = candidateFor(document, reviewRoot)
      if (variant === "marker head") candidate.body = candidate.body.replace(HEAD_SHA, "b".repeat(40))
      if (variant === "marker round") candidate.body = candidate.body.replace("round=1", "round=2")
      if (variant !== "absent") expect(write_candidate({ reviewRoot, candidate }, opts)).toMatchObject({ ok: true })
      const snapshot = join(reviewPath, HEAD_SHA, "candidate.json")
      if (variant === "invalid JSON") fs.writeFileSync(snapshot, "{")
      if (variant === "changed bytes") fs.appendFileSync(snapshot, " ")
      if (variant === "symlink") {
        fs.writeFileSync(outsidePath, "untouched")
        fs.unlinkSync(snapshot); fs.symlinkSync(outsidePath, snapshot)
      }
      const section = { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }
      const result = saveShapeSection({ opts, reviewRoot }, section, staged)
      expect(result).toMatchObject({ ok: true })
      expect(result.ok ? result.warnings : undefined).toEqual(["absent", "matching"].includes(variant) ? undefined : ["invalid-candidate"])
      if (variant === "symlink") expect(fs.readFileSync(outsidePath, "utf8")).toBe("untouched")
    }),
  )

  for (const staged of [false, true]) test.each([undefined, null, [], {}, { available: "false" }].map(delta => [delta]))(
    `${staged ? "finalize" : "write_document"} warns without blocking malformed delta %j`, delta => withFixture(({ opts, reviewRoot }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot })
      if (delta === undefined) Reflect.deleteProperty(document.review_context, "delta")
      else Object.assign(document.review_context, { delta })
      const section = { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }
      expect(saveShapeSection({ opts, reviewRoot }, section, staged)).toMatchObject({ ok: true, warnings: ["invalid-document"] })
    }),
  )
  test.each([false, true])("a missing checkpoint wrapper is still saved with invalid-document (staged=%s)", staged => withFixture(({ opts, reviewRoot }) => {
    const result = saveShapeSection({ opts, reviewRoot }, { heading: "Summary", body: "Saved prose, not a resumable checkpoint." }, staged)
    expect(result).toMatchObject({ ok: true, warnings: ["invalid-document"] })
    if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
    expect(result.sha256).toBe(sha256(fs.readFileSync(result.path)))
  }))

  for (const staged of [false, true]) test.each(["missing units", "well-formed",
    "findings-free missing units", "findings-free null units", "findings-free array units", "findings-free string units"] as const)(
    `${staged ? "finalize" : "write_document"} saves %s with advisory warnings only`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const findingsFree = scenario.startsWith("findings-free")
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: findingsFree ? [] : [dualFinding("standards", "plain", "correctness")] })
      const missingUnits = scenario === "missing units" || scenario.startsWith("findings-free")
      if (missingUnits) Reflect.deleteProperty(document, "unit_results")
      if (scenario === "findings-free null units") Object.assign(document, { unit_results: null })
      if (scenario === "findings-free array units") Object.assign(document, { unit_results: [] })
      if (scenario === "findings-free string units") Object.assign(document, { unit_results: "external" })
      const section = { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }
      const result = saveShapeSection({ opts, reviewRoot }, section, staged)
      expect(result).toMatchObject({ ok: true, path: join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md") })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      const expected = missingUnits ? ["missing-unit-contributions"] : []
      expect(result.warnings).toEqual(expected.length ? expected : undefined)
      expect(JSON.stringify(result)).not.toContain(BODY)
      const bytes = fs.readFileSync(result.path)
      expect(result.sha256).toBe(sha256(bytes))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      expect(saved.sha256).toBe(result.sha256)
      expect(yaml.load(saved.sections[0].body.slice(8, -3))).toEqual({ REVIEW_DOCUMENT: document })
      // Warnings never become a candidate/freeze prerequisite.
      const candidateResult = write_candidate({ reviewRoot, candidate: candidateFor(document, reviewRoot) }, opts)
      if (!candidateResult.ok) throw new Error(JSON.stringify(candidateResult))
      expect(candidateResult.warnings).toBeUndefined()
      expect(freeze(candidateResult.path, join(reviewPath, "post-request.json"), { reviewStateRoot: opts.reviewStateRoot })).toMatchObject({ ok: true })
      expect(fs.readFileSync(result.path)).toEqual(bytes)
    }),
  )

  for (const staged of [false, true]) test.each(["unit inheritance", "nested unit", "merge log", "ordinary aliases"] as const)(
    `${staged ? "finalize" : "write_document"} preserves %s and warns only for literal merge keys`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: [dualFinding("standards", "plain", "correctness")] })
      const key = tupleKey("plain", "std", "standards", "correctness"), unit = document.unit_results[key]
      Object.assign(document.review_context, { receipt: unit })
      if (scenario === "unit inheritance") Object.assign(document.unit_results, { [key]: { "<<": unit } })
      if (scenario === "nested unit") Object.assign(unit, { evidence: [{ "<<": { coverage_mode: "full" } }] })
      if (scenario === "merge log") Object.assign(document, { merge_log: [{ "<<": { gaps: [] } }] })
      const source = yaml.dump({ REVIEW_DOCUMENT: document }).replace(/^(\s*)'<<':/gm, "$1<<:")
      const result = saveShapeSection({ opts, reviewRoot }, { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${source}\`\`\`` }, staged)
      expect(result).toMatchObject({ ok: true, path: join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md") })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      expect(result.warnings).toEqual(["ordinary aliases", "merge log"].includes(scenario) ? undefined : ["invalid-unit-contributions"])
      const bytes = fs.readFileSync(result.path)
      expect(result.sha256).toBe(sha256(bytes))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      const decoded = yaml.load(saved.sections[0].body.slice(8, -3), { schema: yaml.JSON_SCHEMA }) as { REVIEW_DOCUMENT: typeof document }
      expect(decoded.REVIEW_DOCUMENT).toEqual(document)
      if (scenario === "unit inheritance") {
        expect(Object.hasOwn(decoded.REVIEW_DOCUMENT.unit_results[key], "status")).toBe(false)
        expect(Object.hasOwn(decoded.REVIEW_DOCUMENT.unit_results[key], "<<")).toBe(true)
      }
      if (scenario === "ordinary aliases") {
        expect(source).toMatch(/&ref_[0-9]+/)
        expect(source).toMatch(/\*ref_[0-9]+/)
        expect((decoded.REVIEW_DOCUMENT.review_context as Record<string, unknown>).receipt).toBe(decoded.REVIEW_DOCUMENT.unit_results[key])
      }
      const produced = write_candidate({ reviewRoot, candidate: candidateFor(document, reviewRoot) }, opts)
      if (!produced.ok) throw new Error(JSON.stringify(produced))
      expect(produced.warnings).toBeUndefined()
      expect(freeze(produced.path, join(reviewPath, "post-request.json"), { reviewStateRoot: opts.reviewStateRoot })).toMatchObject({ ok: true })
      expect(fs.readFileSync(result.path)).toEqual(bytes)
    }),
  )

  for (const staged of [false, true]) test.each(["document-identity-mismatch", "invalid-document", "invalid-unit-contributions"] as const)(
    `${staged ? "finalize" : "write_document"} saves while reporting the full offline diagnostic %s`, expected => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: [dualFinding("standards", "plain", "correctness")] })
      if (expected === "document-identity-mismatch") document.synthesis_controls.code_head = "b".repeat(40)
      if (expected === "invalid-document") document.action = "unknown"
      if (expected === "invalid-unit-contributions") Object.assign(Object.values(document.unit_results)[0], { status: "unknown" })
      const source = yaml.dump({ REVIEW_DOCUMENT: document })
      const result = saveShapeSection({ opts, reviewRoot }, { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${source}\`\`\`` }, staged)
      expect(result).toMatchObject({ ok: true, warnings: [expected === "document-identity-mismatch" ? "invalid-document" : expected] })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      expect(result.sha256).toBe(sha256(fs.readFileSync(result.path)))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      expect(yaml.load(saved.sections[0].body.slice(8, -3), { schema: yaml.JSON_SCHEMA })).toEqual({ REVIEW_DOCUMENT: document })
      const produced = write_candidate({ reviewRoot, candidate: candidateFor(document, reviewRoot) }, opts)
      if (!produced.ok) throw new Error(JSON.stringify(produced))
      expect(freeze(produced.path, join(reviewPath, "post-request.json"), { reviewStateRoot: opts.reviewStateRoot })).toMatchObject({ ok: true })
    }),
  )
})

describe("parent-only unit plan metadata", () => {
  test.each(["valid", "empty", "nonarray", "wrong arity", "bad pass", "bad unit", "bad axis", "bad dimension", "duplicate", "missing key", "extra key", "nonrecord meta"] as const)(
    "write_meta validates unit-plan.yaml %s before mutation", scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      let plan: unknown = [["plain", "std", "standards", "correctness"], ["v3", "q001", "spec", "correctness"]]
      if (scenario === "empty") plan = []
      if (scenario === "nonarray") plan = {}
      if (scenario === "wrong arity") plan = [["plain", "std", "standards"]]
      if (scenario === "bad pass") plan = [["unknown", "std", "standards", "correctness"]]
      if (scenario === "bad unit") plan = [["plain", "m001", "standards", "correctness"]]
      if (scenario === "bad axis") plan = [["plain", "std", "unknown", "correctness"]]
      if (scenario === "bad dimension") plan = [["plain", "std", "standards", "unknown"]]
      if (scenario === "duplicate") plan = [["plain", "std", "standards", "correctness"], ["plain", "std", "standards", "correctness"]]
      let meta: unknown = { unit_plan: plan }
      if (scenario === "missing key") meta = {}
      if (scenario === "extra key") meta = { unit_plan: plan, head_sha: HEAD_SHA }
      if (scenario === "nonrecord meta") meta = []
      const execute = createPersistExecutor(opts.reviewStateRoot)
      const result = JSON.parse(execute({ op: "write_meta", reviewRoot, headSha: HEAD_SHA, name: "unit-plan.yaml", meta }, "corvus-review-auto"))
      if (scenario === "valid" || scenario === "empty") {
        expect(result).toMatchObject({ ok: true, path: join(reviewPath, HEAD_SHA, "unit-plan.yaml") })
        const bytes = fs.readFileSync(result.path)
        expect(result.sha256).toBe(sha256(bytes))
        expect(yaml.load(bytes.toString("utf8"), { schema: yaml.JSON_SCHEMA })).toEqual({ unit_plan: plan })
      } else {
        const diagnostics: Record<string, object> = {
          nonarray: { index: -1, field: "meta", value: plan, expected: "unit_plan must be an array of four-entry tuples" },
          "wrong arity": { index: 0, field: "meta", value: (plan as unknown[])[0], expected: "unit_plan row must be [pass_style, unit_id, axis, dimension]" },
          "bad pass": { index: 0, field: "unit_plan[0][0]", value: "unknown", expected: "plain | v3" },
          "bad unit": { index: 0, field: "unit_plan[0][1]", value: "m001", expected: "std | sec" },
          "bad axis": { index: 0, field: "unit_plan[0][2]", value: "unknown", expected: "standards | spec" },
          "bad dimension": { index: 0, field: "unit_plan[0][3]", value: "unknown", expected: "architecture | correctness | conventions | security" },
          duplicate: { index: 1, field: "meta", value: (plan as unknown[])[1], expected: "unit_plan tuples must be unique" },
          "missing key": { index: -1, field: "meta", value: meta, expected: "object with only unit_plan" },
          "extra key": { index: -1, field: "meta", value: { head_sha: HEAD_SHA }, expected: "object with only unit_plan" },
          "nonrecord meta": { index: -1, field: "meta", value: meta, expected: "object with only unit_plan" },
        }
        expect(result).toEqual({ ok: false, reason: "invalid-field", ...diagnostics[scenario] })
        expect(fs.existsSync(reviewPath)).toBe(false)
      }
      expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
    }),
  )

  test("accepts every numbered b/x/i unit, preserves the first diagnostic, and bounds offending values", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    const write = (meta: unknown) => JSON.parse(execute({ op: "write_meta", reviewRoot, headSha: HEAD_SHA, name: "unit-plan.yaml", meta }))
    const plan = ["b", "x", "i"].flatMap(prefix => ["001", "002", "004", "1000"].map(n => ["v3", prefix + n, "standards", "correctness"]))
    expect(write({ unit_plan: plan })).toMatchObject({ ok: true })
    const before = fs.readFileSync(join(reviewPath, HEAD_SHA, "unit-plan.yaml"))
    for (const bad of ["b01", "x2", "i002x", "h001"]) {
      expect(write({ unit_plan: [plan[0], ["v3", bad, "wrong", "wrong"]] })).toEqual({
        ok: false, reason: "invalid-field", index: 1, field: "unit_plan[1][1]", value: bad,
        expected: "m/q/c/k/b/t/x/i plus 3+ digits, or security",
      })
    }
    expect(write({ unit_plan: [null] })).toEqual({ ok: false, reason: "invalid-field", index: 0, field: "meta", value: null, expected: "unit_plan row must be [pass_style, unit_id, axis, dimension]" })
    const bad = "bad".repeat(1000), preview = JSON.stringify(bad).slice(0, 255) + "…"
    expect(write({ unit_plan: [["v3", bad, "standards", "correctness"]] })).toEqual({
      ok: false, reason: "invalid-field", index: 0, field: "unit_plan[0][1]", value: preview, expected: "m/q/c/k/b/t/x/i plus 3+ digits, or security",
    })
    const extra = write({ unit_plan: plan, limitations: [bad] })
    expect(extra).toEqual({ ok: false, reason: "invalid-field", index: -1, field: "meta", value: JSON.stringify({ limitations: [bad] }).slice(0, 255) + "…", expected: "object with only unit_plan" })
    expect(extra.value).toHaveLength(256)
    expect(fs.readFileSync(join(reviewPath, HEAD_SHA, "unit-plan.yaml"))).toEqual(before)
  }))

  test("writing the parent-only plan leaves the shared input and default metadata byte-identical", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const input = written(write_input({ reviewRoot, input: { head_sha: HEAD_SHA, files: [] } }, opts))
    const metadata = written(write_meta({ reviewRoot, headSha: HEAD_SHA, meta: { posted: false } }, opts))
    const plan = [["plain", "std", "standards", "correctness"]]
    const result = written(write_meta({ reviewRoot, headSha: HEAD_SHA, name: "unit-plan.yaml", meta: { unit_plan: plan } }, opts))
    expect(result.path).toBe(join(reviewPath, HEAD_SHA, "unit-plan.yaml"))
    expect(fs.readFileSync(input.path, "utf8")).toBe(input.text)
    expect(fs.readFileSync(metadata.path, "utf8")).toBe(metadata.text)
    expect(JSON.parse(input.text)).not.toHaveProperty("unit_plan")
  }))

  for (const staged of [false, true]) test.each(["valid", "malformed"] as const)(
    `${staged ? "finalize" : "write_input"} treats legacy unit_plan as an ordinary schema-open input key (%s)`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const plan = scenario === "valid" ? [["plain", "std", "standards", "correctness"]] : { legacy: "not a tuple list" }
      const input = { head_sha: HEAD_SHA, unit_plan: plan, unknown_source_key: true }
      let result: WriteResult | StagingResult
      if (staged) {
        const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
        for (const [key, value] of Object.entries(input)) expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: true })
        result = finalize({ ...session, expected_keys: Object.keys(input) }, opts)
      } else result = write_input({ reviewRoot, input }, opts)
      expect(result).toMatchObject({ ok: true })
      expect(JSON.parse(fs.readFileSync(join(reviewPath, "review-input.json"), "utf8"))).toEqual(input)
      expect(JSON.parse(createPersistExecutor(opts.reviewStateRoot)({ op: "write_input", reviewRoot, input: {}, unit_plan: plan })))
        .toEqual({ ok: false, reason: "invalid-arguments" })
    }),
  )
})

describe("review persist staging", () => {
  test.each(["document", "input", "candidate"] as const)("status and abort truthfully summarize zero and partial %s staging", target => withFixture(({ opts, reviewRoot }) => {
    const start = () => ({ reviewRoot, staging_id: stagingId(begin({ reviewRoot, target,
      ...(target === "document" ? { headSha: HEAD_SHA, expected_sections: 2 } : target === "candidate" ? { commit_id: HEAD_SHA, event: "COMMENT" } : {}),
    }, opts)) })
    const empty = start(), missing = target === "document" ? [{ index: 0 }, { index: 1 }] : target === "candidate" ? [{ key: "body" }] : []
    const summary = { ok: true, staging_id: empty.staging_id, target, appended_parts: 0, missing }
    expect(status(empty, opts)).toEqual({ ...summary, received: [] })
    expect(abort(empty, opts)).toEqual(summary)
    const session = start()
    const fields = target === "document" ? { index: 0, body: "first" } : target === "input" ? { key: "description", value: "first" } : { field: "body", text: "first" }
    expect(append({ ...session, ...fields, part: 0, parts: 3 }, opts)).toMatchObject({ ok: true })
    const gaps = target === "document" ? [{ index: 0, parts: [1, 2] }, { index: 1 }]
      : [{ key: target === "input" ? "description" : "body", parts: [1, 2] }]
    expect(status(session, opts)).toMatchObject({ target, appended_parts: 1, missing: gaps })
    expect(abort(session, opts)).toEqual({ ok: true, staging_id: session.staging_id, target, appended_parts: 1, missing: gaps })
    expect(status(session, opts)).toEqual({ ok: false, reason: "unknown-staging" })
  }))

  test("a rejected first append leaves zero staged receipts, not evidence that append was never attempted", () => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    expect(append({ ...session, index: 0, body: "x".repeat(6001) }, opts)).toEqual({ ok: false, reason: "chunk-too-large", length: 6001 })
    expect(abort(session, opts)).toEqual({ ok: true, staging_id: session.staging_id, target: "document", appended_parts: 0, missing: [{ index: 0 }] })
  }))

  test("finalizes byte-identically to a single document write and roundtrips sections", () => withFixture(({ opts, reviewRoot }) => {
    const frontmatterYaml = 'title: "Staged review"'
    const sections = [{ heading: "", body: "# Review 👍" }, { heading: "Findings", body: "```yaml\nitems:\n  - verified\n```" }]
    const direct = written(write_document({ reviewRoot, headSha: HEAD_SHA, sections, frontmatterYaml }, opts))
    const bytes = fs.readFileSync(direct.path)
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 2, frontmatterYaml }, opts)) }
    for (const index of [1, 0]) expect(append({ ...session, index, ...sections[index] }, opts)).toMatchObject({ ok: true })
    expect(finalize(session, opts)).toMatchObject({ ok: true, path: direct.path, sha256: direct.sha256, bytes: bytes.length, sections: 2, parts: 2 })
    expect(fs.readFileSync(direct.path)).toEqual(bytes)
    expect(read_document({ reviewRoot, headSha: HEAD_SHA }, opts)).toEqual({ ok: true, sections, frontmatterYaml, sha256: direct.sha256, lines: direct.lines })
  }))

  test("concatenates section parts in numeric order without inserting delimiters", () => withFixture(({ opts, reviewRoot }) => {
    const bodies = ["Before\n```ya", "ml\nvalue: 👍\n", "```\nAfter"]
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    for (const part of [2, 0, 1]) expect(append({ ...session, index: 0, heading: "Summary", part, parts: 3, body: bodies[part] }, opts)).toMatchObject({ ok: true })
    expect(finalize(session, opts)).toMatchObject({ ok: true, sections: 1, parts: 3 })
    expect(read_document({ reviewRoot, headSha: HEAD_SHA }, opts)).toMatchObject({ ok: true, sections: [{ heading: "Summary", body: bodies.join("") }] })
  }))

  test.each(["document", "input"] as const)("rejects an oversized %s chunk without changing staging", target => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target, ...(target === "document" ? { headSha: HEAD_SHA, expected_sections: 1 } : {}) }, opts)) }
    const chunk = (length: number) => target === "document" ? { index: 0, body: "x".repeat(length) } : { key: "body", value: "x".repeat(length - 2) }
    expect(append({ ...session, ...chunk(6_000) }, opts)).toMatchObject({ ok: true })
    const before = status(session, opts)
    expect(append({ ...session, ...chunk(6_001) }, opts)).toEqual({ ok: false, reason: "chunk-too-large", length: 6_001 })
    expect(status(session, opts)).toEqual(before)
  }))

  test("reports a missing part on finalize and preserves the existing document bytes", () => withFixture(({ opts, reviewRoot }) => {
    const previous = written(write_document({ reviewRoot, headSha: HEAD_SHA, sections: [{ heading: "Summary", body: "Existing review 👍" }] }, opts))
    const bytes = fs.readFileSync(previous.path)
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    expect(append({ ...session, index: 0, heading: "Summary", part: 0, parts: 2, body: "Replacement" }, opts)).toMatchObject({ ok: true })
    expect(finalize(session, opts)).toEqual({ ok: false, reason: "incomplete-staging", missing: [{ index: 0, parts: [1] }], unexpected: [] })
    expect(fs.readFileSync(previous.path)).toEqual(bytes)
  }))

  test("re-appending the same part replaces rather than duplicates it", () => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    for (const body of ["Old", "Replacement", "Replacement"]) expect(append({ ...session, index: 0, heading: "Summary", body }, opts)).toMatchObject({ ok: true })
    expect(status(session, opts)).toMatchObject({ ok: true, target: "document", appended_parts: 1, received: [expect.objectContaining({ index: 0, part: 0, parts: 1 })], missing: [] })
    expect(finalize(session, opts)).toMatchObject({ ok: true, parts: 1 })
    expect(read_document({ reviewRoot, headSha: HEAD_SHA }, opts)).toMatchObject({ ok: true, sections: [{ heading: "Summary", body: "Replacement" }] })
  }))

  test("abort removes the staging session and its parts without creating a document", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    expect(append({ ...session, index: 0, heading: "Summary", body: "Unfinished" }, opts)).toMatchObject({ ok: true })
    const directory = join(reviewPath, HEAD_SHA, ".staging", "document")
    expect(fs.existsSync(directory)).toBe(true)
    expect(abort(session, opts)).toEqual({ ok: true, staging_id: session.staging_id, target: "document", appended_parts: 1, missing: [] })
    expect(fs.existsSync(directory)).toBe(false)
    expect(status(session, opts)).toEqual({ ok: false, reason: "unknown-staging" })
    expect(fs.existsSync(join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md"))).toBe(false)
  }))

  test("merges string, array and object input parts identically to a single write", () => withFixture(({ opts, reviewRoot }) => {
    const input = { description: "word ".repeat(400) + "end 👍", files: [{ path: "a.ts" }, { path: "b.ts" }], metadata: { first: true, second: 2 } }
    const direct = written(write_input({ reviewRoot, input }, opts))
    const bytes = fs.readFileSync(direct.path)
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    const chunks = [
      { key: "description", values: ["word ".repeat(400), "end 👍"] },
      { key: "files", values: [[{ path: "a.ts" }], [{ path: "b.ts" }]] },
      { key: "metadata", values: [{ first: true }, { second: 2 }] },
    ]
    for (const { key, values } of chunks) for (const part of [1, 0]) {
      expect(append({ ...session, key, part, parts: 2, value: values[part] }, opts)).toMatchObject({ ok: true })
    }
    expect(finalize({ ...session, expected_keys: Object.keys(input) }, opts)).toMatchObject({ ok: true, path: direct.path, sha256: direct.sha256, keys: Object.keys(input), parts: 6 })
    expect(fs.readFileSync(direct.path)).toEqual(bytes)
  }))

  test("roundtrips a nested path split and repeated object string keys in part order", () => withFixture(({ opts, reviewRoot }) => {
    const patch = "line 👍\n".repeat(900)
    const input = { file_map: { "src/a.ts": { patch, labels: ["a", "b"], note: "firstlast" } } }
    const direct = written(write_input({ reviewRoot, input }, opts))
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    const parts = [
      { value: { "src/a.ts": { labels: ["a"], note: "first" } } },
      { path: ["src/a.ts", "patch"], chunk: patch.slice(0, 3500) },
      { path: ["src/a.ts", "patch"], chunk: patch.slice(3500) },
      { value: { "src/a.ts": { labels: ["b"], note: "last" } } },
    ]
    for (const part of [3, 2, 1, 0]) expect(append({ ...session, key: "file_map", part, parts: parts.length, ...parts[part] }, opts)).toMatchObject({ ok: true })
    const result = finalize({ ...session, expected_keys: ["file_map"] }, opts)
    expect(result).toMatchObject({ ok: true })
    expect(JSON.parse(fs.readFileSync(direct.path, "utf8"))).toEqual(JSON.parse(direct.text))
  }))

  test("rejects conflicting non-string scalars without replacing an input checkpoint", () => withFixture(({ opts, reviewRoot }) => {
    const direct = written(write_input({ reviewRoot, input: { metadata: { count: 1 } } }, opts))
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "metadata", part: 0, parts: 2, value: { count: 1 } }, opts)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "metadata", part: 1, parts: 2, value: { count: 2 } }, opts)).toEqual({ ok: false, reason: "merge-conflict" })
    expect(fs.readFileSync(direct.path, "utf8")).toBe(direct.text)
  }))

  test("status lists received parts, missing parts and missing sections", () => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 3 }, opts)) }
    expect(append({ ...session, index: 1, part: 1, parts: 3, body: "Middle" }, opts)).toMatchObject({ ok: true })
    expect(append({ ...session, index: 0, heading: "Summary", body: "Complete" }, opts)).toMatchObject({ ok: true })
    expect(status(session, opts)).toMatchObject({ ok: true, staging_id: session.staging_id,
      received: [{ index: 1, part: 1, parts: 3, bytes: 6, sha256: sha256(Buffer.from("Middle")) }, { index: 0, part: 0, parts: 1 }],
      missing: [{ index: 1, parts: [0, 2] }, { index: 2 }],
    })
  }))

  test("rejects top-level chunk-field collisions on the append that creates them, in either order", () => withFixture(({ opts, reviewRoot }) => {
    const long = "word ".repeat(400)
    const pairs: Array<[[string, unknown], [string, unknown]]> = [
      [["description", long], ["description_chunks", ["a"]]],
      [["diff_hunks", ["@@ -1 +1 @@\n"]], ["hunk_lines", ["a"]]],
      [["diff_hunks", ["@@ -1 +1 @@\n"]], ["hunks", "@@ -2 +2 @@\n"]],
    ]
    for (const pair of pairs) for (const [first, second] of [pair, [pair[1], pair[0]]]) {
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      expect(append({ ...session, key: "unrelated", value: "x" }, opts)).toMatchObject({ ok: true })
      expect(append({ ...session, key: first[0], value: first[1] }, opts)).toMatchObject({ ok: true })
      expect(append({ ...session, key: second[0], value: second[1] }, opts)).toEqual({ ok: false, reason: "chunk-field-collision" })
    }
  }))

  test("accepts a non-hunk diff_hunks value beside hunk_lines and finalizes like a single write", () => withFixture(({ opts, reviewRoot }) => {
    const input = { diff_hunks: 42, hunk_lines: ["a"] }
    const direct = written(write_input({ reviewRoot, input }, opts))
    for (const order of [["diff_hunks", "hunk_lines"], ["hunk_lines", "diff_hunks"]] as const) {
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      for (const key of order) expect(append({ ...session, key, value: input[key] }, opts)).toMatchObject({ ok: true })
      expect(finalize({ ...session, expected_keys: [...order] }, opts)).toMatchObject({ ok: true })
      expect(JSON.parse(fs.readFileSync(direct.path, "utf8"))).toEqual(JSON.parse(direct.text))
    }
  }))

  test("append reads only the appended key's parts and possible colliders, not untouched siblings", () => withFixture(({ opts, reviewRoot }) => {
    const writtenPaths = new Set<string>()
    const priorReads: string[] = []
    const io: ReviewPersistFs = {
      ...fs,
      renameSync(oldPath: string, newPath: string) {
        fs.renameSync(oldPath, newPath)
        if (newPath.endsWith(".part")) writtenPaths.add(newPath)
      },
      readFileSync(path: string) {
        const bytes = fs.readFileSync(path)
        if (path.endsWith(".part") && !writtenPaths.has(path)) priorReads.push(bytes.toString("utf8"))
        return bytes
      },
    }
    const counted = { ...opts, fs: io }
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, counted)) }
    for (let key = 0; key < 5; key++) expect(append({ ...session, key: `sibling${key}`, value: `sibling ${key}` }, counted)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "notes", part: 0, parts: 2, value: "first " }, counted)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "description", value: "kept" }, counted)).toMatchObject({ ok: true })
    writtenPaths.clear()
    priorReads.length = 0
    expect(append({ ...session, key: "notes", part: 1, parts: 2, value: "second" }, counted)).toMatchObject({ ok: true })
    expect(priorReads).toEqual(['"first "'])
    writtenPaths.clear()
    priorReads.length = 0
    expect(append({ ...session, key: "description_chunks", value: ["a"] }, counted)).toMatchObject({ ok: true })
    expect(priorReads).toEqual(['"kept"'])
    expect(finalize({ ...session, expected_keys: ["sibling0", "sibling1", "sibling2", "sibling3", "sibling4", "notes", "description", "description_chunks"] }, counted))
      .toMatchObject({ ok: true })
  }))
})

type CandidateSession = { reviewRoot: string; staging_id: string }
function beginCandidate(request: CandidateRequest, { reviewRoot, opts }: Fixture): CandidateSession {
  return { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "candidate", commit_id: request.commit_id, event: request.event }, opts)) }
}

function appendCandidate(session: CandidateSession, fields: Record<string, unknown>, opts: PersistOptions): StagingResult {
  const appendArgs = { op: "append", ...session, ...fields }
  // The workflow bound covers the entire call, not just the unescaped text.
  expect(JSON.stringify(appendArgs).length).toBeLessThanOrEqual(6_000)
  return JSON.parse(createPersistExecutor(opts.reviewStateRoot)(appendArgs))
}

function roundtripStagedCandidate(request: CandidateRequest, fixture: Fixture) {
  const { opts, reviewRoot, reviewPath } = fixture
  const direct = written(write_candidate({ reviewRoot, candidate: request }, opts))
  const bytes = fs.readFileSync(direct.path)
  fs.unlinkSync(direct.path)
  const session = beginCandidate(request, fixture)
  const stringParts = (field: "path" | "body", text: string, comment?: number, anchor?: Omit<CandidateRequest["comments"][number], "path" | "body">) => {
    // At most 6 escaped characters per UTF-16 unit: 700 units cost <=4,200,
    // leaving room for the envelope; appendCandidate asserts the actual total.
    const chunks = Array.from({ length: Math.max(1, Math.ceil(text.length / 700)) }, (_, part) => text.slice(part * 700, (part + 1) * 700))
    const order = [0, ...chunks.slice(1).map((_, index) => index + 1).reverse()]
    for (const part of order) expect(appendCandidate(session, {
      field, text: chunks[part], part, parts: chunks.length,
      ...(comment !== undefined ? { comment } : {}), ...(anchor && part === 0 ? { anchor } : {}),
    }, opts)).toMatchObject({ ok: true })
  }
  stringParts("body", request.body)
  // Arrival order deliberately differs from the declared numeric comment order.
  for (let comment = request.comments.length - 1; comment >= 0; comment--) {
    const { path, body, ...anchor } = request.comments[comment]
    stringParts("path", path, comment, anchor)
    stringParts("body", body, comment)
  }
  expect(fs.existsSync(join(reviewPath, request.commit_id, "REVIEW_DOCUMENT.md"))).toBe(false)
  const finalized = finalize({ ...session, expected_comments: request.comments.length }, opts)
  if (!finalized.ok || !("path" in finalized)) throw new Error(`Expected finalized candidate, got ${JSON.stringify(finalized)}`)
  const result = written(finalized)
  expect(result.path).toBe(direct.path)
  expect(result.sha256).toBe(direct.sha256)
  expect(fs.readFileSync(result.path)).toEqual(bytes)
  expect(JSON.parse(result.text)).toEqual(request)
  expect(fs.existsSync(join(reviewPath, ".staging", "candidate"))).toBe(false)
  return result
}

describe("review persist candidate staging", () => {
  test.each(["single-call", "staged"])("labelled checkpoint → stripped %s candidate → unchanged frozen preview preserves identities and anchors", route => withFixture(fixture => {
    const { opts, reviewRoot, reviewPath, workspace } = fixture
    const findings = [dualFinding("standards", "plain", "correctness"), dualFinding("spec", "v3", "correctness"), dualFinding("spec", "plain", "correctness")]
    const identity = (index: number) => `**minor** (${findings[index].axis}/correctness, ${findings[index].id}): Validate the input`
    const marker = `<!-- corvus-review v2 path=${reviewRoot} head=${HEAD_SHA} round=1 -->`
    const fence = `\`\`\`typescript\n${findings[0].body}\n\`\`\``
    const midline = `Literal evidence: ${findings[1].body}`
    const reviewBody = `${marker}\n## Standards\n${identity(0)}\n${findings[0].body}\n${fence}\n${midline}\n## Spec\nSee inline findings.`
    const comments = findings.slice(1).map((item, index) => ({ finding_id: item.id, axis: item.axis, dimension: item.dimension,
      path: item.file, line: 9 + index, start_line: 7 + index, side: "RIGHT" as const, body: `${identity(index + 1)}\n${item.body}` }))
    const document = { ...dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings }), review_body: reviewBody,
      inline_comments: comments.map(({ body: _body, ...anchor }) => anchor) }
    const section = `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\``
    const docSession = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "document", headSha: HEAD_SHA, expected_sections: 1 }, opts)) }
    const parts = Math.ceil(section.length / 700)
    for (let part = 0; part < parts; part++) expect(append({ ...docSession, index: 0, part, parts,
      ...(part === 0 ? { heading: "REVIEW_DOCUMENT" } : {}), body: section.slice(part * 700, (part + 1) * 700) }, opts)).toMatchObject({ ok: true })
    expect(finalize({ ...docSession, expected_sections: 1 }, opts)).toMatchObject({ ok: true })
    const checkpoint = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
    if (!checkpoint.ok) throw new Error(JSON.stringify(checkpoint))
    const decoded = (yaml.load(checkpoint.sections[0].body.slice(8, -3)) as { REVIEW_DOCUMENT: typeof document }).REVIEW_DOCUMENT
    expect(decoded).toEqual(document)
    const checkpointBytes = fs.readFileSync(join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md"))
    const request: CandidateRequest = { commit_id: HEAD_SHA, event: "COMMENT", body: decoded.review_body,
      comments: decoded.inline_comments.map(({ path, line, start_line, side, finding_id }) => ({ path, line, start_line, side, start_side: side,
        body: comments.find(comment => comment.finding_id === finding_id)!.body })) }
    const expected: CandidateRequest = { ...request,
      body: `${marker}\n## Standards\n${identity(0)}\nEvidence of the defect.\n${fence}\n${midline}\n## Spec\nSee inline findings.`,
      comments: request.comments.map((comment, index) => ({ ...comment, body: `${identity(index + 1)}\nEvidence of the defect.` })) }
    let result: WriteResult | StagingResult
    if (route === "single-call") {
      expect(JSON.stringify({ op: "write_candidate", reviewRoot, candidate: request }).length).toBeLessThanOrEqual(6000)
      result = write_candidate({ reviewRoot, candidate: request }, opts)
    } else {
      const session = beginCandidate(request, fixture)
      const stage = (field: "body" | "path", text: string, comment?: number, anchor?: object) => {
        // Split prefixes and fences across parts to require whole-body reassembly before projection.
        const parts = Math.ceil(text.length / 17)
        for (let part = 0; part < parts; part++) expect(appendCandidate(session, { field, text: text.slice(part * 17, (part + 1) * 17), part, parts,
          ...(comment === undefined ? {} : { comment }), ...(part === 0 && anchor ? { anchor } : {}) }, opts)).toMatchObject({ ok: true })
      }
      stage("body", request.body)
      for (const comment of [1, 0]) {
        const { path, body, ...anchor } = request.comments[comment]
        stage("path", path, comment, anchor); stage("body", body, comment)
      }
      result = finalize({ ...session, expected_comments: request.comments.length }, opts)
    }
    if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
    const bytes = fs.readFileSync(result.path)
    expect(JSON.parse(bytes.toString("utf8"))).toEqual(expected) // mapping oracle, independent of the strip helper
    const payload = createReviewToolExecutors(workspace).payload
    const measured = JSON.parse(payload({ op: "measure", candidatePath: result.path }))
    expect(measured).toMatchObject({ ok: true, sha256: result.sha256 })
    const frozen = JSON.parse(payload({ op: "freeze", candidatePath: result.path, artifactPath: join(reviewPath, "post-request.json") }))
    expect(frozen).toMatchObject({ ok: true, fitted: false, sha256: result.sha256 })
    const shown = JSON.parse(payload({ op: "preview", artifactPath: frozen.artifactPath, expectedSha256: frozen.sha256 }))
    expect(shown).toMatchObject({ ok: true, ...expected, sha256: frozen.sha256 })
    expect(fs.readFileSync(frozen.artifactPath)).toEqual(bytes)
    expect(fs.readFileSync(join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md"))).toEqual(checkpointBytes)
    expect(findings[0].body).toStartWith("[pass:plain][unit:whole_diff:std]")
  }))

  test.each(["single-call", "staged"])("light %s provenance bodies retain exact canonical bytes through preview", route => withFixture(({ opts, reviewRoot, reviewPath, workspace }) => {
    const persist = createPersistExecutor(opts.reviewStateRoot)
    const call = (args: object) => JSON.parse(persist({ reviewRoot, ...args }, "corvus-review-light"))
    const labelled = { ...candidate, body: "[pass:plain][unit:whole_diff:std] Review\r\n", comments: [
      { ...candidate.comments[0], body: "[pass:v3][unit:module:m001][tier:production] Inline" }] }
    let result
    if (route === "single-call") result = call({ op: "write_candidate", candidate: labelled })
    else {
      const started = call({ op: "begin", target: "candidate", commit_id: HEAD_SHA, event: "COMMENT" })
      for (const fields of [{ field: "body", text: labelled.body },
        { comment: 0, field: "path", text: labelled.comments[0].path, anchor: { line: 10, side: "RIGHT" } },
        { comment: 0, field: "body", text: labelled.comments[0].body }]) {
        expect(call({ op: "append", staging_id: started.staging_id, part: 0, parts: 1, ...fields })).toMatchObject({ ok: true })
      }
      result = call({ op: "finalize", staging_id: started.staging_id, expected_comments: 1 })
    }
    expect(result.ok).toBe(true)
    const bytes = Buffer.from(JSON.stringify(labelled, null, 2) + "\n")
    expect(fs.readFileSync(result.path)).toEqual(bytes)
    expect(result.sha256).toBe(sha256(bytes))
    const payload = createReviewToolExecutors(workspace).payload
    const frozen = JSON.parse(payload({ op: "freeze", candidatePath: result.path, artifactPath: join(reviewPath, ".light/post-request.json") }, "corvus-review-light"))
    expect(frozen).toMatchObject({ ok: true, fitted: false, sha256: result.sha256 })
    expect(JSON.parse(payload({ op: "preview", artifactPath: frozen.artifactPath, expectedSha256: frozen.sha256 }, "corvus-review-light")))
      .toMatchObject({ ok: true, ...labelled })
    expect(fs.readFileSync(frozen.artifactPath)).toEqual(bytes)
  }))

  test("stages an oversized body without a document checkpoint, writes canonical bytes, then freeze fits", () => withFixture(fixture => {
    const request = { ...candidate, body: "Summary " + "x".repeat(30_000), comments: [] }
    const result = roundtripStagedCandidate(request, fixture)
    expect(fs.existsSync(join(fixture.reviewPath, HEAD_SHA, "candidate.json"))).toBe(true)
    expect(fs.existsSync(join(fixture.reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md"))).toBe(false)
    expect(freeze(result.path, join(fixture.reviewPath, "artifact.json"), { reviewStateRoot: fixture.opts.reviewStateRoot }))
      .toMatchObject({ ok: true, fitted: true, omitted: { comments: 0, findings: 0 } })
  }, true))

  test("stages an oversized inline body with its range anchor and comment position preserved", () => withFixture(fixture => {
    const oversized = { path: "src/range.ts", line: 20, side: "LEFT" as const, start_line: 12, start_side: "LEFT" as const, body: "inline 👍\r\n".repeat(1_000) }
    const request = { ...candidate, event: "REQUEST_CHANGES" as const, comments: [candidate.comments[0], oversized, { ...candidate.comments[0], line: 40 }] }
    expect(oversized.body.length).toBeGreaterThan(4_000)
    roundtripStagedCandidate(request, fixture)
  }))

  test("stages a 4,000-quote comment body with every serialized append within 6,000 characters", () => withFixture(fixture => {
    const body = '"'.repeat(4_000)
    expect(body).toHaveLength(4_000)
    expect(JSON.stringify(body).length).toBeGreaterThan(6_000)
    roundtripStagedCandidate({ ...candidate, comments: [{ ...candidate.comments[0], body }] }, fixture)
  }))

  test("stages a quoted path over 6,000 JSON characters with bounded calls and canonical comment order", () => withFixture(fixture => {
    // 32 components * 100 characters + 31 separators = 3,231 characters;
    // 32 * 99 quotes add 3,168 escapes, plus 2 delimiters = 6,401 JSON chars.
    const path = Array.from({ length: 32 }, () => "a" + '"'.repeat(99)).join("/")
    expect(path.length).toBeGreaterThanOrEqual(3_138)
    for (const component of path.split("/")) {
      expect(component.length).toBeLessThanOrEqual(100)
      expect(component).toContain('"')
    }
    expect(JSON.stringify(path)).toHaveLength(6_401)
    expect(JSON.stringify(path).length).toBeGreaterThan(6_000)
    const request = { ...candidate, comments: [candidate.comments[0], { ...candidate.comments[0], path, line: 22 }, { ...candidate.comments[0], path: "last.ts" }] }
    roundtripStagedCandidate(request, fixture)
  }))

  test("preserves split surrogate pairs, lone surrogates, controls and CRLF without input formatting", () => withFixture(fixture => {
    roundtripStagedCandidate({ ...candidate, body: "x".repeat(699) + "👍\ud800\u0000\r\n\t\\\"", comments: [] }, fixture)
  }))

  test.each([
    { field: "body" },
    { comment: 0, field: "path", anchor: { line: 1, side: "RIGHT" } },
    { comment: 0, field: "body" },
  ])("rejects oversized candidate string payloads without changing staging: %j", fields => withFixture(fixture => {
    const session = beginCandidate(candidate, fixture)
    const before = status(session, fixture.opts)
    // Deliberately invalid size probe; unlike positive fixtures, this call exceeds the bound.
    expect(append({ ...session, ...fields, part: 0, parts: 1, text: "x".repeat(5_999) }, fixture.opts))
      .toEqual({ ok: false, reason: "chunk-too-large", length: 6_001 })
    expect(status(session, fixture.opts)).toEqual(before)
  }))

  test.each(["body", "path"] as const)("rejects a missing comment %s part and preserves the previous candidate", field => withFixture(fixture => {
    const { reviewRoot, opts } = fixture
    const direct = written(write_candidate({ reviewRoot, candidate }, opts))
    const session = beginCandidate(candidate, fixture)
    expect(appendCandidate(session, { field: "body", text: "Review", part: 0, parts: 1 }, opts)).toMatchObject({ ok: true })
    for (const item of ["path", "body"]) expect(appendCandidate(session, {
      comment: 0, field: item, text: item === "path" ? "src/a.ts" : "Finding", part: 0, parts: item === field ? 2 : 1,
      ...(item === "path" ? { anchor: { line: 3, side: "RIGHT" } } : {}),
    }, opts)).toMatchObject({ ok: true })
    const missing = [{ key: `comments[0].${field}`, parts: [1] }]
    expect(status(session, opts)).toMatchObject({ ok: true, missing })
    expect(finalize({ ...session, expected_comments: 1 }, opts)).toEqual({ ok: false, reason: "incomplete-staging", missing, unexpected: [] })
    expect(fs.readFileSync(direct.path, "utf8")).toBe(direct.text)
  }))

  test("rejects missing or misplaced anchors, duplicate parts and conflicting part counts before mutation", () => withFixture(fixture => {
    const { opts } = fixture
    const session = beginCandidate(candidate, fixture)
    const path = { comment: 0, field: "path", text: "src/", part: 0, parts: 2 }
    const before = status(session, opts)
    expect(appendCandidate(session, path, opts)).toEqual({ ok: false, reason: "incomplete-staging" })
    expect(status(session, opts)).toEqual(before)
    const anchor = { line: 5, side: "RIGHT" }
    expect(appendCandidate(session, { ...path, anchor }, opts)).toMatchObject({ ok: true })
    const anchored = status(session, opts)
    for (const [fields, reason] of [
      [{ ...path, anchor }, "incomplete-staging"],
      [{ ...path, part: 1, parts: 3 }, "part-count-conflict"],
      [{ ...path, part: 2 }, "invalid-arguments"],
      [{ ...path, part: null }, "invalid-arguments"],
      [{ ...path, parts: null, anchor }, "invalid-arguments"],
      [{ ...path, part: 1, anchor }, "invalid-arguments"],
      [{ ...path, field: "body", anchor }, "invalid-arguments"],
      [{ ...path, part: 1, body: "wrong protocol" }, "invalid-arguments"],
      [{ ...path, part: 1, unexpected: true }, "invalid-arguments"],
    ] as const) {
      expect(appendCandidate(session, fields, opts)).toEqual({ ok: false, reason })
      expect(status(session, opts)).toEqual(anchored)
    }
    expect(finalize({ ...session, expected_comments: 1 }, opts)).toMatchObject({ ok: false, reason: "incomplete-staging" })
  }))

  test("validates candidate headers and closed scalar anchors without publishing invalid records", () => withFixture(fixture => {
    const { opts, reviewRoot, reviewPath } = fixture
    for (const fields of [{}, { commit_id: HEAD_SHA }, { commit_id: HEAD_SHA, event: "POST" }, { commit_id: "bad", event: "COMMENT" },
      { commit_id: HEAD_SHA, event: "COMMENT", headSha: HEAD_SHA }]) {
      expect(begin({ reviewRoot, target: "candidate", ...fields }, opts)).toEqual({ ok: false, reason: "invalid-arguments" })
      expect(fs.existsSync(reviewPath)).toBe(false)
    }
    const session = beginCandidate(candidate, fixture)
    const before = status(session, opts)
    for (const anchor of [{}, { line: 1 }, { line: 1, side: "RIGHT", body: "wrong field" },
      { line: 3, side: "RIGHT", start_line: 1 }, { line: 3, side: "RIGHT", start_line: 3, start_side: "RIGHT" }]) {
      expect(appendCandidate(session, { comment: 0, field: "path", part: 0, parts: 1, text: "src/a.ts", anchor }, opts))
        .toEqual({ ok: false, reason: "invalid-arguments" })
      expect(status(session, opts)).toEqual(before)
    }
  }))

  test("validates the reconstructed path with the normal candidate schema before replacing the target", () => withFixture(fixture => {
    const { opts, reviewRoot } = fixture
    const direct = written(write_candidate({ reviewRoot, candidate }, opts))
    const session = beginCandidate(candidate, fixture)
    for (const fields of [
      { field: "body", text: "Review", part: 0, parts: 1 },
      { comment: 0, field: "path", text: "..", part: 0, parts: 2, anchor: { line: 1, side: "RIGHT" } },
      { comment: 0, field: "path", text: "/outside.ts", part: 1, parts: 2 },
      { comment: 0, field: "body", text: "Finding", part: 0, parts: 1 },
    ]) expect(appendCandidate(session, fields, opts)).toMatchObject({ ok: true })
    expect(finalize({ ...session, expected_comments: 1 }, opts)).toEqual({ ok: false, reason: "invalid-field", field: "comments[0].path" })
    expect(fs.readFileSync(direct.path, "utf8")).toBe(direct.text)
  }))

  test("requires complete body/path records and an exhaustive zero-based comment count", () => withFixture(fixture => {
    const { opts } = fixture
    const session = beginCandidate(candidate, fixture)
    expect(finalize({ ...session, expected_comments: 1 }, opts)).toEqual({ ok: false, reason: "incomplete-staging",
      missing: [{ key: "body" }, { key: "comments[0].path" }, { key: "comments[0].body" }], unexpected: [] })
    expect(appendCandidate(session, { comment: 1, field: "body", text: "Finding", part: 0, parts: 1 }, opts)).toMatchObject({ ok: true })
    expect(finalize({ ...session, expected_comments: 0 }, opts)).toEqual({ ok: false, reason: "incomplete-staging",
      missing: [{ key: "body" }], unexpected: ["comments[1].body"] })
    for (const fields of [{}, { expected_comments: -1 }, { expected_comments: 0, expected_keys: [] }]) {
      expect(finalize({ ...session, ...fields }, opts)).toEqual({ ok: false, reason: "invalid-arguments" })
    }
  }))

  test("abort removes candidate staging without a candidate or document checkpoint", () => withFixture(fixture => {
    const { opts, reviewPath } = fixture
    const session = beginCandidate(candidate, fixture)
    expect(appendCandidate(session, { field: "body", text: "Unfinished", part: 0, parts: 2 }, opts)).toMatchObject({ ok: true })
    expect(fs.existsSync(join(reviewPath, ".staging", "candidate"))).toBe(true)
    expect(abort(session, opts)).toEqual({ ok: true, staging_id: session.staging_id, target: "candidate", appended_parts: 1, missing: [{ key: "body", parts: [1] }] })
    expect(fs.existsSync(join(reviewPath, ".staging", "candidate"))).toBe(false)
    expect(status(session, opts)).toEqual({ ok: false, reason: "unknown-staging" })
    expect(fs.existsSync(join(reviewPath, "candidate.json"))).toBe(false)
    expect(fs.existsSync(join(reviewPath, HEAD_SHA))).toBe(false)
  }))
})

describe("review persist structured data", () => {
  test("roundtrips facts through deterministic YAML at the namespace root with bounded lines", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const fact = { source: "src/example.ts:10", fact: "verified evidence ".repeat(300), confidence: 0.9, verified_in_round: 2 }
    const facts = { open_questions: [BODY], facts: [fact], config_absent_at_base: false }
    const first = written(write_facts({ reviewRoot, facts }, opts))
    expect(first.path).toBe(join(reviewPath, "verified_facts.yaml"))
    expectLineLimit(first.text)
    expect(yaml.load(first.text)).toEqual(facts)
    expect(read_facts({ reviewRoot }, opts)).toEqual({ ok: true, facts, sha256: first.sha256, lines: first.lines })
    const second = written(write_facts({ reviewRoot, facts: {
      config_absent_at_base: false, facts: [{ verified_in_round: 2, confidence: 0.9, fact: fact.fact, source: fact.source }], open_questions: [BODY],
    } }, opts))
    expect(second.text).toBe(first.text)
    expect(second.sha256).toBe(first.sha256)
  }))

  test("reads missing facts without bootstrapping and rejects malformed mappings", () => withFixture(({ opts, reviewRoot, reviewPath, workspace }) => {
    expect(read_facts({ reviewRoot }, opts)).toEqual({ ok: false, reason: "not-found" })
    expect(read_document({ reviewRoot, headSha: HEAD_SHA }, opts)).toEqual({ ok: false, reason: "not-found" })
    expect(fs.existsSync(join(workspace, ".corvus"))).toBe(false)
    fs.mkdirSync(reviewPath, { recursive: true })
    const path = join(reviewPath, "verified_facts.yaml")
    for (const text of ["facts: [", "[]\n", "null\n", "facts: &facts\n  self: *facts\n"]) {
      fs.writeFileSync(path, text)
      expect(read_facts({ reviewRoot }, opts)).toEqual({ ok: false, reason: "invalid-yaml" })
      expect(fs.readFileSync(path, "utf8")).toBe(text)
    }
  }, true))

  test("writes only allowlisted head-scoped YAML records without replacing default metadata", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const original = written(write_meta({ reviewRoot, headSha: HEAD_SHA, meta: { posted: false } }, opts))
    for (const name of ["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]) {
      const meta = { body: BODY, decision: "local_only" }
      const result = written(write_meta({ reviewRoot, headSha: HEAD_SHA, name, meta }, opts))
      expect(result.path).toBe(join(reviewPath, HEAD_SHA, name))
      expect(yaml.load(result.text)).toEqual(meta)
      expect(fs.readFileSync(original.path, "utf8")).toBe(original.text)
    }
    expect(written(write_meta({ reviewRoot, headSha: HEAD_SHA, name: "meta.yaml", meta: { posted: false } }, opts)).text).toBe(original.text)
  }))

  test("rejects unknown record names before creating any storage", () => withFixture(({ opts, reviewRoot, workspace }) => {
    const persist = createPersistExecutor(opts.reviewStateRoot)
    for (const name of ["unknown.yaml", "../meta.yaml", "/tmp/meta.yaml", "verified_facts.yaml", "lock.yaml", "meta.yaml\n", "", null, 1]) {
      expect(JSON.parse(persist({ op: "write_meta", reviewRoot, headSha: HEAD_SHA, name, meta: {} })))
        .toEqual({ ok: false, reason: "unknown-record" })
    }
    expect(fs.existsSync(join(workspace, ".corvus"))).toBe(false)
  }, true))

  test("chunks long strings and hunk arrays losslessly into pretty JSON within the line ceiling", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const description = `${BODY}\n${'"\\\t👍 word '.repeat(300)}`
    const hunks = ["@@ -1 +1 @@\n-old\n+new\n", `@@ -3 +3 @@\n+${"x".repeat(2_500)}\n`]
    const input = { description, files: [{ path: "src/example.ts", diff_hunks: hunks }], exact: "a".repeat(1_500) }
    const result = written(write_input({ reviewRoot, input }, opts))
    const parsed = JSON.parse(result.text)
    expect(result.path).toBe(join(reviewPath, "review-input.json"))
    expect(result.text).toBe(JSON.stringify(parsed, null, 2) + "\n")
    expect(result.text).toContain('\n  "description_chunks": [\n    "')
    expect(parsed.description).toBeUndefined()
    expect(parsed.description_chunks.length).toBeGreaterThan(1)
    expect(parsed.description_chunks.join("")).toBe(description)
    expect(parsed.description_chunks.every((part: string) => part.length <= 1_500)).toBe(true)
    expect(parsed.exact).toBe(input.exact)
    expect(parsed.files[0].diff_hunks).toBeUndefined()
    expect(parsed.files[0].hunk_lines.slice(0, 3)).toEqual(["@@ -1 +1 @@\n", "-old\n", "+new\n"])
    expect(parsed.files[0].hunk_lines.join("")).toBe(hunks.join(""))
    expectLineLimit(result.text)
  }))

  test("cuts each chunk at the JSON-escaped line budget or the 1,500-unit string limit", () => withFixture(({ opts, reviewRoot }) => {
    const cases: Array<[string, number]> = [
      ["a", 1_500], ["é", 1_500], ["€", 1_500], ["\u2028", 1_500], ["\u2029", 1_500],
      ['"', 946], ["\\", 946], ["\b", 946], ["\f", 946], ["\n", 946], ["\r", 946], ["\t", 946],
      ["\u0000", 315], ["\u0001", 315], ["\u001f", 315], ["\ud800", 315], ["\udfff", 315],
      ["👍", 750],
    ]
    for (const [character, perChunk] of cases) {
      const text = character.repeat(perChunk * 2 + 7)
      const result = written(write_input({ reviewRoot, input: { text } }, opts))
      const parsed = JSON.parse(result.text)
      expect(parsed.text_chunks).toEqual([character.repeat(perChunk), character.repeat(perChunk), character.repeat(7)])
      expectLineLimit(result.text)
    }
  }))

  test("splits diff hunks after every newline and cuts overlong hunk lines at the same bounds", () => withFixture(({ opts, reviewRoot }) => {
    const short = Array.from({ length: 300 }, (_, line) => `+line ${line} "é👍\\\t\u0001"\n`)
    const long = ["+" + "a".repeat(3_000) + "\n", '"'.repeat(1_000) + "\n", "+tail"]
    const result = written(write_input({ reviewRoot, input: { files: [{ diff_hunks: [short.join(""), long.join("")] }] } }, opts))
    const parsed = JSON.parse(result.text)
    expect(parsed.files[0].hunk_lines).toEqual([
      ...short,
      "+" + "a".repeat(1_499), "a".repeat(1_500), "a\n",
      '"'.repeat(944), '"'.repeat(56) + "\n",
      "+tail",
    ])
    expectLineLimit(result.text)
  }))

  test("roundtrips metadata through js-yaml with deterministic nested key order", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const meta = { zeta: BODY, nested: { zebra: true, alpha: ["one", "two"] }, alpha: 1 }
    const first = written(write_meta({ reviewRoot, headSha: HEAD_SHA, meta }, opts))
    expect(first.path).toBe(join(reviewPath, HEAD_SHA, "meta.yaml"))
    expect(yaml.load(first.text)).toEqual(meta)
    expect(Object.keys(yaml.load(first.text) as object)).toEqual(["alpha", "nested", "zeta"])
    expect(first.text.indexOf("  alpha:")).toBeLessThan(first.text.indexOf("  zebra:"))
    const second = written(write_meta({ reviewRoot, headSha: HEAD_SHA, meta: { alpha: 1, nested: { alpha: ["one", "two"], zebra: true }, zeta: BODY } }, opts))
    expect(second.text).toBe(first.text)
    expect(second.sha256).toBe(first.sha256)
  }))

  test("chains write_candidate, measure, freeze and verify without direct candidate or artifact writes", () => withFixture(({ workspace, opts, reviewRoot, reviewPath }) => {
    const persist = createPersistExecutor(opts.reviewStateRoot)
    const payload = createReviewToolExecutors(workspace)
    const write = JSON.parse(persist({ op: "write_candidate", reviewRoot, candidate }))
    expect(write.ok).toBe(true)
    expect(write.path).toBe(join(reviewPath, "candidate.json"))
    const measured = JSON.parse(payload.payload({ op: "measure", candidatePath: write.path }))
    expect(measured).toMatchObject({ ok: true, sha256: write.sha256, violations: [] })
    const frozen = JSON.parse(payload.payload({ op: "freeze", candidatePath: write.path, artifactPath: join(reviewPath, "artifact.json") }))
    expect(frozen).toEqual({ ok: true, artifactPath: join(reviewPath, "artifact.json"), sha256: write.sha256, measurements: measured.measurements, fitted: false, omitted: { comments: 0, findings: 0 } })
    const verified = verify(frozen.artifactPath, frozen.sha256, { reviewStateRoot: opts.reviewStateRoot })
    expect(verified).toEqual({ ok: true, sha256Match: true, canonical: true, violations: [], measurements: measured.measurements })
    expect(JSON.parse(fs.readFileSync(frozen.artifactPath, "utf8"))).toEqual(candidate)
    for (const result of [write, measured, frozen, verified]) expect(JSON.stringify(result)).not.toContain(BODY)
  }))

  test("rejects invalid candidates without persisting or echoing their body or unknown keys", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const unknownFieldCandidate = { ...candidate, [BODY]: true }
    for (const [invalid, reason] of [
      [{ ...candidate, commit_id: "not-a-sha" }, "invalid-field"],
      [unknownFieldCandidate, "unknown-field"],
    ] as const) {
      const result = write_candidate({ reviewRoot, candidate: invalid }, opts)
      expect(result).toEqual({ ok: false, reason, ...(reason === "invalid-field" ? { field: "commit_id" } : {}) })
      expect(JSON.stringify(result)).not.toContain(BODY)
    }
    expect(fs.existsSync(reviewPath)).toBe(false)
  }))
})

const operations = [
  { op: "write_document", args: { headSha: HEAD_SHA, sections: [{ heading: "Summary", body: BODY }] }, leaf: `${HEAD_SHA}/REVIEW_DOCUMENT.md` },
  { op: "read_document", args: { headSha: HEAD_SHA }, leaf: `${HEAD_SHA}/REVIEW_DOCUMENT.md` },
  { op: "write_input", args: { input: { body: BODY } }, leaf: "review-input.json" },
  { op: "write_meta", args: { headSha: HEAD_SHA, meta: { body: BODY } }, leaf: `${HEAD_SHA}/meta.yaml` },
  { op: "write_candidate", args: { candidate }, leaf: "candidate.json" },
  { op: "write_facts", args: { facts: { facts: [], open_questions: [], config_absent_at_base: false } }, leaf: "verified_facts.yaml" },
  { op: "read_facts", args: {}, leaf: "verified_facts.yaml" },
] as const

describe("review persist containment", () => {
  for (const { op, args, leaf } of operations.filter(({ op }) => op.startsWith("write_"))) {
    test(`${op} bootstraps a fresh workspace using the prompt's workspace-relative namespace`, () => withFixture(({ opts, workspace }) => {
      const reviewRoot = ".corvus/reviews/pr42"
      expect(fs.existsSync(join(workspace, ".corvus"))).toBe(false)
      const result = JSON.parse(createPersistExecutor(opts.reviewStateRoot)({ op, ...args, reviewRoot }))
      expect(written(result).path).toBe(join(workspace, reviewRoot, leaf))
    }, true))
  }

  test("checks containment before bootstrap and rejects redirected host roots and namespace ancestors", () => withFixture(({ opts, workspace, outsidePath }) => {
    const persist = createPersistExecutor(opts.reviewStateRoot)
    for (const reviewRoot of ["../outside", outsidePath]) {
      expect(JSON.parse(persist({ op: "write_facts", reviewRoot, facts: {} }))).toEqual({ ok: false, reason: "path-outside-root" })
      expect(fs.existsSync(join(workspace, ".corvus"))).toBe(false)
    }
    fs.mkdirSync(outsidePath)
    fs.symlinkSync(outsidePath, join(workspace, ".corvus"))
    expect(write_facts({ reviewRoot: "pr", facts: {} }, opts)).toEqual({ ok: false, reason: "path-outside-root" })
    expect(fs.readdirSync(outsidePath)).toEqual([])
    fs.unlinkSync(join(workspace, ".corvus"))
    fs.mkdirSync(opts.reviewStateRoot, { recursive: true })
    fs.symlinkSync(outsidePath, join(opts.reviewStateRoot, "pr"))
    expect(write_facts({ reviewRoot: "pr/head", facts: {} }, opts)).toEqual({ ok: false, reason: "path-outside-root" })
    expect(fs.readdirSync(outsidePath)).toEqual([])
  }, true))

  for (const { op, args, leaf } of operations) {
    for (const kind of ["parent traversal", "absolute outside root", "symlink leaf"] as const) {
      test(`${op} rejects ${kind} without modifying the outside target or exposing body text`, () => withFixture(({ opts, reviewRoot, reviewPath, outsidePath }) => {
        fs.mkdirSync(outsidePath)
        const outsideFile = join(outsidePath, "sentinel")
        fs.writeFileSync(outsideFile, BODY)
        let root = kind === "parent traversal" ? "../outside" : outsidePath
        const path = join(reviewPath, leaf)
        if (kind === "symlink leaf") {
          root = reviewRoot
          fs.mkdirSync(dirname(path), { recursive: true })
          fs.symlinkSync(outsideFile, path)
        }
        const result = JSON.parse(createPersistExecutor(opts.reviewStateRoot)({ op, ...args, reviewRoot: root }))
        expect(result).toEqual({ ok: false, reason: kind === "symlink leaf" ? "symlink-target" : "path-outside-root" })
        expect(JSON.stringify(result)).not.toContain(BODY)
        expect(fs.readFileSync(outsideFile, "utf8")).toBe(BODY)
        expect(fs.readdirSync(outsidePath)).toEqual(["sentinel"])
        if (kind === "symlink leaf") expect(fs.lstatSync(path).isSymbolicLink()).toBe(true)
        else expect(fs.existsSync(reviewPath)).toBe(false)
      }))
    }
  }
})
