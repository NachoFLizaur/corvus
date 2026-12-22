import { describe, expect, test } from "bun:test"
import { Buffer } from "node:buffer"
import { randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { assembleControls, canonicalControlsBytes } from "../review-controls"
import { readSealedEvidence } from "../review-evidence-binding"
import { invocationIdentity } from "../review-document-shape"
import { RECORD_LIMITS, RECORD_SCAN_LIMIT, publishGeneration, inspectRecord, type GenerationMembers, type GenerationOptions, type ReviewGenerationFs } from "../review-generation-store"
import { generationDirectoryName, roundEntryName, parseRoundEntryName } from "../review-storage-class"
import { acknowledgeHistory, createHistoryProvider, evaluateHistoryAdmission, HISTORY_GAP_REASONS, historyLocation, inspectHistory, type AuthenticatedHistory } from "../review-history"
import { acquire, status } from "../review-lock"
import type { PrExec, PrReview } from "../review-pr"
import { RECEIPT_DIRECTORY_ENV } from "../review-receipts"
import { computeHistory, type HistoryComputeInput } from "../review-round-compute"
import type { RoundCounts } from "../review-round-evidence"
import { createVerdictExecutor } from "../review-verdict"

const HEAD = "a".repeat(40), NOW = "2026-01-02T12:00:00.000Z"
const zero = () => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 })
const counts = (): RoundCounts => ({ standards: zero(), spec: zero(), total: zero(), actionable_total: 0,
  by_dimension: { architecture: zero(), correctness: zero(), conventions: zero(), security: zero() }, origin_available: false, by_origin: null })
const marker = (round: number, head = HEAD, path = ".corvus/reviews/pr42") => `<!-- corvus-review v2 path=${path} head=${head} round=${round} -->`
const review = (round: number, user: string | null = "Reviewer", id = round): PrReview => ({ id, user, state: "COMMENTED", commit_id: HEAD,
  submitted_at: NOW, html_url: `https://github.com/example-owner/example-repo/pull/42#pullrequestreview-${id}`, body: marker(round) })
const fetched = (reviews: PrReview[] = []): AuthenticatedHistory => ({ ok: true, author: "reviewer", reviews, api_calls: 3 })
function fixture(local = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-history-"))), repository = join(directory, "repository")
  const reviewStateRoot = join(repository, ".corvus"), reviewRoot = local ? "reviews/local-example-topic" : "reviews/pr42"
  fs.mkdirSync(join(reviewStateRoot, reviewRoot), { recursive: true }); fs.mkdirSync(join(repository, ".git"))
  const input: HistoryComputeInput = { reviewRoot, intent: "history", config: {}, name: "example-repo",
    ...(local ? { pr: null, branch: "example-topic" } : { owner: "example-owner", pr: 42 }) }
  const opts: GenerationOptions = { reviewStateRoot, now: () => new Date(NOW), receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } } }
  const context = () => {
    const identity = invocationIdentity(input.reviewRoot, input), location = historyLocation(input, identity, opts)
    return { input, identity, receiptIdentity: location.identity,
      inventory: inspectHistory(input, location.identity, location.path, opts), previousView: null, options: opts }
  }
  const view = (remote = local ? undefined : fetched()) => createHistoryProvider(remote)(context())
  return { directory, repository, input, opts, context, view, cleanup: () => fs.rmSync(directory, { recursive: true, force: true }) }
}
type Fixture = ReturnType<typeof fixture>
async function using(run: (f: Fixture) => void | Promise<void>, local = false) {
  const f = fixture(local)
  try { await run(f) } finally { f.cleanup() }
}
function save(f: Fixture, round: number, view = f.view(), full = true, total = counts(), controlsSchema = "controls/5", verdictSchema = "round-verdict/2") {
  const lock = status({ reviewRoot: f.input.reviewRoot }, f.opts)
  if (!("holders" in lock) || !lock.held) expect(acquire({ reviewRoot: f.input.reviewRoot, runId: "history-run" }, f.opts).ok).toBe(true)
  else expect(lock.holders.every(holder => holder.run_id === "history-run")).toBe(true)
  const attempt = randomUUID(), history = acknowledgeHistory(view, { round, full, fresh: true })
  const verdict = { schema: verdictSchema, ok: true, round, revision: 1, attempt_id: attempt, full, complete: full,
    clean: [total.total.blocker, total.total.critical, total.total.major].every(count => count === 0), counts: total, inputs: {}, history_view: history }
  const members: GenerationMembers = { "candidate.json": Buffer.from(JSON.stringify({ body: marker(round), comments: [] })),
    "controls.json": canonicalControlsBytes(assembleControls({ decisions: {}, attempt, head: HEAD, identity: f.context().identity,
      name: f.input.name!, branch: f.input.branch ?? null, candidate: { commit_id: HEAD, event: "COMMENT", body: marker(round), comments: [] },
      evidence: readSealedEvidence(Buffer.from('{"unavailable":"evidence-absent"}'))!, history, delta: { available: false, reviewed_head_sha: null },
      config: {}, autonomous: false, stateDirectory: f.repository, runId: "history-run" })), "unit-plan.json": Buffer.from('{"units":[]}'),
    "evidence.json": Buffer.from("{}"), "verdict.json": Buffer.from(JSON.stringify(verdict)) }
  const controls = JSON.parse(Buffer.from(members["controls.json"]).toString())
  members["controls.json"] = Buffer.from(JSON.stringify({ ...controls, schema: controlsSchema }) + "\n")
  const saved = publishGeneration({ reviewRoot: f.input.reviewRoot, identity: f.context().receiptIdentity, codeHead: HEAD, runId: "history-run",
    round, revision: 1, attemptId: attempt, evidenceIdentityDigest: "a".repeat(64), authenticatedAuthor: f.input.pr === null ? null : "reviewer", createdAt: NOW,
    members, intent: { kind: "fresh" } }, f.opts)
  if (!saved.ok) throw new Error(JSON.stringify(saved))
  return { ...saved, members, history }
}
function snapshot(directory: string): Array<[string, string]> {
  if (!fs.existsSync(directory)) return []
  return fs.readdirSync(directory, { recursive: true }).map(String).sort().flatMap(path => {
    const file = join(directory, path)
    return fs.lstatSync(file).isFile() ? [[path, fs.readFileSync(file).toString("base64")] as [string, string]] : []
  })
}
function transport(reviews: PrReview[], calls: Array<{ argv: string[]; cwd?: string }>, fault?: "identity" | "pagination" | "threads"): PrExec {
  return async (argv, options) => {
    calls.push({ argv, cwd: options?.cwd })
    if (argv.includes("user")) return fault === "identity" ? { code: 1, stdout: "", stderr: "HTTP 401: Unauthorized" }
      : { code: 0, stdout: "reviewer\n", stderr: "" }
    if (argv.some(value => value.endsWith("/reviews"))) return { code: 0,
      stdout: JSON.stringify(reviews.map(row => ({ ...row, user: row.user === null ? null : { login: row.user } }))) + (fault === "pagination" ? "\n[" : ""), stderr: "" }
    return { code: 0, stdout: fault === "threads" ? JSON.stringify([{ id: 1, pull_request_review_id: 1, in_reply_to_id: 99,
      html_url: "https://github.com/example-owner/example-repo/pull/42#discussion_r1", body: "Reply", path: "source.ts", line: 1, original_line: 1,
      user: { login: "reviewer" }, commit_id: HEAD, original_commit_id: HEAD }]) : "[]", stderr: "" }
  }
}

describe("history read failures and bounded records", () => {
  test("old verdict markers stay numbered gaps rather than being parsed or upgraded", () => using(f => {
    save(f, 1, f.view(), true, counts(), "controls/5", "round-verdict/1")
    expect(f.view().known_rounds).toEqual([{ round: 1, status: "gap", reason: "missing-or-corrupt" }])
    expect(evaluateHistoryAdmission(f.view(), 2)).toMatchObject({ delta_base: null, refuse_delta: true, converged: false })
  }))
  test("each head record keeps its identity regardless of scan order or another large head", async () => using(f => {
    const root = join(f.opts.reviewStateRoot, f.input.reviewRoot), heads = [HEAD, "b".repeat(40)], names = ["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"]
    const add = (head: string) => {
      fs.mkdirSync(join(root, head))
      for (const name of names) fs.writeFileSync(join(root, head, name), "legacy")
    }
    heads.forEach(add)
    const bytes = Buffer.alloc(RECORD_LIMITS.fileBytes - 1, "x")
    const member = (path: string) => path.startsWith(root + "/") && names.some(name => path.endsWith("/" + name))
    let reverse = false
    f.opts.fs = { ...fs, statSync(path) { return member(path) ? Object.assign(fs.statSync(path), { size: bytes.length }) : fs.statSync(path) },
      readFileSync: path => member(path) ? bytes : fs.readFileSync(path),
      readdirSync(path) { const names = fs.readdirSync(path); return reverse ? names.reverse() : names },
    }
    const before = f.view().recorded_observations
    expect(before).toHaveLength(2)
    expect(before.every(row => row.reason === undefined)).toBe(true)
    reverse = true
    expect(f.view().recorded_observations).toEqual(before)
    add("0".repeat(40))
    const after = f.view().recorded_observations
    expect(after).toHaveLength(3)
    expect(after.filter(row => heads.includes(row.path))).toEqual(before)
    expect(after.every(row => row.reason === undefined)).toBe(true)
  }, true))

  test("record-count truncation remains unknown and refuses delta even after a full round acknowledges inspected records", async () => using(f => {
    const root = join(f.opts.reviewStateRoot, f.input.reviewRoot)
    for (let index = 0; index <= RECORD_SCAN_LIMIT; index++) {
      const directory = join(root, index.toString(16).padStart(40, "0"))
      fs.mkdirSync(directory); fs.writeFileSync(join(directory, "meta.yaml"), "legacy")
    }
    const view = f.view()
    expect(view.warnings).toContain("record-scan-truncated")
    expect(view.recorded_observations).toHaveLength(RECORD_SCAN_LIMIT + 1)
    expect(view.gaps).toContainEqual({ round: 0.5, reason: "record-scan-truncated" })
    expect(HISTORY_GAP_REASONS).toContain("record-scan-truncated")
    const acknowledged = acknowledgeHistory(view, { round: 1, full: true, fresh: true })
    expect(acknowledged.acknowledgements).toHaveLength(RECORD_SCAN_LIMIT)
    expect(acknowledged.missing_history).toBe(true)
    expect(evaluateHistoryAdmission(acknowledged, 2)).toMatchObject({ refuse_delta: true, refuse_reason: "history-gap", missing_history: true, converged: false })
    expect(f.view()).toEqual(view)
  }, true))

  test("one sorted scan budget covers both old head records and unreceipted round entries", async () => using(f => {
    const root = join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD)
    fs.mkdirSync(root); fs.writeFileSync(join(root, "meta.yaml"), "legacy")
    for (let index = 0; index < RECORD_SCAN_LIMIT; index++) fs.mkdirSync(join(root, roundEntryName(index + 1, randomUUID())))
    const visited = new Set<string>()
    f.opts.fs = { ...fs, lstatSync(path) {
      if (parseRoundEntryName(path.split("/").at(-1) ?? "")) visited.add(path)
      return fs.lstatSync(path)
    } }
    const view = f.view()
    expect(visited.size).toBe(RECORD_SCAN_LIMIT - 1)
    expect(view.recorded_observations.some(row => row.kind === "legacy-head-record")).toBe(true)
    expect(view.warnings).toContain("record-scan-truncated")
    expect(evaluateHistoryAdmission(view, RECORD_SCAN_LIMIT + 1)).toMatchObject({ refuse_delta: true, missing_history: true, converged: false })
  }, true))

  test("unreadable receipted members remain numbered read-error gaps instead of disappearing", async () => using(f => {
    const saved = save(f, 1), member = join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD, roundEntryName(1, saved.allocationId),
      generationDirectoryName(saved.generationId), "verdict.json")
    f.opts.fs = { ...fs, readFileSync(path) {
      if (path === member) throw Object.assign(new Error("denied"), { code: "EIO" })
      return fs.readFileSync(path)
    } }
    const view = f.view()
    expect(view.known_rounds).toEqual([{ round: 1, status: "gap", reason: "generation-read-error" }])
    expect(view.gaps).toContainEqual({ round: 1, reason: "generation-read-error" })
    expect(view.warnings).toContain("generation-read-error:EIO")
    expect(evaluateHistoryAdmission(view, 2)).toMatchObject({ refuse_delta: true, missing_history: true, converged: false })
    expect(HISTORY_GAP_REASONS).toContain("generation-read-error")
  }))

  test.each(["EACCES", "EIO", "EMFILE", "EISDIR"])("history-intent I/O failures report %s, never invalid arguments", code => using(async f => {
    const io: ReviewGenerationFs = { ...fs, realpathSync() { throw Object.assign(new Error("denied"), { code }) } }
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: { ...f.opts, fs: io } }, {
      exec: async () => { throw new Error("Network forbidden") },
    })
    expect(JSON.parse(await execute({ op: "compute", ...f.input }))).toEqual({ ok: false, reason: "history-read-error", code })
  }, true))

  test.each([false, true])("oversized records keep stable visible gaps without reading bytes in either root layout (%s)", legacy => using(f => {
    const reviewRoot = legacy ? "reviews/example-owner__example-repo__pr42" : f.input.reviewRoot
    if (legacy) f.input.legacy_root = reviewRoot
    const root = join(f.opts.reviewStateRoot, reviewRoot, HEAD), path = join(root, "REVIEW_DOCUMENT.md")
    fs.mkdirSync(root, { recursive: true }); fs.writeFileSync(path, ""); fs.truncateSync(path, RECORD_LIMITS.fileBytes + 1)
    let reads = 0
    f.opts.fs = { ...fs, readFileSync(target) { if (target === path) reads++; return fs.readFileSync(target) } }
    const before = f.view(), after = f.view()
    expect(before).toEqual(after)
    expect(before.recorded_observations).toMatchObject([{ kind: legacy ? "legacy-root" : "legacy-head-record", reason: "record-over-limit", digest: expect.any(String) }])
    expect(before.gaps).toContainEqual({ round: 0.5, reason: "record-over-limit" })
    expect(reads).toBe(0)
    expect(evaluateHistoryAdmission(before, 1)).toMatchObject({ refuse_delta: true, converged: false })
    expect(HISTORY_GAP_REASONS).toContain("record-over-limit")
    fs.unlinkSync(path); fs.mkdirSync(path)
    for (let index = 0; index < RECORD_LIMITS.entries + 1; index++) fs.writeFileSync(join(path, String(index).padStart(6, "0")), "")
    expect(f.view()).toEqual(f.view())
    expect(f.view().gaps).toContainEqual({ round: 0.5, reason: "record-over-limit" })
  }))

  test("legacy member read errors remain explicit unattributable gaps", async () => using(f => {
    const root = join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD), path = join(root, "REVIEW_DOCUMENT.md")
    fs.mkdirSync(root); fs.writeFileSync(path, "legacy")
    f.opts.fs = { ...fs, readFileSync(target) {
      if (target === path) throw Object.assign(new Error("denied"), { code: "EIO" })
      return fs.readFileSync(target)
    } }
    expect(f.view().gaps).toContainEqual({ round: 0.5, reason: "record-read-error" })
    expect(f.view()).toEqual(f.view())
    expect(HISTORY_GAP_REASONS).toContain("record-read-error")
  }, true))
})

describe("authenticated round history", () => {
  test("authenticated light markers consume numbers while foreign and absent authors are ignored entirely", async () => using(async f => {
    const calls: Array<{ argv: string[]; cwd?: string }> = [], execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, {
      cwd: f.repository, exec: transport([review(1), review(99, "foreign", 2), review(90, null, 3)], calls), timeoutMs: 500,
    })
    const result = JSON.parse(await execute({ op: "compute", ...f.input, priorReviews: { ok: true, reviews: [review(400)] } }))
    expect(result).toMatchObject({ ok: true, round: 2, history_source: "fetched", refuse_delta: true, missing_history: true,
      gaps: [{ round: 1, reason: "posted-without-saved-evidence" }], last_gap_round: 1 })
    expect(calls).toHaveLength(3); expect(calls.every(call => call.cwd === f.repository)).toBe(true)
    expect(calls[0].argv).toEqual(["gh", "api", "user", "--jq", ".login"])
    expect(f.context().inventory.receipts).toEqual([])
  }))

  test.each(["identity", "pagination", "threads"] as const)("%s unavailability never becomes empty history or accepts partial marker counts", async fault => using(async f => {
    const saved = save(f, 3), calls: Array<{ argv: string[]; cwd?: string }> = []
    fs.mkdirSync(join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD, roundEntryName(7, randomUUID())))
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: transport([review(99)], calls, fault) })
    const result = JSON.parse(await execute({ op: "compute", ...f.input }))
    expect(result).toMatchObject({ ok: true, round: 8, history_source: "unavailable", missing_history: true, refuse_delta: true, converged: false,
      history_diagnostic: { api_calls: fault === "identity" ? 1 : 3 } })
    expect(result.history_view.known_rounds.some((row: { round: number }) => row.round === 99)).toBe(false)
    expect(result.history_view.known_rounds.find((row: { round: number }) => row.round === 3).generation_id).toBe(saved.generationId)
    if (fault === "identity") expect(result.history_diagnostic.http_status).toBe(401)
  }))

  test("installation-token identity uses only the existing active-account fallback and unknown stays unavailable", async () => using(async f => {
    for (const status of ["github.com\n  ✓ Logged in to github.com account example-app[bot] (GH_TOKEN)\n  - Active account: true\n", "github.com\n  X Failed to log in to github.com using token (GH_TOKEN)\n"]) {
      const calls: string[][] = [], execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: async argv => {
        calls.push(argv)
        if (argv.includes("user")) return { code: 1, stdout: "", stderr: "HTTP 403: Resource not accessible by integration" }
        if (argv.includes("status")) return { code: 0, stdout: status, stderr: "" }
        return { code: 0, stdout: "[]", stderr: "" }
      } })
      const result = JSON.parse(await execute({ op: "compute", ...f.input }))
      expect(result.history_source).toBe(status.includes("Active account: true") ? "fetched" : "unavailable")
      expect(calls.length).toBe(status.includes("Active account: true") ? 4 : 2)
    }
  }))

  test("v1 markers retain chronological positional numbering among authenticated marker-bearing reviews", async () => using(f => {
    const older = { ...review(40, "REVIEWER", 2), body: `<!-- corvus-review v1 head:${HEAD} -->`, submitted_at: "2026-01-01T00:00:00Z" }
    const newer = { ...review(50, "reviewer", 3), body: `<!-- corvus-review v1 head:${HEAD} -->` }
    const view = f.view(fetched([newer, review(900, "foreign", 4), older]))
    expect(view.known_rounds).toEqual([{ round: 1, status: "gap", reason: "posted-without-saved-evidence" },
      { round: 2, status: "gap", reason: "posted-without-saved-evidence" }])
    const absent = review(900, "Reviewer", 5)
    Reflect.deleteProperty(absent, "user")
    expect(f.view(fetched([older, newer, absent])).known_rounds).toEqual(view.known_rounds)
  }))

  test("several posts of one saved round count as one backed round, and a part alone changes nothing", () => using(f => {
    save(f, 1); const part = (id: number) => ({ ...review(1, "Reviewer", id), body: `<!-- corvus-review part=${String(id).repeat(64)} -->\n**Part ${id} of 3**` })
    for (const posts of [[part(2), part(3), review(1)], [part(2)]]) expect(f.view(fetched(posts))).toMatchObject({ known_rounds: [{ round: 1, status: "backed" }], gaps: [] })
  }))

  test("missing numbers, duplicate markers, namespace contradictions and disagreeing heads have distinct stable gaps", async () => using(f => {
    save(f, 1)
    for (const remote of [fetched([review(1), review(1, "Reviewer", 2)]), fetched([{ ...review(1), body: marker(1, "b".repeat(40)) }]),
      fetched([{ ...review(1), body: marker(1, HEAD, ".corvus/tasks/other/reviews/pr42") }])]) {
      expect(f.view(remote).gaps).toContainEqual({ round: 1, reason: "duplicate-or-contradictory" })
    }
    const view = f.view(fetched([review(4)]))
    expect(view.known_rounds).toMatchObject([{ round: 1, status: "backed" }, { round: 2, status: "gap", reason: "missing-number" },
      { round: 3, status: "gap", reason: "missing-number" }, { round: 4, status: "gap", reason: "posted-without-saved-evidence" }])
    expect(view.gaps.every(row => HISTORY_GAP_REASONS.includes(row.reason as typeof HISTORY_GAP_REASONS[number]))).toBe(true)
  }))

  test.each(["controls.json", "unit-plan.json", "candidate.json"] as const)("unreceipted %s changes cannot borrow trust from an unchanged authenticated posted body", async member => using(f => {
    const saved = save(f, 1), source = join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD, roundEntryName(1, saved.allocationId))
    fs.rmSync(join(f.directory, "receipts"), { recursive: true })
    const generation = fs.readdirSync(source).find(name => name.startsWith("generation-"))!
    fs.writeFileSync(join(source, generation, member), member === "candidate.json" ? "omitted candidate details changed" : "coverage changed")
    const view = f.view(fetched([review(1)]))
    expect(view.known_rounds).toEqual([{ round: 1, status: "gap", reason: "saved-elsewhere-no-local-receipt" }])
    expect(view.recorded_observations).toMatchObject([{ kind: "round-entry", digest: inspectRecord(source, fs).digest, first_observed_frontier: 1 }])
    expect(evaluateHistoryAdmission(view, 2)).toMatchObject({ refuse_delta: true, converged: false, missing_history: true })
  }))

  test("receipt store failure is unavailable and distinct from an unreceipted or missing generation", async () => using(async f => {
    save(f, 2)
    const receipts = join(f.directory, "receipts"), io: ReviewGenerationFs = { ...fs, readdirSync(path) {
      if (path === receipts || path.startsWith(receipts + "/")) throw Object.assign(new Error("unavailable"), { code: "EACCES" })
      return fs.readdirSync(path)
    } }
    const result = await computeHistory(f.input, { ...f.opts, fs: io, receipts: { ...f.opts.receipts, fs: io }, historyProvider: createHistoryProvider(fetched()) })
    expect(result).toMatchObject({ round: 3, history_source: "unavailable", refuse_delta: true,
      history_diagnostic: { reason: "receipt-read-error", code: "EACCES" },
      gaps: [{ round: 0.5, reason: "receipt-store-unavailable" }] })
  }))

  test("history intent never mutates files, acquires locks, recovers pending receipts or copies facts", async () => using(async f => {
    f.opts.fs = { ...fs, renameSync(from, to) { fs.renameSync(from, to); if (parseRoundEntryName(to.split("/").at(-1)!)) throw new Error("interrupted") } }
    const saved = save(f, 1)
    f.opts.fs = undefined
    const before = snapshot(f.directory)
    const denied = () => { throw new Error("History mutation forbidden") }
    const io: ReviewGenerationFs = { ...fs, mkdirSync: denied, writeFileSync: denied, renameSync: denied, unlinkSync: denied, rmSync: denied,
      openSync: denied, fsyncSync: denied, lstatSync(path) { if (path.endsWith("/lock.yaml") || path.endsWith("/.lock")) throw new Error("Lock access forbidden"); return fs.lstatSync(path) } }
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: { ...f.opts, fs: io, receipts: { ...f.opts.receipts, fs: io } } }, { exec: transport([], []) })
    const result = JSON.parse(await execute({ op: "compute", ...f.input }))
    expect(result).toMatchObject({ ok: true, round: 2, history_source: "fetched", refuse_delta: true,
      gaps: [{ round: 1, reason: "publication-outcome-unknown" }] })
    expect(snapshot(f.directory)).toEqual(before)
    expect(saved.round).toBe(1)
  }))

  test("history intent supports an absent root without bootstrapping and LOCAL performs no network calls", async () => using(async f => {
    fs.rmSync(f.opts.reviewStateRoot, { recursive: true })
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: async () => { throw new Error("Network forbidden") } })
    expect(JSON.parse(await execute({ op: "compute", ...f.input }))).toMatchObject({ ok: true, round: 1, history_source: "local", refuse_delta: false, gaps: [] })
    expect(fs.existsSync(f.opts.reviewStateRoot)).toBe(false)
    expect(fs.existsSync(join(f.directory, "receipts"))).toBe(false)
  }, true))

  test("model-written facts never allocate rounds or back history on the explicit path", async () => using(async f => {
    fs.writeFileSync(join(f.opts.reviewStateRoot, f.input.reviewRoot, "verified_facts.yaml"), JSON.stringify({ review_history: [
      { mode: "pr", owner: "example-owner", repo: "example-repo", pr_number: 42, code_head: HEAD, series_round: 900, full: true },
    ] }))
    expect(await computeHistory(f.input, { ...f.opts, historyProvider: createHistoryProvider(fetched()) }))
      .toMatchObject({ ok: true, round: 1, gaps: [], missing_history: false, history_view: { known_rounds: [] } })
  }))

  test("invalid legacy namespace identity rejects before authentication or history I/O", async () => using(async f => {
    let calls = 0
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: async () => { calls++; throw new Error("Unexpected authentication") } })
    expect(JSON.parse(await execute({ op: "compute", ...f.input, legacy_root: "reviews/other__example-repo__pr42" })))
      .toEqual({ ok: false, reason: "invalid-review-identity" })
    expect(calls).toBe(0)
  }))

  test("record identities change with names, sizes or contents and hashing never follows a symlink", async () => using(f => {
    const root = join(f.repository, "record")
    fs.mkdirSync(root); fs.writeFileSync(join(root, "first"), "one")
    const original = inspectRecord(root, fs).digest
    fs.renameSync(join(root, "first"), join(root, "second")); expect(inspectRecord(root, fs).digest).not.toBe(original)
    const renamed = inspectRecord(root, fs).digest
    fs.writeFileSync(join(root, "second"), "two"); expect(inspectRecord(root, fs).digest).not.toBe(renamed)
    fs.symlinkSync("unavailable-target", join(root, "link"))
    expect(inspectRecord(root, fs).digest).toMatch(/^[a-f0-9]{64}$/)
  }))
})

describe("unreadable saved review records", () => {
  test.each(["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"])("a lone %s is hashed without parsing or requiring a counterpart", async name => using(f => {
    const directory = join(f.opts.reviewStateRoot, f.input.reviewRoot, HEAD)
    fs.mkdirSync(directory)
    fs.writeFileSync(join(directory, name), "unreadable: [")
    const view = f.view()
    expect(view.recorded_observations).toMatchObject([{ kind: "legacy-head-record", path: HEAD, first_observed_frontier: 0 }])
    expect(view.gaps).toEqual([{ round: 0.5, reason: "saved-elsewhere-no-local-receipt" }])
    expect(evaluateHistoryAdmission(view, 1)).toMatchObject({ refuse_delta: true, missing_history: true })
  }))

  test.each([false, true])("staged plans and auxiliary head records never become observations in either root layout (%s)", async legacy => using(f => {
    const root = legacy ? "reviews/example-owner__example-repo__pr42" : f.input.reviewRoot
    if (legacy) Object.assign(f.input, { legacy_root: root })
    const directory = join(f.opts.reviewStateRoot, root, HEAD)
    fs.mkdirSync(directory, { recursive: true })
    fs.writeFileSync(join(directory, "unit-plan.yaml"), "unreadable staged input")
    expect(f.view()).toMatchObject({ recorded_observations: [], acknowledgements: [], gaps: [], last_gap_round: null })
    for (const name of ["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]) {
      fs.writeFileSync(join(directory, name), "unreadable auxiliary record")
      expect(f.view()).toMatchObject({ recorded_observations: [], acknowledgements: [], gaps: [], last_gap_round: null })
    }
    fs.writeFileSync(join(f.opts.reviewStateRoot, root, "verified_facts.yaml"), "facts only")
    expect(evaluateHistoryAdmission(f.view(), 1)).toMatchObject({ refuse_delta: false, missing_history: false })
  }))

  test.each([false, true])("one old head record binds only its present evidence files in either root layout (%s)", async legacy => using(f => {
    const root = legacy ? "reviews/example-owner__example-repo__pr42" : f.input.reviewRoot
    if (legacy) Object.assign(f.input, { legacy_root: root })
    const directory = join(f.opts.reviewStateRoot, root, HEAD), names = ["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"]
    fs.mkdirSync(directory, { recursive: true })
    for (const name of names) fs.writeFileSync(join(directory, name), "unreadable: [")
    const before = f.view().recorded_observations
    expect(before).toEqual([{ kind: legacy ? "legacy-root" : "legacy-head-record", path: legacy ? `${root}/${HEAD}` : HEAD,
      digest: inspectRecord(directory, fs).digest, first_observed_frontier: 0 }])
    for (const name of ["unit-plan.yaml", "decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]) {
      fs.writeFileSync(join(directory, name), "staged input")
      expect(f.view().recorded_observations).toEqual(before)
      fs.writeFileSync(join(directory, name), "rewritten staged input")
      expect(f.view().recorded_observations).toEqual(before)
    }
    expect(before[0].digest).toBe(inspectRecord(directory, fs, names).digest)
    for (const name of names) {
      const previous = f.view().recorded_observations
      fs.writeFileSync(join(directory, name), "changed: [")
      expect(f.view().recorded_observations).toHaveLength(1)
      expect(f.view().recorded_observations[0].digest).not.toBe(previous[0].digest)
    }
    fs.unlinkSync(join(directory, "verdict.yaml"))
    expect(f.view().recorded_observations).toHaveLength(1)
    expect(f.view().recorded_observations[0].digest).toBe(inspectRecord(directory, fs, names.slice(0, 2)).digest)
    fs.unlinkSync(join(directory, "meta.yaml")); fs.unlinkSync(join(directory, "REVIEW_DOCUMENT.md"))
    expect(f.view().recorded_observations).toEqual([])
  }))

  test.each<[string, string, string[], number?]>([
    ["metadata only", "reviews/pr42", ["meta.yaml"]], ["document only", "reviews/pr42", ["REVIEW_DOCUMENT.md"]],
    ["metadata and verdict", "reviews/pr42", ["meta.yaml", "verdict.yaml"]], ["task root", "tasks/example/reviews/pr42", ["meta.yaml"]],
    ["old PR root name", "reviews/example-owner__example-repo__pr42", ["meta.yaml"]],
    ["old LOCAL root name", "reviews/local__example-repo__example-topic", ["meta.yaml"]], ["posted marker", "reviews/pr42", ["meta.yaml"], 3],
  ])("older-release records (%s) stay a gap until one fresh full round", async (_shape, root, names, posted = 0) => using(async f => {
    if (root.includes("__")) f.input.legacy_root = root
    else f.input.reviewRoot = root
    const directory = join(f.opts.reviewStateRoot, root, HEAD), read = () => names.map(name => fs.readFileSync(join(directory, name), "utf8"))
    fs.mkdirSync(directory, { recursive: true }); for (const name of names) fs.writeFileSync(join(directory, name), "unreadable: [")
    const provider = createHistoryProvider(f.input.pr === null ? undefined : fetched(posted ? [review(posted)] : []))
    const history = () => computeHistory(f.input, { ...f.opts, historyProvider: provider }), before = await history()
    expect(before).toMatchObject({ round: posted + 1, refuse_delta: true, refuse_reason: "history-gap", delta_base: null })
    expect(before.recorded_observations).toHaveLength(1)
    expect(before.gaps).toContainEqual({ round: posted + 0.5, reason: "saved-elsewhere-no-local-receipt" })
    save(f, before.round, before.history_view)
    expect(await history()).toMatchObject({ round: posted + 2, refuse_delta: false, delta_base: HEAD, acknowledgements: [{ round: posted + 1 }], gaps: before.gaps })
    expect(read()).toEqual(names.map(() => "unreadable: ["))
  }, root.includes("local__")))
})
