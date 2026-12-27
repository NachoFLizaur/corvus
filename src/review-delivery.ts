import { createHash } from "node:crypto"
import * as nodeFs from "node:fs"
import { dirname, resolve } from "node:path"
import { CONTROLS_MAX_BYTES, validateControls, type ReviewControls } from "./review-controls"
import { readRoundVerdict, validateHistoryIdentity } from "./review-history"
import { deriveReceiptIdentity, savedRoundGapReason, type DeliveryResult, type DeliverySeal } from "./review-generation-contract"
import { selectGeneration, readDeliveryRecord, writeDeliveryRecord, RECORD_SCAN_LIMIT, type GenerationOptions } from "./review-generation-store"
import { parseRoundEntryName, parseGenerationDirectoryName } from "./review-storage-class"
import { parseReviewMarker } from "./review-pr"
import { selectSavedCandidate, savedCandidateErrorReason, type SavedCandidateQuery } from "./review-saved-candidate"
import type { CandidateRequest, ReviewPayloadFs } from "./review-payload"
import { resolveReviewDirectory, type PersistOptions } from "./review-persist"
import type { ReceiptOptions } from "./review-receipts"
import { isReviewUuid as uuid, regularFileBytes, reviewIoCode, reviewIoDiagnostic, unexpectedReviewIo } from "./review-state-io"
export { keyProblem, makeDeliveryRecord, validateDeliveryRecord, type DeliverySeal, type DeliveryStatus,
  type DeliveryFields, type DeliveryRecord, type DeliveryResult } from "./review-generation-contract"

function controlsLocator(reviewRoot: string, head: string, round: number, opts: GenerationOptions): ReviewControls | undefined {
  const fs = opts.fs ?? nodeFs, directory = resolveReviewDirectory(`${reviewRoot}/${head}`, opts.reviewStateRoot, fs, false).path
  const entries = fs.readdirSync(directory).filter(name => parseRoundEntryName(name)?.round === round)
  if (entries.length > RECORD_SCAN_LIMIT) return
  for (const entry of entries) {
    const path = resolveReviewDirectory(`${reviewRoot}/${head}/${entry}`, opts.reviewStateRoot, fs, false).path
    const generations = fs.readdirSync(path).filter(name => parseGenerationDirectoryName(name)).sort()
    if (generations.length > RECORD_SCAN_LIMIT) return
    for (const generation of generations) {
      const parent = resolveReviewDirectory(`${reviewRoot}/${head}/${entry}/${generation}`, opts.reviewStateRoot, fs, false).path
      const checked = validateControls(JSON.parse(regularFileBytes(resolve(parent, "controls.json"), fs, undefined, CONTROLS_MAX_BYTES).toString("utf8")))
      if (checked.ok && checked.controls.code_head === head) return checked.controls
    }
  }
}

/** Saved controls locate the receipt key after candidate parsing; only receipt-selected generations establish sealing, never the locator itself. An approval counts as sealed only after the check that its save has today. */
export function inspectDeliverySeal(candidatePath: string, candidate: CandidateRequest, candidateDigest: string,
  opts: { reviewStateRoot: string; fs?: ReviewPayloadFs; receipts?: ReceiptOptions }): DeliverySeal {
  try {
    const reviewRoot = dirname(candidatePath), generationOptions = opts as GenerationOptions
    const marker = parseReviewMarker(candidate.body)
    if (!marker?.round || marker.head !== candidate.commit_id) return { sealed: "unknown", sealed_reason: "candidate-marker-unavailable" }
    const controls = controlsLocator(reviewRoot, candidate.commit_id, marker.round, generationOptions)
    if (!controls) return { sealed: "unknown", sealed_reason: "controls-unavailable" }
    const a = controls.analysis
    const args = a.mode === "pr" ? { owner: a.owner, name: a.repo, pr: a.pr_number } : { name: a.repo, pr: null, branch: a.branch }
    const identity = validateHistoryIdentity({ reviewRoot }, args, generationOptions)
    const receiptIdentity = deriveReceiptIdentity(reviewRoot, identity, generationOptions)
    if (!marker?.round || marker.head !== candidate.commit_id || marker.path !== `.corvus/${receiptIdentity.namespace}`) {
      return { sealed: "unknown", sealed_reason: "candidate-marker-unavailable" }
    }
    const selected = selectGeneration({ reviewRoot, identity: receiptIdentity, codeHead: candidate.commit_id, round: marker.round }, generationOptions)
    if (!selected.ok) return { sealed: "unknown", sealed_reason: selected.reason === "not-found" ? "saved-elsewhere-no-local-receipt"
      : selected.reason.startsWith("generation-") && selected.reason.endsWith("digest-mismatch") ? savedRoundGapReason(selected.reason) : selected.reason }
    const current = selected.current
    if (createHash("sha256").update(current.members["candidate.json"]).digest("hex") !== candidateDigest) {
      return { sealed: "unsealed", sealed_reason: "candidate-digest-mismatch" }
    }
    if (candidate.event === "APPROVE" && readRoundVerdict(current).approval_checked !== true) return { sealed: "unsealed", sealed_reason: "approval-not-checked" }
    return { sealed: "sealed", sealed_reason: "candidate-matches-generation", generation_id: current.generationId, manifest_digest: current.manifestDigest }
  } catch (error) { return { sealed: "unknown", sealed_reason: unexpectedReviewIo(error) ? "seal-read-error"
    : reviewIoCode(error) === "ENOENT" ? "controls-unavailable" : "seal-status-unavailable" } }
}

/** Invocation identity selects a trusted current generation before record access; gaps reject and writes additionally require lock ownership. */
export function executeDelivery(op: "write_delivery" | "read_delivery", args: Record<string, unknown>, opts: PersistOptions): DeliveryResult {
  try {
    if (op === "write_delivery" && (typeof args.runId !== "string" || !args.runId || !Number.isSafeInteger(args.round)
      || !uuid(args.generation_id) || !Object.hasOwn(args, "delivery"))) return { ok: false, reason: "invalid-arguments" }
    const query = args as unknown as SavedCandidateQuery
    const current = selectSavedCandidate(query, opts)
    const generationOptions = opts as GenerationOptions
    const identity = validateHistoryIdentity(query, args, generationOptions)
    const receiptIdentity = deriveReceiptIdentity(query.reviewRoot, identity, generationOptions)
    const input = { reviewRoot: query.reviewRoot, identity: receiptIdentity, codeHead: query.code_head, round: current.round,
      allocationId: current.allocationId, generationId: current.generationId }
    return op === "write_delivery" ? writeDeliveryRecord({ ...input, runId: args.runId as string, delivery: args.delivery }, generationOptions)
      : readDeliveryRecord(input, generationOptions)
  } catch (error) { return { ok: false, reason: savedCandidateErrorReason(error), ...reviewIoDiagnostic(error) } }
}
