import { Buffer } from "node:buffer"
import { createHash } from "node:crypto"
import * as nodeFs from "node:fs"
import { relative, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { validateControls } from "./review-controls"
import { identityFromRoot, invocationIdentity, VerdictError, type Identity } from "./review-document-shape"
import { acceptRounds, inspectGenerations, inspectRecord, RECORD_SCAN_LIMIT, type CurrentGeneration, type GenerationInventory,
  type GenerationOptions } from "./review-generation-store"
import { deriveReceiptIdentity, isTrustedGeneration, ROUND_VERDICT_SCHEMA, SAVED_ROUND_GAP_REASONS, savedRoundGapReason } from "./review-generation-contract"
export { deriveReceiptIdentity, isTrustedGeneration } from "./review-generation-contract"
import { resolveReviewDirectory, ReviewDirectoryError } from "./review-persist"
import { parseReviewMarker, type PrReview } from "./review-pr"
import { readPublicationReceipts, type ReceiptIdentity } from "./review-receipts"
import type { HistoryAcknowledgement, HistoryContext, HistoryObservation, HistoryRound, HistoryView, RoundVerdict } from "./review-round-compute"
import { roundCountsClean, type RoundCounts } from "./review-round-evidence"
import { classifyReviewPath } from "./review-storage-class"
import { isReviewHead as sha, reviewIoCode, reviewIoDiagnostic, unexpectedReviewIo } from "./review-state-io"

export const HISTORY_GAP_REASONS = [...SAVED_ROUND_GAP_REASONS, "record-scan-truncated"] as const
type HistoryGapReason = typeof HISTORY_GAP_REASONS[number]
export type AuthenticatedHistory = { ok: true; author: string; reviews: PrReview[]; api_calls: number }
  | { ok: false; reason: string; api_calls: number; http_status?: number }
type HistoryRecord = Pick<HistoryObservation, "kind" | "path" | "digest" | "reason">
type HistoryMarker = { round: number; head: string; contradictory: boolean }
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
const key = (value: HistoryRecord) => JSON.stringify([value.kind, value.path, value.digest])
const compare = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0
const betweenRounds = 0.5
const truncatedScan = "record-scan-truncated"
const fail = (reason: string, error?: unknown): never => { throw Object.assign(new VerdictError(reason), reviewIoDiagnostic(error)) }

export function readRoundVerdict(current: CurrentGeneration): RoundVerdict {
  if (!validateControls(JSON.parse(Buffer.from(current.members["controls.json"]).toString("utf8"))).ok) return fail("invalid-generation-controls")
  const value: unknown = JSON.parse(Buffer.from(current.members["verdict.json"]).toString("utf8"))
  if (!object(value) || value.schema !== ROUND_VERDICT_SCHEMA || value.ok !== true || value.round !== current.round
    || value.revision !== current.manifest.revision || value.attempt_id !== current.manifest.attempt_id || typeof value.full !== "boolean"
    || typeof value.complete !== "boolean" || typeof value.clean !== "boolean" || value.full && !value.complete
    || !object(value.counts) || !object(value.counts.total) || !object(value.inputs) || !object(value.history_view)
    || !["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"].every(label => {
      const count = (value.counts as RoundCounts).total[label as keyof RoundCounts["total"]]
      return Number.isSafeInteger(count) && count >= 0
    }) || !Array.isArray(value.history_view.recorded_observations) || !Array.isArray(value.history_view.acknowledgements)) return fail("invalid-generation-verdict")
  if (!Array.isArray(value.on_base) || !value.on_base.every(id => typeof id === "string")) delete value.on_base
  if (!object(value.rated) || !Object.values(value.rated).every(positive)) delete value.rated
  return value as unknown as RoundVerdict
}

export function validateHistoryIdentity(input: { reviewRoot: string; legacy_root?: string }, args: Record<string, unknown>, opts: GenerationOptions): Identity {
  const identity = invocationIdentity(input.reviewRoot, args)
  if (input.legacy_root !== undefined) {
    const { path: _path, ...expected } = identity
    if (!isDeepStrictEqual(identityFromRoot(input.legacy_root), expected)) return fail("invalid-review-identity")
    try { resolveReviewDirectory(input.legacy_root, opts.reviewStateRoot, opts.fs ?? nodeFs, false) }
    catch (error) { if (!(error instanceof ReviewDirectoryError) || error.reason !== "not-found") throw error }
  }
  return identity
}

export function historyLocation(input: { reviewRoot: string }, identity: Identity, opts: GenerationOptions): { identity: ReceiptIdentity; path?: string } {
  const fs = opts.fs ?? nodeFs
  let path: string | undefined
  try { path = resolveReviewDirectory(input.reviewRoot, opts.reviewStateRoot, fs, false).path }
  catch (error) { if (!(error instanceof ReviewDirectoryError) || error.reason !== "not-found") throw error }
  return { ...(path ? { path } : {}), identity: deriveReceiptIdentity(path ?? input.reviewRoot, identity, opts) }
}

export function inspectHistory(input: { reviewRoot: string }, identity: ReceiptIdentity, path: string | undefined, opts: GenerationOptions): GenerationInventory {
  if (path) {
    const inventory = inspectGenerations({ reviewRoot: input.reviewRoot, identity }, opts)
    if (!inventory.ok) return fail(inventory.reason, inventory)
    return inventory
  }
  const store = readPublicationReceipts(identity, { ...opts.receipts, fs: opts.receipts?.fs ?? opts.fs ?? nodeFs })
  const receipts = store.ok ? store.receipts : [], allocations = [...new Set(receipts.map(receipt => receipt.allocation_id))].map(allocationId => {
    const group = receipts.filter(receipt => receipt.allocation_id === allocationId), published = group.some(receipt => receipt.state === "published")
    return { ok: false as const, state: "gap" as const, round: group[0].round, allocationId, receiptDirectory: store.receiptDirectory,
      reason: published ? "missing-or-corrupt" : "publication-outcome-unknown" }
  })
  return { ok: true, receiptDirectory: store.receiptDirectory, receiptStatus: store.ok ? "available" : "unavailable",
    ...(!store.ok ? { receiptDiagnostic: store.reason, ...(store.code ? { receiptCode: store.code } : {}) } : {}), receipts, allocations,
    ...acceptRounds(receipts, [], opts), recordLocations: [] }
}

/** A submitted review of exactly this PR on github.com. */
export const submittedHere = (review: PrReview, identity: Extract<Identity, { mode: "pr" }>): boolean => typeof review.submitted_at === "string"
  && Number.isFinite(Date.parse(review.submitted_at)) && typeof review.html_url === "string"
  && review.html_url.startsWith(`https://github.com/${identity.owner}/${identity.repo}/pull/${identity.pr_number}#`)

export function markers(history: AuthenticatedHistory | undefined, identity: Identity, namespace: string): HistoryMarker[] {
  if (!history?.ok || identity.mode !== "pr") return []
  const seen = new Set<number>()
  const rows = history.reviews.flatMap(review => {
    if (typeof review.user !== "string" || review.user.toLowerCase() !== history.author.toLowerCase()) return []
    const marker = parseReviewMarker(review.body)
    if (!marker) return []
    const contradictory = (marker.path !== undefined && marker.path !== `.corvus/${namespace}`) || !positive(review.id) || seen.has(review.id)
      || (!marker.path && review.commit_id !== marker.head) || !sha(review.commit_id) || !submittedHere(review, identity)
    seen.add(review.id)
    return [{ marker, review, contradictory }]
  }).sort((a, b) => Date.parse(a.review.submitted_at ?? "") - Date.parse(b.review.submitted_at ?? "") || a.review.id - b.review.id)
  return rows.map((row, index) => ({ round: row.marker.round ?? index + 1, head: row.marker.head, contradictory: row.contradictory }))
}

function records(context: HistoryContext): HistoryRecord[] {
  const fs = context.options.fs ?? nodeFs
  const pending: Array<{ kind: string; path: string; sortPath: string; target?: string; names?: string[]; record?: HistoryRecord }> = []
  let root: string | undefined
  try { root = resolveReviewDirectory(context.input.reviewRoot, context.options.reviewStateRoot, fs, false).path }
  catch (error) { if (!(error instanceof ReviewDirectoryError) || error.reason !== "not-found") throw error }
  for (const record of context.inventory.recordLocations) {
    const target = resolve(root ?? context.input.reviewRoot, record.path)
    pending.push({ ...record, target, sortPath: relative(context.options.reviewStateRoot, target) })
  }
  const collect = (root: string, kind: string, prefix = "") => {
    for (const head of fs.readdirSync(root).filter(sha).sort()) {
      const target = resolve(root, head), path = `${prefix}${head}`, sortPath = relative(context.options.reviewStateRoot, target)
      try {
        const directory = resolveReviewDirectory(target, context.options.reviewStateRoot, fs, false).path
        const names = fs.readdirSync(directory).filter(name =>
          classifyReviewPath(`${context.receiptIdentity.namespace}/${head}/${name}`).kind === "legacy-head-record")
        if (names.length) pending.push({ kind, path, sortPath, target: directory, names })
      } catch (error) {
        if (!unexpectedReviewIo(error)) throw error
        pending.push({ kind, path, sortPath, record: { kind, path, reason: "record-read-error",
          digest: createHash("sha256").update(JSON.stringify([path, "record-read-error", reviewIoCode(error)])).digest("hex") } })
      }
    }
  }
  if (root) collect(root, "legacy-head-record")
  if (context.input.legacy_root) {
    try {
      const legacy = resolveReviewDirectory(context.input.legacy_root, context.options.reviewStateRoot, fs, false).path
      collect(legacy, "legacy-root", `${relative(context.options.reviewStateRoot, legacy)}/`)
    } catch (error) { if (!(error instanceof ReviewDirectoryError) || error.reason !== "not-found") throw error }
  }
  pending.sort((a, b) => compare(a.sortPath, b.sortPath) || compare(a.kind, b.kind))
  const result = pending.slice(0, RECORD_SCAN_LIMIT).map(row => row.record ?? { kind: row.kind, path: row.path, ...inspectRecord(row.target!, fs, row.names) })
  if (pending.length > RECORD_SCAN_LIMIT) {
    const hash = createHash("sha256").update(truncatedScan)
    for (const row of pending) hash.update(JSON.stringify([row.kind, row.sortPath]) + "\n")
    result.push({ kind: truncatedScan, path: "*", digest: hash.digest("hex"), reason: truncatedScan })
  }
  return result
}

function observationView(view: HistoryView): HistoryView {
  const truncated = view.warnings?.includes(truncatedScan) === true
  const maximum = Math.max(0, ...view.known_rounds.map(row => row.round))
  const recordGaps = view.recorded_observations.map(observation => {
    const acknowledgement = truncated && observation.reason === truncatedScan ? undefined : view.acknowledgements.find(row => key(row) === key(observation))
    return { round: acknowledgement ? acknowledgement.round - betweenRounds : Math.max(maximum, observation.first_observed_frontier) + betweenRounds,
      reason: view.receipt_status === "unavailable" ? "receipt-store-unavailable" : observation.reason ?? "saved-elsewhere-no-local-receipt" }
  })
  const gaps = [...view.known_rounds.flatMap(row => row.status === "gap" ? [{ round: row.round, reason: row.reason }] : []), ...recordGaps]
    .filter((row, index, all) => all.findIndex(other => other.round === row.round && other.reason === row.reason) === index)
    .sort((a, b) => a.round - b.round || compare(a.reason, b.reason))
  return { ...view, gaps, last_gap_round: gaps.at(-1)?.round ?? null,
    missing_history: truncated || view.history_source === "unavailable" || view.recorded_observations.some(row => !view.acknowledgements.some(ack => key(ack) === key(row))) }
}

/** Snapshot inputs are evaluated without I/O; untrusted or contradictory numbers remain explicit gaps. */
export function buildHistorySeries(context: Pick<HistoryContext, "inventory" | "excludedAllocationId" | "previousView" | "identity" | "receiptIdentity">,
  remote: AuthenticatedHistory | undefined, found: readonly HistoryRecord[]): HistoryView {
  const { inventory } = context, own = inventory.allocations.find(row => row.allocationId === context.excludedAllocationId)
  const unreceiptedRecords = inventory.recordLocations
  const allocations = inventory.allocations.filter(row => row.allocationId !== context.excludedAllocationId)
  const allMarkers = markers(remote, context.identity, context.receiptIdentity.namespace).filter(row => !inventory.outliers?.includes(row.round))
  const authenticated = allMarkers.filter(row => !own?.ok || row.round !== own.round || row.head !== own.manifest.code_head || row.contradictory
    || allMarkers.filter(other => other.round === row.round).length > 1)
    .map(row => ({ ...row, contradictory: row.contradictory || !!own?.ok && row.round === own.round && row.head !== own.manifest.code_head }))
  const numbers = [...allocations.map(row => row.round), ...authenticated.map(row => row.round),
    ...(own && unreceiptedRecords.some(row => row.round === own.round) ? [own.round] : [])]
  const maximum = Math.max(0, ...numbers), known_rounds: HistoryRound[] = [], views: HistoryView[] = context.previousView ? [context.previousView] : []
  for (const allocation of inventory.allocations) if (isTrustedGeneration(allocation, inventory.receipts)) {
    // Invalid verdicts supply no observations and become numbered gaps below.
    try { if (allocation.allocationId !== context.excludedAllocationId) views.push(readRoundVerdict(allocation).history_view) } catch {}
  }
  for (let round = Math.max(1, maximum - 999); round <= maximum; round++) { // Older rounds cannot affect the next one.
    const entries = allocations.filter(row => row.round === round), posted = authenticated.filter(row => row.round === round)
    const unreceipted = unreceiptedRecords.filter(row => row.round === round)
    const gap = (reason: HistoryGapReason) => known_rounds.push({ round, status: "gap", reason })
    if (own?.round === round && !entries.length && !posted.length && !unreceipted.length) continue
    if (inventory.allocations.filter(row => row.round === round).length + unreceipted.length > 1 || posted.length > 1 || posted.some(row => row.contradictory)) {
      gap("duplicate-or-contradictory"); continue
    }
    if (inventory.receiptStatus === "unavailable" && (entries.length || unreceipted.length || posted.length)) { gap("receipt-store-unavailable"); continue }
    if (!entries.length) {
      gap(unreceipted.length ? "saved-elsewhere-no-local-receipt"
        : posted.length ? "posted-without-saved-evidence" : "missing-number"); continue
    }
    const current = entries[0]
    if (!isTrustedGeneration(current, inventory.receipts)) { gap(!current.ok ? savedRoundGapReason(current.reason) : "missing-or-corrupt"); continue }
    if (posted.some(row => row.head !== current.manifest.code_head || row.round !== current.manifest.round)) { gap("duplicate-or-contradictory"); continue }
    try {
      const verdict = readRoundVerdict(current)
      known_rounds.push({ round, status: "backed", generation_id: current.generationId, manifest_digest: current.manifestDigest,
        code_head: current.manifest.code_head, counts: verdict.counts, full: verdict.full, complete: verdict.complete, clean: verdict.clean })
    } catch { gap("missing-or-corrupt") } // Verdict parsing is pure; invalid saved JSON cannot back a round.
  }
  const observations = new Map<string, HistoryObservation>(), acknowledgements = new Map<string, HistoryAcknowledgement>()
  for (const view of views) {
    for (const row of view.recorded_observations) {
      const prior = observations.get(key(row))
      if (!prior || row.first_observed_frontier < prior.first_observed_frontier) observations.set(key(row), row)
    }
    for (const row of view.acknowledgements) {
      const prior = acknowledgements.get(key(row))
      if (!prior || row.round < prior.round) acknowledgements.set(key(row), row)
    }
  }
  for (const row of found) if (!observations.has(key(row))) observations.set(key(row), { kind: row.kind, path: row.path, digest: row.digest,
    ...(row.reason ? { reason: row.reason } : {}), first_observed_frontier: maximum })
  const unavailable = inventory.receiptStatus === "unavailable" || context.identity.mode === "pr" && !remote?.ok
  return observationView({ known_rounds, gaps: [], last_gap_round: null, history_source: unavailable ? "unavailable" : context.identity.mode === "local" ? "local" : "fetched",
    ...(unavailable ? { history_diagnostic: inventory.receiptStatus === "unavailable"
      ? { reason: inventory.receiptDiagnostic ?? "receipt-store-unavailable", api_calls: remote?.api_calls ?? 0,
        ...(inventory.receiptCode ? { code: inventory.receiptCode } : {}) }
      : remote && !remote.ok ? { reason: remote.reason, api_calls: remote.api_calls, ...(remote.http_status !== undefined ? { http_status: remote.http_status } : {}) }
        : { reason: "authenticated-history-unavailable", api_calls: 0 } } : {}), missing_history: unavailable,
    recorded_observations: [...observations.values()].sort((a, b) => compare(key(a), key(b))),
    acknowledgements: [...acknowledgements.values()].sort((a, b) => compare(key(a), key(b))),
    authenticated_author: context.identity.mode === "pr" && remote?.ok ? remote.author : null, receipt_status: inventory.receiptStatus,
    warnings: [...new Set([...allocations.flatMap(row => row.ok ? row.diagnostics : row.code ? [`${row.reason}:${row.code}`] : []),
      ...(found.some(row => row.reason === truncatedScan) ? [truncatedScan] : [])])].sort() })
}

/** Containment and a sorted directory inventory precede opaque record reads; each record has independent limits.
 * Truncation retains unknown observations, never evidence; content-scan limits cannot be disabled. */
export function createHistoryProvider(remote?: AuthenticatedHistory): (context: HistoryContext) => HistoryView {
  return context => {
    validateHistoryIdentity(context.input, context.input as unknown as Record<string, unknown>, context.options)
    return buildHistorySeries(context, remote, records(context))
  }
}

export function acknowledgeHistory(view: HistoryView, current: { round: number; full: boolean; fresh: boolean }): HistoryView {
  if (!current.fresh || !current.full) return view
  const acknowledgements = [...view.acknowledgements]
  for (const row of view.recorded_observations) if (row.first_observed_frontier < current.round && !acknowledgements.some(ack => key(ack) === key(row))) {
    if (row.reason === truncatedScan && view.warnings?.includes(truncatedScan)) continue
    acknowledgements.push({ kind: row.kind, path: row.path, digest: row.digest, round: current.round })
  }
  return observationView({ ...view, acknowledgements: acknowledgements.sort((a, b) => compare(key(a), key(b))) })
}

const unacknowledgedHistory = (view: HistoryView) => view.warnings?.includes(truncatedScan) === true
  || view.recorded_observations.some(row => !view.acknowledgements.some(ack => key(ack) === key(row)))

// A complete delta counts only while a backed full round after the last gap still anchors its chain.
function chained(view: HistoryView, row: HistoryRound | undefined): row is Extract<HistoryRound, { status: "backed" }> {
  const gap = view.last_gap_round ?? 0
  return row?.status === "backed" && row.complete && row.round > gap
    && view.known_rounds.some(seed => seed.status === "backed" && seed.full && seed.round > gap && seed.round <= row.round)
}

/** The pre-publication view controls eligibility; missing or incomplete predecessors withhold a base, and forceDelta cannot supply one. */
export function previousCompleteRound(view: HistoryView, round: number): Extract<HistoryRound, { status: "backed" }> | null {
  const previous = view.known_rounds.find(row => row.round === round - 1)
  return view.history_source !== "unavailable" && !unacknowledgedHistory(view) && chained(view, previous) ? previous : null
}

export function evaluateRoundHistory(view: HistoryView, current: { round: number; full: boolean; complete: boolean; counts: RoundCounts }, forceDelta = false) {
  const previous = view.known_rounds.find(row => row.round === current.round - 1), unavailable = view.history_source === "unavailable"
  const unacknowledged = unacknowledgedHistory(view)
  const afterGap = (view.last_gap_round ?? 0) < current.round - 1
  const missing_history = unavailable || unacknowledged || current.round > 1 && (!previous || previous.status === "gap")
  const completePrevious = chained(view, previous)
  const converged = !unavailable && !unacknowledged && completePrevious && previous.clean && current.complete && roundCountsClean(current.counts)
  const reason = unavailable ? "history-unavailable" : missing_history || !afterGap && view.last_gap_round !== null ? "history-gap"
    : current.round > 1 && !completePrevious ? "incomplete-previous-round" : current.round >= 5 && converged ? "polish-stop" : undefined
  const refuse_delta = !forceDelta && reason !== undefined
  return { refuse_delta, ...(refuse_delta ? { refuse_reason: reason } : {}), missing_history, history_source: view.history_source,
    ...(view.history_diagnostic ? { history_diagnostic: view.history_diagnostic } : {}), gaps: view.gaps, last_gap_round: view.last_gap_round, converged,
    ...(!converged ? { convergence_reason: unavailable ? "history-unavailable" : missing_history || !afterGap && view.last_gap_round !== null ? "history-gap"
      : !previous ? "no-previous-round" : !completePrevious || !current.complete ? "incomplete-coverage" : "major-or-higher-findings" } : {}) }
}

export function evaluateHistoryAdmission(view: HistoryView, round: number, forceDelta = false) {
  const latest = view.known_rounds.find(row => row.round === round - 1), earlier = view.known_rounds.find(row => row.round === round - 2)
  const zero = { blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 }
  const decision = evaluateRoundHistory(view, { round, full: false, complete: false, counts: { standards: zero, spec: zero, total: zero, actionable_total: 0,
    by_dimension: { architecture: zero, correctness: zero, conventions: zero, security: zero }, origin_available: false, by_origin: null } }, forceDelta)
  const converged = chained(view, latest) && chained(view, earlier) && latest.clean && earlier.clean && !decision.missing_history
  const predecessor = previousCompleteRound(view, round), stop = round >= 5 && converged
  const { convergence_reason: _reason, ...admission } = decision
  return { ...admission, delta_base: predecessor?.code_head ?? null, converged,
    ...(!converged ? { convergence_reason: decision.missing_history ? decision.convergence_reason
      : !earlier ? "no-previous-round" : latest?.status !== "backed" || earlier.status !== "backed" ? "history-gap"
        : !chained(view, latest) || !chained(view, earlier) ? "incomplete-coverage" : "major-or-higher-findings" } : {}),
    ...(!forceDelta && stop ? { refuse_delta: true, refuse_reason: "polish-stop" } : {}) }
}
