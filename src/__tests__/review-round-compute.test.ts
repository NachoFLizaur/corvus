import { describe, expect, mock, test } from "bun:test"
import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join } from "node:path"
import { type ReviewControls } from "../review-controls"
import { unitLabel, type CoverageRecord } from "../review-coverage"
import { captureTrees } from "../review-evidence-capture"
import type { GitRunner } from "../review-git"
import { canonicalEvidenceJson, IDENTITY_UNAVAILABLE_REASONS, localSnapshotIdOf, PATCH_UNAVAILABLE_REASONS, sealEvidenceIdentity } from "../review-evidence-identity"
import { inspectGenerations, readCurrentGeneration, type CurrentGeneration, type ReviewGenerationFs } from "../review-generation-store"
import { acquire, release } from "../review-lock"
import { canonicalize, createReviewToolExecutors, deliveredReview, type CandidateRequest } from "../review-payload"
import type { PrExec } from "../review-pr"
import { createPersistExecutor, UNIT_PLAN_MAX_TUPLES } from "../review-persist"
import type { ReceiptIdentity } from "../review-receipts"
import { RECEIPT_DIRECTORY_ENV, readPublicationReceipts } from "../review-receipts"
import { canonicalJsonBytes } from "../review-state-io"
import { pull, push } from "../review-sync"
import { localGitHub, sealRound, SYNC_REF, SYNC_ROOT } from "./fixtures/review-sync-remote"
import { computeHistory, computeRound, historyViewDigest, type HistoryProvider, type HistoryView, type RoundComputeInput, type RoundComputeOptions,
  type RoundComputeResult } from "../review-round-compute"
import { createVerdictExecutor } from "../review-verdict"
import * as verdictModule from "../review-verdict"
import { registerTools } from "../v2/register-tools"
import { createFakeContext } from "./fake-context"
import { createHistoryProvider, evaluateRoundHistory, isTrustedGeneration } from "../review-history"
import { captureDirectory, createRunArea, newCaptureId, releaseRunArea, writeIdentityRecord } from "../review-run-area"
import { resolveEvidenceRecord } from "../review-evidence-ops"
import { classifyReviewPath, UNIT_PLAN_REJECTION_FILE, GENERATION_MANIFEST_FILE, GENERATION_POINTER_FILE, generationDirectoryName, roundEntryName, parseRoundEntryName } from "../review-storage-class"
import yaml from "js-yaml"
import type { UnitTuple } from "../review-document-shape"

const HEAD = "a".repeat(40)
const NOW = new Date().toISOString()
const ID = "logic-standards-plain-std-001"
const finding = (id = ID, label = "minor") => `**${label}** (standards/correctness, ${id}): Retained finding`
const hash = (value: Uint8Array) => createHash("sha256").update(value).digest("hex")
type Success = Extract<RoundComputeResult, { ok: true }>
type Fixture = Awaited<ReturnType<typeof fixture>>
async function fixture(local = false) {
  const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-rounds-"))), reviewStateRoot = join(directory, "repository/.corvus")
  const reviewRoot = local ? "reviews/local-topic" : "reviews/pr42", root = join(reviewStateRoot, reviewRoot)
  fs.mkdirSync(join(root, HEAD), { recursive: true }); fs.mkdirSync(join(directory, "repository/.git"))
  const args: RoundComputeInput = { reviewRoot, code_head: HEAD, ...(local ? { name: "project", pr: null, branch: "topic" }
    : { owner: "example", name: "project", pr: 42 }), config: {}, intent: "fresh", runId: "review-run", attempt_id: randomUUID() }
  const cache = process.env.XDG_CACHE_HOME; process.env.XDG_CACHE_HOME = join(directory, "cache")
  const opts: RoundComputeOptions = { reviewStateRoot, stateDirectory: dirname(reviewStateRoot), now: () => new Date(NOW),
    receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(directory, "receipts") } } }
  const controls: ReviewControls = { schema: "controls/5", attempt_id: args.attempt_id!, intent: "fresh", code_head: HEAD,
    analysis: { delta_base: null, coverage_record: null, degradation: [], omissions: { aliases: 0, incomplete_units: 0, coverage_gaps: 0 }, local_snapshot_id: null,
      evidence_id: null, mode: local ? "local" : "pr", owner: local ? null : "example", repo: "project", pr_number: local ? null : 42,
      branch: local ? "topic" : null, base_sha: "b".repeat(40), observed_head: HEAD, dirty: local ? true : null,
      action: "COMMENT_ONLY", event: "COMMENT", reviewability: "complete", autonomous: true, delta: { available: false, reviewed_head_sha: null }, scope: "full",
      coverage_gaps: [], unit_results: [{ tuple: ["plain", "std", "standards", "correctness"], status: "completed" }], coverage_complete: true,
      sampled: false, reduced_scope: false, coverage_warning: null, ledger_condensed: false, ledger_limitation: null,
      history: { source: local ? "local" : "fetched", complete: true, disclosures: [] },
      aliases: [{ alias_id: "logic-spec-v3-q001-001", presented_id: ID, kind: "cross_axis" }] },
    presentation: { verdict_claim: "not_converged", converged_opening: false } }
  const snapshot = { policy: "local-snapshot/1" as const, head: HEAD, index_tree: "d".repeat(40), worktree_tree: "e".repeat(40) }
  const identity = sealEvidenceIdentity({ schema: "evidence/1", name: "project", observed_head: HEAD, code_head: HEAD,
    requested_base: "b".repeat(40), merge_base: "b".repeat(40), merge_base_source: "local",
    patch: { policy: "canonical-patch/1", id: "captured", source: "git-objects", sha256: "c".repeat(64), files: 1, reviewable_files: 1, hunks: 1, bytes: 10 },
    ...(local ? { mode: "local", owner: null, pr: null, local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } }
      : { mode: "pr", owner: "example", pr: 42, local_snapshot: null }) })
  const candidate: CandidateRequest = { commit_id: HEAD, event: "COMMENT", body: "", comments: [] }
  const writeCandidate = (round = 1) => { candidate.body = `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${args.code_head} round=${round} -->\n\n${finding()}`; restageCandidate() }
  const restageCandidate = () => fs.writeFileSync(join(root, "candidate.json"), canonicalize(candidate))
  const writeControls = () => Object.assign(args, { scope: controls.analysis.scope, sampled: controls.analysis.sampled,
    reduced_scope: controls.analysis.reduced_scope, aliases: controls.analysis.aliases.map(row => [row.alias_id, row.presented_id]), aliases_omitted: 0,
    incomplete_units: [...new Set(controls.analysis.unit_results.filter(row => row.status !== "completed").map(row => unitLabel(row.tuple)))],
    incomplete_units_omitted: 0, coverage_gaps: controls.analysis.coverage_gaps, ledger_limitation: controls.analysis.ledger_limitation })
  const writeEvidence = () => {
    const area = createRunArea(opts.stateDirectory!, args.runId)
    if (!("unavailable" in identity.patch) && !identity.patch.id.startsWith("capture-")) identity.patch.id = newCaptureId(area)
    const { evidence_id: _id, ...fields } = identity
    identity.evidence_id = sealEvidenceIdentity(fields).evidence_id
    controls.analysis.evidence_id = identity.evidence_id; args.evidence = { evidence_id: identity.evidence_id }; writeControls()
    writeIdentityRecord(area, identity)
    fs.writeFileSync(join(root, "review-input.json"), JSON.stringify({ schema: "review-input/1", mode: identity.mode,
      repo: local ? "project" : "example/project", pr_number: identity.pr, description: { source: local ? "local" : "pr-body", text: "Review description" },
      evidence: identity }, null, 2))
  }
  const writePlan = () => {
    fs.mkdirSync(join(root, args.code_head), { recursive: true })
    fs.writeFileSync(join(root, args.code_head, "unit-plan.yaml"), JSON.stringify({ unit_plan: controls.analysis.unit_results.map(row => row.tuple) }))
  }
  const receiptIdentity: ReceiptIdentity = local ? { mode: "local", stateDirectory: dirname(reviewStateRoot), namespace: reviewRoot }
    : { mode: "pr", owner: "example", name: "project", pr: 42, namespace: reviewRoot }
  expect(acquire({ reviewRoot, runId: args.runId }, opts).ok).toBe(true)
  const history = await computeHistory({ reviewRoot, ...Object.fromEntries(["owner", "name", "pr", "branch"].filter(key => Object.hasOwn(args, key))
    .map(key => [key, args[key as keyof typeof args]])), config: {}, intent: "history", runId: args.runId }, opts)
  args.attempt_id = history.attempt_id!; controls.attempt_id = history.attempt_id!
  writeCandidate(); writeControls(); writeEvidence(); writePlan()
  const area = createRunArea(opts.stateDirectory!, args.runId), stagedCapture = local ? newCaptureId(area) : undefined
  if (stagedCapture) {
    const runner: GitRunner = { remainingMs: () => 1000, read: async () => Buffer.alloc(0),
      run: async () => ({ code: 0, stdout: Buffer.alloc(0), stderr: "", argv: [] }),
      stream: async (_profile, _args, sink) => { fs.writeFileSync(sink.path, "");
        return { code: 0, bytes: 0, sha256: hash(Buffer.alloc(0)), exceeded: false, stderr: "" } } }
    const result = await captureTrees({ runner, profile: { cwd: directory }, base: "b".repeat(40), head: snapshot.index_tree,
      directory: captureDirectory(area, stagedCapture), captureId: stagedCapture, ceilingBytes: 1024 })
    expect(result.ok).toBe(true)
  }
  opts.coverageSource = () => {
    const patch = "unavailable" in identity.patch ? null : identity.patch
    const primary = { capture: patch?.id ?? "missing", evidence_id: identity.evidence_id, view: "primary" as const, source: patch?.source ?? "git-objects" as const,
      reviewable_files: patch?.reviewable_files ?? 1, hunks: patch?.hunks ?? 1, covered_hunks: patch?.hunks ?? 1,
      uncovered_hunks: 0, uncovered_records: 0, uncovered: [], excluded: [] }
    const units = [...new Set(controls.analysis.unit_results.map(row => unitLabel(row.tuple)))].map(unit => fixtureCoverageUnit(unit, primary.capture))
    const value: CoverageRecord = { schema: "coverage/1", coverage_id: "c".repeat(24), settled_at: NOW,
      totals: { units: units.length, covered_units: units.length, units_with_gaps: 0, units_without_delivery: 0 }, units,
      captures: [primary, ...(stagedCapture ? [{ ...primary, capture: stagedCapture, view: "staged" as const, source: "git-objects" as const,
        reviewable_files: 0, hunks: 0, covered_hunks: 0 }] : [])] }
    return { ok: true, record: value }
  }
  return { directory, root, args, opts, controls, identity, candidate, receiptIdentity, writeCandidate, restageCandidate, writeControls, writeEvidence, writePlan,
    cleanup: () => { if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache;
      fs.rmSync(directory, { recursive: true, force: true }) } }
}
async function withFixture(run: (value: Fixture) => Promise<void>, local = false) {
  const value = await fixture(local)
  try { await run(value) } finally { value.cleanup() }
}
const historyInput = (f: Fixture, issue = false) => ({ reviewRoot: f.args.reviewRoot,
  ...(f.args.pr === null ? { name: f.args.name!, pr: null, branch: f.args.branch! } : { owner: f.args.owner!, name: f.args.name!, pr: f.args.pr! }),
  config: {}, intent: "history" as const, ...(issue ? { runId: f.args.runId } : {}) })
const generationInput = (f: Fixture) => {
  const { config: _config, intent: _intent, ...query } = historyInput(f)
  return { ...query, code_head: f.args.code_head }
}
const realVerdictModule = { ...verdictModule }, realVerdictFactory = createVerdictExecutor
async function registered(f: Fixture, run: (call: (tool: string, args: object, caller?: string) => Promise<any>) => Promise<void>) {
  const previous = process.env[RECEIPT_DIRECTORY_ENV]; process.env[RECEIPT_DIRECTORY_ENV] = join(f.directory, "receipts")
  await mock.module("../review-verdict", () => ({ ...realVerdictModule,
    createVerdictExecutor: (root: string) => realVerdictFactory(root, { round: f.opts }, { exec: async argv => ({ code: 0,
      stdout: argv.includes("user") ? "reviewer\n" : "[]", stderr: "" }) }) }))
  const fake = createFakeContext(f.opts.stateDirectory!), cleanup = await registerTools(fake.ctx)
  try {
    await run(async (name, args, caller = "corvus-review") => {
      const tool = fake.tools.get(name)!
      return JSON.parse((await tool.execute(args, { agent: caller } as Parameters<typeof tool.execute>[1])).content as string)
    })
  } finally { await cleanup?.(); await mock.module("../review-verdict", () => realVerdictModule)
    if (previous === undefined) delete process.env[RECEIPT_DIRECTORY_ENV]; else process.env[RECEIPT_DIRECTORY_ENV] = previous }
}
async function saved(f: Fixture, args = f.args, opts = f.opts): Promise<Success> {
  const result = await computeRound(args, opts)
  expect(result.ok).toBe(true)
  if (!result.ok) throw new Error(JSON.stringify(result))
  return result
}
function selected(f: Fixture, result: Success): CurrentGeneration {
  const inventory = inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)
  if (!inventory.ok) throw new Error(inventory.reason)
  const allocation = inventory.receipts.find(row => row.generation_id === result.generation_id)!
  const current = readCurrentGeneration({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity, codeHead: allocation.code_head, round: result.round, allocationId: allocation.allocation_id }, f.opts)
  if (!current.ok) throw new Error(current.reason)
  return current
}
const revision = (f: Fixture, base: Success): RoundComputeInput => ({ reviewRoot: f.args.reviewRoot, code_head: f.args.code_head,
  ...(f.args.pr === null ? { name: f.args.name!, pr: null, branch: f.args.branch! } : { owner: f.args.owner!, name: f.args.name!, pr: f.args.pr! }),
  config: f.args.config, runId: f.args.runId,
  intent: "revision", round: base.round, base_generation: base.generation_id })

describe("sealing read failures", () => {
  test.each(["candidate.json", "unit-plan.yaml"])("unexpected %s I/O is not absence or invalid arguments", leaf => withFixture(async f => {
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (path.endsWith("/" + leaf)) throw Object.assign(new Error("denied"), { code: "EIO" })
      return fs.readFileSync(path)
    } }
    expect(await computeRound(f.args, { ...f.opts, fs: io })).toMatchObject({ ok: false, reason: "round-read-error", code: "EIO" })
    expect(fs.readdirSync(join(f.root, HEAD)).some(name => parseRoundEntryName(name))).toBe(false)
  }))
})
async function fresh(f: Fixture, round: number) {
  const result = await computeHistory({ reviewRoot: f.args.reviewRoot,
    ...(f.args.pr === null ? { name: f.args.name!, pr: null, branch: f.args.branch! } : { owner: f.args.owner!, name: f.args.name!, pr: f.args.pr! }),
    config: {}, runId: f.args.runId, intent: "history" }, f.opts)
  f.args.attempt_id = result.attempt_id!; f.controls.attempt_id = result.attempt_id!; f.controls.intent = "fresh"
  f.writeControls(); f.writeCandidate(round)
}
async function freshAt(f: Fixture, round: number, head: string) {
  f.args.code_head = head; f.controls.code_head = head; f.controls.analysis.observed_head = head
  f.identity.code_head = head; f.identity.observed_head = head; f.candidate.commit_id = head
  if (f.identity.local_snapshot) {
    const { id: _id, ...fields } = f.identity.local_snapshot
    fields.head = head
    f.identity.local_snapshot = { ...fields, id: localSnapshotIdOf(fields) }
  }
  await fresh(f, round); f.writePlan(); f.writeEvidence()
}

type RegisteredCall = Parameters<Parameters<typeof registered>[1]>[0]
function ancestorLineage(f: Fixture) {
  f.opts.lineageSource = async input => ({ ok: true, capture: input.capture, reviewed_head: input.reviewed_head,
    code_head: f.args.code_head, relation: "ancestor", commits_after: [], truncated: false, changed: [], complete: true })
}
async function beginDetection(f: Fixture, call: RegisteredCall, round: number, head: string, base?: string) {
  f.controls.analysis.scope = base === undefined ? "full" : "delta"
  delete f.args.delta_base
  await freshAt(f, round, head)
  const history = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
  expect(history).toMatchObject({ ok: true, round })
  f.args.attempt_id = history.attempt_id
  if (base !== undefined) f.args.delta_base = base
  return history
}

describe("complete delta round continuity", () => {
  test("a delta round seals every minor and nitpick, base findings included and unconfirmed lines excluded", () => withFixture(async f => {
    ancestorLineage(f); f.args.config = { max_nits: 1, max_minors: 1 }
    await registered(f, async call => {
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: true, round: 1 })
      await beginDetection(f, call, 2, "d".repeat(40), HEAD)
      const many = (label: string, from: number, count: number) => Array.from({ length: count },
        (_, i) => `${finding(`logic-standards-plain-std-${String(from + i).padStart(3, "0")}`, label)}\nOrigin: introduced or worsened here`)
      f.candidate.body = [f.candidate.body.split("\n")[0], ...many("minor", 1, 9), ...many("nitpick", 11, 5), "### Already on the base",
        `${finding("logic-standards-plain-std-010")}\nOrigin: already on the base`, "## Unconfirmed",
        "- unconfirmed major · `source.ts:4` · Validate the input · confidence 0.42", "Plus 2 smaller unconfirmed observations."].join("\n\n")
      f.restageCandidate()
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: true, state: "published", round: 2, complete: true, clean: true,
        coverage: ["delta-scope"], counts: { actionable_total: 10, total: { major: 0, minor: 10, nitpick: 5 } } })
    })
  }))

  test("full then two complete deltas chain their own heads and converge through registered tools", () => withFixture(async f => {
    ancestorLineage(f)
    await registered(f, async call => {
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(first).toMatchObject({ full: true, complete: true, clean: true, round: 1 })
      let priorHead = HEAD
      for (const [round, head] of [[2, "d".repeat(40)], [3, "e".repeat(40)]] as const) {
        expect(await beginDetection(f, call, round, head, priorHead)).toMatchObject({ delta_base: priorHead, refuse_delta: false, converged: round === 3 })
        const args = { op: "compute", ...f.args }, result = await call("corvus_review_verdict", args)
        expect(result).toMatchObject({ schema: "round-verdict/2", state: "published", full: false, complete: true, clean: true,
          round, coverage: ["delta-scope"], converged: true, delivery_summary: "Delta coverage complete; details in saved coverage." })
        expect(result).not.toHaveProperty("convergence_reason")
        const generation = selected(f, result), controls = JSON.parse(Buffer.from(generation.members["controls.json"]).toString())
        expect(controls).toMatchObject({ schema: "controls/5", analysis: { delta_base: priorHead } })
        expect(await call("corvus_review_persist", { op: "read_generation", ...generationInput(f) })).toMatchObject({ full: false, complete: true })
        expect(await call("corvus_review_verdict", args)).toMatchObject({ state: "recovered", complete: true })
        priorHead = head
      }
    })
  }))

  test.each(["missing-base", "wrong-base", "same-head", "diverged", "unavailable", "retargeted", "expanded", "capture-gap", "sampled", "decisions"])(
    "%s cannot establish a complete delta", kind => withFixture(async f => {
      ancestorLineage(f)
      await registered(f, async call => {
        expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ complete: true })
        const history = await beginDetection(f, call, 2, kind === "same-head" ? HEAD : "d".repeat(40), HEAD)
        expect(history.delta_base).toBe(HEAD)
        if (kind === "missing-base") delete f.args.delta_base
        if (kind === "wrong-base") f.args.delta_base = "c".repeat(40)
        if (kind === "diverged" || kind === "unavailable") f.opts.lineageSource = async input => ({ ok: true, capture: input.capture,
          reviewed_head: input.reviewed_head, commits_after: [], truncated: false, changed: [], complete: true,
          ...(kind === "diverged" ? { relation: "diverged" as const } : { unavailable: "objects-unavailable" }) })
        if (kind === "retargeted") { f.identity.merge_base = "f".repeat(40); f.writeEvidence() }
        if (kind === "expanded") {
          f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "completed" }); f.writePlan()
        }
        if (kind === "capture-gap") adjustCoverage(f, record => {
          record.captures[0].covered_hunks = 0; record.captures[0].uncovered_hunks = 1
        })
        if (kind === "sampled") f.args.sampled = true
        if (kind === "decisions") delete f.args.aliases_omitted
        const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
        const reason = kind === "same-head" ? "delta-same-head" : ["missing-base", "wrong-base"].includes(kind) ? "delta-base-mismatch"
          : ["diverged", "unavailable"].includes(kind) ? "delta-not-admitted" : ["retargeted", "expanded"].includes(kind) ? "delta-scope-changed"
            : kind === "capture-gap" ? "coverage-incomplete:view-uncovered:primary" : kind === "sampled" ? "sampled" : "decisions-absent"
        expect(result).toMatchObject({ state: "published", full: false, complete: false, converged: false, convergence_reason: "incomplete-coverage" })
        expect(result.coverage).toContain(reason); expect(result.delivery_summary).toStartWith("Degraded:")
        expect(await call("corvus_review_verdict", { op: "compute", ...historyInput(f) }))
          .toMatchObject({ round: 3, delta_base: null, refuse_delta: true, refuse_reason: "incomplete-previous-round" })
      })
    }))

  test.each([false, true])("a requested delta cannot bridge a newly discovered gap even when forced=%s", forceDelta => withFixture(async f => {
    ancestorLineage(f)
    await registered(f, async call => {
      await call("corvus_review_verdict", { op: "compute", ...f.args })
      fs.writeFileSync(join(f.root, HEAD, "verdict.yaml"), "unreadable: [")
      expect(await beginDetection(f, call, 2, "d".repeat(40), HEAD)).toMatchObject({ delta_base: null, refuse_delta: true })
      f.args.forceDelta = forceDelta
      const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(result).toMatchObject({ full: false, complete: false, acknowledgements: [], last_gap_round: 1.5 })
      expect(result.coverage).toContain(forceDelta ? "delta-base-mismatch" : "delta-not-admitted")
      if (forceDelta) expect(result.refuse_delta).toBe(false)
      delete f.args.forceDelta
      await beginDetection(f, call, 3, "e".repeat(40))
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ full: true, complete: true, last_gap_round: 2.5 })
      expect(await beginDetection(f, call, 4, "f".repeat(40), "e".repeat(40))).toMatchObject({ delta_base: "e".repeat(40), refuse_delta: false })
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ full: false, complete: true, converged: true })
    })
  }))

  test("a complete delta revision rechecks history without changing its inherited analysis", () => withFixture(async f => {
    ancestorLineage(f)
    await registered(f, async call => {
      await call("corvus_review_verdict", { op: "compute", ...f.args })
      await beginDetection(f, call, 2, "d".repeat(40), HEAD)
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      f.candidate.body += "\nPresentation clarified."; f.restageCandidate()
      const revised = await call("corvus_review_verdict", { op: "compute", ...revision(f, first) })
      expect(revised).toMatchObject({ state: "published", revision: 2, full: false, complete: true, coverage: ["delta-scope"] })
      const before = JSON.parse(Buffer.from(selected(f, revised).members["controls.json"]).toString()).analysis
      fs.writeFileSync(join(f.root, HEAD, "verdict.yaml"), "torn: [")
      const lost = await call("corvus_review_verdict", { op: "compute", ...revision(f, revised) })
      expect(lost).toMatchObject({ revision: 3, full: false, complete: false, acknowledgements: [], converged: false })
      expect(lost.coverage).toContain("delta-not-admitted")
      expect(lost.last_gap_round).toBe(1.5)
      expect(JSON.parse(Buffer.from(selected(f, lost).members["controls.json"]).toString()).analysis).toEqual(before)
      expect(await call("corvus_review_verdict", { op: "compute", ...revision(f, lost) })).toMatchObject({ state: "reused", complete: false })
    })
  }))

  test("a revised predecessor remains a valid base and scope contraction uses sealed members", () => withFixture(async f => {
    ancestorLineage(f)
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "completed" }); f.writePlan()
    await registered(f, async call => {
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      f.candidate.body += "\nEdited."; f.restageCandidate()
      const revised = await call("corvus_review_verdict", { op: "compute", ...revision(f, first) })
      expect(revised).toMatchObject({ revision: 2, complete: true })
      fs.writeFileSync(join(f.root, HEAD, "unit-plan.yaml"), "invalid: [")
      f.controls.analysis.unit_results.pop()
      const history = await beginDetection(f, call, 2, "d".repeat(40), HEAD)
      expect(history).toMatchObject({ delta_base: HEAD, history_view: { known_rounds: [{ generation_id: revised.generation_id }] } })
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ full: false, complete: true, coverage: ["delta-scope"] })
    })
  }))

  test("same-head fresh full detection remains full and complete", () => withFixture(async f => {
    await registered(f, async call => {
      await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(await beginDetection(f, call, 2, HEAD)).toMatchObject({ delta_base: HEAD })
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ round: 2, full: true, complete: true, converged: true })
    })
  }))

  test("a duplicate-number gap cannot be a delta base", () => withFixture(async f => {
    ancestorLineage(f)
    await registered(f, async call => {
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args }), generation = selected(f, first)
      const entry = join(f.root, HEAD, roundEntryName(1, generation.allocationId)), duplicate = join(f.root, HEAD, roundEntryName(1, randomUUID()))
      fs.cpSync(entry, duplicate, { recursive: true })
      expect(await beginDetection(f, call, 2, "d".repeat(40), HEAD)).toMatchObject({ delta_base: null, refuse_delta: true,
        history_view: { known_rounds: [{ status: "gap", reason: "duplicate-or-contradictory" }] } })
      const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(result).toMatchObject({ full: false, complete: false })
      expect(result.coverage).toContain("delta-not-admitted"); expect(result.coverage).toContain("delta-base-mismatch")
    })
  }))

  test("clean delta chains reach the fifth-round polish stop", () => withFixture(async f => {
    ancestorLineage(f)
    await registered(f, async call => {
      await call("corvus_review_verdict", { op: "compute", ...f.args })
      let previous = HEAD
      for (let round = 2; round <= 5; round++) {
        const head = String(round).repeat(40)
        const history = await beginDetection(f, call, round, head, previous)
        expect(history.refuse_delta).toBe(round === 5)
        if (round === 5) { expect(history.refuse_reason).toBe("polish-stop"); f.args.forceDelta = true }
        expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ full: false, complete: true, converged: true })
        previous = head
      }
      delete f.args.forceDelta
      expect(await call("corvus_review_verdict", { op: "compute", ...historyInput(f) })).toMatchObject({ round: 6, delta_base: previous,
        converged: true, refuse_delta: true, refuse_reason: "polish-stop" })
    })
  }))

  test.each(["A".repeat(40), "a".repeat(39), "a".repeat(41), null, 3])("malformed analyzed base %s is rejected before publication", base => withFixture(async f => {
    await registered(f, async call => {
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args, scope: "delta", delta_base: base }))
        .toEqual({ ok: false, reason: "invalid-arguments" })
    })
  }))
  test("an analyzed base is rejected outside fresh delta scope", () => withFixture(async f => {
    await registered(f, async call => {
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args, delta_base: HEAD })).toEqual({ ok: false, reason: "invalid-arguments" })
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(await call("corvus_review_verdict", { op: "compute", ...revision(f, first), delta_base: HEAD })).toEqual({ ok: false, reason: "invalid-arguments" })
    })
  }))
})

describe("sealing candidate-backed rounds", () => {
  test.each([false, true])("compute and history share receipt identity through a symlinked state ancestor in local mode %s", async local => withFixture(async f => {
    const alias = join(f.directory, "alias")
    fs.symlinkSync(dirname(f.opts.reviewStateRoot), alias, "dir")
    const opts = { ...f.opts, reviewStateRoot: join(alias, ".corvus") }
    const first = await saved(f, f.args, opts)
    const history = await computeHistory(historyInput(f), opts)
    expect(history).toMatchObject({ ok: true, round: 2, history_view: { known_rounds: [
      { round: 1, status: "backed", generation_id: first.generation_id, manifest_digest: first.manifest_digest },
    ] } })
  }, local))

  test("seals exact inputs and returns the single stored and receipted manifest digest", async () => withFixture(async f => {
    const result = await saved(f), current = selected(f, result)
    expect(result).toMatchObject({ round: 1, revision: 1, state: "published", full: true, coverage: [], counts: { origin_available: false, by_origin: null },
      history_source: "unavailable", refuse_delta: true, missing_history: true, converged: false, receipt_directory: join(f.directory, "receipts"),
      gaps: [], recorded_observations: [], acknowledgements: [] })
    for (const [key, member] of [["candidate", "candidate.json"], ["controls", "controls.json"], ["plan", "unit-plan.json"], ["evidence", "evidence.json"]] as const) {
      expect(result.inputs[key]).toBe(hash(current.members[member]!))
    }
    expect(current.manifest.evidence_identity_digest).toBe(result.inputs.evidence)
    expect(current.manifest.authenticated_author).toBeNull()
    expect(Buffer.from(current.members["candidate.json"])).toEqual(fs.readFileSync(join(f.root, "candidate.json")))
    const manifestPath = join(f.root, HEAD, roundEntryName(result.round, current.allocationId), generationDirectoryName(result.generation_id), GENERATION_MANIFEST_FILE)
    expect(result.manifest_digest).toBe(hash(fs.readFileSync(manifestPath)))
    expect(result.manifest_digest).toBe(current.receipt.manifest_digest)
    const verdict = JSON.parse(Buffer.from(current.members["verdict.json"]).toString())
    expect(verdict).not.toHaveProperty("computed_at"); expect(verdict).not.toHaveProperty("runId")
    expect(verdict.history_view_digest).toBe(historyViewDigest(verdict.history_view))
    expect(fs.existsSync(join(f.root, HEAD, "verdict.yaml"))).toBe(false)
    expect(fs.existsSync(join(f.root, HEAD, "meta.yaml"))).toBe(false)
  }))

  test("each staged input file is read once and later restaging cannot alter sealed bytes", async () => withFixture(async f => {
    const paths = [join(f.root, "candidate.json"), join(f.root, "controls.json"), join(f.root, "review-input.json"), join(f.root, HEAD, "unit-plan.yaml")]
    const reads = new Map<string, number>()
    const io: ReviewGenerationFs = { ...fs, readFileSync(path) {
      if (paths.includes(path)) reads.set(path, (reads.get(path) ?? 0) + 1)
      const bytes = fs.readFileSync(path)
      if (path === paths[0]) fs.writeFileSync(path, canonicalize({ ...f.candidate, body: f.candidate.body + "\nRestaged after capture" }))
      return bytes
    } }
    const result = await saved(f, f.args, { ...f.opts, fs: io })
    for (const [index, path] of paths.entries()) expect(reads.get(path) ?? 0).toBe(index === 1 || index === 2 ? 0 : 1)
    expect(result.inputs.candidate).not.toBe(hash(fs.readFileSync(paths[0])))
    expect(result.inputs.candidate).toBe(hash(selected(f, result).members["candidate.json"]))
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "attempt-already-published", round: 1, generation_id: result.generation_id })
  }))

  test("oversized candidates seal losslessly with every presented body and inline identity counted", async () => withFixture(async f => {
    f.candidate.body += "\n" + "Detailed context\n".repeat(5_000)
    f.candidate.comments = [{ path: "source.ts", line: 1, side: "RIGHT", body: finding("logic-standards-plain-std-002") }]
    f.restageCandidate()
    const bytes = fs.readFileSync(join(f.root, "candidate.json")), result = await saved(f)
    expect(bytes.length).toBeGreaterThan(48_000)
    expect(result.counts.total.minor).toBe(2)
    expect(Buffer.from(selected(f, result).members["candidate.json"])).toEqual(bytes)
  }))

  test("same-head fresh attempts allocate new rounds with identical findings while edits stay revisions", async () => withFixture(async f => {
    const first = await saved(f)
    f.candidate.body += "\nPresentation edit"; f.restageCandidate()
    const edited = await saved(f, revision(f, first))
    expect(edited).toMatchObject({ round: 1, revision: 2, state: "published" })
    await fresh(f, 2)
    const second = await saved(f)
    expect(second).toMatchObject({ round: 2, revision: 1, counts: first.counts })
    expect(second.generation_id).not.toBe(edited.generation_id)
  }))

  test("a lost response recovers its own generation without treating its publication as new history", async () => withFixture(async f => {
    const first = await saved(f)
    const retry = await saved(f, f.args, { ...f.opts, now: () => new Date(Date.parse(NOW) + 60_000) })
    expect(retry).toEqual({ ...first, state: "recovered" })
    expect(inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)).toMatchObject({ observedRoundNumbers: [1] })
  }, true))

  test.each([true, false])("a lost response retains its sealed author when identity availability changes from %s", async available => withFixture(async f => {
    let authenticated = available
    const calls: string[][] = [], execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: async argv => {
      calls.push(argv)
      if (argv.includes("user")) return authenticated ? { code: 0, stdout: "ReviewAccount\n", stderr: "" }
        : { code: 1, stdout: "", stderr: "HTTP 401: Unauthorized" }
      if (argv.includes("status")) return { code: 1, stdout: "", stderr: "No active account" }
      return { code: 0, stdout: "[]", stderr: "" }
    } })
    const first = JSON.parse(await execute({ op: "compute", ...f.args })) as Success
    expect(first).toMatchObject({ ok: true, state: "published", history_source: available ? "fetched" : "unavailable" })
    const before = selected(f, first), manifest = join(f.root, HEAD, roundEntryName(first.round, before.allocationId),
      generationDirectoryName(first.generation_id), GENERATION_MANIFEST_FILE), bytes = fs.readFileSync(manifest)
    authenticated = !available
    const retry = JSON.parse(await execute({ op: "compute", ...f.args })) as Success
    expect(retry).toEqual({ ...first, state: "recovered" })
    expect(selected(f, retry).manifest.authenticated_author).toBe(available ? "ReviewAccount" : null)
    expect(fs.readFileSync(manifest)).toEqual(bytes)
    expect(inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)).toMatchObject({ observedRoundNumbers: [1] })
    expect(calls.filter(argv => argv.includes("user"))).toHaveLength(2)
  }))

  test("recovering a published attempt does not re-observe later history or recompute its verdict", async () => withFixture(async f => {
    const first = await saved(f)
    fs.writeFileSync(join(f.root, HEAD, "meta.yaml"), "newly discovered: [")
    const retry = await saved(f, { ...f.args, forceDelta: true }, { ...f.opts, historyProvider: () => { throw new Error("History refresh forbidden") } })
    expect(retry).toEqual({ ...first, state: "recovered" })
  }, true))

  test("a visible publication with indeterminate durability recovers on retry", async () => withFixture(async f => {
    let interrupted = false
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to)
      if (!interrupted && parseRoundEntryName(basename(to))) { interrupted = true; throw new Error("interrupted") }
    } }
    const first = await saved(f, f.args, { ...f.opts, fs: io })
    expect(first.durability).toBe("published-with-indeterminate-durability")
    expect(await saved(f)).toMatchObject({ state: "recovered", durability: "flushed", generation_id: first.generation_id, manifest_digest: first.manifest_digest, round: 1 })
  }, true))

  test("an interruption before install consumes its round and retry allocates above the outcome-unknown gap", async () => withFixture(async f => {
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      if (parseRoundEntryName(basename(to))) throw new Error("interrupted")
      fs.renameSync(from, to)
    } }
    expect(await computeRound(f.args, { ...f.opts, fs: io })).toMatchObject({ ok: false, reason: "publication-outcome-unknown", round: 1, number_consumed: true })
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "marker-round-mismatch", round: 2 })
    f.writeCandidate(2)
    expect(await saved(f)).toMatchObject({ round: 2, revision: 1, gaps: [{ round: 1, reason: "publication-outcome-unknown" }], last_gap_round: 1, missing_history: true,
      recorded_observations: [], acknowledgements: [] })
  }, true))

  test("marker round, head and namespace must match the allocation before publication", async () => withFixture(async f => {
    for (const body of [f.candidate.body.replace("round=1", "round=9"), f.candidate.body.replace(HEAD, "f".repeat(40)),
      f.candidate.body.replace("pr42", "pr43"), `<!-- corvus-review v1 head:${HEAD} -->`]) {
      fs.writeFileSync(join(f.root, "candidate.json"), canonicalize({ ...f.candidate, body }))
      expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "marker-round-mismatch", round: 1 })
    }
    expect(inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)).toMatchObject({ receipts: [], observedRoundNumbers: [] })
    f.restageCandidate()
    const provider: HistoryProvider = context => ({ ...createHistoryProvider()(context), known_rounds: [{ round: 7, status: "gap", reason: "missing-or-corrupt" }] })
    expect(await computeRound(f.args, { ...f.opts, historyProvider: provider })).toMatchObject({ ok: false, reason: "marker-round-mismatch", round: 8 })
  }))

  test("on-disk unreceipted numbers are skipped and never back coverage", async () => withFixture(async f => {
    fs.mkdirSync(join(f.root, HEAD, roundEntryName(5, randomUUID())))
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "marker-round-mismatch", round: 6 })
    f.writeCandidate(6)
    expect(await saved(f)).toMatchObject({ round: 6, gaps: [{ round: 5.5, reason: "saved-elsewhere-no-local-receipt" }],
      recorded_observations: expect.arrayContaining([{ kind: "round-entry", path: expect.stringContaining("/round-5-"), digest: expect.any(String), first_observed_frontier: 0 }]),
      last_gap_round: 5.5, missing_history: true })
  }, true))

  test("an unreceipted duplicate round cannot borrow the receipted allocation's coverage", async () => withFixture(async f => {
    await saved(f)
    fs.mkdirSync(join(f.root, HEAD, roundEntryName(1, randomUUID())))
    await fresh(f, 2)
    expect(await saved(f)).toMatchObject({ refuse_delta: true, converged: false, gaps: expect.arrayContaining([{ round: 1, reason: "duplicate-or-contradictory" }]) })
  }, true))

  test("history issues the attempt and one compute seals aliases without original finding text", async () => withFixture(async f => {
    expect(f.args.attempt_id).toMatch(/^[a-f0-9-]{36}$/)
    const result = await saved(f), bytes = Buffer.from(selected(f, result).members["controls.json"]).toString()
    expect(JSON.parse(bytes)).toMatchObject({ schema: "controls/5", attempt_id: f.args.attempt_id, analysis: { aliases: f.controls.analysis.aliases } })
    expect(bytes).not.toContain("Retained finding"); expect(bytes).not.toContain('"body"'); expect(bytes).not.toContain('"title"')
    expect(await computeRound({ ...f.args, controls: JSON.parse(bytes) }, f.opts)).toMatchObject({ ok: false, reason: "invalid-arguments" })
  }))

  test("duplicate and unbalanced candidate identities reject the sealing compute", async () => withFixture(async f => {
    const body = f.candidate.body
    f.candidate.comments = [{ path: "source.ts", line: 1, side: "RIGHT", body: finding() }]; f.restageCandidate()
    expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "duplicate-finding", ids: [ID] })
    f.candidate.comments = []; f.candidate.body = body + "\n```\n" + finding(); f.restageCandidate()
    expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "unbalanced-markdown" })
  }))

  test("attempt, invocation identity and evidence identity are bound rather than accepted from staged prose", async () => withFixture(async f => {
    expect(await computeRound({ ...f.args, attempt_id: randomUUID() }, f.opts)).toEqual({ ok: false, reason: "invalid-attempt" })
    expect(await computeRound({ ...f.args, owner: "other" }, f.opts)).toEqual({ ok: false, reason: "invalid-review-identity" })
    f.controls.analysis.owner = "example"; f.writeControls(); f.identity.code_head = "d".repeat(40); f.writeEvidence()
    expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "invalid-review-identity" })
    expect(await computeRound({ ...f.args, runId: "other" }, f.opts)).toEqual({ ok: false, reason: "not-lock-owner" })
  }))

  test.each(["mode", "owner", "name", "pr", "code_head"])("invocation %s disagreement remains an error even with a run mismatch", field => withFixture(async f => {
    const { evidence_id: _id, ...fields } = f.identity
    const snapshot = { policy: "local-snapshot/1" as const, head: HEAD, index_tree: HEAD, worktree_tree: HEAD }
    const changed = field === "mode" ? sealEvidenceIdentity({ ...fields, mode: "local", owner: null, pr: null,
      local_snapshot: { ...snapshot, id: localSnapshotIdOf(snapshot) } })
      : sealEvidenceIdentity({ ...fields, [field]: field === "pr" ? 43 : field === "code_head" ? "d".repeat(40) : "other" })
    const area = createRunArea(f.opts.stateDirectory!, f.args.runId); writeIdentityRecord(area, changed)
    f.args.evidence = { evidence_id: changed.evidence_id }
    expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "invalid-review-identity" })
  }))

  test.each(["different-id", "no-capture"])("run binding with %s withholds the identity but still seals and warns", kind => withFixture(async f => {
    const area = createRunArea(f.opts.stateDirectory!, "foreign-run"), { evidence_id: _id, ...fields } = f.identity
    const foreign = sealEvidenceIdentity({ ...fields, patch: kind === "no-capture" ? { unavailable: "capture-failed" }
      : { ...fields.patch as Exclude<typeof fields.patch, { unavailable: string }>, id: newCaptureId(area) } })
    writeIdentityRecord(area, foreign); f.args.evidence = { evidence_id: foreign.evidence_id }
    const reason = kind === "no-capture" ? "evidence-run-unverified" : "evidence-run-mismatch"
    const first = await saved(f), member = Buffer.from(canonicalEvidenceJson({ unavailable: reason }))
    expect(first).toMatchObject({ full: false, coverage: expect.arrayContaining([reason]), warnings: expect.arrayContaining([reason]) })
    expect(Buffer.from(selected(f, first).members["evidence.json"])).toEqual(member)
    f.candidate.body += "\nPresentation edit"; f.restageCandidate()
    const edited = await saved(f, revision(f, first))
    expect(edited.full).toBe(false)
    expect(Buffer.from(selected(f, edited).members["evidence.json"])).toEqual(member)
  }))

  test.each([true, false])("missing or corrupt reference input does not participate in sealing (%s)", present => withFixture(async f => {
    if (present) fs.writeFileSync(join(f.root, "review-input.json"), "{malformed")
    else fs.unlinkSync(join(f.root, "review-input.json"))
    const first = await saved(f)
    expect(first).toMatchObject({ full: true, coverage: [] })
  }))

  test.each(["candidate", "controls", "plan", "evidence"])("a changed sealed %s requires revision or a new attempt", async member => withFixture(async f => {
    const first = await saved(f)
    if (member === "candidate") { f.candidate.body += "\nEdited"; f.restageCandidate() }
    if (member === "controls") { f.args.sampled = true }
    if (member === "plan") fs.writeFileSync(join(f.root, HEAD, "unit-plan.yaml"), '{"unit_plan":[]}')
    if (member === "evidence") { f.identity.requested_base = "d".repeat(40); f.writeEvidence() }
    expect(await computeRound(f.args, f.opts)).toEqual({ ok: false, reason: "attempt-already-published", round: first.round, generation_id: first.generation_id })
  }))

  test("identical revision inputs and unchanged history reuse without allocating a generation", async () => withFixture(async f => {
    const first = await saved(f), before = selected(f, first)
    expect(await saved(f, revision(f, first))).toEqual({ ...first, intent: "revision", state: "reused" })
    expect(selected(f, first).receipt).toEqual(before.receipt)
    fs.writeFileSync(join(f.root, "candidate.json"), fs.readFileSync(join(f.root, "candidate.json")))
    expect(await saved(f, revision(f, first))).toMatchObject({ state: "reused", generation_id: first.generation_id })
  }, true))

  test("anchor-only edits publish a revision while retained identity counts stay unchanged", async () => withFixture(async f => {
    f.candidate.body = f.candidate.body.replace(finding(), "Review summary")
    f.candidate.comments = [{ path: "source.ts", line: 1, side: "RIGHT", body: finding() }]; f.restageCandidate()
    const first = await saved(f)
    f.candidate.comments[0].line = 5; f.restageCandidate()
    const moved = await saved(f, revision(f, first))
    expect(moved).toMatchObject({ round: first.round, revision: 2, state: "published", counts: first.counts, full: true })
    expect(moved.inputs.candidate).not.toBe(first.inputs.candidate)
  }))

  test("a changed history view cannot reuse the previous verdict", async () => withFixture(async f => {
    const first = await saved(f)
    const provider: HistoryProvider = context => ({ ...createHistoryProvider()(context), recorded_observations: [{ kind: "record", path: "unattributed", digest: "f".repeat(64), first_observed_frontier: 1 }] })
    const changed = await saved(f, revision(f, first), { ...f.opts, historyProvider: provider })
    expect(changed).toMatchObject({ state: "published", round: 1, revision: 2, inputs: first.inputs })
    expect(changed.history_view_digest).not.toBe(first.history_view_digest)
    expect(changed.generation_id).not.toBe(first.generation_id)
  }, true))

  test("revisions inherit analysis, plan and evidence, may restage presentation and reject gained identities or stale bases", async () => withFixture(async f => {
    const first = await saved(f), original = selected(f, first)
    f.candidate.body += "\nPresentation edit"; f.restageCandidate()
    f.controls.analysis.sampled = false; f.controls.presentation.verdict_claim = "converged"; f.writeControls()
    fs.writeFileSync(join(f.root, HEAD, "unit-plan.yaml"), "invalid current plan")
    fs.writeFileSync(join(f.root, "review-input.json"), "invalid current evidence")
    const edited = await saved(f, revision(f, first)), current = selected(f, edited)
    expect(JSON.parse(Buffer.from(current.members["controls.json"]).toString()).analysis)
      .toEqual(JSON.parse(Buffer.from(original.members["controls.json"]).toString()).analysis)
    expect(current.members["unit-plan.json"]).toEqual(original.members["unit-plan.json"])
    expect(current.members["evidence.json"]).toEqual(original.members["evidence.json"])
    expect(edited.recorded_observations).toEqual(first.recorded_observations)
    expect(edited.presentation_agreement).toMatchObject({ ok: true, verdict_claim: "not_converged", computed_converged: false })
    await registered(f, async call => {
      const retry = { op: "compute", ...revision(f, first) }
      expect(await call("corvus_review_verdict", retry)).toEqual({ ...edited, state: "recovered" })
      fs.writeFileSync(join(f.root, "candidate.json"), canonicalize({ ...f.candidate, body: f.candidate.body + "\nOther" }))
      expect(await call("corvus_review_verdict", retry)).toEqual({ ok: false, reason: "stale-generation" })
      fs.unlinkSync(join(f.root, "candidate.json"))
      expect(await call("corvus_review_verdict", retry)).toEqual({ ok: false, reason: "stale-generation" })
    })
    f.candidate.body += "\n" + finding("logic-standards-plain-std-002"); f.restageCandidate()
    expect(await computeRound(revision(f, edited), f.opts)).toEqual({ ok: false, reason: "revision-gains-identities", ids: ["logic-standards-plain-std-002"] })
  }))

  test("revision presentation is derived from the candidate and ignores obsolete root controls", async () => withFixture(async f => {
    const first = await saved(f)
    f.candidate.body += "\nEdit"; f.restageCandidate()
    const inherited = await saved(f, revision(f, first))
    expect(inherited.presentation_agreement).toEqual(first.presentation_agreement)
    fs.writeFileSync(join(f.root, "controls.json"), "{broken")
    expect(await computeRound(revision(f, inherited), f.opts)).toMatchObject({ ok: true, state: "reused" })
  }))

  test("one corrective presentation revision agrees with computed convergence without changing inherited coverage", async () => withFixture(async f => {
    await saved(f); await fresh(f, 2)
    const second = await saved(f), before = selected(f, second)
    expect(second).toMatchObject({ converged: true, presentation_agreement: { ok: false, computed_converged: true }, warnings: ["presentation-disagreement"] })
    f.candidate.body = f.candidate.body.replace("-->\n\n", "-->\n\nConverged — no blocking findings in two consecutive rounds; recommend human approval.\n\n")
    f.restageCandidate()
    const corrected = await saved(f, revision(f, second)), after = selected(f, corrected)
    expect(corrected).toMatchObject({ round: 2, revision: 2, converged: true, full: true, presentation_agreement: { ok: true }, warnings: [] })
    expect(corrected.history_view_digest).toBe(second.history_view_digest)
    for (const name of ["unit-plan.json", "evidence.json"] as const) expect(after.members[name]).toEqual(before.members[name])
    expect(JSON.parse(Buffer.from(after.members["controls.json"]).toString()).analysis).toEqual(JSON.parse(Buffer.from(before.members["controls.json"]).toString()).analysis)
  }, true))

  test("publication after an abandoned replacement skips its revision and never selects it as current or base", async () => withFixture(async f => {
    const first = await saved(f)
    f.candidate.body += "\nEdit"; f.restageCandidate()
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      if (to.endsWith("/" + GENERATION_POINTER_FILE)) throw new Error("interrupted")
      fs.renameSync(from, to)
    } }
    expect(await computeRound(revision(f, first), { ...f.opts, fs: io })).toMatchObject({ ok: false })
    const third = await saved(f, revision(f, first)), current = selected(f, third)
    expect(third).toMatchObject({ round: 1, revision: 3, state: "published" })
    const inventory = inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)
    if (!inventory.ok) throw new Error(inventory.reason)
    const abandoned = inventory.receipts.find(row => row.revision === 2)!
    expect(abandoned.state).toBe("abandoned")
    expect(current.manifest.ancestry).toEqual([{ generation_id: first.generation_id, manifest_digest: first.manifest_digest }])
    expect(current.generationId).not.toBe(abandoned.generation_id)
    expect(await computeRound({ ...revision(f, third), base_generation: abandoned.generation_id }, f.opts)).toEqual({ ok: false, reason: "stale-generation" })
    expect(selected(f, third).generationId).toBe(third.generation_id)
  }))

  test("LOCAL publication uses canonical state-directory receipt identity and remains entirely offline", async () => withFixture(async f => {
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts }, { exec: () => { throw new Error("Network not permitted") } })
    const result = JSON.parse(await execute({ op: "compute", ...f.args })) as Success
    expect(result).toMatchObject({ ok: true, state: "published", history_source: "local", refuse_delta: false, gaps: [], recorded_observations: [], full: true })
    expect(selected(f, result).manifest.mode).toBe("local")
  }, true))
})

describe("round history decisions", () => {
  test.each([false, true])("clean full rounds on different commits seal distinct plans without creating gaps (%s)", async local => withFixture(async f => {
    if (!local) f.opts.historyProvider = createHistoryProvider({ ok: true, author: "reviewer", reviews: [], api_calls: 3 })
    const first = await saved(f), firstPlan = selected(f, first).members["unit-plan.json"]
    expect(first).toMatchObject({ round: 1, full: true, gaps: [], recorded_observations: [], acknowledgements: [], converged: false })
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "completed" })
    await freshAt(f, 2, "d".repeat(40))
    const second = await saved(f)
    expect(second).toMatchObject({ round: 2, full: true, refuse_delta: false, missing_history: false, gaps: [], last_gap_round: null,
      recorded_observations: [], acknowledgements: [], converged: true })
    expect(second.inputs.plan).not.toBe(first.inputs.plan)
    expect(selected(f, first).members["unit-plan.json"]).toEqual(firstPlan)
    expect(selected(f, second).members["unit-plan.json"]).not.toEqual(firstPlan)
  }, local))

  test.each([false, true])("an incomplete delta round forces full recovery before convergence (%s)", async local => withFixture(async f => {
    if (!local) f.opts.historyProvider = createHistoryProvider({ ok: true, author: "reviewer", reviews: [], api_calls: 3 })
    await saved(f)
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "completed" })
    f.controls.analysis.scope = "delta"; f.controls.analysis.delta = { available: true, reviewed_head_sha: HEAD }
    await freshAt(f, 2, "d".repeat(40))
    const delta = await saved(f)
    expect(delta).toMatchObject({ round: 2, full: false, refuse_delta: false, converged: false, convergence_reason: "incomplete-coverage",
      gaps: [], recorded_observations: [], acknowledgements: [] })
    f.controls.analysis.scope = "full"; f.controls.analysis.delta = { available: false, reviewed_head_sha: null }
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "conventions"], status: "completed" })
    await freshAt(f, 3, "e".repeat(40))
    const third = await saved(f)
    expect(third).toMatchObject({ round: 3, full: true, refuse_delta: true, refuse_reason: "incomplete-previous-round", converged: false,
      last_gap_round: null, gaps: [], recorded_observations: [], acknowledgements: [] })
    await freshAt(f, 4, "f".repeat(40))
    expect(await saved(f)).toMatchObject({ round: 4, full: true, refuse_delta: false, converged: true, last_gap_round: null,
      gaps: [], recorded_observations: [], acknowledgements: [] })
  }, local))

  test("a same-head fresh review may rewrite scratch beside acknowledged evidence without observing it again", async () => withFixture(async f => {
    for (const name of ["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"]) fs.writeFileSync(join(f.root, HEAD, name), "unreadable: [")
    const first = await saved(f)
    expect(first.recorded_observations).toHaveLength(1)
    expect(first).toMatchObject({ last_gap_round: 0.5, acknowledgements: [{ kind: "legacy-head-record", path: HEAD, round: 1 }] })
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "completed" })
    f.writePlan()
    for (const name of ["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]) fs.writeFileSync(join(f.root, HEAD, name), "auxiliary")
    await fresh(f, 2)
    const second = await saved(f)
    expect(second).toMatchObject({ round: 2, refuse_delta: false, converged: true, missing_history: false, last_gap_round: 0.5 })
    expect(second.inputs.plan).not.toBe(first.inputs.plan)
    expect(second.recorded_observations).toEqual(first.recorded_observations)
    expect(second.acknowledgements).toEqual(first.acknowledgements)
    expect(second.gaps).toEqual(first.gaps)
  }, true))

  test("deleting the newest unposted entry leaves a numbered gap and one full successor restores delta", async () => withFixture(async f => {
    const first = await saved(f), current = selected(f, first)
    fs.rmSync(join(f.root, HEAD, roundEntryName(1, current.allocationId)), { recursive: true })
    await fresh(f, 2)
    const second = await saved(f)
    expect(second).toMatchObject({ round: 2, refuse_delta: true, converged: false, missing_history: true,
      gaps: expect.arrayContaining([{ round: 1, reason: "missing-or-corrupt" }]) })
    await fresh(f, 3)
    expect(await saved(f)).toMatchObject({ round: 3, refuse_delta: false, missing_history: false, converged: true })
  }, true))

  test("an installed pending allocation deleted before recovery remains outcome-unknown and consumes its number", async () => withFixture(async f => {
    let interrupted = false
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      fs.renameSync(from, to)
      if (!interrupted && parseRoundEntryName(basename(to))) { interrupted = true; throw new Error("interrupted") }
    } }
    const first = await saved(f, f.args, { ...f.opts, fs: io }), pending = selectedPending()
    function selectedPending() {
      const inventory = inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)
      if (!inventory.ok) throw new Error(inventory.reason)
      expect(inventory.receipts[0].state).toBe("pending")
      return inventory.receipts[0]
    }
    expect(first.durability).toBe("published-with-indeterminate-durability")
    fs.rmSync(join(f.root, HEAD, roundEntryName(1, pending.allocation_id)), { recursive: true })
    await fresh(f, 2)
    expect(await saved(f)).toMatchObject({ round: 2, converged: false, refuse_delta: true,
      gaps: expect.arrayContaining([{ round: 1, reason: "publication-outcome-unknown" }]) })
    await fresh(f, 3)
    expect(await saved(f)).toMatchObject({ round: 3, refuse_delta: false, converged: true })
  }, true))

  test("a torn record discovered after a full round survives revisions and is acknowledged only by a fresh full successor", async () => withFixture(async f => {
    const first = await saved(f)
    fs.writeFileSync(join(f.root, HEAD, "meta.yaml"), "torn: [")
    f.candidate.body += "\nPresentation edit"; f.restageCandidate()
    const edited = await saved(f, revision(f, first))
    const observed = edited.recorded_observations.find(row => row.path === HEAD)!
    expect(observed.first_observed_frontier).toBe(0)
    expect(edited).toMatchObject({ missing_history: true, refuse_delta: true, converged: false })
    expect(edited.acknowledgements.some(row => row.digest === observed.digest)).toBe(false)
    f.candidate.body += "\nAnother edit"; f.restageCandidate()
    const again = await saved(f, revision(f, edited))
    expect(again.recorded_observations).toEqual(edited.recorded_observations)
    expect(again.acknowledgements).toEqual(edited.acknowledgements)
    await fresh(f, 2)
    const successor = await saved(f)
    expect(successor.recorded_observations.find(row => row.digest === observed.digest)).toEqual(observed)
    expect(successor.acknowledgements).toContainEqual({ kind: observed.kind, path: observed.path, digest: observed.digest, round: 2 })
    expect(successor).toMatchObject({ last_gap_round: 1.5, converged: false, refuse_delta: true })
    await fresh(f, 3)
    const third = await saved(f)
    expect(third).toMatchObject({ refuse_delta: false, missing_history: false, converged: true, last_gap_round: 1.5 })
    fs.writeFileSync(join(f.root, HEAD, "meta.yaml"), "changed: [")
    f.candidate.body += "\nEdit after changed record"; f.restageCandidate()
    const changed = await saved(f, revision(f, third))
    expect(changed.recorded_observations.filter(row => row.path === observed.path)).toHaveLength(2)
    expect(changed.missing_history).toBe(true)
  }, true))

  test("authenticated PR publication binds the author and same-head local-only and posted rounds share numbering with light gaps", async () => withFixture(async f => {
    const remote = { ok: true as const, author: "Reviewer", reviews: [] as import("../review-pr").PrReview[], api_calls: 3 }
    f.opts.historyProvider = createHistoryProvider(remote)
    const first = await saved(f)
    expect(selected(f, first).manifest.authenticated_author).toBe("Reviewer")
    remote.reviews.push({ id: 1, user: "reviewer", state: "COMMENTED", commit_id: HEAD, submitted_at: NOW,
      html_url: "https://github.com/example/project/pull/42#pullrequestreview-1", body: f.candidate.body })
    expect(await saved(f)).toMatchObject({ round: 1, state: "recovered", generation_id: first.generation_id })
    await fresh(f, 2)
    expect(await saved(f)).toMatchObject({ round: 2, refuse_delta: false, converged: true })
    remote.reviews.push({ ...remote.reviews[0], id: 2, body: `<!-- corvus-review v2 path=.corvus/reviews/pr42 head=${HEAD} round=3 -->\nLight summary` })
    await fresh(f, 4)
    expect(await saved(f)).toMatchObject({ round: 4, refuse_delta: true, converged: false,
      gaps: expect.arrayContaining([{ round: 3, reason: "posted-without-saved-evidence" }]) })
    await fresh(f, 5)
    expect(await saved(f)).toMatchObject({ round: 5, refuse_delta: true, refuse_reason: "polish-stop", converged: true })
  }))

  test("cached PR state at another checkout keeps receipts current even when a genuine older pointer is restored", async () => withFixture(async f => {
    f.opts.historyProvider = createHistoryProvider({ ok: true, author: "reviewer", reviews: [], api_calls: 3 })
    const first = await saved(f), original = selected(f, first)
    const entry = join(f.root, HEAD, roundEntryName(1, original.allocationId)), pointer = fs.readFileSync(join(entry, GENERATION_POINTER_FILE))
    f.candidate.body = f.candidate.body.replace("**minor**", "**major**"); f.restageCandidate()
    const latest = await saved(f, revision(f, first))
    const target = join(f.directory, "restored"), restoredRoot = join(target, ".corvus")
    fs.cpSync(dirname(f.opts.reviewStateRoot), target, { recursive: true })
    const restoredReceipts = join(f.directory, "restored-receipts")
    fs.cpSync(join(f.directory, "receipts"), restoredReceipts, { recursive: true })
    const restoredEntry = join(restoredRoot, f.args.reviewRoot, HEAD, roundEntryName(1, original.allocationId))
    fs.writeFileSync(join(restoredEntry, GENERATION_POINTER_FILE), pointer)
    const opts = { ...f.opts, reviewStateRoot: restoredRoot, receipts: { env: { [RECEIPT_DIRECTORY_ENV]: restoredReceipts } } }
    const inventory = inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, opts)
    if (!inventory.ok) throw new Error(inventory.reason)
    expect(isTrustedGeneration(original, inventory.receipts)).toBe(false)
    expect(inventory.allocations[0]).toMatchObject({ generationId: latest.generation_id, diagnostics: ["pointer-disagreement"] })
    await fresh(f, 2)
    fs.copyFileSync(join(f.root, "candidate.json"), join(restoredRoot, f.args.reviewRoot, "candidate.json"))
    fs.copyFileSync(join(f.root, "attempts.json"), join(restoredRoot, f.args.reviewRoot, "attempts.json"))
    const result = await computeRound(f.args, opts)
    expect(result).toMatchObject({ ok: true, round: 2, converged: false, refuse_delta: false, warnings: ["pointer-disagreement"] })
    expect(await computeRound(revision(f, first), opts)).toEqual({ ok: false, reason: "stale-generation" })
    fs.rmSync(join(restoredEntry, generationDirectoryName(latest.generation_id)), { recursive: true })
    expect(await computeRound(revision(f, latest), opts)).toEqual({ ok: false, reason: "stale-generation" })
  }))

  test("last-gap admission restores after one full round and convergence requires a complete clean pair", async () => withFixture(async f => {
    const first = await saved(f), counts = first.counts
    const backed = (round: number, full = true, clean = true) => ({ round, status: "backed" as const, code_head: HEAD, full, complete: full, clean, counts,
      generation_id: randomUUID(), manifest_digest: "a".repeat(64) })
    const view: HistoryView = { known_rounds: [{ round: 1, status: "gap", reason: "publication-outcome-unknown" }], gaps: [{ round: 1, reason: "publication-outcome-unknown" }],
      last_gap_round: 1, history_source: "local", missing_history: false, recorded_observations: [], acknowledgements: [], authenticated_author: null }
    expect(evaluateRoundHistory(view, { round: 2, full: true, complete: true, counts })).toMatchObject({ refuse_delta: true, missing_history: true, converged: false })
    view.known_rounds.push(backed(2))
    expect(evaluateRoundHistory(view, { round: 3, full: true, complete: true, counts })).toMatchObject({ refuse_delta: false, missing_history: false, converged: true })
    expect(evaluateRoundHistory(view, { round: 3, full: false, complete: false, counts })).toMatchObject({ refuse_delta: false, converged: false, convergence_reason: "incomplete-coverage" })
    view.known_rounds.push(backed(4))
    expect(evaluateRoundHistory(view, { round: 5, full: true, complete: true, counts })).toMatchObject({ refuse_delta: true, refuse_reason: "polish-stop", converged: true })
    view.history_source = "unavailable"
    expect(evaluateRoundHistory(view, { round: 5, full: true, complete: true, counts }, true)).toMatchObject({ refuse_delta: false, missing_history: true, converged: false })
  }, true))
})

const REALISTIC_FINDING_PREFIX = "logic-standards-v3-m022-"
const REALISTIC_FINDING_LENGTH = 29
const DISPATCH_TUPLE_COUNT = 68
const realId = (n: number) => REALISTIC_FINDING_PREFIX + String(n).padStart(REALISTIC_FINDING_LENGTH - REALISTIC_FINDING_PREFIX.length, "0")
function presentation(f: Fixture, count: number) {
  f.candidate.body = `<!-- corvus-review v2 path=.corvus/${f.args.reviewRoot} head=${f.args.code_head} round=1 -->\n\n`
    + Array.from({ length: count }, (_, n) => finding(realId(n + 1), "major")).join("\n")
  f.restageCandidate()
  f.controls.analysis.unit_results = [{ tuple: ["v3", "m022", "standards", "correctness"], status: "completed" }]
  f.writePlan(); f.writeControls()
}
function adjustCoverage(f: Fixture, change: (record: CoverageRecord) => void) {
  const source = f.opts.coverageSource!
  f.opts.coverageSource = (...args) => {
    const result = source(...args)
    if (!result.ok) return result
    const record = structuredClone(result.record); change(record)
    return { ok: true, record }
  }
}
function fixtureCoverageUnit(unit: string, capture: string): CoverageRecord["units"][number] {
  const agent = unit === "plain/sec" || unit.startsWith("v3/q") || unit === "v3/security" ? "security-reviewer" : "pr-code-reviewer"
  return { unit, status: "covered", assigned: [{ capture, coordinates: ["#*"] }], assigned_count: 1, covered_count: 1, gaps: {},
    sessions: [{ session: "fixture-0", agent, status: "covered", covered_count: 1, gaps: [] }], settled_session: "fixture-0" }
}
function readIndex(f: Fixture) {
  const execute = createPersistExecutor(f.opts.reviewStateRoot, { receipts: f.opts.receipts, stateDirectory: f.opts.stateDirectory })
  return JSON.parse(execute({ op: "read_generation", reviewRoot: f.args.reviewRoot, code_head: f.args.code_head,
    ...(f.args.pr === null ? { name: f.args.name, pr: null, branch: f.args.branch } : { owner: f.args.owner, name: f.args.name, pr: f.args.pr }),
    evidence_id: f.identity.evidence_id }))
}
const degradedCases: Array<[string, (f: Fixture) => void]> = [
  ["plan-absent", f => fs.unlinkSync(join(f.root, HEAD, "unit-plan.yaml"))],
  ["plan-invalid", f => fs.writeFileSync(join(f.root, HEAD, "unit-plan.yaml"), "invalid: [")],
  ["plan-empty", f => fs.writeFileSync(join(f.root, HEAD, "unit-plan.yaml"), '{"unit_plan":[]}')],
  ["coverage-unavailable", f => { f.opts.coverageSource = null }],
  ["coverage-unknown", f => { f.opts.coverageSource = () => ({ ok: false, reason: "coverage-unknown" }) }],
  ["coverage-released", f => { f.opts.coverageSource = () => ({ ok: false, reason: "coverage-released" }) }],
  ["coverage-invalid", f => { f.opts.coverageSource = () => ({ ok: false, reason: "coverage-invalid" }) }],
  ["coverage-incomplete:inventory-mismatch", f => adjustCoverage(f, record => { record.captures[0].reviewable_files++ })],
  ["coverage-incomplete:records-uncovered:1", f => adjustCoverage(f, record => { record.captures[0].uncovered_records = 1 })],
  ["unit-not-covered:plain/std:not-retrieved", f => adjustCoverage(f, record => {
    record.units[0].status = "gaps"; record.units[0].gaps = { "not-retrieved": 1 }
  })],
  ['unit-not-completed:["plain","std","standards","correctness"]', f => { f.args.incomplete_units = ["plain/std"] }],
  ["unit-not-covered:plain/std:no-delivery", f => adjustCoverage(f, record => { record.units[0].status = "no-delivery" })],
  ["coverage-incomplete:unplanned-coverage", f => adjustCoverage(f, record => {
    record.units[0].assigned[0].coordinates = ["file.txt#1"]
    record.units.push(fixtureCoverageUnit("v3/q888", record.captures[0].capture))
  })],
  ["unmapped-finding:logic-standards-001", f => { f.candidate.body = f.candidate.body.replace(ID, "logic-standards-001"); f.restageCandidate() }],
  ["evidence-absent", f => { delete f.args.evidence }],
  ["evidence-unknown", f => { f.args.evidence = { evidence_id: "f".repeat(64) } }],
  ["evidence-released", f => { resolveEvidenceRecord(f.opts.stateDirectory!, f.identity.evidence_id); releaseRunArea(f.opts.stateDirectory!, f.args.runId) }],
  ["evidence-run-unverified", f => { f.identity.patch = { unavailable: "capture-failed" }; f.writeEvidence() }],
  ["evidence-run-mismatch", f => {
    const area = createRunArea(f.opts.stateDirectory!, "foreign"), { evidence_id: _id, ...fields } = f.identity
    if ("unavailable" in fields.patch) throw new Error("Expected patch")
    const identity = sealEvidenceIdentity({ ...fields, patch: { ...fields.patch, id: newCaptureId(area) } })
    writeIdentityRecord(area, identity); f.args.evidence = { evidence_id: identity.evidence_id }
  }],
  ["api-bracketed", f => { if ("unavailable" in f.identity.patch) throw new Error("Expected patch"); f.identity.patch.source = "api-bracketed"; f.writeEvidence() }],
  ["review-input-too-large", f => { f.args.evidence = { unavailable: "review-input-too-large" } }],
  ["decisions-absent", f => { delete f.args.incomplete_units }],
  ["aliases-absent", f => { delete f.args.aliases }],
  ["aliases-over-bound:1", f => { f.args.aliases = Array.from({ length: 65 }, (_, n) => [`logic-spec-v3-q001-${String(n + 1).padStart(3, "0")}`, ID]) }],
  ["aliases-over-bound:5", f => { f.args.aliases_omitted = 5 }],
  ["incomplete-units-over-bound:1", f => { f.args.incomplete_units = Array.from({ length: 17 }, (_, n) => `v3/q${String(n).padStart(3, "0")}`) }],
  ["incomplete-units-over-bound:3", f => { f.args.incomplete_units_omitted = 3 }],
  ["coverage-gaps-over-bound", f => { f.args.coverage_gaps = Array.from({ length: 5 }, () => "A gap") }],
  ["ledger-limitation-over-bound", f => { f.args.ledger_limitation = "x".repeat(161) }],
  ["delta-scope", f => { f.args.scope = "delta" }], ["sampled", f => { f.args.sampled = true }],
  ["reduced-scope", f => { f.args.reduced_scope = true }], ["coverage-gap:Known limitation", f => { f.args.coverage_gaps = ["Known limitation"] }],
  ...IDENTITY_UNAVAILABLE_REASONS.map(reason => [reason, (f: Fixture) => { f.args.evidence = { unavailable: reason } }] as [string, (f: Fixture) => void]),
  ...PATCH_UNAVAILABLE_REASONS.map(reason => [reason, (f: Fixture) => { f.identity.patch = { unavailable: reason }; f.writeEvidence() }] as [string, (f: Fixture) => void]),
]

describe("registered tool-derived sealing", () => {
  test.each(["plain/sec/spec", "plain/sec/standards", "plain/sec#2"])("malformed incomplete pair %s rejects before publication", label => withFixture(async f => {
    f.args.incomplete_units = [label]
    await registered(f, async call => {
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toEqual({ ok: false, reason: "invalid-arguments" })
      expect(await call("corvus_review_verdict", { op: "compute", ...historyInput(f) })).toMatchObject({ history_view: { known_rounds: [] } })
    })
  }))
  test.each(degradedCases)("%s seals a backed incomplete round and preserves the next number", (reason, change) => withFixture(async f => {
    change(f)
    await registered(f, async call => {
      const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(result).toMatchObject({ ok: true, state: "published", round: 1, full: false })
      expect(result.coverage).toContain(reason)
      const next = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      expect(next).toMatchObject({ ok: true, round: 2, refuse_delta: true, refuse_reason: "incomplete-previous-round",
        history_view: { known_rounds: [{ status: "backed", round: 1, full: false }] } })
      expect(await call("corvus_review_persist", { op: "read_generation", ...generationInput(f) })).toMatchObject({ ok: true, round: 1 })
    })
  }))

  test("one compact call seals all planned tuples and ten findings after candidate staging", () => withFixture(async f => {
    presentation(f, 10)
    const dimensions: UnitTuple[3][] = ["architecture", "correctness", "conventions", "security"]
    const plan: UnitTuple[] = Array.from({ length: 17 }, (_, index) => dimensions.map(dimension =>
      ["v3", index === 0 ? "m022" : `q${String(index).padStart(3, "0")}`, "standards", dimension] as UnitTuple)).flat()
    expect(plan).toHaveLength(DISPATCH_TUPLE_COUNT)
    f.controls.analysis.unit_results = plan.map(tuple => ({ tuple, status: "completed" })); f.writeControls()
    f.args.aliases = Array.from({ length: 4 }, (_, n) => [realId(101 + n), realId(n + 1)])
    await registered(f, async call => {
      const history = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      f.args.attempt_id = history.attempt_id
      expect(await call("corvus_review_persist", { op: "write_facts", reviewRoot: f.args.reviewRoot, facts: { facts: [] } })).toMatchObject({ ok: true })
      expect(await call("corvus_review_persist", { op: "write_meta", reviewRoot: f.args.reviewRoot, headSha: HEAD,
        name: "unit-plan.yaml", meta: { evidence_id: null, unit_plan: plan } })).toMatchObject({ ok: true })
      const staged = await call("corvus_review_persist", { op: "begin", reviewRoot: f.args.reviewRoot, target: "candidate", commit_id: HEAD, event: "COMMENT" })
      expect(await call("corvus_review_persist", { op: "append", reviewRoot: f.args.reviewRoot, staging_id: staged.staging_id,
        field: "body", text: f.candidate.body, part: 0, parts: 1 })).toMatchObject({ ok: true })
      expect(await call("corvus_review_persist", { op: "finalize", reviewRoot: f.args.reviewRoot, staging_id: staged.staging_id,
        expected_comments: 0 })).toMatchObject({ ok: true })
      const args = { op: "compute", ...f.args }, size = JSON.stringify(args).length
      console.log(`compact-compute-characters=${size}`); expect(size).toBeLessThan(3_000)
      const result = await call("corvus_review_verdict", args, "corvus-review-auto")
      expect(result).toMatchObject({ ok: true, state: "published", full: true, coverage: [], counts: { total: { major: 10 } } })
      const controls = JSON.parse(Buffer.from(selected(f, result).members["controls.json"]).toString())
      expect(controls.analysis.unit_results).toHaveLength(DISPATCH_TUPLE_COUNT)
      expect(controls.analysis.autonomous).toBe(true); expect(controls.analysis.aliases).toHaveLength(4)
    })
  }))

  test("sixty-four maximum-length alias pairs are accepted without a serialized-size gate", () => withFixture(async f => {
    const targetPrefix = "logic-standards-plain-std-", aliasPrefix = "logic-spec-v3-q001-"
    const target = targetPrefix + "1".padStart(256 - targetPrefix.length, "0")
    f.candidate.body = f.candidate.body.replace(ID, target); f.restageCandidate()
    f.args.aliases = Array.from({ length: 64 }, (_, n) => [aliasPrefix + String(n + 1).padStart(256 - aliasPrefix.length, "0"), target])
    await registered(f, async call => {
      const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(result).toMatchObject({ ok: true, state: "published", full: true })
      expect(JSON.parse(Buffer.from(selected(f, result).members["controls.json"]).toString()).analysis.aliases).toHaveLength(64)
    })
  }))

  test("omitted counts describe ignored entries and overlong disclosures are dropped rather than truncated", () => withFixture(async f => {
    f.args.aliases = Array.from({ length: 65 }, (_, n) => [realId(n + 101), ID]); f.args.aliases_omitted = 5
    f.args.incomplete_units = Array.from({ length: 17 }, (_, n) => `v3/q${String(n).padStart(3, "0")}`)
    f.args.incomplete_units_omitted = 3
    f.args.coverage_gaps = ["keep", "g".repeat(161), "third", "fourth", "beyond"]
    f.args.ledger_limitation = "l".repeat(161)
    await registered(f, async call => {
      const result = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(result.coverage).toEqual(expect.arrayContaining(["aliases-over-bound:6", "incomplete-units-over-bound:4", "coverage-gaps-over-bound", "ledger-limitation-over-bound"]))
      const a = JSON.parse(Buffer.from(selected(f, result).members["controls.json"]).toString()).analysis
      expect(a.aliases).toHaveLength(64); expect(a.coverage_gaps).toEqual(["keep", "third", "fourth"]); expect(a.ledger_limitation).toBeNull()
      expect(a.omissions).toEqual({ aliases: 6, incomplete_units: 4, coverage_gaps: 2 })
      expect(result.delivery_summary.length).toBeLessThanOrEqual(170)
      expect(result.delivery_summary).toContain("aliases-over-bound=6")
      const editNote = "Saved round reflects the review before this in-session edit."
      expect(editNote.length).toBeLessThanOrEqual(70)
      const reason = editNote + " " + result.delivery_summary
      expect(reason.length).toBeLessThanOrEqual(240)
      expect(await call("corvus_review_persist", { op: "write_delivery", ...generationInput(f),
        round: result.round, generation_id: result.generation_id, runId: f.args.runId,
        delivery: { status: "local-only-final", reason, recoverable: true, posted: false, review_url: null, posted_at: null,
          artifact_sha256: null, history: { source: "fetched", authenticated_author: "reviewer" } } })).toMatchObject({ ok: true, exists: true })
    })
  }))

  test("one incomplete dimension withholds all tuples of its label and only the selected retry completes", () => withFixture(async f => {
    f.controls.analysis.unit_results.push({ tuple: ["plain", "std", "standards", "architecture"], status: "error" })
    f.writePlan(); f.writeControls()
    const first = await saved(f), a = JSON.parse(Buffer.from(selected(f, first).members["controls.json"]).toString()).analysis
    expect(a.unit_results.every((row: { status: string }) => row.status === "error")).toBe(true)
    await fresh(f, 2); f.args.incomplete_units = []
    adjustCoverage(f, record => { record.units.push({ ...record.units[0], unit: "plain/std#2", status: "gaps", gaps: { "not-retrieved": 1 } }) })
    expect((await saved(f)).coverage).toContain("unit-not-covered:plain/std:not-retrieved")
    await fresh(f, 3); f.args.incomplete_units = []
    adjustCoverage(f, record => { const retry = record.units.find(row => row.unit.endsWith("#2"))!; retry.status = "covered"; retry.gaps = {} })
    expect(await saved(f)).toMatchObject({ full: true })
  }))
  test("one incomplete pair withholds both planned axes", () => withFixture(async f => {
    f.controls.analysis.unit_results.push({ tuple: ["plain", "sec", "spec", "correctness"], status: "completed" },
      { tuple: ["plain", "sec", "standards", "security"], status: "completed" })
    f.writePlan(); f.writeControls(); f.args.incomplete_units = ["plain/sec"]
    const result = await saved(f), controls = JSON.parse(Buffer.from(selected(f, result).members["controls.json"]).toString())
    expect(result.full).toBe(false)
    const child = controls.analysis.unit_results.filter((row: { tuple: UnitTuple }) => row.tuple[1] === "sec")
    expect(child).toHaveLength(2); expect(child.every((row: { status: string }) => row.status === "error")).toBe(true)
    expect(controls.analysis.unit_results[0].status).toBe("completed")
  }))

  test("history owns pending attempts, survives staging cleanup and never mints inside compute", () => withFixture(async f => {
    expect(classifyReviewPath(`${f.args.reviewRoot}/attempts.json`).kind).toBe("attempt-state")
    await registered(f, async call => {
      const old = f.args.attempt_id, history = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      expect(history.attempt_id).not.toBe(old)
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: false, reason: "invalid-attempt" })
      delete f.args.attempt_id
      fs.mkdirSync(join(f.root, ".staging/candidate"), { recursive: true }); fs.rmSync(join(f.root, ".staging"), { recursive: true })
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(first).toMatchObject({ ok: true, attempt_id: history.attempt_id, round: 1 })
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: true, state: "recovered", generation_id: first.generation_id })
      const next = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      expect(next).toMatchObject({ round: 2 }); expect(next.attempt_id).not.toBe(history.attempt_id)
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args, attempt_id: history.attempt_id }))
        .toMatchObject({ state: "recovered", generation_id: first.generation_id })
      f.args.attempt_id = next.attempt_id
    })
    expect(release({ reviewRoot: f.args.reviewRoot, runId: f.args.runId, mode: "delete" }, f.opts).ok).toBe(true)
    f.args.runId = "another-run"; expect(acquire({ reviewRoot: f.args.reviewRoot, runId: f.args.runId }, f.opts).ok).toBe(true)
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "attempt-required" })
    await computeHistory(historyInput(f, true), f.opts)
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "invalid-attempt" })
  }))

  test.each(["evidence-absent", "evidence-unknown", "evidence-released", "evidence-run-unverified"])("%s permits explicit PR presentation recovery without an evidence match", reason => withFixture(async f => {
    f.args.evidence = { unavailable: reason }
    const first = await saved(f), index = readIndex(f)
    expect(index).toMatchObject({ ok: true, evidence_match: "unknown", presentation_recovery: { eligible: true, reason } })
    f.candidate.body += "\nPresentation-only correction"; f.restageCandidate()
    expect(await saved(f, revision(f, first))).toMatchObject({ full: false, round: 1, revision: 2 })
  }))

  test("coverage-only degradation preserves stable evidence matching and needs no degraded-evidence recovery", () => withFixture(async f => {
    delete f.opts.coverageSource; expect(await saved(f)).toMatchObject({ full: false })
    expect(readIndex(f)).toMatchObject({ evidence_match: "same", presentation_recovery: { eligible: false, reason: "evidence-available" } })
    await fresh(f, 2); f.args.evidence = { unavailable: "repository-unavailable" }
    const unavailable = await saved(f)
    expect(unavailable.coverage).toContain("coverage-unknown"); expect(unavailable.coverage).not.toContain("coverage-unavailable")
  }))

  test("unknown LOCAL snapshots cannot be recovered even when the current live snapshot is available", () => withFixture(async f => {
    f.args.evidence = { unavailable: "evidence-absent" }; await saved(f)
    expect(readIndex(f)).toMatchObject({ evidence_match: "unknown", presentation_recovery: { eligible: false, reason: "local-snapshot-unknown" } })
  }, true))

  test("missing history never starts a detection and malformed decisions reject rather than seal", () => withFixture(async f => {
    fs.unlinkSync(join(f.root, "attempts.json")); delete f.args.attempt_id
    await registered(f, async call => {
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: false, reason: "attempt-required" })
      expect(fs.existsSync(join(f.root, "attempts.json"))).toBe(false)
      const history = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      expect(history.attempt_id).toMatch(/^[a-f0-9-]{36}$/)
      for (const patch of [{ sampled: "false" }, { incomplete_units: null }, { aliases: [["invalid", ID]] }, { aliases_omitted: -1 }, { evidence: {} }]) {
        expect(await call("corvus_review_verdict", { op: "compute", ...f.args, ...patch })).toEqual({ ok: false, reason: "invalid-arguments" })
      }
      const inventory = inspectGenerations({ reviewRoot: f.args.reviewRoot, identity: f.receiptIdentity }, f.opts)
      expect(inventory).toMatchObject({ ok: true, receipts: [], observedRoundNumbers: [] })
    })
  }))

  test("history replaces pending attempt state atomically and preserves it when installation fails", () => withFixture(async f => {
    const path = join(f.root, "attempts.json"), before = fs.readFileSync(path)
    const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
      if (to === path) throw Object.assign(new Error("cannot install attempt"), { code: "EIO" })
      fs.renameSync(from, to)
    } }
    const execute = createVerdictExecutor(f.opts.reviewStateRoot, { round: { ...f.opts, fs: io } }, { exec: async argv => ({ code: 0,
      stdout: argv.includes("user") ? "reviewer" : "[]", stderr: "" }) })
    expect(JSON.parse(await execute({ op: "compute", ...historyInput(f, true) }))).toMatchObject({ ok: false, reason: "history-read-error", code: "EIO" })
    expect(fs.readFileSync(path)).toEqual(before)
    expect(fs.readdirSync(f.root).some(name => name.endsWith(".tmp"))).toBe(false)
    expect(await saved(f)).toMatchObject({ ok: true, attempt_id: f.args.attempt_id })
  }))

  test("candidate errors and ineligible revision edits preserve the last saved round", () => withFixture(async f => {
    fs.writeFileSync(join(f.root, "candidate.json"), "{broken")
    expect(await computeRound(f.args, f.opts)).toMatchObject({ ok: false, reason: "invalid-candidate" })
    f.restageCandidate()
    const first = await saved(f)
    f.candidate.event = "APPROVE"; f.restageCandidate()
    expect(await computeRound(revision(f, first), f.opts)).toMatchObject({ ok: false, reason: "event-action-mismatch" })
    f.candidate.event = "COMMENT"; f.candidate.body += "\n" + finding("logic-standards-plain-std-002"); f.restageCandidate()
    expect(await computeRound(revision(f, first), f.opts)).toMatchObject({ ok: false, reason: "revision-gains-identities" })
    expect(selected(f, first).generationId).toBe(first.generation_id)
  }))

  test("LOCAL recovery requires the same known snapshot and coverage-only degradation does not change automatic matching", () => withFixture(async f => {
    const area = createRunArea(f.opts.stateDirectory!, "foreign"), { evidence_id: _id, ...fields } = f.identity
    if ("unavailable" in fields.patch) throw new Error("Expected patch")
    const unverifiable = sealEvidenceIdentity({ ...fields, patch: { unavailable: "capture-failed" } })
    writeIdentityRecord(area, unverifiable); f.args.evidence = { evidence_id: unverifiable.evidence_id }
    await saved(f)
    expect(readIndex(f)).toMatchObject({ evidence_match: "unknown", presentation_recovery: { eligible: true } })
    const snapshot = { ...f.identity.local_snapshot!, worktree_tree: "f".repeat(40) }, { id: _snapshot, ...snapshotFields } = snapshot
    f.identity.local_snapshot = { ...snapshotFields, id: localSnapshotIdOf(snapshotFields) }; f.writeEvidence()
    expect(readIndex(f)).toMatchObject({ presentation_recovery: { eligible: false, reason: "local-snapshot-mismatch" } })
    f.identity.local_snapshot = fields.local_snapshot; f.writeEvidence()
    const missing = createPersistExecutor(f.opts.reviewStateRoot, { receipts: f.opts.receipts })
    expect(JSON.parse(missing({ op: "read_generation", reviewRoot: f.args.reviewRoot, code_head: HEAD, name: f.args.name, pr: null, branch: f.args.branch })))
      .toMatchObject({ presentation_recovery: { eligible: false, reason: "local-snapshot-unknown" } })
  }, true))
})

const PLAN_CALL_GUIDELINE = 6_000
const PLAN_DIMENSIONS = ["architecture", "correctness", "conventions", "security"] as const
const expandRows = (rows: string[][]): UnitTuple[] => rows.flatMap(([pass, unit, axis, ...dimensions]) =>
  dimensions.map(dimension => [pass, unit, axis, dimension] as UnitTuple))
const planWrite = (f: Fixture, rows: string[][], head = HEAD) => ({ op: "write_meta", reviewRoot: f.args.reviewRoot,
  headSha: head, name: "unit-plan.yaml", meta: { evidence_id: null, unit_plan: rows } })
const ceilingTuples = (count: number): UnitTuple[] => Array.from({ length: count }, (_, index) =>
  ["v3", `q${String(index).padStart(3, "0")}`, "standards", "correctness"])
function groupedPlan(count: number): string[][] {
  const rows = [["plain", "std", "standards", ...PLAN_DIMENSIONS.slice(0, 3)], ["plain", "sec", "spec", "security"],
    ["v3", "security", "spec", "security"]]
  let remaining = count - expandRows(rows).length
  for (let index = 0; remaining > 0; index++) {
    const dimensions = PLAN_DIMENSIONS.slice(0, Math.min(remaining, PLAN_DIMENSIONS.length))
    rows.push(["v3", index === 0 ? "m022" : `q${String(index).padStart(3, "0")}`, index === 0 ? "standards" : "spec", ...dimensions])
    remaining -= dimensions.length
  }
  return rows
}

describe("registered unit-plan normalization and ceilings", () => {
  test("mixed and grouped rows store identical canonical tuples and recover the same sealed inputs", () => withFixture(async f => {
    const grouped = groupedPlan(300), expanded = expandRows(grouped)
    f.controls.analysis.unit_results = expanded.map(tuple => ({ tuple, status: "completed" })); f.writeControls()
    const capacity = (grouped: boolean) => {
      let count = 5
      while (JSON.stringify(planWrite(f, grouped ? groupedPlan(count + 4) : expandRows(groupedPlan(count + 4)))).length <= PLAN_CALL_GUIDELINE) count += 4
      return count
    }
    const tupleCapacity = capacity(false), groupedCapacity = capacity(true), callSize = JSON.stringify(planWrite(f, grouped)).length
    console.log(`unit-plan-capacity: tuples=${tupleCapacity}, grouped=${groupedCapacity}, grouped-300-characters=${callSize}`)
    expect(groupedCapacity).toBeGreaterThanOrEqual(300); expect(callSize).toBeLessThanOrEqual(PLAN_CALL_GUIDELINE)
    await registered(f, async call => {
      const stored = await call("corvus_review_persist", planWrite(f, grouped))
      expect(stored).toMatchObject({ ok: true })
      const bytes = fs.readFileSync(stored.path)
      expect(yaml.load(bytes.toString(), { schema: yaml.JSON_SCHEMA })).toEqual({ unit_plan: expanded })
      const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(first).toMatchObject({ ok: true, full: true })
      expect(JSON.parse(Buffer.from(selected(f, first).members["unit-plan.json"]!).toString())).toEqual({ unit_plan: expanded })
      const tuples = await call("corvus_review_persist", planWrite(f, expanded))
      expect(tuples).toMatchObject({ ok: true, sha256: stored.sha256 }); expect(fs.readFileSync(tuples.path)).toEqual(bytes)
      const retry = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(retry).toMatchObject({ ok: true, state: "recovered", generation_id: first.generation_id, inputs: first.inputs })
    })
  }))

  test.each([false, true])("expanded limits record only a run-bound ceiling and a later valid write clears it (LOCAL=%s)", local => withFixture(async f => {
    await registered(f, async call => {
      const accepted = await call("corvus_review_persist", planWrite(f, groupedPlan(UNIT_PLAN_MAX_TUPLES)))
      expect(accepted).toMatchObject({ ok: true })
      expect((yaml.load(fs.readFileSync(accepted.path, "utf8"), { schema: yaml.JSON_SCHEMA }) as { unit_plan: UnitTuple[] }).unit_plan)
        .toHaveLength(UNIT_PLAN_MAX_TUPLES)
      fs.unlinkSync(accepted.path)
      const before = fs.readdirSync(f.root, { recursive: true }).map(String)
      const rejected = await call("corvus_review_persist", planWrite(f, groupedPlan(UNIT_PLAN_MAX_TUPLES + 1)))
      expect(rejected).toEqual({ ok: false, reason: "plan-too-large", count: UNIT_PLAN_MAX_TUPLES + 1, limit: UNIT_PLAN_MAX_TUPLES })
      expect(fs.readdirSync(f.root, { recursive: true }).map(String).filter(path => !before.includes(path))).toEqual([UNIT_PLAN_REJECTION_FILE])
      expect(fs.existsSync(accepted.path)).toBe(false)
      const record = JSON.parse(fs.readFileSync(join(f.root, UNIT_PLAN_REJECTION_FILE), "utf8"))
      expect(record).toEqual({ schema: "unit-plan-rejection/1", run_key: hash(Buffer.from(f.args.runId)), code_head: HEAD,
        count: UNIT_PLAN_MAX_TUPLES + 1, limit: UNIT_PLAN_MAX_TUPLES })
      expect(classifyReviewPath(`${f.args.reviewRoot}/${UNIT_PLAN_REJECTION_FILE}`).kind).toBe("staged-plan-input")
      const sealed = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(sealed).toMatchObject({ ok: true, state: "published", full: false, recorded_observations: [] })
      expect(sealed.coverage).toContain("plan-too-large"); expect(sealed.coverage).not.toContain("plan-absent")
      expect(sealed.coverage).not.toContain("plan-invalid"); expect(sealed.delivery_summary).toContain("plan-too-large")
      const next = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
      expect(next).toMatchObject({ round: 2, refuse_reason: "incomplete-previous-round", recorded_observations: [] })
      f.args.attempt_id = next.attempt_id; f.writeCandidate(2)
      expect(await call("corvus_review_persist", planWrite(f, [["plain", "std", "standards", "correctness"]]))).toMatchObject({ ok: true })
      expect(fs.existsSync(join(f.root, UNIT_PLAN_REJECTION_FILE))).toBe(false)
      const complete = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(complete).toMatchObject({ ok: true, state: "published", round: 2, full: true, coverage: [] })
    })
  }, local))

  test.each(["run", "head"])("rejection state for another %s cannot replace plan-absent", kind => withFixture(async f => {
    fs.unlinkSync(join(f.root, HEAD, "unit-plan.yaml"))
    await registered(f, async call => {
      const result = await call("corvus_review_persist", planWrite(f, ceilingTuples(UNIT_PLAN_MAX_TUPLES + 1), kind === "head" ? "b".repeat(40) : HEAD))
      expect(result.reason).toBe("plan-too-large")
      if (kind === "run") {
        expect(release({ reviewRoot: f.args.reviewRoot, runId: f.args.runId, mode: "delete" }, f.opts).ok).toBe(true)
        f.args.runId = "another-plan-run"
        expect(acquire({ reviewRoot: f.args.reviewRoot, runId: f.args.runId }, f.opts).ok).toBe(true)
        const history = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
        f.args.attempt_id = history.attempt_id
      }
      const sealed = await call("corvus_review_verdict", { op: "compute", ...f.args })
      expect(sealed).toMatchObject({ ok: true, full: false, recorded_observations: [] })
      expect(sealed.coverage).toContain("plan-absent"); expect(sealed.coverage).not.toContain("plan-too-large")
    })
  }))

  test("a valid plan takes precedence over a ceiling record and failed installation cannot clear the record", () => withFixture(async f => {
    await registered(f, async call => {
      const planPath = join(f.root, HEAD, "unit-plan.yaml"), before = fs.readFileSync(planPath)
      expect(await call("corvus_review_persist", planWrite(f, ceilingTuples(UNIT_PLAN_MAX_TUPLES + 1)))).toMatchObject({ reason: "plan-too-large" })
      expect(fs.readFileSync(planPath)).toEqual(before)
      expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: true, full: true, coverage: [] })
      const io: ReviewGenerationFs = { ...fs, renameSync(from, to) {
        if (to === planPath) throw Object.assign(new Error("cannot install plan"), { code: "EIO" })
        fs.renameSync(from, to)
      } }
      const persist = createPersistExecutor(f.opts.reviewStateRoot, { fs: io })
      expect(JSON.parse(persist(planWrite(f, [["plain", "std", "standards", "correctness"]]), "corvus-review"))).toMatchObject({ ok: false, reason: "write-error" })
      expect(fs.existsSync(join(f.root, UNIT_PLAN_REJECTION_FILE))).toBe(true)
      expect(await call("corvus_review_persist", planWrite(f, [["plain", "std", "standards", "correctness"]]))).toMatchObject({ ok: true })
      expect(fs.existsSync(join(f.root, UNIT_PLAN_REJECTION_FILE))).toBe(false)
    })
  }))

  test("grouped diagnostics retain the input row and dimension-column positions without changing the saved plan", () => withFixture(async f => {
    await registered(f, async call => {
      const before = fs.readFileSync(join(f.root, HEAD, "unit-plan.yaml")), row = ["plain", "std", "standards", "architecture", "correctness"]
      for (const rows of [[row, ["plain", "std", "standards", "correctness"]], [[...row, "correctness"]]]) {
        const result = await call("corvus_review_persist", planWrite(f, rows))
        expect(result).toMatchObject({ ok: false, reason: "invalid-field", index: rows.length - 1, field: "meta", expected: "unit_plan tuples must be unique" })
      }
      expect(await call("corvus_review_persist", planWrite(f, [row, ["v3", "q001", "spec", "security", "unknown"]])))
        .toEqual({ ok: false, reason: "invalid-field", index: 1, field: "unit_plan[1][4]", value: "unknown",
          expected: "architecture | correctness | conventions | security" })
      expect(fs.readFileSync(join(f.root, HEAD, "unit-plan.yaml"))).toEqual(before)
      expect(fs.existsSync(join(f.root, UNIT_PLAN_REJECTION_FILE))).toBe(false)
    })
  }))
})

test("a revision that removes an unmapped finding keeps the inherited not-full reason", () => withFixture(async f => {
  const reason = "unmapped-finding:logic-standards-001", unmapped = "\n\n" + finding("logic-standards-001")
  f.candidate.body += unmapped; f.restageCandidate()
  await registered(f, async call => {
    const first = await call("corvus_review_verdict", { op: "compute", ...f.args })
    expect(first).toMatchObject({ ok: true, full: false, coverage: [reason] })
    f.candidate.body = f.candidate.body.replace(unmapped, ""); f.restageCandidate()
    expect(await call("corvus_review_verdict", { op: "compute", ...revision(f, first) })).toMatchObject({ ok: true, revision: 2, full: false,
      complete: false, coverage: [reason], delivery_summary: "Degraded:1 unmapped-finding=1; details in saved coverage." })
  })
}))

test("a history outage after round issue never lowers the issued round", () => withFixture(async f => {
  const reviews = [1, 2, 3].map(round => ({ id: round, user: "reviewer", state: "COMMENTED", commit_id: HEAD, submitted_at: NOW,
    html_url: `https://github.com/example/project/pull/42#pullrequestreview-${round}`, body: `<!-- corvus-review v2 path=.corvus/reviews/pr42 head=${HEAD} round=${round} -->` }))
  const outage = createHistoryProvider({ ok: false, reason: "server-error", http_status: 503, api_calls: 1 })
  f.opts.historyProvider = createHistoryProvider({ ok: true, author: "reviewer", reviews, api_calls: 3 })
  await registered(f, async call => {
    const issued = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
    expect(issued.round).toBe(4)
    f.args.attempt_id = issued.attempt_id; f.opts.historyProvider = outage
    expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toEqual({ ok: false, reason: "marker-round-mismatch", round: 4 })
    const again = await call("corvus_review_verdict", { op: "compute", ...historyInput(f, true) })
    expect(again).toMatchObject({ round: 4, history_source: "unavailable" })
    f.args.attempt_id = again.attempt_id; f.writeCandidate(4)
    expect(await call("corvus_review_verdict", { op: "compute", ...f.args })).toMatchObject({ ok: true, round: 4, history_source: "unavailable",
      refuse_delta: true, converged: false })
  })
}))

test("a complete delta whose full round became unreadable is no predecessor until a new full round", () => withFixture(async f => {
  ancestorLineage(f)
  await registered(f, async call => {
    const seal = () => call("corvus_review_verdict", { op: "compute", ...f.args }), first = selected(f, await seal())
    await beginDetection(f, call, 2, "d".repeat(40), HEAD)
    expect(await seal()).toMatchObject({ complete: true, converged: true })
    fs.rmSync(join(f.root, HEAD, roundEntryName(1, first.allocationId)), { recursive: true })
    expect(await beginDetection(f, call, 3, "e".repeat(40))).toMatchObject({ delta_base: null, refuse_delta: true, converged: false })
    expect(await seal()).toMatchObject({ full: true, converged: false })
    expect(await beginDetection(f, call, 4, "f".repeat(40), "e".repeat(40))).toMatchObject({ delta_base: "e".repeat(40), refuse_delta: false })
    expect(await seal()).toMatchObject({ complete: true, converged: true })
  })
}))

const PULL = { owner: "example", name: "project", number: 42, isCrossRepository: false }
const roundMarker = (round: number) => `<!-- corvus-review v2 path=${SYNC_ROOT} head=${HEAD} round=${round} -->`
type Post = { user: string; body: string; edited?: boolean }
/** Answers only the reads that history and proof make. Anything else throws, such as a post or a question about the PR's base branch. */
function fakeGitHub(posts: Post[], trusted: readonly string[] = []) {
  const calls: string[] = []
  const exec: PrExec = async argv => {
    const target = argv.find(arg => ["user", "graphql", "repos/example/project/pulls/42/reviews", "repos/example/project/pulls/42/comments"].includes(arg))
    if (!target || argv.includes("POST")) throw new Error("Unexpected GitHub call")
    calls.push(target)
    const value = target === "graphql" ? { data: { viewer: { login: "reviewer" }, repository: { object: { text: JSON.stringify({ trusted_reviewers: trusted }), isTruncated: false },
      pullRequest: { reviews: { nodes: posts.map((post, index) => ({ fullDatabaseId: String(index + 1), body: post.body, lastEditedAt: post.edited ? NOW : null })) } } } } }
      : target.endsWith("/reviews") ? posts.map((post, index) => ({ id: index + 1, user: { login: post.user }, state: "COMMENTED", commit_id: HEAD, body: post.body,
        submitted_at: NOW, html_url: `https://github.com/example/project/pull/42#pullrequestreview-${index + 1}` })) : []
    return { code: 0, stdout: target === "user" ? "reviewer\n" : JSON.stringify(value), stderr: "" }
  }
  return { calls, exec }
}
type GitHub = ReturnType<typeof fakeGitHub>
const verdictOf = async (f: Fixture, gh: GitHub, args: object, state_sync = true) => JSON.parse(await createVerdictExecutor(f.opts.reviewStateRoot, { round: f.opts },
  { exec: gh.exec })({ op: "compute", ...args, config: { state_sync } }, "corvus-review"))
const share = (f: Fixture, run: typeof pull, origin: string) => run({ cwd: f.opts.stateDirectory, root: SYNC_ROOT, pr: PULL }, { ...localGitHub(origin).options, receipts: f.opts.receipts })
const bareGit = (directory: string, args: string[], input?: string) => expect(Bun.spawnSync(["git", ...args], { cwd: directory, stdin: Buffer.from(input ?? "") }).exitCode).toBe(0)
function bareRepository(f: Fixture): string {
  bareGit(f.directory, ["init", "--quiet", "--bare", "origin.git"])
  return join(f.directory, "origin.git")
}
/** The first machine saves a full round 1, freezes it and pushes it. */
async function firstRound(f: Fixture, evidence = "") {
  f.candidate.body += evidence; f.restageCandidate()
  expect(await verdictOf(f, fakeGitHub([]), f.args)).toMatchObject({ round: 1, full: true, complete: true })
  const [candidatePath, artifactPath] = ["candidate.json", "post-request.json"].map(name => join(f.root, name)), origin = bareRepository(f)
  expect(JSON.parse(createReviewToolExecutors(f.opts.stateDirectory!, { receipts: f.opts.receipts }).payload({ op: "freeze", candidatePath, artifactPath }, "corvus-review")))
    .toMatchObject({ ok: true, sealed: "sealed" })
  expect(await share(f, push, origin)).toMatchObject({ synced: true, state_commit: expect.any(String) })
  return { origin, body: JSON.parse(fs.readFileSync(artifactPath, "utf8")).body as string }
}
async function sealNext(f: Fixture, gh: GitHub, round: number, delta = false, state_sync = true) {
  ancestorLineage(f)
  f.controls.analysis.scope = delta ? "delta" : "full"
  await freshAt(f, round, "d".repeat(40))
  return verdictOf(f, gh, { ...f.args, ...(delta ? { delta_base: HEAD } : {}) }, state_sync)
}

test("a clean machine continues a pulled round only when an unedited post by a trusted account proves it", () => withFixture(async a => {
  const evidence = "Long evidence ".repeat(200), { origin, body } = await firstRound(a, `\n${evidence}`)
  for (const [name, user, trusted, state_sync, backed, reads] of [
    ["own account", "reviewer", [], true, true, 2], ["listed account", "colleague", ["Colleague"], true, true, 2],
    ["unlisted account", "colleague", ["somebody-else"], true, false, 2], ["never posted", null, [], true, false, 0], ["sync off", "reviewer", [], false, false, 0],
  ] as const) await withFixture(async b => {
    const gh = fakeGitHub(user ? [{ user, body }] : [], trusted)
    await share(b, pull, origin)
    const history = await verdictOf(b, gh, historyInput(b, true), state_sync)
    expect(history, name).toMatchObject({ round: 2, delta_base: backed ? HEAD : null, refuse_delta: !backed,
      gaps: backed ? [] : expect.arrayContaining([expect.objectContaining({ reason: "saved-elsewhere-no-local-receipt" })]) })
    if (backed) expect(history.history_view.known_rounds).toMatchObject([{ round: 1, status: "backed", code_head: HEAD }])
    const sealed = await sealNext(b, gh, 2, backed, state_sync)
    expect(sealed, name).toMatchObject({ ok: true, round: 2, full: !backed, complete: true })
    expect(readPublicationReceipts(b.receiptIdentity, b.opts.receipts)).toMatchObject({ receipts: [{ round: 2, generation_id: sealed.generation_id }] })
    expect(gh.calls.filter(call => call === "graphql"), name).toHaveLength(reads)
  })
  const cwd = join(a.directory, "third"), opts = { ...localGitHub(origin).options, receipts: { env: { [RECEIPT_DIRECTORY_ENV]: join(a.directory, "third-receipts") } } }
  const kept = sealRound(cwd, opts.receipts, 2), added = join(cwd, SYNC_ROOT, kept, "unit-plan.json"), input = { cwd, root: SYNC_ROOT, pr: PULL }
  await push(input, opts)
  const incomplete = `${HEAD}/${roundEntryName(3, randomUUID())}/${generationDirectoryName(randomUUID())}` // Without a manifest, so pull must leave it out.
  bareGit(origin, ["fast-import", "--quiet"], `commit ${SYNC_REF}\ncommitter Other <other@example.invalid> 0 +0000\ndata 0\nfrom ${SYNC_REF}^0\nM 100644 inline ${kept}/unit-plan.json\ndata 2\n{}\nM 100644 inline ${incomplete}/candidate.json\ndata 2\n{}\n`)
  const { imported, state_commit } = await pull(input, opts)
  expect(imported).toHaveLength(1)
  expect(fs.existsSync(join(cwd, SYNC_ROOT, incomplete))).toBe(false)
  expect(JSON.parse(fs.readFileSync(imported![0], "utf8")).body).toContain(evidence)
  expect(await push(input, opts)).toMatchObject({ reason: "unchanged", state_commit }) // Only a generation that still verifies reaches the ref.
  fs.rmSync(dirname(added), { recursive: true }); await pull(input, opts)
  expect(fs.existsSync(added)).toBe(true)
}), 60_000)

test("a forged round stays unproven and an absurd number moves no round number", () => withFixture(async a => {
  const { origin, body } = await firstRound(a)
  for (const [name, change, backed] of [["exact and unedited", {}, true], ["edited", { edited: true }, false], ["another body", { extra: "\nAnother claim" }, false]] as const) await withFixture(async b => {
    const source = dirname((await share(b, pull, origin)).imported![0]), read = (file: string) => JSON.parse(fs.readFileSync(join(source, file), "utf8"))
    const manifest = Object.assign(read(GENERATION_MANIFEST_FILE), { round: 2, allocation_id: randomUUID() })
    const candidate: CandidateRequest = { ...read("candidate.json"), body: `${roundMarker(2)}\nNothing found` }
    const forged = join(source, "../..", roundEntryName(2, manifest.allocation_id), basename(source))
    fs.cpSync(source, forged, { recursive: true })
    for (const [file, bytes] of [["candidate.json", Buffer.from(canonicalize(candidate))], ["verdict.json", canonicalJsonBytes({ ...read("verdict.json"), round: 2 }, false)]] as const) {
      fs.writeFileSync(join(forged, file), bytes); manifest.members[file] = { sha256: hash(bytes), bytes: bytes.length }
    }
    const bytes = canonicalJsonBytes(manifest, false), post = deliveredReview(candidate, hash(bytes)).request.body
    fs.writeFileSync(join(forged, GENERATION_MANIFEST_FILE), bytes)
    const gh = fakeGitHub([{ user: "reviewer", body }, { user: "reviewer", body: post + ("extra" in change ? change.extra : ""), edited: "edited" in change }])
    const history = await verdictOf(b, gh, historyInput(b, true))
    expect(history, name).toMatchObject({ round: 3, delta_base: backed ? HEAD : null, refuse_delta: !backed, history_view: { known_rounds: [{ status: "backed" },
      backed ? { status: "backed" } : { status: "gap", reason: "saved-elsewhere-no-local-receipt" }] } })
  })
  const old = `<!-- corvus-review v1 head:${HEAD} -->`
  for (const [next, earlier] of [[1, []], [101, [roundMarker(100)]], [3, [old, old]]] as const) await withFixture(async b => {
    const gh = fakeGitHub([...earlier.map(body => ({ user: "reviewer", body })), { user: "reviewer", body: roundMarker(900_000_000), edited: true }]), target = bareRepository(b)
    fs.mkdirSync(join(b.root, HEAD, roundEntryName(900_000_000, randomUUID())))
    expect((await verdictOf(b, gh, historyInput(b, true))).round).toBe(next)
    expect(await sealNext(b, gh, next)).toMatchObject({ ok: true, round: next, full: true })
    await share(b, push, target)
    await withFixture(async c => {
      fs.rmSync(c.root, { recursive: true })
      expect((await verdictOf(c, gh, historyInput(c))).round).toBe(next)
      await share(c, pull, target)
      expect((await verdictOf(c, gh, historyInput(c))).round).toBe(next + 1)
    })
  })
}), 60_000)
