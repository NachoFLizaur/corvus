import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import released from "./fixtures/rounds-0.12.0.json"
import type { ReviewControls } from "../review-controls"
import { stableEvidenceIdentity } from "../review-evidence-binding"
import { canonicalEvidenceJson, sealEvidenceIdentity, type EvidenceIdentity } from "../review-evidence-identity"
import { inspectGenerations, publishGeneration, type CurrentGeneration, type ReviewGenerationFs } from "../review-generation-store"
import { GENERATION_MANIFEST_FILE, GENERATION_POINTER_FILE, generationDirectoryName, roundEntryName } from "../review-storage-class"
import { createHistoryProvider, deriveReceiptIdentity, validateHistoryIdentity } from "../review-history"
import { acquire } from "../review-lock"
import { canonicalize, freeze, preview, type CandidateRequest } from "../review-payload"
import { createPersistExecutor, type PersistOptions } from "../review-persist"
import { RECEIPT_DIRECTORY_ENV, readPublicationReceipts, writePublicationReceipt } from "../review-receipts"
import { computeHistory, computeRound, type RoundComputeInput, type RoundComputeOptions } from "../review-round-compute"
import { createRunArea, newCaptureId, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { savedStringParts, SAVED_PART_ENCODED_LIMIT } from "../review-saved-candidate"

const HEAD = "a".repeat(40), NOW = "2026-01-02T12:00:00.000Z"
const ids = [1, 2, 3].map(index => `logic-standards-plain-std-00${index}`)
const finding = (id: string) => `**minor** (standards/correctness, ${id}): Retained finding`
const hash = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
async function fixture(local = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-saved-"))), repository = join(directory, "repository")
  const reviewStateRoot = join(repository, ".corvus"), reviewRoot = local ? "reviews/local-topic" : "reviews/pr42", root = join(reviewStateRoot, reviewRoot)
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(join(repository, ".git"))
  const identity = local ? { name: "project", pr: null, branch: "topic" } : { owner: "example", name: "project", pr: 42 }
  const args: RoundComputeInput = { reviewRoot, code_head: HEAD, ...identity, config: {}, intent: "fresh", runId: "saved-review", attempt_id: randomUUID() }
  const opts: RoundComputeOptions & { stateDirectory: string } = { reviewStateRoot, stateDirectory: repository, now: () => new Date(NOW),
    decisionSource: () => ({ ok: true, aliases: analysis.aliases }),
    receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } } }
  const execute = createPersistExecutor(reviewStateRoot, opts)
  const call = (input: object, caller = "corvus-review") => {
    const value = { reviewRoot, ...input }
    expect(JSON.stringify(value).length).toBeLessThanOrEqual(6_000)
    return JSON.parse(execute(value, caller))
  }
  const marker = (round = 1) => `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${HEAD} round=${round} -->`
  const candidate: CandidateRequest = { commit_id: HEAD, event: "COMMENT", body: `${marker()}\n\n${finding(ids[0])}`,
    comments: [{ path: "source.ts", line: 4, side: "RIGHT", body: finding(ids[1]) },
      { path: "other.ts", line: 8, side: "RIGHT", body: finding(ids[2]) }] }
  const cache = process.env.XDG_CACHE_HOME; process.env.XDG_CACHE_HOME = join(directory, "cache")
  const analysis: ReviewControls["analysis"] = { delta_base: null, coverage_record: null, degradation: [],
    omissions: { aliases: 0, incomplete_units: 0, coverage_gaps: 0 }, local_snapshot_id: null,
    evidence_id: null, mode: local ? "local" : "pr", owner: local ? null : "example",
    repo: "project", pr_number: local ? null : 42,
    branch: local ? "topic" : null, base_sha: "b".repeat(40), observed_head: HEAD, dirty: local ? true : null, action: "COMMENT_ONLY", event: "COMMENT",
    reviewability: "complete", autonomous: true, delta: { available: false, reviewed_head_sha: null }, scope: "full", coverage_gaps: [],
    unit_results: [{ tuple: ["plain", "std", "standards", "correctness"], status: "completed" }], coverage_complete: true, sampled: false,
    reduced_scope: false, coverage_warning: null, ledger_condensed: false, ledger_limitation: null,
    history: { source: local ? "local" : "fetched", complete: true, disclosures: [] },
    aliases: [{ alias_id: "logic-spec-v3-q001-001", presented_id: ids[0], kind: "cross_axis" }] }
  const controls = () => {
    Object.assign(args, { scope: "full" })
  }
  expect(acquire({ reviewRoot, runId: args.runId }, opts).ok).toBe(true)
  const history = await computeHistory({ reviewRoot, ...identity, config: {}, intent: "history", runId: args.runId }, opts)
  args.attempt_id = history.attempt_id!
  controls()
  return { directory, repository, root, reviewRoot, identity, args, opts, candidate, call, marker, controls, analysis,
    cleanup: () => { if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
      fs.rmSync(directory, { recursive: true, force: true }) } }
}
type Fixture = Awaited<ReturnType<typeof fixture>>
async function using(run: (f: Fixture) => Promise<void>, local = false) {
  const f = await fixture(local)
  try { await run(f) } finally { f.cleanup() }
}
function appendString(f: Fixture, staging_id: string, field: "body" | "path", text: string, comment?: number, anchor?: object) {
  const chunks = savedStringParts(text)
  for (const [part, chunk] of chunks.entries()) expect(f.call({ op: "append", staging_id, field, text: chunk, part, parts: chunks.length,
    ...(comment === undefined ? {} : { comment }), ...(part === 0 && anchor ? { anchor } : {}) })).toMatchObject({ ok: true })
  return chunks.length
}
function stage(f: Fixture, candidate = f.candidate) {
  const begun = f.call({ op: "begin", target: "candidate", commit_id: candidate.commit_id, event: candidate.event })
  expect(begun.ok).toBe(true)
  appendString(f, begun.staging_id, "body", candidate.body)
  for (const [index, { path, body, ...anchor }] of candidate.comments.entries()) {
    appendString(f, begun.staging_id, "path", path, index, anchor); appendString(f, begun.staging_id, "body", body, index)
  }
  expect(f.call({ op: "finalize", staging_id: begun.staging_id, expected_comments: candidate.comments.length })).toMatchObject({ ok: true })
  expect(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).toBe(canonicalize(candidate))
}
async function seal(f: Fixture, base?: { round: number; generation_id: string }) {
  const result = await computeRound(base ? { reviewRoot: f.reviewRoot, code_head: HEAD, ...f.identity, config: {}, runId: f.args.runId,
    intent: "revision", round: base.round, base_generation: base.generation_id } : f.args, f.opts)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result
}
async function nextAttempt(f: Fixture) {
  const history = await computeHistory({ reviewRoot: f.reviewRoot, ...f.identity, config: {}, intent: "history", runId: f.args.runId }, f.opts)
  f.args.attempt_id = history.attempt_id!
}
function seed(f: Fixture, base: { round: number; generation_id: string }, extra: object = {}) {
  const result = f.call({ op: "begin", target: "candidate", base: { round: base.round, generation_id: base.generation_id }, code_head: HEAD, ...f.identity, ...extra })
  expect(result.ok).toBe(true)
  return result.staging_id as string
}
function index(f: Fixture, extra: object = {}) {
  return f.call({ op: "read_generation", code_head: HEAD, ...f.identity, ...extra })
}
function current(f: Fixture): CurrentGeneration {
  const identity = validateHistoryIdentity(f.args, f.args, f.opts), receiptIdentity = deriveReceiptIdentity(f.reviewRoot, identity, f.opts)
  const result = inspectGenerations({ reviewRoot: f.reviewRoot, identity: receiptIdentity }, f.opts)
  if (!result.ok) throw new Error(result.reason)
  const row = result.allocations.find(row => row.ok)
  if (!row?.ok) throw new Error("Missing current generation")
  return row
}
function readAll(f: Fixture, saved: ReturnType<typeof index>) {
  const values = new Map<string, string>()
  for (const entry of saved.strings as Array<{ id: string; parts: number; sha256: string; length: number }>) {
    const comment = /^comments\[(\d+)\]\.(path|body)$/.exec(entry.id)
    const fields = comment ? { comment: Number(comment[1]), field: comment[2] } : { field: entry.id }
    let text = ""
    for (let part = 0; part < entry.parts; part++) {
      const value = index(f, { round: saved.round, generation_id: saved.generation_id, ...fields, part })
      expect(value).toMatchObject({ ok: true, part, parts: entry.parts, sha256: entry.sha256, candidate_sha256: saved.candidate_sha256,
        manifest_digest: saved.manifest_digest, generation_id: saved.generation_id })
      expect(JSON.stringify(value.text).length).toBeLessThanOrEqual(SAVED_PART_ENCODED_LIMIT)
      expect(JSON.stringify(value).length).toBeLessThan(6_000)
      text += value.text
    }
    expect(text.length).toBe(entry.length); expect(hash(text)).toBe(entry.sha256)
    values.set(entry.id, text)
  }
  return values
}

function savedIdentity(id = "saved-capture"): EvidenceIdentity {
  return sealEvidenceIdentity({ schema: "evidence/1", mode: "pr", owner: "example", name: "project", pr: 42,
    observed_head: HEAD, code_head: HEAD, requested_base: "b".repeat(40), merge_base: "b".repeat(40), merge_base_source: "local", local_snapshot: null,
    patch: { policy: "canonical-patch/1", id, source: "git-objects", sha256: "c".repeat(64), files: 1, reviewable_files: 1, hunks: 1, bytes: 10 } })
}
function installEvidence(f: Fixture, identity: EvidenceIdentity): Buffer {
  const area = createRunArea(f.repository, f.args.runId)
  if (!("unavailable" in identity.patch)) {
    identity.patch.id = newCaptureId(area)
    const { evidence_id: _id, ...fields } = identity; identity.evidence_id = sealEvidenceIdentity(fields).evidence_id
  }
  writeIdentityRecord(area, identity)
  f.args.evidence = { evidence_id: identity.evidence_id }
  f.analysis.evidence_id = identity.evidence_id; f.controls()
  return Buffer.from(canonicalEvidenceJson(identity))
}
function installUnavailable(f: Fixture): void {
  f.args.evidence = { unavailable: "objects-unavailable" }
  f.analysis.evidence_id = null; f.controls()
}

describe("saved candidate parts and seeded revisions", () => {
  test("receipted controls/3 members cannot be read or seeded as controls/5", () => using(async f => {
    stage(f); await seal(f)
    const original = current(f), controls = JSON.parse(Buffer.from(original.members["controls.json"]).toString())
    const identity = validateHistoryIdentity(f.args, f.args, f.opts)
    const older = publishGeneration({ reviewRoot: f.reviewRoot, identity: deriveReceiptIdentity(f.reviewRoot, identity, f.opts), codeHead: HEAD,
      runId: f.args.runId, round: 2, revision: 1, attemptId: randomUUID(), evidenceIdentityDigest: original.manifest.evidence_identity_digest,
      authenticatedAuthor: original.manifest.authenticated_author, createdAt: NOW, intent: { kind: "fresh" },
      members: { ...original.members, "controls.json": Buffer.from(JSON.stringify({ ...controls, schema: "controls/3" }) + "\n") } }, f.opts)
    if (!older.ok) throw new Error(JSON.stringify(older))
    expect(index(f, { round: 2 })).toMatchObject({ ok: false, reason: "invalid-generation-controls" })
    expect(f.call({ op: "begin", target: "candidate", code_head: HEAD, ...f.identity,
      base: { round: 2, generation_id: older.generationId } })).toMatchObject({ ok: false, reason: "invalid-generation-controls" })
  }))
  test("index reports sealed evidence without claiming that expired capture handles remain readable", () => using(async f => {
    const identity = savedIdentity(), member = installEvidence(f, identity)
    stage(f); await seal(f)
    expect(index(f)).toMatchObject({ ok: true, evidence: { available: true, complete: true, stable: stableEvidenceIdentity(identity) } })
    expect(index(f)).not.toHaveProperty("evidence_match")
    expect<Buffer>(Buffer.from(current(f).members["evidence.json"])).toEqual(member)
  }))

  test.each(["absent", "identity-unavailable", "patch-unavailable", "api-bracketed"])("index reports truthful %s evidence availability and completeness", kind => using(async f => {
    if (kind === "identity-unavailable") installUnavailable(f)
    else if (kind !== "absent") {
      const { evidence_id: _id, ...fields } = savedIdentity()
      if ("unavailable" in fields.patch) throw new Error("Expected patch")
      installEvidence(f, sealEvidenceIdentity({ ...fields, patch: kind === "patch-unavailable"
        ? { unavailable: "capture-failed" } : { ...fields.patch, source: "api-bracketed" } }))
    }
    stage(f); await seal(f)
    const result = index(f, { evidence_id: "f".repeat(64) })
    expect(result).toMatchObject({ ok: true, evidence: { available: kind === "api-bracketed", complete: false,
      reason: kind === "absent" ? "evidence-absent" : kind === "identity-unavailable" ? "objects-unavailable"
         : kind === "patch-unavailable" ? "evidence-run-unverified" : "api-bracketed" }, evidence_match: "unknown" })
    if (kind !== "api-bracketed") expect(result.evidence.stable).toBeNull()
    else expect(result.evidence.stable).not.toBeNull()
  }))

  test("live evidence comparison ignores per-run handles, detects changed content and becomes unknown after release", () => using(async f => {
    const previous = process.env.XDG_CACHE_HOME
    process.env.XDG_CACHE_HOME = join(f.directory, "cache")
    try {
      installEvidence(f, savedIdentity()); stage(f); const first = await seal(f)
      const area = createRunArea(f.repository, "resume-capture"), identity = savedIdentity(newCaptureId(area))
      writeIdentityRecord(area, identity)
      expect(index(f, { evidence_id: identity.evidence_id })).toMatchObject({ ok: true, evidence_match: "same" })
      const noHostDirectory = createPersistExecutor(f.opts.reviewStateRoot, { receipts: f.opts.receipts })
      expect(JSON.parse(noHostDirectory({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD, ...f.identity, evidence_id: identity.evidence_id })))
        .toMatchObject({ ok: true, evidence_match: "unknown" })
      const { evidence_id: _id, ...fields } = identity
      if ("unavailable" in fields.patch) throw new Error("Expected patch")
      const changed = sealEvidenceIdentity({ ...fields, patch: { ...fields.patch, sha256: "d".repeat(64) } })
      writeIdentityRecord(area, changed)
      expect(index(f, { evidence_id: changed.evidence_id })).toMatchObject({ ok: true, evidence_match: "different" })
      expect(index(f, { evidence_id: "f".repeat(64) })).toMatchObject({ ok: true, evidence_match: "unknown" })
      const part = index(f, { generation_id: first.generation_id, field: "body", part: 0, evidence_id: changed.evidence_id })
      expect(part).toMatchObject({ ok: true, text: f.candidate.body })
      expect(part).not.toHaveProperty("evidence"); expect(part).not.toHaveProperty("evidence_match")
      expect(releaseRunArea(f.repository, "resume-capture")).toEqual({ state: "released" })
      expect(index(f, { evidence_id: identity.evidence_id })).toMatchObject({ ok: true, evidence_match: "unknown" })
    } finally {
      if (previous === undefined) delete process.env.XDG_CACHE_HOME
      else process.env.XDG_CACHE_HOME = previous
    }
  }))

  test("invalid evidence comparison arguments reject without returning saved text", () => using(async f => {
    stage(f); await seal(f)
    for (const evidence_id of [null, "unknown", "a".repeat(64) + "\n", "A".repeat(64)]) {
      expect(index(f, { evidence_id })).toEqual({ ok: false, reason: "invalid-arguments" })
    }
  }))

  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("seed copy I/O errors retain %s without installing a revision", code => using(async f => {
    stage(f); const first = await seal(f), staging_id = seed(f, first), before = fs.readFileSync(join(f.root, "candidate.json"))
    const path = join(f.root, ".staging/candidate/seed.json")
    for (const method of ["lstatSync", "statSync", "readFileSync"]) {
      const io: ReviewGenerationFs = new Proxy({ ...fs }, { get(target, key) {
        const original = Reflect.get(target, key)
        return key === method ? (targetPath: string) => {
          if (targetPath === path) throw Object.assign(new Error("denied"), { code })
          return original(targetPath)
        } : original
      } })
      const execute = createPersistExecutor(f.opts.reviewStateRoot, { ...f.opts, fs: io })
      expect(JSON.parse(execute({ op: "finalize", reviewRoot: f.reviewRoot, staging_id, expected_comments: 2 }, "corvus-review")))
        .toEqual({ ok: false, reason: "seed-read-error", code })
      expect(fs.readFileSync(join(f.root, "candidate.json"))).toEqual(before)
    }
  }))

  test("seed begin carries generation I/O codes and a missing staged seed keeps its existing reason", async () => using(async f => {
    stage(f); const first = await seal(f)
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (path.includes(generationDirectoryName(first.generation_id)) && path.endsWith("candidate.json")) {
        throw Object.assign(new Error("denied"), { code: "EIO" })
      }
      return fs.readFileSync(path)
    } }
    const execute = createPersistExecutor(f.opts.reviewStateRoot, { ...f.opts, fs: io })
    expect(JSON.parse(execute({ op: "begin", reviewRoot: f.reviewRoot, target: "candidate", code_head: HEAD, ...f.identity,
      base: { round: 1, generation_id: first.generation_id } }, "corvus-review")))
      .toEqual({ ok: false, reason: "generation-read-error", code: "EIO" })
    const staging_id = seed(f, first)
    fs.unlinkSync(join(f.root, ".staging/candidate/seed.json"))
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 })).toEqual({ ok: false, reason: "unknown-staging" })
  }))

  test("implicit reads rule out newer gaps newest-first without hashing older revisions, older rounds or other heads", async () => using(async f => {
    stage(f); await seal(f)
    const original = current(f), receiptIdentity = deriveReceiptIdentity(f.reviewRoot, validateHistoryIdentity(f.args, f.args, f.opts), f.opts)
    const fresh = async (round: number) => {
      await nextAttempt(f); f.controls(); f.candidate.body = `${f.marker(round)}\n${finding(ids[0])}`
      stage(f); return seal(f)
    }
    const selected = await fresh(2), third = await fresh(3)
    f.candidate.body += "\nRevised presentation"; stage(f)
    const revised = await seal(f, third), fourth = await fresh(4), otherHead = "b".repeat(40)
    const other = publishGeneration({ reviewRoot: f.reviewRoot, identity: receiptIdentity, codeHead: otherHead, runId: f.args.runId,
      round: 5, revision: 1, attemptId: randomUUID(), evidenceIdentityDigest: original.manifest.evidence_identity_digest,
      authenticatedAuthor: original.manifest.authenticated_author, createdAt: NOW, intent: { kind: "fresh" },
      members: { ...original.members, "candidate.json": Buffer.from(canonicalize({ ...f.candidate, commit_id: otherHead,
        body: f.candidate.body.replace(HEAD, otherHead) })) } }, f.opts)
    if (!other.ok) throw new Error(JSON.stringify(other))
    const store = readPublicationReceipts(receiptIdentity, f.opts.receipts)
    if (!store.ok) throw new Error(store.reason)
    const entry = (saved: typeof third) => {
      const receipt = store.receipts.find(row => row.generation_id === saved.generation_id)!
      return join(f.root, HEAD, roundEntryName(saved.round, receipt.allocation_id))
    }
    fs.writeFileSync(join(entry(third), GENERATION_POINTER_FILE), JSON.stringify({ schema_version: 1,
      generation_id: third.generation_id, manifest_digest: third.manifest_digest }) + "\n")
    for (const saved of [revised, fourth]) {
      const path = join(entry(saved), generationDirectoryName(saved.generation_id), "candidate.json"), bytes = fs.readFileSync(path)
      bytes[0] ^= 1; fs.writeFileSync(path, bytes)
    }
    const paths: string[] = [], io: ReviewGenerationFs = { ...fs, readFileSync(path) { paths.push(path); return fs.readFileSync(path) } }
    const execute = createPersistExecutor(f.opts.reviewStateRoot, { ...f.opts, fs: io })
    const result = JSON.parse(execute({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD, ...f.identity }, "corvus-review"))
    expect(result).toMatchObject({ ok: true, round: 2, generation_id: selected.generation_id,
      newer_gap_rounds: [{ round: 4, reason: "missing-or-corrupt" }, { round: 3, reason: "missing-or-corrupt" }] })
    const touched = () => [...new Set(paths.flatMap(path => { const match = /\/(generation-[^/]+)\//.exec(path); return match ? [match[1]] : [] }))]
    expect(touched()).toEqual([fourth.generation_id, revised.generation_id, selected.generation_id].map(generationDirectoryName))
    expect(touched()).not.toContain(generationDirectoryName(original.generationId))
    expect(touched()).not.toContain(generationDirectoryName(third.generation_id))
    expect(touched()).not.toContain(generationDirectoryName(other.generationId))
    paths.length = 0
    expect(JSON.parse(execute({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD, ...f.identity, round: 3 }, "corvus-review")))
      .toEqual({ ok: false, reason: "generation-member-digest-mismatch" })
    expect(touched()).toEqual([generationDirectoryName(revised.generation_id)])
  }))

  test.each(["pending", "missing", "unreceipted"])("an implicit index discloses a newer %s round at the same head", kind => using(async f => {
    stage(f); const first = await seal(f), currentRound = current(f)
    const allocation = randomUUID(), generation = randomUUID()
    if (kind === "unreceipted") fs.mkdirSync(join(f.root, HEAD, roundEntryName(2, allocation)))
    else expect(writePublicationReceipt(currentRound.manifest.mode === "pr"
      ? { mode: "pr", owner: "example", name: "project", pr: 42, namespace: f.reviewRoot }
      : { mode: "local", stateDirectory: f.repository, namespace: f.reviewRoot }, {
      ...currentRound.receipt, round: 2, allocation_id: allocation, generation_id: generation, attempt_id: randomUUID(),
      state: kind === "pending" ? "pending" : "published",
    }, f.opts.receipts).ok).toBe(true)
    const reason = kind === "pending" ? "publication-outcome-unknown" : kind === "missing" ? "missing-or-corrupt" : "saved-elsewhere-no-local-receipt"
    expect(index(f)).toMatchObject({ ok: true, round: 1, generation_id: first.generation_id, newer_gap_rounds: [{ round: 2, reason }] })
    expect(index(f, { round: 1 })).not.toHaveProperty("newer_gap_rounds")
  }))

  test("implicit indexes expose an empty newer-gap list when the newest round is usable", async () => using(async f => {
    stage(f); await seal(f)
    expect(index(f)).toMatchObject({ ok: true, round: 1, newer_gap_rounds: [] })
  }))

  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("saved part I/O failures retain %s and return no text", code => using(async f => {
    stage(f); const first = await seal(f)
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (path.includes(first.generation_id) && path.endsWith("candidate.json")) throw Object.assign(new Error("denied"), { code })
      return fs.readFileSync(path)
    } }
    const execute = createPersistExecutor(f.opts.reviewStateRoot, { ...f.opts, fs: io })
    expect(JSON.parse(execute({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD, ...f.identity,
      round: 1, generation_id: first.generation_id, field: "body", part: 0 }, "corvus-review")))
      .toEqual({ ok: false, reason: "generation-read-error", code })
  }))

  // Both rounds, their manifests and receipts are the bytes that the released 0.12.0 wrote in a review of two heads on a real host.
  test("rounds sealed by 0.12.0, one with too many aliases, are read, revised and continued", () => using(async f => {
    for (const [path, text] of Object.entries(released)) {
      fs.mkdirSync(dirname(join(f.directory, path)), { recursive: true }); fs.writeFileSync(join(f.directory, path), text)
    }
    const reviewRoot = "reviews/pr7", identity = { reviewRoot, owner: "example", name: "project", pr: 7 }, runId = "after-upgrade"
    const [first, second] = ["9747a4b5758d8cd34fbd8ada74effe23f507a7d9", "f301c260adcb0894fcdcf856b8e6c5ef8d620fa3"]
    const opts = { ...f.opts, historyProvider: createHistoryProvider({ ok: true, author: "reviewer", reviews: [], api_calls: 1 }) }
    const execute = createPersistExecutor(f.opts.reviewStateRoot, opts), call = (args: object) => JSON.parse(execute({ reviewRoot, ...args }, "corvus-review"))
    expect(acquire({ reviewRoot, runId }, opts).ok).toBe(true)
    for (const [code_head, aliases, coverage] of [[first, 64, ["aliases-over-bound:8", "coverage-incomplete", "reviewability:partial"]],
      [second, 1, []]] as const) {
      const { round, generation_id, strings } = call({ op: "read_generation", ...identity, code_head })
      const select = { op: "read_generation", ...identity, code_head, round, generation_id }
      const text = (field: string) => Array.from({ length: strings.find((row: { id: string }) => row.id === field).parts },
        (_, part) => call({ ...select, field, part }).text).join("")
      expect(JSON.parse(text("controls")).analysis.aliases).toHaveLength(aliases)
      const { staging_id } = call({ op: "begin", target: "candidate", ...identity, code_head, base: { round, generation_id } })
      call({ op: "append", staging_id, field: "body", text: `${text("body")}\nClarified.`, part: 0, parts: 1 })
      expect(call({ op: "finalize", staging_id, expected_comments: 0 }).ok).toBe(true)
      const revised = await computeRound({ ...identity, config: {}, runId, intent: "revision", code_head, round, base_generation: generation_id }, opts)
      expect(revised).toMatchObject({ ok: true, revision: 2, full: !coverage.length, coverage, origin_available: false, counts: JSON.parse(Object.entries(released).find(([path]) => path.includes(generation_id) && path.endsWith("verdict.json"))![1]).counts })
    }
    const next = await computeHistory({ ...identity, config: {}, intent: "history", runId }, opts)
    expect(next).toMatchObject({ ok: true, round: 3, delta_base: second, refuse_delta: false })
  }))

  test("oversized strings save, read byte-identically and relocate with only changed strings in bounded calls", async () => using(async f => {
    const escaped = "é😀\"\\\n".repeat(4_000)
    f.candidate.body += `\n${escaped}`
    f.candidate.comments[0].path = Array.from({ length: 400 }, () => "é😀\"".repeat(14)).join("/")
    f.candidate.comments[0].body += `\n${escaped}`
    for (const text of [f.candidate.body, f.candidate.comments[0].path, f.candidate.comments[0].body]) expect(text.length).toBeGreaterThanOrEqual(20_000)
    stage(f)
    const first = await seal(f), original = fs.readFileSync(join(f.root, "candidate.json")), before = index(f, { round: 1, generation_id: first.generation_id })
    expect(before).toMatchObject({ ok: true, revision: 1, manifest_digest: first.manifest_digest, candidate_sha256: hash(original), comments: 2 })
    const values = readAll(f, before)
    const rebuilt: CandidateRequest = { commit_id: before.commit_id, event: before.event, body: values.get("body")!,
      comments: before.anchors.map((anchor: object, i: number) => ({ ...anchor, path: values.get(`comments[${i}].path`)!, body: values.get(`comments[${i}].body`)! })) }
    expect(Buffer.from(canonicalize(rebuilt))).toEqual(original)
    expect(values.get("controls")).toBe(Buffer.from(current(f).members["controls.json"]).toString("utf8"))
    expect(hash(values.get("controls")!)).toBe(before.controls_sha256)
    const generation = current(f), manifest = join(f.root, HEAD, roundEntryName(1, generation.allocationId),
      generationDirectoryName(first.generation_id), GENERATION_MANIFEST_FILE)
    expect(hash(fs.readFileSync(manifest))).toBe(first.manifest_digest)
    const staging_id = seed(f, first), body = `${values.get("body")}\n\n${values.get("comments[1].body")}`
    const bodyParts = appendString(f, staging_id, "body", body)
    const pathParts = before.strings.find((row: { id: string }) => row.id === "comments[0].path").parts
    for (let part = 0; part < pathParts; part++) {
      const value = index(f, { round: 1, generation_id: first.generation_id, field: "path", comment: 0, part })
      expect(value.ok).toBe(true)
      expect(f.call({ op: "append", staging_id, field: "path", comment: 0, text: value.text, part: value.part, parts: value.parts,
        ...(part === 0 ? { anchor: { line: 10, side: "RIGHT", start_line: 7, start_side: "RIGHT" } } : {}) })).toMatchObject({ ok: true })
    }
    expect(f.call({ op: "status", staging_id })).toMatchObject({ ok: true, appended_parts: bodyParts + pathParts, missing: [] })
    expect(f.call({ op: "finalize", staging_id, expected_comments: 1, base_comments: [0] })).toMatchObject({ ok: true })
    const edited: CandidateRequest = { ...f.candidate, body, comments: [{ ...f.candidate.comments[0], line: 10, start_line: 7, start_side: "RIGHT" }] }
    expect(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).toBe(canonicalize(edited))
    const second = await seal(f, first)
    expect(second).toMatchObject({ round: 1, revision: 2, counts: first.counts })
    const after = index(f, { round: 1, generation_id: second.generation_id })
    expect(after.anchors).toEqual([{ line: 10, side: "RIGHT", start_line: 7, start_side: "RIGHT" }])
    expect(readAll(f, after).get("comments[0].body")).toBe(f.candidate.comments[0].body)
    expect(index(f, { round: 1, generation_id: first.generation_id, field: "body", part: 0 })).toEqual({ ok: false, reason: "stale-generation" })
  }))

  test("greedy encoded boundaries preserve pairs, lone surrogates, escapes and exact concatenation", () => {
    for (const prefix of ["x".repeat(4_997), '"'.repeat(2_498), "\\\n".repeat(1_249)]) {
      const text = prefix + "😀" + "é\ud800\"\\\n".repeat(4_000), parts = savedStringParts(text)
      expect(parts.join("")).toBe(text)
      expect(parts.length).toBeGreaterThan(1)
      for (const [i, part] of parts.entries()) {
        expect(JSON.stringify(part).length).toBeLessThanOrEqual(5_000)
        if (i < parts.length - 1) {
          const point = String.fromCodePoint(parts[i + 1].codePointAt(0)!)
          expect(JSON.stringify(part + point).length).toBeGreaterThan(5_000)
          expect(/[\ud800-\udbff]$/.test(part) && /^[\udc00-\udfff]/.test(parts[i + 1])).toBe(false)
        }
      }
    }
  })

  test("explicit rounds remain readable while omission selects the latest trusted round at the head", async () => using(async f => {
    stage(f); const first = await seal(f)
    await nextAttempt(f); f.controls()
    f.candidate.body = `${f.marker(2)}\n${finding(ids[0])}`
    stage(f); const second = await seal(f)
    expect(index(f)).toMatchObject({ ok: true, round: 2, generation_id: second.generation_id })
    expect(index(f, { round: 1, generation_id: first.generation_id })).toMatchObject({ ok: true, round: 1, generation_id: first.generation_id })
    expect(index(f, { round: 2, generation_id: first.generation_id })).toEqual({ ok: false, reason: "stale-generation" })
  }))

  test.each(["candidate.json", "controls.json"] as const)("tampered %s is a distinct member-digest read error without text or fallback", async member => using(async f => {
    stage(f); const first = await seal(f), staging_id = seed(f, first)
    appendString(f, staging_id, "body", `${f.candidate.body}\nEdit`)
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 }).ok).toBe(true)
    const latest = await seal(f, first), selected = current(f)
    const entry = join(f.root, HEAD, roundEntryName(1, selected.allocationId))
    fs.writeFileSync(join(entry, GENERATION_POINTER_FILE), JSON.stringify({ schema_version: 1, generation_id: first.generation_id, manifest_digest: first.manifest_digest }) + "\n")
    fs.appendFileSync(join(entry, generationDirectoryName(latest.generation_id), member), "tampered")
    expect(index(f, { round: 1, generation_id: latest.generation_id, field: "body", part: 0 }))
      .toEqual({ ok: false, reason: "generation-member-digest-mismatch" })
    expect(index(f, { round: 1 })).toEqual({ ok: false, reason: "generation-member-digest-mismatch" })
    expect(index(f)).toEqual({ ok: false, reason: "generation-member-digest-mismatch" })
  }))

  test("unreceipted generations disclose the gap and refuse both text reads and seeds", async () => using(async f => {
    stage(f); const first = await seal(f)
    fs.rmSync(join(f.directory, "receipts"), { recursive: true })
    expect(index(f, { round: 1, field: "body", part: 0 })).toEqual({ ok: false, reason: "saved-elsewhere-no-local-receipt" })
    expect(f.call({ op: "begin", target: "candidate", code_head: HEAD, ...f.identity, base: { round: 1, generation_id: first.generation_id } }))
      .toEqual({ ok: false, reason: "saved-elsewhere-no-local-receipt" })
    expect(fs.existsSync(join(f.root, ".staging/candidate"))).toBe(false)
  }))

  test("reordered and dropped comments inherit by explicit base index and cannot add or duplicate comments", async () => using(async f => {
    stage(f); const first = await seal(f)
    const reordered = seed(f, first)
    appendString(f, reordered, "body", `${f.candidate.body}\nEdited`)
    appendString(f, reordered, "body", `${f.candidate.comments[1].body}\nEdited inline`, 0)
    expect(f.call({ op: "finalize", staging_id: reordered, expected_comments: 2, base_comments: [1, 0] }).ok).toBe(true)
    expect(JSON.parse(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).comments).toEqual([
      { ...f.candidate.comments[1], body: `${f.candidate.comments[1].body}\nEdited inline` }, f.candidate.comments[0] ])
    const second = await seal(f, first), dropping = seed(f, second)
    expect(f.call({ op: "finalize", staging_id: dropping, expected_comments: 1 })).toEqual({ ok: false, reason: "base-comments-required" })
    for (const base_comments of [[null], [2], [-1], [0, 0]]) expect(f.call({ op: "finalize", staging_id: dropping,
      expected_comments: base_comments.length, base_comments })).toEqual({ ok: false, reason: "invalid-base-comments" })
    expect(f.call({ op: "finalize", staging_id: dropping, expected_comments: 1, base_comments: [1] }).ok).toBe(true)
    expect(JSON.parse(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).comments).toEqual([f.candidate.comments[0]])
    expect((await seal(f, second)).revision).toBe(3)
  }))

  test("seeded presentation preserves finding identities and rejects newly introduced findings before installation", async () => using(async f => {
    stage(f); const first = await seal(f), original = fs.readFileSync(join(f.root, "candidate.json"))
    for (const prefix of ["", "[pass:plain][unit:whole_diff:std] "]) {
      const staging_id = seed(f, first)
      appendString(f, staging_id, "body", `${f.candidate.body}\n${prefix}${finding("logic-standards-plain-std-004")}`)
      expect(f.call({ op: "finalize", staging_id, expected_comments: 2 })).toEqual({ ok: false, reason: "revision-gains-identities" })
      expect(fs.readFileSync(join(f.root, "candidate.json"))).toEqual(original)
    }
    const benign = seed(f, first)
    appendString(f, benign, "body", `${f.candidate.body}\nPresentation clarification`)
    expect(f.call({ op: "finalize", staging_id: benign, expected_comments: 2 }).ok).toBe(true)
    expect((await seal(f, first)).counts).toEqual(first.counts)
  }))

  test("superseded seeds are refused at begin and finalize even when the pointer is reverted", async () => using(async f => {
    stage(f); const first = await seal(f), staging_id = seed(f, first)
    appendString(f, staging_id, "body", `${f.candidate.body}\nStaged edit`)
    const bytes = fs.readFileSync(join(f.root, "candidate.json"))
    fs.writeFileSync(join(f.root, "candidate.json"), canonicalize({ ...f.candidate, body: `${f.candidate.body}\nAnother revision` }))
    const second = await seal(f, first), selected = current(f)
    const pointer = join(f.root, HEAD, roundEntryName(1, selected.allocationId), GENERATION_POINTER_FILE)
    fs.writeFileSync(pointer, JSON.stringify({ schema_version: 1, generation_id: first.generation_id, manifest_digest: first.manifest_digest }) + "\n")
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 })).toEqual({ ok: false, reason: "stale-generation" })
    expect(f.call({ op: "begin", target: "candidate", code_head: HEAD, ...f.identity, base: { round: 1, generation_id: first.generation_id } }))
      .toEqual({ ok: false, reason: "stale-generation" })
    expect(index(f, { round: 1 })).toMatchObject({ ok: true, generation_id: second.generation_id })
    expect(fs.readFileSync(join(f.root, "candidate.json"))).not.toEqual(bytes)
  }))

  test("seed digest mismatch and incomplete replacement strings preserve the installed candidate", async () => using(async f => {
    stage(f); const first = await seal(f), original = fs.readFileSync(join(f.root, "candidate.json")), staging_id = seed(f, first)
    expect(f.call({ op: "append", staging_id, field: "body", text: "Partial", part: 0, parts: 2 }).ok).toBe(true)
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 })).toMatchObject({ ok: false, reason: "incomplete-staging", missing: [{ key: "body", parts: [1] }] })
    const complete = seed(f, first)
    fs.appendFileSync(join(f.root, ".staging/candidate/seed.json"), "tampered")
    expect(f.call({ op: "finalize", staging_id: complete, expected_comments: 2 })).toEqual({ ok: false, reason: "seed-digest-mismatch" })
    expect(fs.readFileSync(join(f.root, "candidate.json"))).toEqual(original)
  }))

  test("seed headers default from the base and supplied headers must match", async () => using(async f => {
    stage(f); const first = await seal(f)
    for (const extra of [{ commit_id: "b".repeat(40) }, { event: "APPROVE" }]) expect(f.call({ op: "begin", target: "candidate",
      code_head: HEAD, ...f.identity, base: { round: 1, generation_id: first.generation_id }, ...extra })).toEqual({ ok: false, reason: "invalid-arguments" })
    const begun = f.call({ op: "begin", target: "candidate", commit_id: HEAD, event: "COMMENT", ...f.identity,
      base: { round: first.round, generation_id: first.generation_id } })
    expect(begun.ok).toBe(true)
    const staging_id = begun.staging_id
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 }).ok).toBe(true)
    expect(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).toBe(canonicalize(f.candidate))
    expect((await seal(f, first)).state).toBe("reused")
  }))

  test("part reads reject mismatched identities, invalid selectors and out-of-range parts without content", async () => using(async f => {
    stage(f); await seal(f)
    expect(index(f, { pr: 43 })).toEqual({ ok: false, reason: "invalid-review-identity" })
    for (const extra of [{ field: "path", part: 0 }, { field: "body" }, { part: 0 }, { field: "controls", comment: 0, part: 0 },
      { field: "body", comment: 99, part: 0 }, { field: "body", part: 99 }, { round: 0 }, { generation_id: "invalid" }]) {
      expect(index(f, extra)).toEqual({ ok: false, reason: "invalid-arguments" })
    }
  }))

  test("read-only index and parts do not write receipts, recover pending state or require a lock", async () => using(async f => {
    stage(f); const first = await seal(f)
    const selected = current(f), receiptIdentity = deriveReceiptIdentity(f.reviewRoot, validateHistoryIdentity(f.args, f.args, f.opts), f.opts)
    const pending = { ...selected.receipt, generation_id: randomUUID(), revision: 2, state: "pending" as const }
    expect(writePublicationReceipt(receiptIdentity, pending, f.opts.receipts).ok).toBe(true)
    fs.unlinkSync(join(f.root, "lock.yaml"))
    const io: ReviewGenerationFs = { ...fs, writeFileSync() { throw new Error("Read path attempted a write") },
      mkdirSync() { throw new Error("Read path attempted mkdir") }, renameSync() { throw new Error("Read path attempted rename") } }
    const opts: PersistOptions = { ...f.opts, fs: io }
    const execute = createPersistExecutor(f.opts.reviewStateRoot, opts)
    const result = JSON.parse(execute({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD, round: 1, ...f.identity }))
    expect(result).toMatchObject({ ok: true, generation_id: first.generation_id })
    const part = JSON.parse(execute({ op: "read_generation", reviewRoot: f.reviewRoot, code_head: HEAD,
      ...f.identity, generation_id: first.generation_id, field: "body", part: 0 }))
    expect(part).toMatchObject({ ok: true, text: f.candidate.body })
    const receipts = readPublicationReceipts(receiptIdentity, f.opts.receipts)
    expect(receipts.ok).toBe(true)
    if (!receipts.ok) throw new Error(receipts.reason)
    expect(receipts.receipts.find(row => row.generation_id === pending.generation_id)?.state).toBe("pending")
  }))

  test("LOCAL candidates resume and relocate to saved anchors", async () => using(async f => {
    stage(f); const first = await seal(f), staging_id = seed(f, first)
    appendString(f, staging_id, "path", "relocated.ts", 0, { line: 12, side: "RIGHT" })
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 }).ok).toBe(true)
    const revised = await seal(f, first)
    expect(index(f, { generation_id: revised.generation_id }).anchors[0]).toEqual({ line: 12, side: "RIGHT" })
  }, true))

  test("relocated presentation matches the frozen preview comment records", async () => using(async f => {
    stage(f); const first = await seal(f), staging_id = seed(f, first)
    appendString(f, staging_id, "body", `${f.candidate.body}\n\n${f.candidate.comments[1].body}`)
    appendString(f, staging_id, "path", "relocated.ts", 0, { line: 12, side: "RIGHT" })
    expect(f.call({ op: "finalize", staging_id, expected_comments: 1, base_comments: [0] }).ok).toBe(true)
    const revised = await seal(f, first), saved = index(f, { round: 1, generation_id: revised.generation_id })
    const artifact = join(f.root, "post-request.json"), result = freeze(join(f.root, "candidate.json"), artifact, f.opts)
    expect(result.ok).toBe(true)
    if (!result.ok) throw new Error(JSON.stringify(result))
    const shown = preview(artifact, result.sha256, f.opts)
    expect(shown).toMatchObject({ ok: true, comments: [{ path: "relocated.ts", line: 12, side: "RIGHT", body: f.candidate.comments[0].body }] })
    expect(saved.anchors).toEqual([{ line: 12, side: "RIGHT" }])
    expect(readAll(f, saved).get("comments[0].path")).toBe("relocated.ts")
  }))
})

test("a seeded anchor edit replaces the whole multi-line anchor", () => using(async f => {
  f.candidate.comments[0] = { path: "source.ts", start_line: 7, start_side: "RIGHT", line: 10, side: "RIGHT", body: finding(ids[1]) }
  stage(f); const first = await seal(f)
  for (const line of [12, 6]) {
    const staging_id = seed(f, first)
    appendString(f, staging_id, "path", "source.ts", 0, { line, side: "RIGHT" })
    expect(f.call({ op: "finalize", staging_id, expected_comments: 2 })).toMatchObject({ ok: true })
    expect(JSON.parse(fs.readFileSync(join(f.root, "candidate.json"), "utf8")).comments)
      .toEqual([{ path: "source.ts", line, side: "RIGHT", body: finding(ids[1]) }, f.candidate.comments[1]])
  }
}))
