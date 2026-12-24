import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative } from "node:path"
import { canonicalControlsBytes, type ReviewControls } from "../review-controls"
import { inspectDeliverySeal, validateDeliveryRecord, type DeliveryFields } from "../review-delivery"
import { publishGeneration, type GenerationOptions, type GenerationPublication, type PublishGenerationInput, type ReviewGenerationFs } from "../review-generation-store"
import { acquire } from "../review-lock"
import { canonicalize, createReviewToolExecutors, freeze, measure, type CandidateRequest, type ReviewPayloadFs } from "../review-payload"
import { createPersistExecutor } from "../review-persist"
import { post } from "../review-post"
import { provenReceipts } from "../review-posted-proof"
import { RECEIPT_DIRECTORY_ENV } from "../review-receipts"
import { classifyReviewPath } from "../review-storage-class"

const HEAD = "a".repeat(40), NOW = new Date().toISOString(), URL = "https://github.com/example/project/pull/42#pullrequestreview-123"
const hash = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex")
const status = (): DeliveryFields => ({ status: "synthesized", reason: null, recoverable: true, posted: false, review_url: null,
  posted_at: null, artifact_sha256: null, history: { source: "fetched", authenticated_author: "reviewer" } })
function fixture() {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-delivery-")))
  const workspace = join(directory, "repository"), reviewStateRoot = join(workspace, ".corvus"), reviewRoot = "reviews/pr42"
  const root = join(reviewStateRoot, reviewRoot)
  fs.mkdirSync(root, { recursive: true }); fs.mkdirSync(join(workspace, ".git"))
  const options: GenerationOptions = { reviewStateRoot, now: () => new Date(NOW),
    receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } } }
  const attempt = randomUUID()
  const controls: ReviewControls = { schema: "controls/5", attempt_id: attempt, intent: "fresh", code_head: HEAD,
    analysis: { delta_base: null, coverage_record: null, degradation: [], omissions: { aliases: 0, incomplete_units: 0, coverage_gaps: 0 }, local_snapshot_id: null,
      evidence_id: null, mode: "pr", owner: "example", repo: "project", pr_number: 42, branch: null,
      base_sha: "b".repeat(40), observed_head: HEAD, dirty: null,
      action: "COMMENT_ONLY", event: "COMMENT", reviewability: "complete", autonomous: true, delta: { available: false, reviewed_head_sha: null }, scope: "full",
      coverage_gaps: [], unit_results: [], coverage_complete: true, sampled: false, reduced_scope: false, coverage_warning: null,
      ledger_condensed: false, ledger_limitation: null, history: { source: "fetched", complete: true, disclosures: [] }, aliases: [] },
    presentation: { verdict_claim: "not_converged", converged_opening: false } }
  const marker = `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${HEAD} round=1 -->`
  const candidate: CandidateRequest = { commit_id: HEAD, event: "COMMENT", body: `${marker}\nReview summary`, comments: [] }
  const candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
  fs.writeFileSync(candidatePath, canonicalize(candidate)); fs.writeFileSync(join(root, "controls.json"), canonicalControlsBytes(controls))
  const input: PublishGenerationInput = { reviewRoot, identity: { mode: "pr", owner: "example", name: "project", pr: 42, namespace: reviewRoot },
    codeHead: HEAD, runId: "delivery-run", round: 1, revision: 1, attemptId: attempt, authenticatedAuthor: "reviewer", createdAt: NOW,
    evidenceIdentityDigest: "e".repeat(64), intent: { kind: "fresh" }, members: { "candidate.json": Buffer.from(canonicalize(candidate)),
      "controls.json": canonicalControlsBytes(controls), "evidence.json": Buffer.from("{}\n"), "verdict.json": Buffer.from("{}\n") } }
  expect(acquire({ reviewRoot, runId: input.runId }, options).ok).toBe(true)
  const seal = (): GenerationPublication => {
    input.members["verdict.json"] = Buffer.from(JSON.stringify({ schema: "round-verdict/2", ok: true, round: input.round,
      revision: input.revision, attempt_id: input.attemptId, full: false, complete: false, clean: true,
      counts: { total: { blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 } },
      inputs: {}, history_view: { recorded_observations: [], acknowledgements: [] } }) + "\n")
    const result = publishGeneration(input, options)
    if (!result.ok) throw new Error(JSON.stringify(result))
    return result
  }
  const payload = createReviewToolExecutors(workspace, { receipts: options.receipts })
  const persist = createPersistExecutor(reviewStateRoot, { receipts: options.receipts })
  const query = { reviewRoot, code_head: HEAD, owner: "example", name: "project", pr: 42 }
  return { directory, workspace, root, options, input, candidate, controls, marker, candidatePath, artifactPath, seal, payload, persist, query,
    cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) }
}
type Fixture = ReturnType<typeof fixture>
function withFixture(run: (value: Fixture) => void): void {
  const f = fixture(); try { run(f) } finally { f.cleanup() }
}

describe("delivery seal reporting", () => {
  test("seal lookup distinguishes controls, receipt and member I/O failures from missing state", () => withFixture(f => {
    const first = f.seal(), digest = hash(canonicalize(f.candidate))
    for (const [leaf, expected] of [["controls.json", "seal-read-error"], [`generation-${first.generationId}/`, "seal-read-error"], [`${first.generationId}.json`, "receipt-read-error"]]) {
      const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
        if (leaf === "controls.json" ? path.includes(`generation-${first.generationId}/`) && path.endsWith(leaf) : path.includes(leaf)) {
          throw Object.assign(new Error("denied"), { code: "EIO" })
        }
        return fs.readFileSync(path)
      } }
      expect(inspectDeliverySeal(f.candidatePath, f.candidate, digest, { ...f.options, fs: io })).toEqual({ sealed: "unknown", sealed_reason: expected })
    }
    const io: ReviewGenerationFs = { ...fs, realpathSync() { throw Object.assign(new Error("denied"), { code: "EACCES" }) } }
    expect(inspectDeliverySeal(f.candidatePath, f.candidate, digest, { ...f.options, fs: io }))
      .toEqual({ sealed: "unknown", sealed_reason: "seal-read-error" })
  }))

  test("freeze reports exact candidate bytes and the trusted current generation, then detects restaging", () => withFixture(f => {
    const saved = f.seal()
    const call = () => JSON.parse(f.payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath }, "corvus-review"))
    expect(call()).toMatchObject({ ok: true, candidate_sha256: hash(fs.readFileSync(f.candidatePath)), sealed: "sealed",
      sealed_reason: "candidate-matches-generation", generation_id: saved.generationId, manifest_digest: saved.manifestDigest })
    const changed = canonicalize({ ...f.candidate, body: f.candidate.body + "\nChanged presentation" })
    fs.writeFileSync(f.candidatePath, changed)
    const result = call()
    expect(result).toMatchObject({ ok: true, sealed: "unsealed", sealed_reason: "candidate-digest-mismatch", candidate_sha256: hash(changed) })
    expect(result).not.toHaveProperty("generation_id")
    expect(result).not.toHaveProperty("manifest_digest")
  }))

  test("unknown seal states never refuse freeze or guess trust from a valid branch-carried generation", () => withFixture(f => {
    f.seal()
    const call = (payload = f.payload) => JSON.parse(payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath }))
    const noReceipts = createReviewToolExecutors(f.workspace, { receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(f.directory, "other-receipts") } } })
    expect(call(noReceipts)).toMatchObject({ ok: true, sealed: "unknown", sealed_reason: "saved-elsewhere-no-local-receipt" })
    fs.writeFileSync(join(f.root, "controls.json"), "{}")
    expect(call()).toMatchObject({ ok: true, sealed: "sealed" })
    fs.unlinkSync(join(f.root, "controls.json"))
    expect(call()).toMatchObject({ ok: true, sealed: "sealed" })
    fs.writeFileSync(join(f.root, "controls.json"), canonicalControlsBytes({ ...f.controls, analysis: { ...f.controls.analysis, pr_number: 43 } }))
    expect(call()).toMatchObject({ ok: true, sealed: "sealed" })
  }))

  test("a missing marker or unavailable inventory reports unknown without returning review text", () => withFixture(f => {
    const opts = { ...f.options, fs: { ...fs, readdirSync() { throw new Error("Unavailable") } } }
    expect(inspectDeliverySeal(f.candidatePath, { ...f.candidate, body: "No marker" }, hash("candidate"), f.options))
      .toEqual({ sealed: "unknown", sealed_reason: "candidate-marker-unavailable" })
    expect(inspectDeliverySeal(f.candidatePath, f.candidate, hash("candidate"), opts)).toMatchObject({ sealed: "unknown" })
  }))

  test("artifact and preview/post bytes name the saved round on body line 2", async () => {
    const f = fixture()
    try {
      const saved = f.seal()
      const frozen = JSON.parse(f.payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath }))
      expect(frozen).toMatchObject({ ok: true, sealed: "sealed", parts: 1 })
      const bytes = fs.readFileSync(f.artifactPath), text = bytes.toString("utf8"), decoded = JSON.parse(text)
      const measured = measure(decoded)
      expect("canonical" in measured && measured.canonical).toBe(text)
      const [first, second, ...rest] = decoded.body.split("\n")
      expect([first, second]).toEqual([f.marker, `<!-- corvus-review round-digest=${saved.manifestDigest} -->`])
      expect({ ...decoded, body: [first, ...rest].join("\n") }).toEqual(f.candidate)
      const preview = JSON.parse(f.payload.payload({ op: "preview", artifactPath: f.artifactPath, expectedSha256: frozen.sha256 }))
      expect(canonicalize({ commit_id: preview.commit_id, event: preview.event, body: preview.body, comments: preview.comments })).toBe(text)
      const calls: string[][] = []
      const posted = await post({ artifactPath: f.artifactPath, expectedSha256: frozen.sha256, repo: { owner: "example", name: "project" },
        prNumber: 42, headSha: HEAD, event: "COMMENT" }, { reviewStateRoot: f.options.reviewStateRoot, exec: async argv => {
        calls.push(argv)
        if (argv.includes("repos/example/project/pulls/42")) return { code: 0, stdout: JSON.stringify({ head: { sha: HEAD } }), stderr: "" }
        if (argv.includes("GET")) return { code: 0, stdout: JSON.stringify([{ sha: HEAD, parents: [], commit: { message: "Product change" } }]), stderr: "" }
        expect(fs.readFileSync(argv[argv.indexOf("--input") + 1])).toEqual(bytes)
        return { code: 0, stdout: JSON.stringify({ html_url: URL }), stderr: "" }
      } })
      expect(posted).toMatchObject({ outcome: "posted", review_url: URL }); expect(calls).toHaveLength(3)
    } finally { f.cleanup() }
  })

  test("a planted digest on line 2 is removed, also for light", () => withFixture(f => {
    const planted = `<!-- corvus-review round-digest=${"d".repeat(64)} -->`, light = join(f.root, ".light")
    const deliver = (body: string, root = f.root, caller = "corvus-review") => {
      const [candidatePath, artifactPath] = ["candidate.json", "post-request.json"].map(name => join(root, name))
      fs.writeFileSync(candidatePath, canonicalize({ ...f.candidate, body }))
      const frozen = JSON.parse(f.payload.payload({ op: "freeze", candidatePath, artifactPath }, caller))
      return { ...frozen, body: JSON.parse(fs.readFileSync(artifactPath, "utf8")).body }
    }
    fs.mkdirSync(light)
    const body = `${f.marker}\n${planted}\nSummary`, cleaned = `${f.marker}\n[removed]\nSummary`
    expect([deliver(body).body, deliver(body, light, "corvus-review-light").body]).toEqual([cleaned, cleaned])
  }))

  test("a saved round posted in several parts is proven on another machine by its last part", async () => {
    const f = fixture(); try {
      f.candidate.body += "\n" + "x".repeat(48_000 - canonicalize(f.candidate).length - 2) // Exactly one post until the digest line is added.
      f.input.members["candidate.json"] = Buffer.from(canonicalize(f.candidate)); fs.writeFileSync(f.candidatePath, f.input.members["candidate.json"])
      const saved = f.seal(), artifactPath = f.artifactPath, { sha256, parts } = JSON.parse(f.payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath }))
      const { body } = JSON.parse(f.payload.payload({ op: "preview", artifactPath, expectedSha256: sha256, part: 2 })), post = { id: 2, user: "reviewer", state: "COMMENTED", commit_id: HEAD, submitted_at: NOW, html_url: URL, body }
      const data = { viewer: { login: "reviewer" }, repository: { object: null, pullRequest: { reviews: { nodes: [{ fullDatabaseId: "2", body, lastEditedAt: null }] } } } }
      const proven = await provenReceipts(f.query.reviewRoot, { mode: "pr", owner: "example", repo: "project", pr_number: 42, path: "reviews/pr42" }, f.input.identity, { ok: true, author: "reviewer", reviews: [post], api_calls: 1 },
        { ...f.options, receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(f.directory, "other") } } }, { exec: async () => ({ code: 0, stdout: JSON.stringify({ data }), stderr: "" }) })
      expect([parts, proven]).toMatchObject([2, [{ generation_id: saved.generationId }]])
    } finally { f.cleanup() }
  })
})

describe("delivery file boundaries", () => {
  test("light payload paths retain arbitrary private leaves and omit full-only seal fields", () => withFixture(f => {
    const root = join(f.root, ".light"), candidatePath = join(root, "draft.json"), artifactPath = join(root, "frozen.json")
    fs.mkdirSync(root); fs.writeFileSync(candidatePath, canonicalize(f.candidate))
    const call = (args: object) => JSON.parse(f.payload.payload(args, "corvus-review-light"))
    expect(call({ op: "measure", candidatePath })).toMatchObject({ ok: true })
    const frozen = call({ op: "freeze", candidatePath, artifactPath })
    expect(frozen).toMatchObject({ ok: true }); expect(frozen).not.toHaveProperty("sealed"); expect(frozen).not.toHaveProperty("candidate_sha256")
    expect(call({ op: "preview", artifactPath, expectedSha256: frozen.sha256 })).toMatchObject({ ok: true, body: f.candidate.body })
  }))

  test("exclusive freeze siblings classify as staging and are removed after replacement", () => withFixture(f => {
    fs.writeFileSync(f.artifactPath, "Previous artifact")
    const writes: string[] = [], links: string[] = []
    const io: ReviewPayloadFs & { linkSync(from: string, to: string): void } = { ...fs, writeFileSync(path, bytes, flags) {
      expect(flags).toEqual({ flag: "wx", mode: 0o600 })
      expect(classifyReviewPath(relative(f.options.reviewStateRoot, path)).kind).toBe("staging")
      writes.push(path); fs.writeFileSync(path, bytes, flags)
    }, linkSync(from, to) {
      expect(classifyReviewPath(relative(f.options.reviewStateRoot, to)).kind).toBe("staging")
      links.push(to); fs.linkSync(from, to)
    } }
    const payload = createReviewToolExecutors(f.workspace, { receipts: f.options.receipts, fs: io })
    expect(JSON.parse(payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath }))).toMatchObject({ ok: true })
    expect(writes).toHaveLength(1)
    expect(links).toHaveLength(1)
    expect(writes.some(path => path.endsWith(".tmp"))).toBe(true)
    expect(links.some(path => path.endsWith(".previous"))).toBe(true)
    for (const path of [...writes, ...links]) expect(fs.existsSync(path)).toBe(false)
    expect(fs.readFileSync(f.artifactPath, "utf8")).toBe(canonicalize(f.candidate))
  }))

  test("full measure/freeze/preview reject every non-root role on requested and resolved paths", () => withFixture(f => {
    const saved = f.seal(), entry = `${HEAD}/round-1-${saved.allocationId}`, generation = `${entry}/generation-${saved.generationId}`
    const leaves = [`${generation}/candidate.json`, `${generation}/manifest.json`, `${entry}/current.json`, `${entry}/delivery.json`,
      "controls.json", "verified_facts.yaml", ".staging/candidate/body.json", "post-request.json", "other.json"]
    const bytes = canonicalize(f.candidate), sha256 = hash(bytes)
    for (const leaf of leaves) {
      const target = join(f.root, leaf)
      fs.mkdirSync(dirname(target), { recursive: true }); fs.writeFileSync(target, bytes)
      const call = (args: object) => JSON.parse(f.payload.payload(args))
      expect(call({ op: "measure", candidatePath: target })).toMatchObject({ ok: false, reason: "candidate-path-not-allowed" })
      expect(call({ op: "freeze", candidatePath: target, artifactPath: f.artifactPath })).toMatchObject({ ok: false, reason: "candidate-path-not-allowed" })
      fs.unlinkSync(f.candidatePath); fs.symlinkSync(target, f.candidatePath)
      expect(call({ op: "measure", candidatePath: f.candidatePath })).toMatchObject({ ok: false, reason: "candidate-path-not-allowed" })
      fs.unlinkSync(f.candidatePath); fs.writeFileSync(f.candidatePath, bytes)
      if (leaf === "post-request.json") continue
      expect(call({ op: "freeze", candidatePath: f.candidatePath, artifactPath: target })).toMatchObject({ ok: false, reason: "artifact-path-not-allowed" })
      expect(call({ op: "preview", artifactPath: target, expectedSha256: sha256 })).toMatchObject({ ok: false, reason: "artifact-path-not-allowed" })
      fs.rmSync(f.artifactPath, { force: true }); fs.symlinkSync(target, f.artifactPath)
      expect(call({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath })).toMatchObject({ ok: false, reason: "artifact-path-not-allowed" })
      expect(call({ op: "preview", artifactPath: f.artifactPath, expectedSha256: sha256 })).toMatchObject({ ok: false, reason: "artifact-path-not-allowed" })
      fs.unlinkSync(f.artifactPath); fs.writeFileSync(f.artifactPath, bytes)
    }
    expect(JSON.parse(f.payload.payload({ op: "preview", artifactPath: f.candidatePath, expectedSha256: sha256 })))
      .toMatchObject({ ok: false, reason: "artifact-path-not-allowed" })
    fs.unlinkSync(f.candidatePath); fs.symlinkSync(join(f.root, "controls.json"), f.candidatePath)
    expect(JSON.parse(f.payload.payload({ op: "measure", candidatePath: f.candidatePath }))).toMatchObject({ reason: "candidate-path-not-allowed" })
    fs.unlinkSync(f.candidatePath); fs.writeFileSync(f.candidatePath, bytes)
    fs.unlinkSync(f.artifactPath); fs.symlinkSync(f.candidatePath, f.artifactPath)
    expect(JSON.parse(f.payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath })))
      .toMatchObject({ reason: "artifact-path-not-allowed" })
  }))

  test("LOCAL measure works, full freeze/post refuse, and light LOCAL delivery behavior stays unchanged", async () => {
    const f = fixture()
    try {
      const root = join(f.options.reviewStateRoot, "reviews/local-main"), candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
      fs.mkdirSync(join(root, ".light"), { recursive: true }); fs.writeFileSync(candidatePath, canonicalize(f.candidate))
      const call = (args: object, caller?: string) => JSON.parse(f.payload.payload(args, caller))
      expect(call({ op: "measure", candidatePath })).toMatchObject({ ok: true })
      expect(call({ op: "freeze", candidatePath, artifactPath })).toMatchObject({ ok: false, reason: "local-delivery-refused" })
      fs.writeFileSync(artifactPath, canonicalize(f.candidate))
      const descriptor = { artifactPath, expectedSha256: hash(canonicalize(f.candidate)), repo: { owner: "example", name: "project" }, prNumber: 42,
        headSha: HEAD, event: "COMMENT" as const }
      const noExec = { reviewStateRoot: f.options.reviewStateRoot, exec: async () => { throw new Error("Unexpected transport") } }
      expect(await post(descriptor, noExec)).toEqual({ outcome: "rejected", reason: "local-delivery-refused", tool_api_calls: 0 })
      const lightCandidate = join(root, ".light/candidate.json"), lightArtifact = join(root, ".light/post-request.json")
      fs.writeFileSync(lightCandidate, canonicalize(f.candidate))
      const frozen = call({ op: "freeze", candidatePath: lightCandidate, artifactPath: lightArtifact }, "corvus-review-light")
      expect(frozen).toMatchObject({ ok: true }); expect(frozen).not.toHaveProperty("sealed")
      expect(await post({ ...descriptor, artifactPath: lightArtifact }, noExec))
        .toEqual({ outcome: "rejected", reason: "artifact-verify-failed:path-outside-root", tool_api_calls: 0 })
      expect(freeze(candidatePath, artifactPath, { reviewStateRoot: f.options.reviewStateRoot })).toMatchObject({ ok: true })
    } finally { f.cleanup() }
  })

  test("full post pins the requested namespace number and both artifact leaves before transport", async () => {
    const f = fixture()
    try {
      const saved = f.seal(), nested = join(f.root, HEAD, `round-1-${saved.allocationId}`, "delivery.json")
      const bytes = canonicalize(f.candidate)
      for (const path of [f.candidatePath, join(f.root, "other.json"), nested, join(f.root, "post-request.json")]) {
        fs.writeFileSync(path, bytes)
        expect(await post({ artifactPath: path, expectedSha256: hash(bytes), repo: { owner: "example", name: "project" },
          prNumber: path === f.artifactPath ? 43 : 42, headSha: HEAD, event: "COMMENT" }, { reviewStateRoot: f.options.reviewStateRoot,
          exec: async () => { throw new Error("Unexpected transport") } }))
          .toEqual({ outcome: "rejected", reason: "artifact-verify-failed:artifact-path-not-allowed", tool_api_calls: 0 })
        if (path !== f.artifactPath) {
          fs.rmSync(f.artifactPath, { force: true }); fs.symlinkSync(path, f.artifactPath)
          expect(await post({ artifactPath: f.artifactPath, expectedSha256: hash(bytes), repo: { owner: "example", name: "project" },
            prNumber: 42, headSha: HEAD, event: "COMMENT" }, { reviewStateRoot: f.options.reviewStateRoot }))
            .toEqual({ outcome: "rejected", reason: "artifact-verify-failed:artifact-path-not-allowed", tool_api_calls: 0 })
          fs.unlinkSync(f.artifactPath)
        }
      }
      fs.unlinkSync(f.artifactPath); fs.symlinkSync(f.candidatePath, f.artifactPath)
      expect(await post({ artifactPath: f.artifactPath, expectedSha256: hash(bytes), repo: { owner: "example", name: "project" }, prNumber: 42,
        headSha: HEAD, event: "COMMENT" }, { reviewStateRoot: f.options.reviewStateRoot }))
        .toEqual({ outcome: "rejected", reason: "artifact-verify-failed:artifact-path-not-allowed", tool_api_calls: 0 })
    } finally { f.cleanup() }
  })
})

describe("delivery persistence operations", () => {
  test.each([
    ["2026-12-21T18:00:00Z", "2026-12-21T18:00:00.000Z"],
    ["2026-12-21T18:00:00.000Z", "2026-12-21T18:00:00.000Z"],
    ["2026-12-21T18:00:00.123Z", "2026-12-21T18:00:00.123Z"],
    ["2024-02-29T23:59:59Z", "2024-02-29T23:59:59.000Z"],
  ])("posted delivery accepts %s and reads canonical UTC time", (postedAt, canonical) => withFixture(f => {
    const saved = f.seal(), query = { ...f.query, round: 1, generation_id: saved.generationId }
    const call = (args: object) => JSON.parse(f.persist(args, "corvus-review"))
    const delivery = { ...status(), status: "posted", posted: true, review_url: URL, posted_at: postedAt }
    const written = call({ op: "write_delivery", ...query, runId: f.input.runId, delivery })
    expect(written).toMatchObject({ ok: true, exists: true, delivery: { ...delivery, posted_at: canonical } })
    expect(validateDeliveryRecord(written.delivery, f.input.identity)).toBe(true)
    expect(call({ op: "read_delivery", ...query })).toEqual(written)
    expect(delivery.posted_at).toBe(postedAt)
  }))

  test.each([
    "2026-12-21T18:00:00+00:00", "2026-12-21T18:00:00.000+00:00", "2026-12-21",
    "2026-02-30T00:00:00Z", "2026-02-30T00:00:00.000Z", "2026-02-29T00:00:00Z",
    "2026-12-21T18:00:00.0Z", "2026-12-21T18:00:00.00Z", "2026-12-21T18:00:00.0000Z",
    "2026-12-21T18:00:00.123456Z", "2026-12-21T24:00:00Z", "2026-12-21T18:00:00z",
    "2026-12-21T18:00:00Z\n", null, undefined, 0, true, {}, [],
  ].map(postedAt => ({ postedAt, reason: postedAt === undefined ? "invalid-json" : "invalid-delivery" })))(
    "posted delivery rejects invalid UTC time %j", ({ postedAt, reason }) => withFixture(f => {
    const saved = f.seal(), query = { ...f.query, round: 1, generation_id: saved.generationId }
    const delivery = { ...status(), status: "posted", posted: true, review_url: URL, posted_at: postedAt }
    expect(JSON.parse(f.persist({ op: "write_delivery", ...query, runId: f.input.runId, delivery }, "corvus-review")))
      .toMatchObject({ ok: false, reason })
    expect(JSON.parse(f.persist({ op: "read_delivery", ...query }, "corvus-review"))).toEqual({ ok: true, exists: false })
  }))

  test.each(["synthesized", "checkpoint-failed", "posting-validation-failed", "local-only-final"])(
    "unposted %s delivery requires a null posting time", deliveryStatus => withFixture(f => {
      const saved = f.seal(), query = { ...f.query, round: 1, generation_id: saved.generationId }
      const call = (postedAt: unknown) => JSON.parse(f.persist({ op: "write_delivery", ...query, runId: f.input.runId,
        delivery: { ...status(), status: deliveryStatus, posted_at: postedAt } }, "corvus-review"))
      const written = call(null)
      expect(written).toMatchObject({ ok: true, exists: true, delivery: { status: deliveryStatus, posted_at: null } })
      for (const value of ["2026-12-21T18:00:00Z", "2026-12-21T18:00:00.000Z", undefined, 0, {}]) {
        expect(call(value)).toMatchObject({ ok: false, reason: value === undefined ? "invalid-json" : "invalid-delivery" })
      }
      expect(JSON.parse(f.persist({ op: "read_delivery", ...query }, "corvus-review"))).toEqual(written)
    }))

  test("tool fills every binding, returns exists semantics, and reads the same record after resume without a lock", () => withFixture(f => {
    const saved = f.seal(), query = { ...f.query, round: 1, generation_id: saved.generationId }
    const call = (args: object) => JSON.parse(f.persist(args, "corvus-review"))
    expect(call({ op: "read_delivery", ...query })).toEqual({ ok: true, exists: false })
    const written = call({ op: "write_delivery", ...query, runId: f.input.runId, delivery: status() })
    expect(written).toMatchObject({ ok: true, exists: true, delivery: { ...status(), schema_version: 1, code_head: HEAD, round: 1,
      generation_id: saved.generationId, manifest_digest: saved.manifestDigest, allocation_id: saved.allocationId } })
    expect(validateDeliveryRecord(written.delivery, f.input.identity)).toBe(true)
    for (const field of ["code_head", "round", "allocation_id", "generation_id", "manifest_digest", "updated_at", "schema_version"]) {
      expect(call({ op: "write_delivery", ...query, runId: f.input.runId, delivery: { ...status(), [field]: written.delivery[field] } }))
        .toMatchObject({ ok: false, reason: "invalid-delivery" })
    }
    fs.unlinkSync(join(f.root, "lock.yaml"))
    const resumed = createPersistExecutor(f.options.reviewStateRoot, { receipts: f.options.receipts })
    expect(JSON.parse(resumed({ op: "read_delivery", ...f.query }))).toEqual(written)
  }))

  test("ops validate identity and arguments, refuse light, and never write into unreceipted or stale generations", () => withFixture(f => {
    const saved = f.seal(), query = { ...f.query, round: 1, generation_id: saved.generationId }
    const write = { op: "write_delivery", ...query, runId: f.input.runId, delivery: status() }
    for (const op of ["write_delivery", "read_delivery"]) {
      expect(JSON.parse(f.persist({ ...write, op }, "corvus-review-light"))).toEqual({ ok: false, reason: "caller-not-allowed" })
    }
    expect(JSON.parse(f.persist({ ...write, generation_id: randomUUID() }))).toMatchObject({ ok: false, reason: "stale-generation" })
    expect(JSON.parse(f.persist({ ...write, runId: "other" }))).toMatchObject({ ok: false, reason: "not-lock-owner" })
    for (const field of ["code_head", "round", "generation_id", "runId", "delivery"]) {
      const args: Record<string, unknown> = { ...write }; delete args[field]
      expect(JSON.parse(f.persist(args))).toEqual({ ok: false, reason: "invalid-arguments", field, expected: "required" })
    }
    const { runId, ...misspelt } = write, { posted_at, ...unposted } = status(), { source, ...history } = status().history
    expect(JSON.parse(f.persist({ ...misspelt, run_id: runId }))).toEqual({ ok: false, reason: "invalid-arguments", field: "run_id",
      expected: "only reviewRoot, code_head, round, generation_id, runId, owner, name, pr, branch, delivery" })
    const only = "only status, reason, recoverable, posted, review_url, posted_at, artifact_sha256, history"
    for (const [delivery, field, expected] of [[unposted, "posted_at", "required"], [{ ...unposted, postedAt: posted_at }, "postedAt", only],
      [{ ...status(), history }, "history.source", "required"], [{ ...status(), history: { ...history, from: source } }, "history.from", "only source, authenticated_author"]] as const) {
      expect(JSON.parse(f.persist({ ...write, delivery }))).toEqual({ ok: false, reason: "invalid-delivery", field: `delivery.${field}`, expected })
    }
    expect(JSON.parse(f.persist({ ...write, round: "1" }))).toEqual({ ok: false, reason: "invalid-arguments" })
    expect(JSON.parse(f.persist({ op: "read_delivery", ...query, extra: 1 }))).toEqual({ ok: false, reason: "invalid-arguments" })
    expect(JSON.parse(f.persist({ op: "read_delivery", ...query, owner: "bad owner" }))).toMatchObject({ ok: false })
    const remote = createPersistExecutor(f.options.reviewStateRoot, { receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(f.directory, "other-receipts") } } })
    expect(JSON.parse(remote(write))).toMatchObject({ ok: false, reason: "saved-elsewhere-no-local-receipt" })
    expect(JSON.parse(remote({ op: "read_delivery", ...query }))).toMatchObject({ ok: false, reason: "saved-elsewhere-no-local-receipt" })
    const revised = publishGeneration({ ...f.input, revision: 2, intent: { kind: "revision", allocationId: saved.allocationId, baseGenerationId: saved.generationId } }, f.options)
    expect(revised.ok).toBe(true)
    expect(JSON.parse(f.persist(write))).toMatchObject({ ok: false, reason: "stale-generation" })
  }))

  test("closed delivery fields enforce posting equivalence, bound URLs/times, reason limits and LOCAL restrictions", () => withFixture(f => {
    const saved = f.seal(), base = { ...status(), status: "posted" as const, posted: true, recoverable: false, review_url: URL, posted_at: NOW }
    const write = (delivery: unknown) => JSON.parse(f.persist({ op: "write_delivery", ...f.query, round: 1, generation_id: saved.generationId,
      runId: f.input.runId, delivery }))
    expect(write(base)).toMatchObject({ ok: true })
    for (const patch of [{ posted: false }, { status: "synthesized" }, { review_url: null }, { posted_at: null }, { posted_at: "yesterday" },
      { review_url: URL.replace("https:", "http:") }, { review_url: URL.replace("pull/42", "pull/420") },
      { review_url: URL.replace("example/project", "other/project") }, { review_url: URL.replace("github.com", "github.com.evil.test") },
      { reason: "a\nb" }, { reason: "x".repeat(241) }, { reason: "" }, { artifact_sha256: "invalid" },
      { extra: true }, { history: { source: "empty", authenticated_author: null } }, { history: { ...base.history, extra: true } }]) {
      expect(write({ ...base, ...patch })).toMatchObject({ ok: false, reason: "invalid-delivery" })
    }
    const record = { ...base, schema_version: 1, code_head: HEAD, round: 1, allocation_id: saved.allocationId,
      generation_id: saved.generationId, manifest_digest: saved.manifestDigest, updated_at: NOW }
    expect(validateDeliveryRecord(record, { mode: "local", stateDirectory: f.workspace, namespace: "reviews/local-main" })).toBe(false)
    expect(validateDeliveryRecord({ ...record, schema_version: 2 }, f.input.identity)).toBe(false)
    expect(classifyReviewPath(`${f.query.reviewRoot}/${HEAD}/round-1-${saved.allocationId}/delivery.json`).kind).toBe("delivery-record")
  }))
})

test("a sealed candidate with CRLF line ends freezes as sealed", () => withFixture(f => {
  f.candidate.body = `${f.marker}\r\nReview summary\r\n`
  f.input.members["candidate.json"] = Buffer.from(canonicalize(f.candidate)); fs.writeFileSync(f.candidatePath, f.input.members["candidate.json"])
  f.seal()
  expect(JSON.parse(f.payload.payload({ op: "freeze", candidatePath: f.candidatePath, artifactPath: f.artifactPath }))).toMatchObject({ ok: true, sealed: "sealed" })
}))
