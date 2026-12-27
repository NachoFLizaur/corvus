import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as nodeFs from "node:fs"
import { resolve } from "node:path"
import yaml from "js-yaml"
import { assembleControls, candidateConvergedOpening, canonicalControlsBytes, FRESH_DECISION_KEYS, validFreshDecisionTypes,
  validateControls, type FreshDecisions, type ReviewControls } from "./review-controls"
import { unitLabel, type CoverageSource } from "./review-coverage"
import { decisionsForSeal, existingClaims, IDS_SHOWN, noteSeal } from "./review-detection"
import { REVIEW_ATTEMPTS_FILE } from "./review-storage-class"
import { documentSnapshot, isUnitPlan, matchesIdentity, VerdictError, type Identity, type UnitTuple } from "./review-document-shape"
import { EVIDENCE_SEAL_REASONS, readSealedEvidence, resolveSealingEvidence, type ReferenceEvidence } from "./review-evidence-binding"
import { IDENTITY_UNAVAILABLE_REASONS, PATCH_UNAVAILABLE_REASONS } from "./review-evidence-identity"
import { readLineage } from "./review-evidence-reads"
import { FINDING_LABELS } from "./review-finding-id"
import { deriveReceiptIdentity, isTrustedGeneration, ROUND_VERDICT_SCHEMA } from "./review-generation-contract"
import {
  publishGeneration, readCurrentGeneration, recoverGenerations, requireGenerationLock,
  type CurrentGeneration, type GenerationInventory, type GenerationMembers, type GenerationOptions, type GenerationPublication,
} from "./review-generation-store"
import { addReported, candidateFindingIdentities, findingsShownOnBase } from "./review-markdown"
import { canonicalize, measure, type CandidateRequest } from "./review-payload"
import { hasUnitPlanRejection, resolveReviewDirectory, ReviewDirectoryError } from "./review-persist"
import { parseReviewMarker } from "./review-pr"
import type { ReceiptIdentity } from "./review-receipts"
import { deriveRoundEvidence, deriveRoundCompletion, deliverySummary, roundCountsClean, type DeltaPredecessor, type RoundCounts } from "./review-round-evidence"
import { acknowledgeHistory, createHistoryProvider, evaluateHistoryAdmission, evaluateRoundHistory, historyLocation, inspectHistory,
  previousCompleteRound, readRoundVerdict as savedVerdict, validateHistoryIdentity } from "./review-history"
import { canonicalJsonBytes as canonical, isReviewHex as sha, isReviewUuid as uuid, regularFileBytes, reviewIoCode, reviewIoDiagnostic,
  unexpectedReviewIo, writeFlushed, renameFlushed } from "./review-state-io"

export type HistoryGap = { round: number; reason: string }
export type HistoryRound = { round: number } & ({ status: "backed"; code_head: string; generation_id: string; manifest_digest: string; counts: RoundCounts; full: boolean; complete: boolean; clean: boolean }
  | { status: "gap"; reason: string })
export type HistoryObservation = { kind: string; path: string; digest: string; first_observed_frontier: number; reason?: string }
export type HistoryAcknowledgement = { kind: string; path: string; digest: string; round: number }
export type HistoryView = {
  known_rounds: HistoryRound[]
  gaps: HistoryGap[]
  last_gap_round: number | null
  history_source: "fetched" | "local" | "unavailable"
  history_diagnostic?: { reason: string; api_calls: number; http_status?: number; code?: string }
  missing_history: boolean
  recorded_observations: HistoryObservation[]
  acknowledgements: HistoryAcknowledgement[]
  authenticated_author: string | null
  receipt_status?: GenerationInventory["receiptStatus"]
  warnings?: string[]
}
export type RoundComputeInput = {
  reviewRoot: string; code_head: string; owner?: string; name?: string; pr?: number | null; branch?: string; legacy_root?: string
  config: Record<string, unknown>; forceDelta?: boolean; priorReviews?: unknown
  intent: "fresh" | "revision"; runId: string; attempt_id?: string; round?: number; base_generation?: string
} & FreshDecisions
export type HistoryComputeInput = Omit<RoundComputeInput, "code_head" | "runId" | "attempt_id" | "round" | "base_generation" | "intent" | keyof FreshDecisions>
  & { intent: "history"; code_head?: string; runId?: string }
export type HistoryContext = {
  input: RoundComputeInput | HistoryComputeInput; identity: Identity; receiptIdentity: ReceiptIdentity; inventory: GenerationInventory
  excludedAllocationId?: string; previousView: HistoryView | null; options: GenerationOptions
}
export type HistoryProvider = (context: HistoryContext) => HistoryView | Promise<HistoryView>
export type RoundComputeOptions = GenerationOptions & { stateDirectory?: string; historyProvider?: HistoryProvider; coverageSource?: CoverageSource | null;
  lineageSource?: typeof readLineage; decisionSource?: typeof decisionsForSeal; caller?: unknown }
export type RoundInputs = { candidate: string; controls: string; plan: string | null; evidence: string }
export type RoundVerdict = {
  schema: typeof ROUND_VERDICT_SCHEMA; ok: true; round: number; revision: number; attempt_id: string; inputs: RoundInputs
  counts: RoundCounts
  full: boolean; complete: boolean; clean: boolean; coverage: string[]; origin_available: boolean; on_base?: string[]; approval_checked?: true
  /** The severity of each shown finding that a reviewer or an earlier revision rated higher than this text does. */
  rated?: Record<string, number>
  history_view: HistoryView; history_view_digest: string
  refuse_delta: boolean; refuse_reason?: string; missing_history: boolean; history_source: HistoryView["history_source"]
  history_diagnostic?: HistoryView["history_diagnostic"]; gaps: HistoryGap[]; last_gap_round: number | null
  recorded_observations: HistoryObservation[]; acknowledgements: HistoryAcknowledgement[]
  converged: boolean; convergence_reason?: string
  presentation_agreement: { ok: boolean; converged_opening: boolean; verdict_claim: ReviewControls["presentation"]["verdict_claim"]; computed_converged: boolean }
}
export type RoundComputeResult = (RoundVerdict & {
  intent: RoundComputeInput["intent"]; state: "published" | "recovered" | "reused"; generation_id: string; manifest_digest: string
  durability: "flushed" | "published-with-indeterminate-durability"; receipt_directory: string; warnings: string[]
  delivery_summary: string
} & CandidateRefresh) | { ok: false; reason: string; expected?: string; code?: string; round?: number; generation_id?: string; ids?: string[]; total?: number
  receipt_directory?: string; number_consumed?: boolean } & CandidateRefresh
type CandidateRefresh = { candidate_refreshed?: { from: string; to: string } }
const record = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const integer = (value: unknown, min = 0): value is number => Number.isSafeInteger(value) && (value as number) >= min
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const fail = (reason: string): never => { throw new VerdictError(reason) }

export function historyViewDigest(view: HistoryView): string { return digest(canonical(view)) }

export function roundArguments(input: unknown): RoundComputeInput | HistoryComputeInput {
  const value = documentSnapshot(input)
  if (record(value) && value.intent === "history") {
    if (Object.keys(value).some(key => !["reviewRoot", "code_head", "owner", "name", "pr", "branch", "legacy_root", "config", "forceDelta", "priorReviews", "intent", "runId"].includes(key))
      || typeof value.reviewRoot !== "string" || !record(value.config) || (Object.hasOwn(value, "code_head") && !sha(value.code_head))
      || (Object.hasOwn(value, "forceDelta") && typeof value.forceDelta !== "boolean")
      || (Object.hasOwn(value, "legacy_root") && typeof value.legacy_root !== "string")
      || (Object.hasOwn(value, "runId") && (typeof value.runId !== "string" || !value.runId.trim()))) return fail("invalid-arguments")
    return value as unknown as HistoryComputeInput
  }
  if (!record(value) || Object.keys(value).some(key => !["reviewRoot", "code_head", "owner", "name", "pr", "branch", "legacy_root", "config",
    "forceDelta", "priorReviews", "intent", "runId", "attempt_id", "round", "base_generation", ...FRESH_DECISION_KEYS].includes(key))
    || typeof value.reviewRoot !== "string" || !sha(value.code_head) || !record(value.config)
    || (value.intent !== "fresh" && value.intent !== "revision") || typeof value.runId !== "string" || !value.runId.trim()
    || (Object.hasOwn(value, "attempt_id") && !uuid(value.attempt_id)) || !validFreshDecisionTypes(value)
    || (Object.hasOwn(value, "forceDelta") && typeof value.forceDelta !== "boolean")
    || (Object.hasOwn(value, "legacy_root") && typeof value.legacy_root !== "string")
    || (value.intent === "revision" ? !integer(value.round, 1) || !uuid(value.base_generation)
      || Object.hasOwn(value, "attempt_id") || FRESH_DECISION_KEYS.some(key => Object.hasOwn(value, key))
      : Object.hasOwn(value, "round") || Object.hasOwn(value, "base_generation"))) return fail("invalid-arguments")
  return value as unknown as RoundComputeInput
}

type AttemptState = { schema: "review-attempts/1"; runs: Array<{ run_key: string; pending: string; issued: string[]; round?: number }> }
function attemptsLocation(reviewRoot: string, opts: GenerationOptions, create: boolean): string {
  return resolve(resolveReviewDirectory(reviewRoot, opts.reviewStateRoot, opts.fs ?? nodeFs, create).path, REVIEW_ATTEMPTS_FILE)
}
function readAttempts(reviewRoot: string, opts: GenerationOptions): AttemptState {
  try {
    const value: unknown = JSON.parse(regularFileBytes(attemptsLocation(reviewRoot, opts, false), opts.fs ?? nodeFs).toString("utf8"))
    if (!record(value) || Object.keys(value).sort().join(",") !== "runs,schema" || value.schema !== "review-attempts/1" || !Array.isArray(value.runs)
      || value.runs.some(row => !record(row) || !["issued,pending,run_key", "issued,pending,round,run_key"].includes(Object.keys(row).sort().join(","))
        || Object.hasOwn(row, "round") && !integer(row.round, 1) || !sha(row.run_key, 64)
        || !uuid(row.pending) || !Array.isArray(row.issued) || !row.issued.every(uuid) || !row.issued.includes(row.pending)
        || new Set(row.issued).size !== row.issued.length) || new Set(value.runs.map(row => row.run_key)).size !== value.runs.length) return fail("invalid-attempt-state")
    return value as AttemptState
  } catch (error) {
    if (reviewIoCode(error) === "ENOENT" || error instanceof ReviewDirectoryError && error.reason === "not-found") return { schema: "review-attempts/1", runs: [] }
    throw error
  }
}
function nextRound(inventory: GenerationInventory, view: HistoryView, issued = 1): number {
  return Math.max(issued - 1, ...inventory.observedRoundNumbers, ...view.known_rounds.map(row => row.round)) + 1
}
function issueAttempt(reviewRoot: string, runId: string, opts: GenerationOptions, next: number, floor: boolean): { attempt_id: string; round: number } {
  requireGenerationLock(reviewRoot, runId, opts)
  const state = readAttempts(reviewRoot, opts), run_key = digest(runId), attempt = randomUUID(), row = state.runs.find(row => row.run_key === run_key)
  const round = floor ? Math.max(next, row?.round ?? 1) : next
  if (row) { row.pending = attempt; row.issued.push(attempt); row.round = round }
  else state.runs.push({ run_key, pending: attempt, issued: [attempt], round })
  replaceFile(attemptsLocation(reviewRoot, opts, true), canonical(state), opts)
  return { attempt_id: attempt, round }
}
function replaceFile(path: string, bytes: Buffer, opts: GenerationOptions, afterRename?: () => void): void {
  const temporary = `${path}.${randomUUID()}.tmp`, fs = opts.fs ?? nodeFs
  try { writeFlushed(temporary, bytes, fs); renameFlushed(temporary, path, fs, afterRename) }
  finally { try { fs.unlinkSync(temporary) } catch (error) { if (reviewIoCode(error) !== "ENOENT") throw error } }
}
export async function computeHistory(input: unknown, opts: RoundComputeOptions) {
  const args = roundArguments(input)
  if (args.intent !== "history") return fail("invalid-arguments")
  if (args.runId) requireGenerationLock(args.reviewRoot, args.runId, opts)
  const identity = validateHistoryIdentity(args, args as unknown as Record<string, unknown>, opts), location = historyLocation(args, identity, opts)
  const inventory = inspectHistory(args, location.identity, location.path, opts)
  const view = await (opts.historyProvider ?? createHistoryProvider())({ input: args, identity, receiptIdentity: location.identity, inventory, previousView: null, options: opts })
  const next = nextRound(inventory, view)
  if (!integer(next, 1)) return fail("invalid-history")
  const issued = args.runId ? issueAttempt(args.reviewRoot, args.runId, opts, next, view.history_source === "unavailable") : undefined, round = issued?.round ?? next
  return { ok: true, intent: "history", round, ...(issued ? { attempt_id: issued.attempt_id } : {}), ...evaluateHistoryAdmission(view, round, args.forceDelta), history_view: view,
    recorded_observations: view.recorded_observations, acknowledgements: view.acknowledgements, receipt_directory: inventory.receiptDirectory,
    warnings: inventory.allocations.flatMap(row => row.ok ? row.diagnostics : row.code ? [`${row.reason}:${row.code}`] : []) }
}
function regularBytes(path: string, opts: GenerationOptions): Buffer {
  const bytes = regularFileBytes(path, opts.fs ?? nodeFs, () => fail("invalid-input-file"))
  if (!Buffer.from(bytes.toString("utf8")).equals(bytes)) return fail("invalid-input-encoding")
  return bytes
}
function candidateFrom(bytes: Uint8Array): CandidateRequest {
  let value: unknown
  try { value = JSON.parse(Buffer.from(bytes).toString("utf8")) } catch { return fail("invalid-candidate") }
  if (!("canonical" in measure(value))) return fail("invalid-candidate")
  return value as CandidateRequest
}
function headPlan(root: string, head: string, runId: string, opts: GenerationOptions): { plan?: UnitTuple[]; bytes?: Buffer; reason?: string } {
  let bytes: Buffer
  try {
    const directory = resolveReviewDirectory(`${root}/${head}`, opts.reviewStateRoot, opts.fs ?? nodeFs, false).path
    bytes = regularBytes(resolve(directory, "unit-plan.yaml"), opts)
  } catch (error) {
    if (record(error) && error.code === "ENOENT" || error instanceof ReviewDirectoryError && error.reason === "not-found") {
      return hasUnitPlanRejection(root, runId, head, opts) ? { reason: "plan-too-large" } : {}
    }
    throw error
  }
  let value: unknown
  try { value = documentSnapshot(yaml.load(bytes.toString("utf8"), { schema: yaml.JSON_SCHEMA })) } catch { return { reason: "plan-invalid" } }
  if (!record(value) || Object.keys(value).length !== 1 || !isUnitPlan(value.unit_plan)) return { reason: "plan-invalid" }
  try { value.unit_plan.forEach(tuple => unitLabel(tuple)) } catch { return { reason: "plan-invalid" } }
  return { plan: value.unit_plan, bytes: canonical(value) }
}
function inheritedEvidence(member: Uint8Array): ReferenceEvidence {
  return readSealedEvidence(member) ?? fail("invalid-generation-evidence")
}

/** Receipt-selected history and sealed members are read before continuation; absent or changed ancestry/scope never grants delta completeness, including forced runs. */
export function roundPredecessor(history: HistoryView, round: number, inventory: GenerationInventory): DeltaPredecessor | null {
  const previous = previousCompleteRound(history, round)
  const generation = previous && inventory.allocations.find((row): row is CurrentGeneration => isTrustedGeneration(row, inventory.receipts)
    && row.generationId === previous.generation_id && row.manifestDigest === previous.manifest_digest && row.manifest.code_head === previous.code_head)
  if (!generation) return null
  const evidence = readSealedEvidence(generation.members["evidence.json"])
  let plan: UnitTuple[] | undefined
  try {
    const stored: unknown = JSON.parse(Buffer.from(generation.members["unit-plan.json"] ?? []).toString("utf8"))
    if (record(stored) && isUnitPlan(stored.unit_plan)) plan = stored.unit_plan
  } catch {}
  return { code_head: generation.manifest.code_head, merge_base: evidence?.ok ? evidence.identity.merge_base : null, plan }
}
function bindIdentity(args: RoundComputeInput, identity: Identity, controls: ReviewControls, evidence: ReferenceEvidence) {
  const a = controls.analysis
  if (controls.code_head !== args.code_head || a.mode !== identity.mode || !matchesIdentity({ ...a, code_head: controls.code_head }, identity)
    || (args.name !== undefined && a.repo !== args.name) || (args.owner !== undefined && a.owner !== args.owner)
    || (args.pr !== undefined && a.pr_number !== args.pr) || (args.branch !== undefined && (a.branch ?? controls.code_head) !== args.branch)) return fail("invalid-review-identity")
  if (evidence.ok) {
    const e = evidence.identity
    if (e.code_head !== args.code_head || e.mode !== a.mode || e.owner !== a.owner || e.name !== a.repo || e.pr !== a.pr_number) return fail("invalid-review-identity")
  }
}
function resultOf(verdict: RoundVerdict, args: RoundComputeInput,
  publication: Pick<GenerationPublication, "state" | "durability" | "generationId" | "manifestDigest" | "receiptDirectory" | "diagnostics"> | {
  state: "reused"; durability: "flushed"; generationId: string; manifestDigest: string; receiptDirectory: string; diagnostics: string[]
}): RoundComputeResult {
  return { ...verdict, intent: args.intent, state: publication.state, generation_id: publication.generationId,
    delivery_summary: deliverySummary(verdict.coverage, verdict.complete),
    manifest_digest: publication.manifestDigest, durability: publication.durability === "indeterminate" ? "published-with-indeterminate-durability" : "flushed",
    receipt_directory: publication.receiptDirectory, warnings: [...new Set([...publication.diagnostics, ...(verdict.history_view.warnings ?? []),
      ...verdict.coverage.filter(reason => [...IDENTITY_UNAVAILABLE_REASONS, ...PATCH_UNAVAILABLE_REASONS,
        ...EVIDENCE_SEAL_REASONS, "api-bracketed"].includes(reason)),
      ...(!verdict.presentation_agreement.ok ? ["presentation-disagreement"] : [])])] }
}

/** What stands against an APPROVE. A trusted override lifts the severity part, never missing coverage. */
function approvalRefusal(candidate: CandidateRequest, { complete, coverage, on_base, rated }: Pick<RoundVerdict, "complete" | "coverage" | "on_base" | "rated">, override: unknown, base?: CurrentGeneration) {
  if (candidate.event !== "APPROVE") return
  const ids = override === "APPROVE" ? [] : candidateFindingIdentities(candidate).identities.flatMap(({ finding_id: id, label }) => {
    const severity = Math.max(FINDING_LABELS[label], rated?.[id] ?? 0)
    return severity > FINDING_LABELS.major || severity === FINDING_LABELS.major && !on_base?.includes(id) ? [id] : []
  })
  if (complete && !ids.length) return
  const expected = [...(complete ? [] : [`a complete round for an APPROVE; missing here: ${coverage.slice(0, IDS_SHOWN).join(", ")}`]),
    ...(ids.length ? ["no blocker, critical or introduced major among the findings of an APPROVE, neither as shown nor as a reviewer rated it; a major that was there before needs the line `Origin: already on the base` right below its first line, and no HTML or open code span in that first line"] : []),
    "otherwise send COMMENT with all findings and their labels as they are"].join("; ")
  return { ok: false as const, reason: "approval-not-justified", total: ids.length, ids: ids.slice(0, IDS_SHOWN), expected, ...(base ? { round: base.round, generation_id: base.generationId } : {}) }
}

/** Candidate, lock and attempt ownership precede publication; missing coverage degrades the seal, while invalid candidates and unsafe writes reject. */
export async function computeRound(input: unknown, opts: RoundComputeOptions): Promise<RoundComputeResult> {
  const refresh: CandidateRefresh = {}
  try {
    const parsed = roundArguments(input)
    if (parsed.intent === "history") return fail("invalid-arguments")
    const args = { ...parsed, attempt_id: parsed.attempt_id ?? "" }
    const identity = validateHistoryIdentity(args, args as unknown as Record<string, unknown>, opts)
    const location = resolveReviewDirectory(args.reviewRoot, opts.reviewStateRoot, opts.fs ?? nodeFs, false)
    const receiptIdentity = deriveReceiptIdentity(location.path, identity, opts), namespace = receiptIdentity.namespace
    const query = { reviewRoot: args.reviewRoot, identity: receiptIdentity }
    requireGenerationLock(args.reviewRoot, args.runId, opts)
    const inventory = recoverGenerations({ ...query, runId: args.runId }, opts)
    if (!inventory.ok) return { ok: false, reason: inventory.reason, receipt_directory: inventory.receiptDirectory, ...reviewIoDiagnostic(inventory) }
    let issuedRound: number | undefined
    if (args.intent === "fresh") {
      const run = readAttempts(args.reviewRoot, opts).runs.find(row => row.run_key === digest(args.runId))
      if (!run) return fail("attempt-required")
      args.attempt_id = parsed.attempt_id ?? run.pending
      if (!run.issued.includes(args.attempt_id) || args.attempt_id !== run.pending
        && !inventory.receipts.some(row => row.attempt_id === args.attempt_id && row.state === "published")) return fail("invalid-attempt")
      issuedRound = run.round
    }
    let base: CurrentGeneration | undefined
    if (args.intent === "revision") {
      const receipt = inventory.receipts.find(row => row.round === args.round && row.generation_id === args.base_generation)
      if (!receipt || opts.receipts?.proven?.includes(receipt)) return fail("stale-generation") // A proven round is not stored here.
      const selected = readCurrentGeneration({ ...query, codeHead: args.code_head, round: args.round!, allocationId: receipt.allocation_id, generationId: args.base_generation }, opts)
      if (!selected.ok && selected.reason.endsWith("-read-error")) return { ok: false, reason: selected.reason, ...reviewIoDiagnostic(selected) }
      if (!selected.ok || !isTrustedGeneration(selected, inventory.receipts)) {
        const latest = inventory.allocations.find(row => row.allocationId === receipt.allocation_id)
        let staged: Buffer | undefined; try { staged = regularBytes(resolve(location.path, "candidate.json"), opts) } catch (error) { if (reviewIoCode(error) !== "ENOENT") throw error }
        if (!latest || !isTrustedGeneration(latest, inventory.receipts) || latest.manifest.base_generation?.generation_id !== args.base_generation || !staged?.equals(latest.members["candidate.json"])) return fail("stale-generation")
        if (candidateFrom(staged).event !== "APPROVE") return resultOf(savedVerdict(latest), args, { ...latest, state: "recovered", durability: "flushed" })
        // History may have changed since that save, so an approval is checked like a new revision of it.
        base = latest
        args.base_generation = latest.generationId
      } else base = selected
      args.attempt_id = base.manifest.attempt_id
    } else {
      const attempts = inventory.allocations.filter((row): row is CurrentGeneration => isTrustedGeneration(row, inventory.receipts) && row.receipt.attempt_id === args.attempt_id)
      if (attempts.length > 1) return fail("attempt-already-published")
      base = attempts[0]
    }
    const candidatePath = resolve(location.path, "candidate.json"), stagedBytes = regularBytes(candidatePath, opts)
    let candidateBytes = stagedBytes, candidate = candidateFrom(stagedBytes)
    let controls: ReviewControls, controlsBytes: Buffer, plan: UnitTuple[] | undefined, planBytes: Uint8Array | undefined, evidence: ReferenceEvidence
    let priorVerdict: RoundVerdict | undefined, onBase: string[] | undefined, ratings: Record<string, number> | undefined, detection: string | undefined
    let freshHistory: HistoryView | undefined, round = args.round!
    if (base) { priorVerdict = savedVerdict(base); onBase = priorVerdict.on_base }
    const assemble = ({ plan, reason }: ReturnType<typeof headPlan>, resolved: ReturnType<typeof resolveSealingEvidence>, history: HistoryView, delta: ReviewControls["analysis"]["delta"]) => assembleControls({
      decisions: parsed, attempt: args.attempt_id, head: args.code_head, identity, candidate, ...resolved, name: args.name!, branch: args.branch ?? null, plan, planReason: reason, history, delta,
      config: args.config, autonomous: opts.caller === "corvus-review-auto", stateDirectory: opts.stateDirectory ?? "", runId: args.runId, coverageSource: opts.coverageSource })
    if (args.intent === "fresh" && base) {
      const saved = validateControls(JSON.parse(Buffer.from(base.members["controls.json"]).toString("utf8"))), captured = headPlan(args.reviewRoot, args.code_head, args.runId, opts), resolved = resolveSealingEvidence(opts.stateDirectory, args.runId, args.evidence)
      // Late reads, reports and decisions change what follows from them, so only what the caller, config, head, evidence and plan decide is compared.
      const decided = ({ code_head, analysis }: ReviewControls) => canonical({ code_head, ...analysis, coverage_record: null, degradation: null, unit_results: null, coverage_complete: null, reviewability: null, history: null, aliases: null, omissions: null })
      const same = saved.ok && candidateBytes.equals(base.members["candidate.json"]) && Buffer.from(base.members["unit-plan.json"] ?? []).equals(captured.bytes ?? Buffer.alloc(0)) && Buffer.from(base.members["evidence.json"]).equals(resolved.evidence.member)
        && decided(saved.controls).equals(decided(assemble(captured, resolved, priorVerdict!.history_view, saved.controls.analysis.delta)))
        && (!resolved.evidence.ok || noteSeal(opts.stateDirectory ?? "", resolved.evidence.evidence_id, { round: base.round, revision: priorVerdict!.revision, generation_id: base.generationId }, true))
      return same ? approvalRefusal(candidate, priorVerdict!, args.config.action_override, base) ?? resultOf(priorVerdict!, args, { ...base, state: "recovered", durability: "flushed" }) : { ok: false, reason: "attempt-already-published", round: base.round, generation_id: base.generationId }
    }
    if (args.intent === "revision") {
      const inherited = validateControls(JSON.parse(Buffer.from(base!.members["controls.json"]).toString("utf8")))
      if (!inherited.ok) return fail("invalid-generation-controls")
      controls = inherited.controls
      if (controls.attempt_id !== args.attempt_id) return fail("invalid-attempt")
      planBytes = base!.members["unit-plan.json"]
      if (planBytes) {
        const stored: unknown = JSON.parse(Buffer.from(planBytes).toString("utf8"))
        if (!record(stored) || !isUnitPlan(stored.unit_plan)) return fail("invalid-generation-plan")
        plan = stored.unit_plan
      }
      evidence = inheritedEvidence(base!.members["evidence.json"])
      if (candidate.event !== controls.analysis.event) {
        if (candidate.event !== "COMMENT" && candidate.event !== args.config.action_override) return fail("event-action-mismatch")
        Object.assign(controls.analysis, { event: candidate.event, action: candidate.event === "COMMENT" ? "COMMENT_ONLY" : candidate.event })
      }
      const old = candidateFindingIdentities(candidateFrom(base!.members["candidate.json"])), next = candidateFindingIdentities(candidate)
      if (!old.ok) return fail("invalid-generation-candidate")
      if (!next.ok) return fail("unbalanced-markdown")
      const existing = new Set(old.identities.map(row => row.finding_id)), gained = next.identities.filter(row => !existing.has(row.finding_id)).map(row => row.finding_id)
      if (gained.length) return { ok: false, reason: "revision-gains-identities", ids: gained }
      ratings = Object.fromEntries(old.identities.map(({ finding_id: id, label }) => [id, Math.max(FINDING_LABELS[label], priorVerdict!.rated?.[id] ?? 0)]))
    } else {
      const resolved = resolveSealingEvidence(opts.stateDirectory, args.runId, args.evidence)
      evidence = resolved.evidence
      if (resolved.resolvedIdentity) {
        const e = resolved.resolvedIdentity
        if (e.code_head !== args.code_head || e.mode !== identity.mode || e.name !== (identity.mode === "pr" ? identity.repo : args.name)
          || e.owner !== (identity.mode === "pr" ? identity.owner : null) || e.pr !== (identity.mode === "pr" ? identity.pr_number : null)) return fail("invalid-review-identity")
      }
      const view = await (opts.historyProvider ?? createHistoryProvider())({ input: args, identity, receiptIdentity,
        inventory, previousView: null, options: opts })
      round = nextRound(inventory, view, issuedRound)
      const admission = evaluateHistoryAdmission(view, round, args.forceDelta)
      const previous = previousCompleteRound(view, round)
      const reviewedHead = args.scope === "delta" ? args.delta_base : previous?.code_head
      let deltaAvailable = !admission.refuse_delta && evidence.ok && reviewedHead === evidence.identity.code_head
      if (!admission.refuse_delta && reviewedHead && evidence.ok && reviewedHead !== evidence.identity.code_head && "id" in evidence.identity.patch) {
        const lineage = await (opts.lineageSource ?? readLineage)({ capture: evidence.identity.patch.id, reviewed_head: reviewedHead }, { stateDirectory: opts.stateDirectory })
        deltaAvailable = lineage.ok && !lineage.unavailable && (lineage.relation === "same" || lineage.relation === "ancestor")
      }
      const captured = headPlan(args.reviewRoot, args.code_head, args.runId, opts)
      plan = captured.plan; planBytes = captured.bytes
      controls = assemble(captured, resolved, view, { available: deltaAvailable, reviewed_head_sha: deltaAvailable ? reviewedHead ?? null : null })
      // Nothing waits between the plan and the decisions, so plan, coverage and decisions are one state. A refusal can be repaired, a saved round cannot.
      if (evidence.ok) {
        const shown = candidateFindingIdentities(candidate)
        if (!shown.ok) return fail("unbalanced-markdown")
        const findings = (opts.decisionSource ?? decisionsForSeal)(opts.stateDirectory ?? "", evidence.evidence_id, shown.identities.map(row => row.finding_id))
        if (!findings.ok) return findings
        ratings = findings.rated; detection = findings.key
        controls.analysis.aliases = findings.aliases
        const listed = <T extends { body: string }>(document: T): T => ({ ...document, body: addReported(document.body, findings.reported) })
        const before = canonicalize(candidate)
        candidate = { ...listed(candidate), comments: candidate.comments.map(listed) }
        if (canonicalize(candidate) !== before) candidateBytes = Buffer.from(canonicalize(candidate))
        const marked = findingsShownOnBase(candidate)
        onBase = findings.claims && await existingClaims(new Map([...findings.claims].filter(([id]) => marked.has(id))), opts.stateDirectory ?? "")
      }
      freshHistory = view
    }
    if (controls.attempt_id !== args.attempt_id) return fail("invalid-attempt")
    bindIdentity(args, identity, controls, evidence)
    let history = args.intent === "fresh" ? freshHistory!
      : await (opts.historyProvider ?? createHistoryProvider())({ input: args, identity, receiptIdentity, inventory,
        ...(base ? { excludedAllocationId: base.allocationId } : {}), previousView: priorVerdict?.history_view ?? null, options: opts })
    if (!integer(round, 1)) return fail("invalid-history")
    const marker = parseReviewMarker(candidate.body)
    if (candidate.commit_id !== args.code_head || marker?.head !== args.code_head || marker.round !== round || marker.path !== `.corvus/${namespace}`) {
      return { ok: false, reason: "marker-round-mismatch", round }
    }
    if (args.intent === "revision") controls = { ...controls, presentation: { ...controls.presentation, converged_opening: candidateConvergedOpening(candidate) } }
    const derived = deriveRoundEvidence({ candidate, controls, plan, evidence, round, priorCoverage: priorVerdict?.coverage, on_base: onBase })
    if (!derived.ok) return derived
    const full = args.intent === "revision" ? priorVerdict!.full : derived.full && controls.analysis.scope === "full"
    const completion = deriveRoundCompletion({ full, coverage: derived.coverage, controls, evidence, plan,
      predecessor: roundPredecessor(history, round, inventory), admitted: !evaluateHistoryAdmission(history, round, args.forceDelta).refuse_delta })
    const higher = derived.identities.flatMap(({ finding_id: id, label }) => (ratings?.[id] ?? 0) > FINDING_LABELS[label] ? [[id, ratings![id]]] : []), rated = higher.length ? Object.fromEntries(higher) : undefined
    const refusal = approvalRefusal(candidate, { ...completion, on_base: derived.on_base, rated }, args.config.action_override, base)
    if (refusal) return refusal
    history = acknowledgeHistory(history, { round, full, fresh: args.intent === "fresh" && !base })
    const historyDigest = historyViewDigest(history)
    const decision = evaluateRoundHistory(history, { round, full, complete: completion.complete, counts: derived.counts }, args.forceDelta)
    controls.presentation = { verdict_claim: decision.converged ? "converged" : "not_converged", converged_opening: candidateConvergedOpening(candidate) }
    controlsBytes = canonicalControlsBytes(controls)
    const checked = validateControls(controls)
    if (!checked.ok) return fail(`invalid-derived-controls:${checked.field}:${checked.reason}`)
    const inputs: RoundInputs = { candidate: digest(candidateBytes), controls: digest(controlsBytes), plan: planBytes ? digest(planBytes) : null, evidence: evidence.digest }
    if (args.intent === "revision" && priorVerdict && canonical(inputs).equals(canonical(priorVerdict.inputs)) && historyDigest === priorVerdict.history_view_digest
      && decision.refuse_delta === priorVerdict.refuse_delta && (candidate.event !== "APPROVE" || priorVerdict.approval_checked)) {
      return resultOf(priorVerdict, args, { state: "reused", durability: "flushed", generationId: base!.generationId,
        manifestDigest: base!.manifestDigest, receiptDirectory: base!.receiptDirectory, diagnostics: base!.diagnostics })
    }
    const revision = args.intent === "fresh" ? 1
      : Math.max(...inventory.receipts.filter(row => row.allocation_id === base!.allocationId).map(row => row.revision)) + 1
    const presentation_agreement = { ok: controls.presentation.converged_opening === decision.converged
      && (controls.presentation.verdict_claim === "converged") === decision.converged, ...controls.presentation, computed_converged: decision.converged }
    const verdict: RoundVerdict = { schema: ROUND_VERDICT_SCHEMA, ok: true, round, revision, attempt_id: args.attempt_id, inputs,
      counts: derived.counts, full, complete: completion.complete, clean: roundCountsClean(derived.counts),
      coverage: completion.coverage, origin_available: derived.counts.origin_available, ...(derived.on_base ? { on_base: derived.on_base } : {}), ...(rated ? { rated } : {}), ...(candidate.event === "APPROVE" ? { approval_checked: true } : {}),
      history_view: history, history_view_digest: historyDigest, ...decision, recorded_observations: history.recorded_observations,
      acknowledgements: history.acknowledgements, presentation_agreement }
    const members: GenerationMembers = { "candidate.json": candidateBytes, "controls.json": controlsBytes, "evidence.json": evidence.member, "verdict.json": canonical(verdict),
      ...(planBytes ? { "unit-plan.json": planBytes } : {}) }
    // The file comes first: a repeated save compares it with the saved copy.
    if (candidateBytes !== stagedBytes) {
      requireGenerationLock(args.reviewRoot, args.runId, opts)
      if (!regularBytes(candidatePath, opts).equals(stagedBytes)) return fail("candidate-changed")
      replaceFile(candidatePath, candidateBytes, opts, () => { refresh.candidate_refreshed = { from: digest(stagedBytes), to: inputs.candidate } })
    }
    const published = publishGeneration({ ...query, codeHead: args.code_head, runId: args.runId, round, revision, attemptId: args.attempt_id,
      evidenceIdentityDigest: evidence.digest, authenticatedAuthor: history.authenticated_author, createdAt: (opts.now ?? (() => new Date()))().toISOString(), members,
      intent: args.intent === "fresh" ? { kind: "fresh" } : { kind: "revision", allocationId: base!.allocationId, baseGenerationId: args.base_generation! } }, opts)
    if (!published.ok) return { ok: false, reason: published.reason === "attempt-conflict" ? "attempt-already-published" : published.reason,
      ...(base && published.reason === "attempt-conflict" ? { round: base.round, generation_id: base.generationId } : published.round ? { round: published.round } : {}),
      receipt_directory: published.receiptDirectory, ...reviewIoDiagnostic(published),
      ...(published.numberConsumed !== undefined ? { number_consumed: published.numberConsumed } : {}), ...refresh }
    if (evidence.ok) noteSeal(opts.stateDirectory ?? "", evidence.evidence_id, { round, revision, generation_id: published.generationId }, args.intent === "fresh", detection)
    return { ...resultOf(verdict, args, published), ...refresh }
  } catch (error) {
    return { ok: false, reason: unexpectedReviewIo(error) ? "round-read-error" : error instanceof ReviewDirectoryError ? error.reason : error instanceof VerdictError ? error.message
        : error instanceof Error && error.message === "not-lock-owner" ? error.message : "round-compute-error", ...reviewIoDiagnostic(error), ...refresh }
  }
}
