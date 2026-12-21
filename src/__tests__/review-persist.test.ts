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
import { dualFinding, dualPassDocument, tupleKey } from "./fixtures/review-dual-pass"
import { auditPersistedReviewInput, largestInputFields, REVIEW_INPUT_MAX_BYTES, REVIEW_INPUT_SCHEMA } from "../review-input-schema"
import { canonicalEvidenceJson, sealEvidenceIdentity } from "../review-evidence-identity"
import { createRunArea, findIdentityRecord, newCaptureId, releaseRunArea, writeIdentityRecord } from "../review-run-area"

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
  test.each([false, true])("a missing checkpoint wrapper is still saved with invalid-document (staged=%s)", staged => withFixture(({ opts, reviewRoot }) => {
    const result = saveShapeSection({ opts, reviewRoot }, { heading: "Summary", body: "Saved prose, not a resumable checkpoint." }, staged)
    expect(result).toMatchObject({ ok: true, warnings: ["invalid-document"] })
    if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
    expect(result.sha256).toBe(sha256(fs.readFileSync(result.path)))
  }))

  for (const staged of [false, true]) test.each(["missing units", "undisclosed ledger", "both", "well-formed",
    "findings-free missing units", "findings-free null units", "findings-free array units", "findings-free string units", "legacy"] as const)(
    `${staged ? "finalize" : "write_document"} saves %s with advisory warnings only`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const findingsFree = scenario.startsWith("findings-free") || scenario === "legacy"
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: findingsFree ? [] : [dualFinding("standards", "plain", "correctness")] })
      document.review_context.ledger_condensed = true
      document.review_context.ledger_limitation = `${BODY}: coverage rows and probe receipts remain in immutable report r1.`
      const missingUnits = scenario === "missing units" || scenario === "both" || scenario.startsWith("findings-free")
      const undisclosedLedger = scenario === "undisclosed ledger" || scenario === "both"
      if (missingUnits) Reflect.deleteProperty(document.review_context.module_map, "unit_results")
      if (scenario === "findings-free null units") Object.assign(document.review_context.module_map, { unit_results: null })
      if (scenario === "findings-free array units") Object.assign(document.review_context.module_map, { unit_results: [] })
      if (scenario === "findings-free string units") Object.assign(document.review_context.module_map, { unit_results: "external" })
      if (scenario === "legacy") Reflect.deleteProperty(document.review_context, "module_map")
      document.review_body += `\n${undisclosedLedger ? "Coverage records are external." : document.review_context.ledger_limitation}`
      const section = { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${yaml.dump({ REVIEW_DOCUMENT: document })}\`\`\`` }
      const result = saveShapeSection({ opts, reviewRoot }, section, staged)
      expect(result).toMatchObject({ ok: true, path: join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md") })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      const expected = missingUnits ? ["missing-unit-contributions"] : undisclosedLedger ? ["invalid-ledger-disclosure"] : []
      expect(result.warnings).toEqual(expected.length ? expected : undefined)
      expect(JSON.stringify(result)).not.toContain(BODY)
      if (document.findings.length) expect(JSON.stringify(result)).not.toContain(document.findings[0].body)
      const bytes = fs.readFileSync(result.path)
      expect(result.sha256).toBe(sha256(bytes))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      expect(saved.sha256).toBe(result.sha256)
      expect(yaml.load(saved.sections[0].body.slice(8, -3))).toEqual({ REVIEW_DOCUMENT: document })
      // Warnings never become a candidate/freeze prerequisite, even when both occur.
      const candidateResult = write_candidate({ reviewRoot, candidate: { commit_id: HEAD_SHA, event: "COMMENT", body: document.review_body, comments: [] } }, opts)
      if (!candidateResult.ok) throw new Error(JSON.stringify(candidateResult))
      expect(candidateResult.warnings).toBeUndefined()
      expect(freeze(candidateResult.path, join(reviewPath, "post-request.json"), { reviewStateRoot: opts.reviewStateRoot })).toMatchObject({ ok: true })
      expect(fs.readFileSync(result.path)).toEqual(bytes)
    }),
  )

  for (const staged of [false, true]) test.each(["unit inheritance", "nested ledger", "module map", "lossless aliases"] as const)(
    `${staged ? "finalize" : "write_document"} preserves %s and warns only for literal merge keys`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: [dualFinding("standards", "plain", "correctness")] })
      const moduleMap = document.review_context.module_map, key = tupleKey("plain", "std", "standards", "correctness")
      const unit = moduleMap.unit_results[key]
      Object.assign(moduleMap, { raw_reports: [unit] })
      if (scenario === "unit inheritance") Object.assign(moduleMap.unit_results, { [key]: { "<<": unit } })
      if (scenario === "nested ledger") Object.assign(moduleMap, { coverage_ledger: [{ evidence: [{ "<<": { coverage_mode: "full" } }] }] })
      if (scenario === "module map") Object.assign(moduleMap, { "<<": { gaps: [] } })
      const source = yaml.dump({ REVIEW_DOCUMENT: document }).replace(/^(\s*)'<<':/gm, "$1<<:")
      const result = saveShapeSection({ opts, reviewRoot }, { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${source}\`\`\`` }, staged)
      expect(result).toMatchObject({ ok: true, path: join(reviewPath, HEAD_SHA, "REVIEW_DOCUMENT.md") })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      expect(result.warnings).toEqual(scenario === "lossless aliases" ? undefined : ["invalid-unit-contributions"])
      const bytes = fs.readFileSync(result.path)
      expect(result.sha256).toBe(sha256(bytes))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      const decoded = yaml.load(saved.sections[0].body.slice(8, -3), { schema: yaml.JSON_SCHEMA }) as { REVIEW_DOCUMENT: typeof document }
      expect(decoded.REVIEW_DOCUMENT).toEqual(document)
      if (scenario === "unit inheritance") {
        expect(Object.hasOwn(decoded.REVIEW_DOCUMENT.review_context.module_map.unit_results[key], "status")).toBe(false)
        expect(Object.hasOwn(decoded.REVIEW_DOCUMENT.review_context.module_map.unit_results[key], "<<")).toBe(true)
      }
      if (scenario === "lossless aliases") {
        expect(source).toMatch(/&ref_[0-9]+/)
        expect(source).toMatch(/\*ref_[0-9]+/)
        expect(decoded.REVIEW_DOCUMENT.review_context.module_map.raw_reports[0]).toBe(decoded.REVIEW_DOCUMENT.review_context.module_map.unit_results[key])
      }
      const produced = write_candidate({ reviewRoot, candidate: { commit_id: HEAD_SHA, event: "COMMENT", body: document.review_body, comments: [] } }, opts)
      if (!produced.ok) throw new Error(JSON.stringify(produced))
      expect(produced.warnings).toBeUndefined()
      expect(freeze(produced.path, join(reviewPath, "post-request.json"), { reviewStateRoot: opts.reviewStateRoot })).toMatchObject({ ok: true })
      expect(fs.readFileSync(result.path)).toEqual(bytes)
    }),
  )

  for (const staged of [false, true]) test.each(["invalid-coverage", "invalid-source-counts", "invalid-finding", "invalid-document", "invalid-unit-contributions"] as const)(
    `${staged ? "finalize" : "write_document"} saves while reporting the full offline diagnostic %s`, expected => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const document = dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings: [dualFinding("standards", "plain", "correctness")] })
      if (expected === "invalid-coverage") Reflect.deleteProperty(document.source_findings.axis_results.standards, "architecture")
      if (expected === "invalid-source-counts") document.source_findings.totals.minor++
      if (expected === "invalid-finding") Reflect.deleteProperty(document.findings[0], "body")
      if (expected === "invalid-document") document.source_findings.pass_results.correctness.findings = []
      if (expected === "invalid-unit-contributions") Object.assign(Object.values(document.review_context.module_map.unit_results)[0], { findings: [] })
      const source = yaml.dump({ REVIEW_DOCUMENT: document })
      const result = saveShapeSection({ opts, reviewRoot }, { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${source}\`\`\`` }, staged)
      expect(result).toMatchObject({ ok: true, warnings: [expected] })
      if (!result.ok || !("path" in result)) throw new Error(JSON.stringify(result))
      expect(result.sha256).toBe(sha256(fs.readFileSync(result.path)))
      const saved = read_document({ reviewRoot, headSha: HEAD_SHA }, opts)
      if (!saved.ok) throw new Error(JSON.stringify(saved))
      expect(yaml.load(saved.sections[0].body.slice(8, -3), { schema: yaml.JSON_SCHEMA })).toEqual({ REVIEW_DOCUMENT: document })
      const produced = write_candidate({ reviewRoot, candidate: { commit_id: HEAD_SHA, event: "COMMENT", body: document.review_body, comments: [] } }, opts)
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
    const input = written(write_input({ reviewRoot, input: referenceInput() }, opts))
    const metadata = written(write_meta({ reviewRoot, headSha: HEAD_SHA, meta: { posted: false } }, opts))
    const plan = [["plain", "std", "standards", "correctness"]]
    const result = written(write_meta({ reviewRoot, headSha: HEAD_SHA, name: "unit-plan.yaml", meta: { unit_plan: plan } }, opts))
    expect(result.path).toBe(join(reviewPath, HEAD_SHA, "unit-plan.yaml"))
    expect(fs.readFileSync(input.path, "utf8")).toBe(input.text)
    expect(fs.readFileSync(metadata.path, "utf8")).toBe(metadata.text)
    expect(JSON.parse(input.text)).not.toHaveProperty("unit_plan")
  }))

  for (const staged of [false, true]) test.each(["valid", "malformed"] as const)(
    `${staged ? "append" : "write_input"} rejects parent-only plans from reference input (%s)`, scenario => withFixture(({ opts, reviewRoot, reviewPath }) => {
      const plan = scenario === "valid" ? [["plain", "std", "standards", "correctness"]] : { legacy: "not a tuple list" }
      const input = { ...referenceInput(), unit_plan: plan }
      let result: WriteResult | StagingResult
      if (staged) {
        const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
        result = append({ ...session, key: "unit_plan", value: plan }, opts)
      } else result = write_input({ reviewRoot, input }, opts)
      expect(result).toMatchObject({ ok: false, reason: "input-schema", pointer: "/unit_plan", detail: "unknown-key" })
      expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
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
    const fields = target === "document" ? { index: 0, body: "first" } : target === "input" ? { key: "conventions", value: "first" } : { field: "body", text: "first" }
    expect(append({ ...session, ...fields, part: 0, parts: 3 }, opts)).toMatchObject({ ok: true })
    const gaps = target === "document" ? [{ index: 0, parts: [1, 2] }, { index: 1 }]
      : [{ key: target === "input" ? "conventions" : "body", parts: [1, 2] }]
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
    const chunk = (length: number) => target === "document" ? { index: 0, body: "x".repeat(length) } : { key: "conventions", value: "x".repeat(length - 2) }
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
    const input = { ...referenceInput(), conventions: "word ".repeat(400) + "end 👍", file_notes: [{ path: "a.ts" }, { path: "b.ts" }], verified_facts: { first: true, second: 2 } }
    const direct = written(write_input({ reviewRoot, input }, opts))
    const bytes = fs.readFileSync(direct.path)
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    for (const [key, value] of Object.entries(referenceInput())) expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: true })
    const chunks = [
      { key: "conventions", values: ["word ".repeat(400), "end 👍"] },
      { key: "file_notes", values: [[{ path: "a.ts" }], [{ path: "b.ts" }]] },
      { key: "verified_facts", values: [{ first: true }, { second: 2 }] },
    ]
    for (const { key, values } of chunks) for (const part of [1, 0]) {
      expect(append({ ...session, key, part, parts: 2, value: values[part] }, opts)).toMatchObject({ ok: true })
    }
    expect(finalize({ ...session, expected_keys: Object.keys(input) }, opts)).toMatchObject({ ok: true, path: direct.path, sha256: direct.sha256, keys: Object.keys(input), parts: 12 })
    expect(fs.readFileSync(direct.path)).toEqual(bytes)
  }))

  test("roundtrips a nested path split and repeated object string keys in part order", () => withFixture(({ opts, reviewRoot }) => {
    const quote = "line 👍\n".repeat(900)
    const input = { ...referenceInput(), conventions: { module: { quote, labels: ["a", "b"], note: "firstlast" } } }
    const direct = written(write_input({ reviewRoot, input }, opts))
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    for (const [key, value] of Object.entries(referenceInput())) expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: true })
    const parts = [
      { value: { module: { labels: ["a"], note: "first" } } },
      { path: ["module", "quote"], chunk: quote.slice(0, 3500) },
      { path: ["module", "quote"], chunk: quote.slice(3500) },
      { value: { module: { labels: ["b"], note: "last" } } },
    ]
    for (const part of [3, 2, 1, 0]) expect(append({ ...session, key: "conventions", part, parts: parts.length, ...parts[part] }, opts)).toMatchObject({ ok: true })
    const result = finalize({ ...session, expected_keys: Object.keys(input) }, opts)
    expect(result).toMatchObject({ ok: true })
    expect(JSON.parse(fs.readFileSync(direct.path, "utf8"))).toEqual(JSON.parse(direct.text))
  }))

  test("rejects conflicting non-string scalars without replacing an input checkpoint", () => withFixture(({ opts, reviewRoot }) => {
    const direct = written(write_input({ reviewRoot, input: { ...referenceInput(), conventions: { count: 1 } } }, opts))
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "conventions", part: 0, parts: 2, value: { count: 1 } }, opts)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "conventions", part: 1, parts: 2, value: { count: 2 } }, opts)).toEqual({ ok: false, reason: "merge-conflict" })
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

  test.each(["description_chunks", "diff_hunks", "hunk_lines", "hunks"])("rejects transport key %s before accepting its first staged part", key => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key, value: ["@@ -1 +1 @@\n"] }, opts)).toMatchObject({ ok: false, reason: "input-schema", pointer: `/${key}`, detail: "unknown-key" })
    expect(status(session, opts)).toMatchObject({ ok: true, appended_parts: 0 })
  }))

  test("validates accumulated reference fields even before the discriminator arrives", () => withFixture(({ opts, reviewRoot }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "mode", value: "local" }, opts)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "pr_number", value: 1 }, opts)).toMatchObject({ ok: false, reason: "input-schema", pointer: "/pr_number", detail: "mode-mismatch" })
    expect(status(session, opts)).toMatchObject({ ok: true, appended_parts: 1 })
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
    const document = { ...dualPassDocument({ head: HEAD_SHA, root: reviewRoot, findings }), review_body: reviewBody, inline_comments: comments }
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
      comments: decoded.inline_comments.map(({ path, line, start_line, side, body }) => ({ path, line, start_line, side, start_side: side, body })) }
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
    expect(fs.existsSync(join(fixture.reviewPath, HEAD_SHA))).toBe(false)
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

  test("splits long descriptions and requirement quotes losslessly within the line ceiling", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const description = `${BODY}\n${'"\\\t👍 word '.repeat(300)}`
    const hunks = ["@@ -1 +1 @@\n-old\n+new\n", `@@ -3 +3 @@\n+${"x".repeat(2_500)}\n`]
    const input = { ...referenceInput(), description: { source: "pr-body", text: description }, linked_issues_detail: { quote: hunks.join("") }, conventions: { exact: "a".repeat(1_500) } }
    const result = written(write_input({ reviewRoot, input }, opts))
    const parsed = JSON.parse(result.text)
    expect(result.path).toBe(join(reviewPath, "review-input.json"))
    expect(result.text).toBe(JSON.stringify(parsed, null, 2) + "\n")
    expect(parsed.description.text).toBeUndefined()
    expect(parsed.description.text_chunks.length).toBeGreaterThan(1)
    expect(parsed.description.text_chunks.join("")).toBe(description)
    expect(parsed.description.text_chunks.every((part: string) => part.length <= 1_500)).toBe(true)
    expect(parsed.conventions.exact).toBe(input.conventions.exact)
    expect(parsed.linked_issues_detail.quote_chunks.join("")).toBe(hunks.join(""))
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
      const result = written(write_input({ reviewRoot, input: { ...referenceInput(), conventions: { text } } }, opts))
      const parsed = JSON.parse(result.text)
      expect(parsed.conventions.text_chunks.join("")).toBe(text)
      expect(parsed.conventions.text_chunks.every((part: string) => part.length <= 1_500)).toBe(true)
      expectLineLimit(result.text)
    }
  }))

  test("rejects copied hunks instead of transforming them into line arrays", () => withFixture(({ opts, reviewRoot }) => {
    const short = Array.from({ length: 300 }, (_, line) => `+line ${line} "é👍\\\t\u0001"\n`)
    const long = ["+" + "a".repeat(3_000) + "\n", '"'.repeat(1_000) + "\n", "+tail"]
    expect(write_input({ reviewRoot, input: { files: [{ diff_hunks: [short.join(""), long.join("")] }] } }, opts))
      .toMatchObject({ ok: false, reason: "input-schema", pointer: "/files", detail: "unknown-key" })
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

const referenceInput = () => ({
  schema: REVIEW_INPUT_SCHEMA, mode: "pr", repo: "owner/repository", pr_number: 7,
  evidence: { unavailable: "repository-unavailable" }, description: { source: "pr-body", text: "" },
})

function referenceInputOfSize(bytes: number) {
  const value = { ...referenceInput(), gaps: [...Array<string>(46).fill("x".repeat(1_400)), ""] }
  const padding = bytes - Buffer.byteLength(JSON.stringify(value, null, 2) + "\n")
  expect(padding).toBeGreaterThanOrEqual(0)
  expect(padding).toBeLessThanOrEqual(1_500)
  value.gaps[value.gaps.length - 1] = "x".repeat(padding)
  expect(Buffer.byteLength(JSON.stringify(value, null, 2) + "\n")).toBe(bytes)
  return value
}

function stageReferenceInput(input: Record<string, unknown>, fixture: Pick<Fixture, "reviewRoot" | "opts">) {
  const { reviewRoot, opts } = fixture
  const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
  for (const [key, value] of Object.entries(input)) {
    if (key === "gaps" && Array.isArray(value)) {
      const parts = Math.ceil(value.length / 3)
      for (let part = 0; part < parts; part++) expect(append({ ...session, key, value: value.slice(part * 3, (part + 1) * 3), part, parts }, opts)).toMatchObject({ ok: true })
    } else expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: true })
  }
  return session
}

describe("closed reference input persistence", () => {
  test("reports a missing state-root parent with the target resolver's reason", () => withFixture(({ workspace, reviewRoot }) => {
    const opts = { reviewStateRoot: join(workspace, "missing-parent", ".corvus") }
    expect(write_input({ reviewRoot, input: referenceInput() }, opts)).toEqual({ ok: false, reason: "not-found" })
    expect(fs.existsSync(join(workspace, "missing-parent"))).toBe(false)
  }))

  test("checks input containment before content without creating rejected targets", () => withFixture(({ opts, reviewRoot, reviewPath, workspace }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    const outside = join(workspace, "outside")
    const invalid = { nested: ["arbitrary"] }
    for (const root of [workspace, outside, "../outside"]) {
      expect(write_input({ reviewRoot: root, input: invalid }, opts)).toEqual({ ok: false, reason: "path-outside-root" })
      expect(JSON.parse(execute({ op: "write_input", reviewRoot: root, input: invalid }))).toEqual({ ok: false, reason: "path-outside-root" })
      expect(begin({ reviewRoot: root, target: "input", headSha: "invalid" }, opts)).toEqual({ ok: false, reason: "path-outside-root" })
    }
    let accessed = false
    const content = Object.defineProperty({}, "nested", { enumerable: true, get() { accessed = true; return "unread" } })
    expect(write_input({ reviewRoot: outside, input: content }, opts)).toEqual({ ok: false, reason: "path-outside-root" })
    expect(JSON.parse(execute({ op: "write_input", reviewRoot: outside, input: content }))).toEqual({ ok: false, reason: "path-outside-root" })
    expect(accessed).toBe(false)
    expect(write_input({ reviewRoot, input: invalid }, opts)).toMatchObject({ ok: false, reason: "input-schema", pointer: "/nested" })
    expect(fs.existsSync(reviewPath)).toBe(false)
    expect(fs.existsSync(outside)).toBe(false)
  }))

  function withEvidence(fixture: Fixture, run: (identity: ReturnType<typeof sealEvidenceIdentity>, opts: PersistOptions) => void) {
    const previous = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = join(fixture.workspace, "cache")
    try {
      const area = createRunArea(fixture.workspace, "evidence"), capture = newCaptureId(area)
      const identity = sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "owner", name: "repository", pr: 7, observed_head: HEAD_SHA, code_head: HEAD_SHA,
        requested_base: "b".repeat(40), merge_base: "b".repeat(40), merge_base_source: "local", local_snapshot: null,
        patch: { policy: "canonical-patch/1", id: capture, source: "git-objects", sha256: "c".repeat(64), files: 1, reviewable_files: 1, hunks: 1, bytes: 20 } })
      writeIdentityRecord(area, identity)
      run(identity, { ...fixture.opts, stateDirectory: fixture.workspace })
    } finally {
      if (previous === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previous
    }
  }

  test.each([false, true])("resolves writer references to the live record verbatim (staged=%s)", staged => withFixture(fixture => withEvidence(fixture, (identity, opts) => {
    const input = { ...referenceInput(), evidence: { evidence_id: identity.evidence_id } }
    const result = staged ? finalize({ ...stageReferenceInput(input, { ...fixture, opts }), expected_keys: Object.keys(input) }, opts)
      : JSON.parse(createPersistExecutor(opts.reviewStateRoot, { stateDirectory: fixture.workspace })({ op: "write_input", reviewRoot: fixture.reviewRoot, input }))
    expect(result).toMatchObject({ ok: true })
    const persisted = JSON.parse(fs.readFileSync(join(fixture.reviewPath, "review-input.json"), "utf8")), record = findIdentityRecord(fixture.workspace, identity.evidence_id)
    expect(record.ok && canonicalEvidenceJson(record.identity)).toBe(canonicalEvidenceJson(persisted.evidence))
    expect(persisted.evidence).toEqual(identity)
    expect(auditPersistedReviewInput(fs.readFileSync(join(fixture.reviewPath, "review-input.json")))).toMatchObject({ ok: true })
    expect(write_input({ reviewRoot: fixture.reviewRoot, input: { ...input, evidence: identity } }, opts)).toMatchObject({ ok: true })
  })))

  test("rejects forged, unknown and released identities and rechecks staged provenance", () => withFixture(fixture => withEvidence(fixture, (identity, opts) => {
    const { reviewRoot, reviewPath } = fixture
    for (const evidence of [{ ...identity, name: "forged" }, { evidence_id: "f".repeat(64) }, { evidence_id: identity.evidence_id, extra: true }]) {
      expect(write_input({ reviewRoot, input: { ...referenceInput(), evidence } }, opts)).toMatchObject({ ok: false, reason: "evidence-unknown" })
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      expect(append({ ...session, key: "evidence", value: evidence }, opts)).toMatchObject({ ok: false, reason: "evidence-unknown" })
      expect(status(session, opts)).toMatchObject({ ok: true, appended_parts: 0 })
    }
    const input = { ...referenceInput(), evidence: { evidence_id: identity.evidence_id } }, session = stageReferenceInput(input, { ...fixture, opts })
    expect(releaseRunArea(fixture.workspace, "evidence")).toEqual({ state: "released" })
    expect(finalize({ ...session, expected_keys: Object.keys(input) }, opts)).toMatchObject({ ok: false, reason: "evidence-unknown", detail: expect.stringContaining("released") })
    expect(write_input({ reviewRoot, input }, opts)).toMatchObject({ ok: false, reason: "evidence-unknown", detail: expect.stringContaining("released") })
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  })))

  test("measures the byte ceiling after expanding an evidence reference", () => withFixture(fixture => withEvidence(fixture, (identity, opts) => {
    const value = referenceInputOfSize(REVIEW_INPUT_MAX_BYTES - 100), input = { ...value, evidence: { evidence_id: identity.evidence_id } }
    expect(Buffer.byteLength(JSON.stringify(input, null, 2) + "\n")).toBeLessThan(REVIEW_INPUT_MAX_BYTES)
    expect(write_input({ reviewRoot: fixture.reviewRoot, input }, opts)).toMatchObject({ ok: false, reason: "input-too-large", limit: REVIEW_INPUT_MAX_BYTES })
    const { evidence: _evidence, ...withoutEvidence } = input
    const session = stageReferenceInput(withoutEvidence, { ...fixture, opts })
    const before = status(session, opts)
    expect(append({ ...session, key: "evidence", value: { evidence_id: identity.evidence_id } }, opts)).toMatchObject({ ok: false, reason: "input-too-large", limit: REVIEW_INPUT_MAX_BYTES })
    expect(status(session, opts)).toEqual(before)
  })))

  test.each(["patch", "unexpected", "body_chunks"])("direct writes reject %s before any directory or file is created", key => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const execute = createPersistExecutor(opts.reviewStateRoot)
    expect(JSON.parse(execute({ op: "write_input", reviewRoot, input: { ...referenceInput(), [key]: BODY } })))
      .toEqual({ ok: false, reason: "input-schema", pointer: `/${key}`, detail: "unknown-key", expected: "documented reference-input field" })
    expect(fs.existsSync(reviewPath)).toBe(false)
  }))

  test("direct writes reject transport fields inside fact records and report bounded pointers", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    for (const key of ["patch", "hunk_lines", "body_chunks"]) {
      expect(write_input({ reviewRoot, input: { ...referenceInput(), conventions: { rules: [{ [key]: BODY }] } } }, opts))
        .toMatchObject({ ok: false, reason: "input-schema", pointer: `/conventions/rules/0/${key}`, detail: "patch-transport-key" })
    }
    const result = write_input({ reviewRoot, input: { ...referenceInput(), ["x".repeat(10_000)]: BODY } }, opts)
    expect(result).toMatchObject({ ok: false, reason: "input-schema", detail: "unknown-key" })
    expect(JSON.stringify(result).length).toBeLessThan(500)
    expect(JSON.stringify(result)).not.toContain(BODY)
    expect(fs.existsSync(reviewPath)).toBe(false)
  }))

  test.each([false, true])("accepts quoted code and unified diff descriptions without treating their text as transport (staged=%s)", staged => withFixture(fixture => {
    const { reviewRoot, reviewPath, opts } = fixture
    const quote = '```typescript\nconst diff = "quoted"\n```\n@@ -1 +1 @@\n-before\n+after\n'
    const input = { ...referenceInput(), description: { source: "pr-body", text: quote.repeat(40) } }
    let result: WriteResult | StagingResult
    if (staged) {
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      for (const [key, value] of Object.entries(input)) {
        if (key !== "description") expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: true })
      }
      expect(append({ ...session, key: "description", value: { source: "pr-body" }, part: 0, parts: 3 }, opts)).toMatchObject({ ok: true })
      for (const part of [2, 1]) expect(append({ ...session, key: "description", path: ["text"], chunk: quote.repeat(20), part, parts: 3 }, opts)).toMatchObject({ ok: true })
      result = finalize({ ...session, expected_keys: Object.keys(input) }, opts)
    } else result = write_input({ reviewRoot, input }, opts)
    expect(result).toMatchObject({ ok: true })
    const bytes = fs.readFileSync(join(reviewPath, "review-input.json"))
    expectLineLimit(bytes.toString("utf8"))
    expect(JSON.parse(bytes.toString("utf8")).description.text_chunks.join("")).toBe(input.description.text)
    expect(auditPersistedReviewInput(bytes)).toEqual({ ok: true, bytes: bytes.length })
  }))

  test.each([false, true])("enforces the final persisted byte ceiling exactly and leaves no file on rejection (staged=%s)", staged => withFixture(fixture => {
    const { opts, reviewRoot, reviewPath } = fixture
    const tooLarge = referenceInputOfSize(REVIEW_INPUT_MAX_BYTES + 1)
    const oversized = staged ? finalize({ ...stageReferenceInput(tooLarge, fixture), expected_keys: Object.keys(tooLarge) }, opts)
      : write_input({ reviewRoot, input: tooLarge }, opts)
    expect(oversized).toEqual({ ok: false, reason: "input-too-large", bytes: 65_537, limit: 65_536, largest_fields: largestInputFields(JSON.parse(JSON.stringify(tooLarge))) })
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
    const exact = referenceInputOfSize(REVIEW_INPUT_MAX_BYTES)
    const accepted = staged ? finalize({ ...stageReferenceInput(exact, fixture), expected_keys: Object.keys(exact) }, opts)
      : write_input({ reviewRoot, input: exact }, opts)
    expect(accepted).toMatchObject({ ok: true, bytes: 65_536 })
    const bytes = fs.readFileSync(join(reviewPath, "review-input.json"))
    expect(bytes.length).toBe(REVIEW_INPUT_MAX_BYTES)
    expect(auditPersistedReviewInput(bytes)).toEqual({ ok: true, bytes: REVIEW_INPUT_MAX_BYTES })
    expect(write_input({ reviewRoot, input: tooLarge }, opts)).toMatchObject({ ok: false, reason: "input-too-large" })
    expect(fs.readFileSync(join(reviewPath, "review-input.json"))).toEqual(bytes)
  }))

  test.each(["patch", "unexpected", "body_chunks"])("staged closed writes reject %s without publishing a new receipt", key => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "schema", value: REVIEW_INPUT_SCHEMA }, opts)).toMatchObject({ ok: true })
    const before = status(session, opts)
    expect(append({ ...session, key, value: BODY }, opts)).toMatchObject({ ok: false, reason: "input-schema", pointer: `/${key}`, detail: "unknown-key" })
    expect(status(session, opts)).toEqual(before)
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))

  test("rejects invalid reference fields before the discriminator without accepting receipts", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    for (const invalid of [{ patch: BODY }, { unexpected: BODY }, { conventions: { details: { hunk_text: BODY } } }]) {
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      for (const [key, value] of Object.entries(invalid)) expect(append({ ...session, key, value }, opts)).toMatchObject({ ok: false, reason: "input-schema" })
      const before = status(session, opts)
      expect(status(session, opts)).toEqual(before)
      expect(before).toMatchObject({ ok: true, appended_parts: 0 })
      expect(append({ ...session, key: "schema", value: REVIEW_INPUT_SCHEMA }, opts)).toMatchObject({ ok: true })
    }
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))

  test("staged nested paths and complete finalization use the same schema checks", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "schema", value: REVIEW_INPUT_SCHEMA }, opts)).toMatchObject({ ok: true })
    expect(append({ ...session, key: "conventions", path: ["rules", "patch"], chunk: BODY }, opts))
      .toMatchObject({ ok: false, reason: "input-schema", pointer: "/conventions/rules/patch", detail: "patch-transport-key" })
    expect(finalize({ ...session, expected_keys: ["schema"] }, opts)).toMatchObject({ ok: false, reason: "input-schema", pointer: "/mode", detail: "missing-field" })
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))

  test("rejects an append as soon as accumulated minimal JSON exceeds the byte limit", () => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
    expect(append({ ...session, key: "schema", value: REVIEW_INPUT_SCHEMA }, opts)).toMatchObject({ ok: true })
    const questions: string[] = []
    for (let part = 0; part < 14; part++) {
      questions.push("€".repeat(1_500))
      expect(append({ ...session, key: "open_questions", value: [questions[part]], part, parts: 20 }, opts)).toMatchObject({ ok: true })
    }
    const before = status(session, opts)
    questions.push("€".repeat(1_500))
    const bytes = Buffer.byteLength(JSON.stringify({ schema: REVIEW_INPUT_SCHEMA, open_questions: questions }))
    expect(bytes).toBeGreaterThan(REVIEW_INPUT_MAX_BYTES)
    expect(append({ ...session, key: "open_questions", value: [questions[14]], part: 14, parts: 20 }, opts))
      .toEqual({ ok: false, reason: "input-too-large", bytes, limit: REVIEW_INPUT_MAX_BYTES, largest_fields: largestInputFields({ schema: REVIEW_INPUT_SCHEMA, open_questions: questions }) })
    expect(status(session, opts)).toEqual(before)
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))

  test.each([false, true])("rejects legacy copied hunks before persistence (staged=%s)", staged => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const hunks = Array<string>(4_000).fill("+quoted legacy line\n")
    const input = { files: [{ diff_hunks: hunks }] }
    let result: WriteResult | StagingResult
    if (staged) {
      const session = { reviewRoot, staging_id: stagingId(begin({ reviewRoot, target: "input" }, opts)) }
      result = append({ ...session, key: "files", part: 0, parts: 20, value: [{ diff_hunks: hunks.slice(0, 200) }] }, opts)
      expect(status(session, opts)).toMatchObject({ ok: true, appended_parts: 0 })
    } else result = write_input({ reviewRoot, input }, opts)
    expect(result).toMatchObject({ ok: false, reason: "input-schema", pointer: "/files", detail: "unknown-key" })
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))

  test.each([false, true])("requires the reference discriminator even when the other fields are valid (staged=%s)", staged => withFixture(({ opts, reviewRoot, reviewPath }) => {
    const { schema: _schema, ...input } = referenceInput()
    const result = staged ? finalize({ ...stageReferenceInput(input, { opts, reviewRoot }), expected_keys: Object.keys(input) }, opts) : write_input({ reviewRoot, input }, opts)
    expect(result).toMatchObject({ ok: false, reason: "input-schema", pointer: "/schema", detail: "missing-field" })
    expect(fs.existsSync(join(reviewPath, "review-input.json"))).toBe(false)
  }))
})

const operations = [
  { op: "write_document", args: { headSha: HEAD_SHA, sections: [{ heading: "Summary", body: BODY }] }, leaf: `${HEAD_SHA}/REVIEW_DOCUMENT.md` },
  { op: "read_document", args: { headSha: HEAD_SHA }, leaf: `${HEAD_SHA}/REVIEW_DOCUMENT.md` },
  { op: "write_input", args: { input: { ...referenceInput(), description: { source: "pr-body", text: BODY } } }, leaf: "review-input.json" },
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
