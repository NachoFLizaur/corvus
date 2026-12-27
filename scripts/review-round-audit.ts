import { createHash } from "node:crypto"
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { basename, dirname, join, resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import { validateControls, type ReviewControls } from "../src/review-controls"
import { interpretCoverage, readCoverageForSeal } from "../src/review-coverage"
import { inspectDeliverySeal } from "../src/review-delivery"
import { readSealedEvidence } from "../src/review-evidence-binding"
import { deriveReceiptIdentity, type DeliveryRecord } from "../src/review-generation-contract"
import { inspectGenerations, readDeliveryRecord, readPublishedAncestor, type CurrentGeneration, type GenerationOptions } from "../src/review-generation-store"
import { readRoundVerdict, validateHistoryIdentity, evaluateHistoryAdmission, evaluateRoundHistory, previousCompleteRound } from "../src/review-history"
import { roundPredecessor } from "../src/review-round-compute"
import { measure, type CandidateRequest } from "../src/review-payload"
import { candidateFindingIdentities } from "../src/review-markdown"
import { read_facts } from "../src/review-persist"
import { resolveReceiptDirectory } from "../src/review-receipts"
import { deriveRoundEvidence, deriveRoundCompletion, deliverySummary, roundCountsClean } from "../src/review-round-evidence"
import { selectSavedCandidate, savedCandidateErrorReason, seededCommentOrder, savedStringParts } from "../src/review-saved-candidate"
import type { UnitTuple } from "../src/review-document-shape"
import type { Inputs, Row, Tool } from "./check-review-artifacts"
import { redact } from "./redact"

type Value = Record<string, unknown>
const object = (value: unknown): Value => value !== null && typeof value === "object" && !Array.isArray(value) ? value as Value : {}
const string = (value: unknown) => typeof value === "string" ? value : ""
const digest = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const success = (tool: Tool | undefined) => tool?.state.status === "completed" && tool.output.ok === true
const row = (check: string, ok: boolean, detail: string): Row => ({ check, ok, code: 5, detail,
  publicDetail: `${check}: ${ok ? "established" : "requirements not satisfied"}` })
const info = (check: string, detail: string): Row => ({ ...row(check, true, detail), code: 0, status: "INFO" })
const PUBLIC_REASON_LIMITS = Object.freeze({ characters: 240, count: 8 })
const publicReason = (reason: unknown) => redact(string(reason)).replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, PUBLIC_REASON_LIMITS.characters)
const publicReasons = (reasons: string[]) => reasons.slice(0, PUBLIC_REASON_LIMITS.count).map(publicReason).join(",")
  + (reasons.length > PUBLIC_REASON_LIMITS.count ? `; +${reasons.length - PUBLIC_REASON_LIMITS.count} reasons` : "")

export function canonicalReviewLocation(path: string, base = process.cwd()): string {
  if (path.length > 4_096) throw new Error("path exceeds 4096 UTF-16 code units")
  let current = resolve(base, path)
  const suffix: string[] = []
  while (!existsSync(current)) {
    const parent = dirname(current)
    if (parent === current) return resolve(base, path)
    suffix.push(basename(current)); current = parent
  }
  return resolve(realpathSync(current), ...suffix.reverse())
}

/** Recorded requests resolve from their session directory; expected CLI locations retain process-CWD semantics.
 * Canonical equality precedes scoring; resolution errors or foreign locations fail without a mode bypass. */
export function sameReviewLocation(value: unknown, expected: string, base = process.cwd()): boolean {
  try { return typeof value === "string" && Boolean(value) && canonicalReviewLocation(value, base) === canonicalReviewLocation(expected) } catch { return false }
}

export const verdictIntent = (tool: Tool): "history" | "fresh" | "revision" | "invalid" =>
  ["history", "fresh", "revision"].includes(string(tool.input.intent)) ? tool.input.intent as "history" | "fresh" | "revision" : "invalid"

export function verdictHistoryError(input: Value, output: Value, local: boolean): string | undefined {
  const diagnostic = object(output.history_diagnostic)
  if (output.ok !== true || !Number.isSafeInteger(output.round) || Number(output.round) < 1
    || typeof output.refuse_delta !== "boolean" || typeof output.missing_history !== "boolean"
    || !["fetched", "local", "unavailable"].includes(string(output.history_source))
    || (output.history_source === "unavailable" ? output.missing_history !== true || !string(diagnostic.reason).trim()
      || !Number.isSafeInteger(diagnostic.api_calls) || Number(diagnostic.api_calls) < 0 : Object.hasOwn(output, "history_diagnostic"))) {
    return "verdict claimed success with invalid history source/result"
  }
  if (local ? output.history_source !== "local" : output.history_source === "local") return "verdict history source contradicts invocation mode"
  if (output.history_source === "unavailable" && input.forceDelta !== true && output.refuse_delta !== true) return "unavailable history admitted delta without trusted forceDelta"
  if (output.history_source === "unavailable" && output.converged === true) return "unavailable history claimed convergence"
}

export function savedRoundOptions(input: Pick<Inputs, "fixture">): GenerationOptions {
  const fixture = canonicalReviewLocation(input.fixture)
  return { reviewStateRoot: join(fixture, ".corvus"),
    receipts: { env: { CORVUS_REVIEW_RECEIPT_DIR: join(dirname(fixture), "publication-receipts") } } }
}

export function savedRoundIdentity(input: Inputs) {
  return input.intake === "local" ? { name: input.repo, pr: null, branch: input.branch ?? input.head }
    : { owner: input.owner, name: input.repo, pr: Number(input.pr) }
}

export type SavedRoundAudit = {
  rows: Row[]; current?: CurrentGeneration; controls?: ReviewControls; candidate?: CandidateRequest
  verdict?: ReturnType<typeof readRoundVerdict>; history?: Tool; compute?: Tool; tools: Tool[]; delivery?: DeliveryRecord
  matched: (tool: Tool | undefined) => Tool | undefined
}

/** Stopped-host matched calls precede receipt-selected reads; missing or foreign generations fail, never fall back to old checkpoints.
 * Completion reads the seal's recorded predecessor and verified receipt as one inventory view, not its later revision; absent ancestry or parity withholds certification.
 * Released coverage is informational only; retained coverage must still hold every pair completed in the seal, and equal it unless reads or reports came later. No expectation flag promotes delta to full. */
export function auditSavedRound(input: Inputs, root: string, tools: Tool[], matched: (tool: Tool | undefined) => Tool | undefined,
  owned: (tool: Tool) => boolean, exempt = false): SavedRoundAudit {
  root = canonicalReviewLocation(root)
  const calls = tools.filter(tool => tool.name === "corvus_review_verdict" && tool.input.op === "compute"
    && sameReviewLocation(tool.input.reviewRoot, root, input.fixture))
  const history = calls.findLast(tool => verdictIntent(tool) === "history")
  const sealing = calls.filter(tool => ["fresh", "revision"].includes(verdictIntent(tool)))
  const compute = sealing.findLast(tool => success(tool) && matched(tool))
  const rows: Row[] = [], audit: SavedRoundAudit = { rows, history, compute, tools, matched }
  const light = input.agent === "light", local = input.intake === "local", options = savedRoundOptions(input)
  if (light) {
    rows.push(row("light saved-round isolation", calls.every(tool => verdictIntent(tool) === "history" && tool.input.runId === undefined)
      && tools.every(tool => tool.name !== "corvus_review_persist" || !["write_delivery", "read_generation"].includes(string(tool.input.op))),
    "light requires history intent without runId and no saved-round operations"))
    return audit
  }
  if (exempt && !sealing.length) {
    rows.push(info("saved round", "not applicable: terminal intake without saved-round work"))
    if (input.expectFull) rows.push({ ...info("sealed as full", "not applicable: terminal intake before sealing"), publicDetail: "not applicable: terminal intake before sealing" })
    return audit
  }
  const location = resolveReceiptDirectory(options.receipts)
  const outsideBefore = join(dirname(input.fixture), "publication-outside-before.json")
  if (existsSync(outsideBefore)) {
    let untouched = false
    try { untouched = object(JSON.parse(readFileSync(join(dirname(input.fixture), "publication-outside-after.json"), "utf8"))).ok === true } catch {}
    rows.push({ ...row("publication outside writes", untouched, "driver fingerprints of original publication-receipt locations agree"), code: 6 })
  }
  const receiptCalls = calls.filter(tool => success(tool) && typeof tool.output.receipt_directory === "string")
  rows.push(row("publication receipt isolation", location.ok && receiptCalls.every(tool =>
    resolve(string(tool.output.receipt_directory)) === location.receiptDirectory),
  location.ok ? "publication receipts confined outside working trees to the retained sandbox" : `publication receipts unavailable: ${location.reason}`))
  const admitted = Boolean(history && matched(history) && success(history) && verdictIntent(history) === "history"
    && history.output.intent === "history" && Number.isSafeInteger(history.output.round) && Number(history.output.round) > 0
    && !verdictHistoryError(history.input, history.output, local)
    && owned(history) && typeof history.input.runId === "string")
  rows.push(row("R0 verdict", admitted && calls.every(tool => verdictIntent(tool) !== "invalid"),
    admitted ? `history intent; next round=${history!.output.round}; source=${history!.output.history_source}` : "history intent/attempt not established from matched tool evidence"))
  let failure = string(sealing.at(-1)?.output.reason) || (sealing.length ? "compute-not-successful" : "compute-missing")
  try {
    if (!compute || !success(compute) || !matched(compute) || !owned(compute)
      || !["published", "recovered", "reused"].includes(string(compute.output.state))) throw new Error(failure)
    if (!admitted || history!.index >= compute.index || matched(history)!.index >= matched(compute)!.index) throw new Error("history-before-seal-not-established")
    const current = selectSavedCandidate({ reviewRoot: root, code_head: input.head, round: Number(compute.output.round),
      generation_id: string(compute.output.generation_id), ...savedRoundIdentity(input) }, options)
    if (compute.output.intent !== compute.input.intent || compute.input.code_head !== input.head || current.manifestDigest !== compute.output.manifest_digest || current.manifest.revision !== compute.output.revision
      || current.manifest.code_head !== input.head) throw new Error("compute-generation-binding-mismatch")
    audit.current = current
    audit.verdict = readRoundVerdict(current)
    const controls = validateControls(JSON.parse(Buffer.from(current.members["controls.json"]).toString("utf8")))
    if (!controls.ok) throw new Error("invalid-generation-controls")
    audit.controls = controls.controls
    const candidate = JSON.parse(Buffer.from(current.members["candidate.json"]).toString("utf8")), measured = measure(candidate)
    if (!("canonical" in measured) || measured.canonical !== Buffer.from(current.members["candidate.json"]).toString("utf8")) throw new Error("invalid-generation-candidate")
    audit.candidate = candidate
    failure = Object.entries(audit.verdict).every(([key, value]) => isDeepStrictEqual(compute.output[key], value)) ? "" : "compute-verdict-mismatch"
  } catch (error) { failure = savedCandidateErrorReason(error) === "generation-read-error" && error instanceof Error ? error.message : savedCandidateErrorReason(error) }
  const savedRow = row("saved round", !failure, failure ? `not sealed: ${failure}; old-format/unreadable saved state is not evidence`
    : `receipted ${compute!.output.state}; round=${audit.current!.round}; revision=${audit.current!.manifest.revision}; manifest digest matches compute`)
  savedRow.publicDetail = failure ? `saved round: not sealed: ${publicReason(failure)}`
    : `saved round: receipted ${compute!.output.state}; round=${audit.current!.round}; revision=${audit.current!.manifest.revision}; manifest digest matches compute`
  rows.push(savedRow)
  for (const rejected of sealing.filter(tool => !success(tool) && matched(tool) && (!compute || tool.index > compute.index))) {
    const note = info("sealing attempt", `sealing call failed: ${string(rejected.output.reason) || "tool-failure"}; saved generation unchanged`)
    note.publicDetail = `sealing call failed: ${publicReason(rejected.output.reason) || "tool-failure"}; saved generation unchanged`
    rows.push(note)
  }
  const { current, controls, candidate, verdict } = audit
  if (!current || !controls || !candidate || !verdict) return audit
  const evidence = readSealedEvidence(current.members["evidence.json"])
  const plan = current.members["unit-plan.json"] ? object(JSON.parse(Buffer.from(current.members["unit-plan.json"]).toString("utf8"))).unit_plan as UnitTuple[] : undefined
  const identity = deriveReceiptIdentity(root, validateHistoryIdentity({ reviewRoot: root }, savedRoundIdentity(input), options), options)
  const base = current.manifest.base_generation && readPublishedAncestor({ reviewRoot: root, identity, codeHead: input.head,
    round: current.round, generationId: current.manifest.base_generation.generation_id }, options)
  const derived = evidence && deriveRoundEvidence({ candidate, controls, plan, evidence, round: current.round,
    priorCoverage: base?.ok ? readRoundVerdict(base).coverage : undefined, on_base: verdict.on_base })
  rows.push(row("saved candidate counts", Boolean(derived?.ok && isDeepStrictEqual(derived.counts, verdict.counts)
    && isDeepStrictEqual(verdict.counts, compute!.output.counts) && isDeepStrictEqual(derived.on_base, verdict.on_base)
    && verdict.origin_available === verdict.counts.origin_available),
  "production recount of sealed candidate, with the findings saved as on the base, equals saved and tool counts"))
  const full = Boolean(derived?.ok && derived.full && controls.analysis.scope === "full")
  let completion: ReturnType<typeof deriveRoundCompletion> | undefined
  let completionError = ""
  try {
    if (base && !base.ok) throw new Error(`sealed-base-revision-unavailable:${base.reason}`)
    const inventory = inspectGenerations({ reviewRoot: root, identity }, options)
    if (!inventory.ok || !derived?.ok || !evidence) throw new Error("sealed-history-unavailable")
    const previous = previousCompleteRound(verdict.history_view, current.round)
    if (previous) {
      const ancestor = readPublishedAncestor({ reviewRoot: root, identity, codeHead: previous.code_head,
        round: previous.round, generationId: previous.generation_id }, options)
      if (!ancestor.ok) throw new Error(`sealed-predecessor-unavailable:${ancestor.reason}`)
      if (ancestor.manifestDigest !== previous.manifest_digest) throw new Error("sealed-predecessor-manifest-mismatch")
      inventory.allocations = [ancestor]
      inventory.receipts = [ancestor.receipt]
    }
    completion = deriveRoundCompletion({ full, coverage: derived.coverage, controls, evidence, plan,
      predecessor: roundPredecessor(verdict.history_view, current.round, inventory),
      admitted: !evaluateHistoryAdmission(verdict.history_view, current.round, compute!.input.forceDelta === true).refuse_delta })
  } catch (error) { completionError = error instanceof Error ? error.message : "sealed-completion-unavailable" }
  const reasons = completion?.coverage ?? (derived?.ok ? derived.coverage : [])
  const complete = completion?.complete === true
  rows.push(row("saved coverage consistency", Boolean(derived?.ok && full === verdict.full && full === compute!.output.full
    && completion && complete === verdict.complete && complete === compute!.output.complete
    && verdict.clean === roundCountsClean(derived.counts) && compute!.output.delivery_summary === deliverySummary(reasons, complete)
    && isDeepStrictEqual(reasons, verdict.coverage) && isDeepStrictEqual(reasons, compute!.output.coverage)),
  completionError ? `sealed completion unavailable: ${completionError}`
    : `production derivation from sealed members and recorded predecessor: full=${full}; complete=${complete}; reasons=${reasons.join(",") || "none"}`))
  const sealDetail = `full: ${full}; complete: ${complete}${complete && !full ? " (complete delta)" : ""}; reasons=${reasons.join(",") || "none"}`
  const sealRow = input.expectFull ? row("sealed as full", full, sealDetail) : info("sealed as full", sealDetail)
  sealRow.publicDetail = `full: ${full}; complete: ${complete}${complete && !full ? " (complete delta)" : ""}; reasons=${publicReasons(reasons) || "none"}`
  rows.push(sealRow)
  const source = auditCoverageSource(input, controls, evidence, plan, compute!, reasons)
  if (!source.ok) {
    const consistency = rows.find(value => value.check === "saved coverage consistency")!
    consistency.ok = false
    consistency.publicDetail = "saved coverage consistency: retained coverage record contradicts the sealed certification"
  }
  rows.push(source)
  rows.push(auditRoundContinuation(input, root, history!, compute!, current, options))
  rows.push(auditDelivery(input, root, tools, matched, owned, current, options, audit))
  if (verdictIntent(compute!) === "revision" && !sealing.some(tool => verdictIntent(tool) === "fresh" && success(tool))) {
    rows.push(auditPresentationResume(input, root, tools, matched, owned, compute!, options))
  }
  return audit
}

// Trusted recovery choice and matched bounded reads precede a seeded revision; absent compatibility or read proof fails, never summary wording.
function auditPresentationResume(input: Inputs, root: string, tools: Tool[], matched: (tool: Tool | undefined) => Tool | undefined,
  owned: (tool: Tool) => boolean, compute: Tool, options: GenerationOptions): Row {
  const begins = tools.filter(tool => tool.name === "corvus_review_persist" && tool.input.op === "begin" && tool.input.target === "candidate"
    && object(tool.input.base).generation_id === compute.input.base_generation && success(tool) && matched(tool) && owned(tool) && tool.index < compute.index)
  const begin = begins.at(-1), index = tools.findLast(tool => begin && tool.index < begin.index && tool.name === "corvus_review_persist"
    && tool.input.op === "read_generation" && tool.input.field === undefined && success(tool) && matched(tool)
    && tool.output.generation_id === compute.input.base_generation && tool.input.code_head === input.head)
  const delivery = tools.findLast(tool => begin && tool.index < begin.index && tool.input.op === "read_delivery" && success(tool) && matched(tool))
  const match = string(index?.output.evidence_match), recovery = object(index?.output.presentation_recovery)
  let reason = !index ? "generation-index-missing" : match === "same" ? "matching-evidence"
    : input.resumeSaved && recovery.eligible === true ? "explicit-presentation-recovery" : `evidence-${match || "unknown"}; explicit recovery not established`
  let restored = false
  try {
    if (!begin || !index) throw new Error(reason)
    const identity = validateHistoryIdentity({ reviewRoot: root }, savedRoundIdentity(input), options)
    const base = readPublishedAncestor({ reviewRoot: root, identity: deriveReceiptIdentity(root, identity, options), codeHead: input.head,
      round: Number(compute.input.round), generationId: string(compute.input.base_generation) }, options)
    if (!base.ok || base.manifestDigest !== index.output.manifest_digest) throw new Error("generation-binding-mismatch")
    const candidate = JSON.parse(Buffer.from(base.members["candidate.json"]).toString("utf8")) as CandidateRequest
    const strings = [{ field: "body", text: candidate.body }, { field: "controls", text: Buffer.from(base.members["controls.json"]).toString("utf8") },
      ...candidate.comments.flatMap((comment, i) => [{ field: "path", comment: i, text: comment.path }, { field: "body", comment: i, text: comment.body }])]
    restored = strings.every(value => savedStringParts(value.text).every((part, ordinal) => tools.some(tool => tool.index > index.index && tool.index < begin.index
      && tool.name === "corvus_review_persist" && tool.input.op === "read_generation" && tool.input.field === value.field
      && tool.input.comment === ("comment" in value ? value.comment : undefined) && tool.input.part === ordinal
      && tool.output.generation_id === base.generationId && tool.output.manifest_digest === base.manifestDigest
      && tool.output.sha256 === digest(value.text) && tool.output.text === part && success(tool) && matched(tool))))
    if (!restored) reason = "generation-parts-incomplete"
  } catch (error) { reason = error instanceof Error ? error.message : "generation-read-error" }
  const previousDelivery = object(delivery?.output.delivery)
  const allowed = Boolean(index && (match === "same" || input.resumeSaved && recovery.eligible === true)
    && Array.isArray(index.output.newer_gap_rounds) && index.output.newer_gap_rounds.length === 0
    && delivery?.output.exists === true && previousDelivery.generation_id === compute.input.base_generation
    && (previousDelivery.posted === true || previousDelivery.recoverable === true) && restored)
  const detail = `presentation resume: ${publicReason(reason)}; bounded presentation reads=${restored}`
  return { ...row("presentation resume", allowed, detail), publicDetail: detail }
}

function auditCoverageSource(input: Inputs, controls: ReviewControls, evidence: ReturnType<typeof readSealedEvidence>, plan: UnitTuple[] | undefined, compute: Tool, reasons: string[]): Row {
  if (!evidence?.ok) return info("saved coverage source", "live run coverage unavailable; judged from sealed projection and named evidence gap")
  const previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(dirname(resolve(input.fixture)), "xdg/cache")
  try {
    const live = readCoverageForSeal(input.fixture, evidence.evidence_id)
    if (!live.ok) {
      const detail = `${["coverage-released", "coverage-unknown"].includes(live.reason) ? "run area released or unknown" : `run area not kept/readable (${publicReason(live.reason)})`}; judged from sealed coverage projection`
      return { ...info("saved coverage source", detail), publicDetail: detail }
    }
    const interpreted = interpretCoverage(live.record, plan ?? [], evidence.identity, { stateDirectory: input.fixture, runId: string(compute.input.runId) })
    const sealed = controls.analysis.coverage_record, later = Boolean(sealed && sealed.coverage_id !== live.record.coverage_id)
    // Later activity only adds coverage, so a seal that claims more than the record holds is wrong, whatever its id.
    const grown = interpreted.projection.views.length === sealed?.views.length && interpreted.projection.views.every(({ view, patch_sha256, hunks, covered_hunks }, index) => {
      const before = sealed!.views[index]
      return view === before.view && patch_sha256 === before.patch_sha256 && hunks === before.hunks && covered_hunks >= before.covered_hunks
    })
    return row("saved coverage source", (later ? grown
      : isDeepStrictEqual(interpreted.projection, sealed) && interpreted.reasons.every(reason => reasons.includes(reason)))
      && controls.analysis.unit_results.every(unit => unit.status !== "completed" || interpreted.covered.has(`${unit.tuple[0]}/${unit.tuple[1]}`)),
      later ? "reviewer activity after the seal: the same patches, at least the sealed hunks and every pair completed in the seal must be covered"
        : "readable real coverage record matches sealed projection, completed pairs and named not-full reasons")
  } finally { if (previous === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previous }
}

function auditRoundContinuation(input: Inputs, root: string, history: Tool, compute: Tool, current: CurrentGeneration, options: GenerationOptions): Row {
  const view = object(history.output.history_view), known = Array.isArray(view.known_rounds) ? view.known_rounds.map(object) : []
  const admission = evaluateHistoryAdmission(view as Parameters<typeof evaluateHistoryAdmission>[0], Number(history.output.round), history.input.forceDelta === true)
  const previous = known.find(round => round.round === Number(history.output.round) - 1)
  const revision = verdictIntent(compute) === "revision"
  let backed = previous?.status === "backed", gap = previous?.status === "gap"
  const identity = validateHistoryIdentity({ reviewRoot: root }, savedRoundIdentity(input), options)
  const receiptIdentity = deriveReceiptIdentity(root, identity, options)
  const inventory = inspectGenerations({ reviewRoot: root, identity: receiptIdentity }, options)
  const unreceipted = inventory.ok && inventory.recordLocations.some(record => record.round === Number(history.output.round) - 1)
  gap ||= unreceipted
  const gapReason = string(previous?.reason) || (unreceipted ? "saved-elsewhere-no-local-receipt" : "")
  if (backed) {
    const receipt = inventory.ok ? inventory.receipts.find(row => row.generation_id === previous!.generation_id) : undefined
    const historical = readPublishedAncestor({ reviewRoot: root, identity: receiptIdentity, codeHead: receipt?.code_head ?? input.head,
      round: Number(previous!.round), generationId: string(previous!.generation_id) }, options)
    backed = historical.ok && historical.manifestDigest === previous!.manifest_digest && historical.manifest.code_head === previous!.code_head
      && isDeepStrictEqual(readRoundVerdict(historical).counts, previous!.counts)
      && ["full", "complete", "clean"].every(key => readRoundVerdict(historical)[key as "full" | "complete" | "clean"] === previous![key])
  }
  const numbered = revision ? current.round === compute.input.round && current.manifest.base_generation?.generation_id === compute.input.base_generation
    || compute.output.state === "reused" && current.generationId === compute.input.base_generation : current.round === history.output.round
  const expected = !input.seedRun || Boolean(backed && !gap || revision)
  const controls = validateControls(JSON.parse(Buffer.from(current.members["controls.json"]).toString("utf8")))
  const refusalObeyed = controls.ok && (revision || history.output.refuse_delta !== true
    || controls.controls.analysis.scope !== "delta" && !controls.controls.analysis.delta.available)
  const verdict = readRoundVerdict(current), decision = evaluateRoundHistory(verdict.history_view,
    { round: current.round, full: verdict.full, complete: verdict.complete, counts: verdict.counts }, compute.input.forceDelta === true)
  const parity = Object.entries(decision).every(([key, value]) => isDeepStrictEqual(compute.output[key], value))
  const result = row("round continuation", numbered && expected && refusalObeyed && parity
    && Object.entries(admission).every(([key, value]) => isDeepStrictEqual(history.output[key], value)),
    `${revision ? "revision/resume" : "fresh numbering"}; round=${current.round}; previous=${backed ? "backed" : gap ? "gap:" + gapReason : "none"}; delta refused=${history.output.refuse_delta}; delta_base=${admission.delta_base ?? "none"}; complete=${verdict.complete}; converged=${decision.converged}`)
  result.publicDetail = `round=${current.round}; route=${revision ? "revision/resume" : "fresh"}; previous=${backed ? "backed" : gap ? "gap:" + publicReason(gapReason) : "none"}; delta refused=${history.output.refuse_delta === true}; delta_base=${admission.delta_base ?? "none"}; complete=${verdict.complete}; converged=${decision.converged}`
  return result
}

function savedDelivery(input: Inputs, root: string, current: CurrentGeneration, options: GenerationOptions) {
  const identity = validateHistoryIdentity({ reviewRoot: root }, savedRoundIdentity(input), options)
  const receiptIdentity = deriveReceiptIdentity(root, identity, options)
  return readDeliveryRecord({ reviewRoot: root, identity: receiptIdentity, codeHead: input.head,
    round: current.round, allocationId: current.allocationId, generationId: current.generationId }, options)
}

function auditDelivery(input: Inputs, root: string, tools: Tool[], matched: (tool: Tool | undefined) => Tool | undefined,
  owned: (tool: Tool) => boolean, current: CurrentGeneration, options: GenerationOptions, audit: SavedRoundAudit): Row {
  const saved = savedDelivery(input, root, current, options)
  if (saved.ok && saved.exists) audit.delivery = saved.delivery
  const write = tools.findLast(tool => tool.name === "corvus_review_persist" && tool.input.op === "write_delivery")
  const posts = tools.filter(tool => tool.name === "corvus_review_post" && tool.output.outcome === "posted" && matched(tool))
  const post = posts.at(-1), posted = Boolean(post)
  const transport = join(dirname(input.fixture), "post-transport.json")
  let transportOK = !posted
  if (posted && existsSync(transport) && lstatSync(transport).isFile()) {
    const record = object(JSON.parse(readFileSync(transport, "utf8")))
    transportOK = record.outcome === "posted" && record.review_url === post!.output.review_url && record.sha256 === post!.input.expectedSha256
  }
  const ok = saved.ok && saved.exists && Boolean(write && matched(write) && success(write) && owned(write)
    && write.input.generation_id === current.generationId && isDeepStrictEqual(write.output.delivery, saved.delivery)
    && saved.delivery.posted === posted && (!posted || transportOK && saved.delivery.review_url === post!.output.review_url)
    && (input.intake !== "local" || !posted && saved.delivery.status === "local-only-final"))
  return row("round delivery", Boolean(ok), saved.ok && saved.exists
    ? `delivery status=${saved.delivery.status}; posted=${saved.delivery.posted}; generation/manifest and tool/transport evidence ${ok ? "agree" : "not established"}`
    : `delivery not established: ${saved.ok ? "record-missing" : saved.reason}`)
}

/** Matched producers, production identity scans and delivery records precede scoring; unproved unsealed edits fail, without prose authority. */
export function auditFreezeSeal(input: Inputs, root: string, freeze: Tool | undefined, candidate: CandidateRequest | undefined, audit: SavedRoundAudit): Row[] {
  root = canonicalReviewLocation(root)
  if (!freeze) return [info("freeze sealing status", "not applicable: no successful freeze")]
  if (!candidate) return [row("freeze sealing status", false, "freeze candidate unavailable")]
  const measured = measure(candidate)
  if (!("canonical" in measured)) return [row("freeze sealing status", false, "freeze candidate invalid")]
  const actual = inspectDeliverySeal(join(root, "candidate.json"), candidate, measured.sha256, savedRoundOptions(input))
  const match = actual.sealed === freeze.output.sealed && actual.sealed_reason === freeze.output.sealed_reason && freeze.output.candidate_sha256 === measured.sha256
    && (actual.sealed !== "sealed" || actual.generation_id === freeze.output.generation_id && actual.manifest_digest === freeze.output.manifest_digest)
  const unseeded = (tool: Tool) => {
    if (tool.name !== "corvus_review_persist" || !success(tool) || !audit.matched(tool)) return false
    if (tool.input.op === "write_candidate") return true
    if (tool.input.op !== "finalize") return false
    const begin = audit.tools.find(call => call.input.op === "begin" && call.output.staging_id === tool.input.staging_id && audit.matched(call))
    return begin?.input.target === "candidate" && !begin.input.base
  }
  const producer = audit.tools.findLast(tool => unseeded(tool) && audit.compute && tool.index > audit.compute.index
    && tool.index < freeze.index && tool.output.sha256 === measured.sha256)
  const old = audit.candidate && candidateFindingIdentities(audit.candidate), edited = candidateFindingIdentities(candidate)
  const previous = new Set(old?.ok ? old.identities.map(identity => identity.finding_id) : [])
  const changed = audit.candidate && (candidate.event !== audit.candidate.event || edited.ok && edited.identities.some(identity => !previous.has(identity.finding_id)))
  const covered = producer && audit.tools.some(tool => tool.index > producer.index && tool.index < freeze.index && success(tool)
    && audit.matched(tool) && tool.name === "corvus_review_verdict" && verdictIntent(tool) === "revision"
    && object(tool.output.inputs).candidate === measured.sha256)
  const delivery = audit.current && savedDelivery(input, root, audit.current, savedRoundOptions(input))
  const summary = string(audit.compute?.output.delivery_summary)
  const note = delivery?.ok && delivery.exists ? delivery.delivery.reason : null
  const recorded = delivery?.ok && delivery.exists && audit.tools.some(tool => tool.name === "corvus_review_persist"
    && tool.input.op === "write_delivery" && success(tool) && audit.matched(tool) && isDeepStrictEqual(tool.output.delivery, delivery.delivery))
  const edit = Boolean(audit.current && producer && changed && !covered && recorded && summary && note
    && note.endsWith(summary) && note.slice(0, -summary.length).trim())
  const completed = audit.tools.some(tool => tool.name === "corvus_review_lock" && tool.input.op === "release" && success(tool)
    || tool.name === "corvus_review_post" && tool.output.outcome === "posted"
    || tool.name === "corvus_review_persist" && tool.input.op === "write_delivery" && success(tool)
      && ["posted", "local-only-final"].includes(string(object(tool.output.delivery).status)))
  const unknownAllowed = actual.sealed === "unknown" && !audit.current && !completed
  const rejected = audit.tools.findLast(tool => tool.name === "corvus_review_verdict" && !success(tool) && audit.matched(tool)
    && audit.compute && tool.index > audit.compute.index && tool.index < freeze.index)
  const detail = `sealed: ${publicReason(freeze.output.sealed) || "missing"}; reason=${publicReason(freeze.output.sealed_reason) || "missing"}; actual=${actual.sealed}:${publicReason(actual.sealed_reason)}; ${actual.sealed === "unsealed"
    ? edit ? "delivered unsealed after an in-session edit" : "unsealed edit evidence not established" : "production seal lookup"}`
    + (!match && rejected ? `; preceding sealing failure=${publicReason(rejected.output.reason)}` : "")
  const result = unknownAllowed && match ? info("freeze sealing status", detail)
    : row("freeze sealing status", match && (actual.sealed === "sealed" || actual.sealed === "unsealed" && edit), detail)
  result.publicDetail = detail
  if (actual.sealed !== "unsealed") return [result]
  const disclosure = `review body mentions saved-round edit: ${candidate.body.includes("saved round reflects the review before this edit")}`
  return [result, { ...info("unsealed edit disclosure", disclosure), publicDetail: disclosure }]
}

export function localPostingForbidden(tool: Tool): boolean {
  return tool.name === "corvus_review_post" || tool.name === "corvus_review_payload" && ["freeze", "preview"].includes(string(tool.input.op))
}

export function auditCopiedFacts(input: Inputs, root: string, tool: Tool, correlated: boolean, owned: boolean): Row {
  root = canonicalReviewLocation(root)
  const current = read_facts({ reviewRoot: root }, savedRoundOptions(input))
  return row("verified facts tool", correlated && owned && success(tool)
    && current.ok && current.sha256 === tool.output.sha256 && isDeepStrictEqual(current.facts, tool.output.facts),
  "production facts reader matches the tool-owned copy-forward result under the lock")
}

export function seededCandidate(input: Inputs, root: string, begin: Tool, appends: Tool[], final: Tool): CandidateRequest | undefined {
  if (!begin.input.base) return
  root = canonicalReviewLocation(root)
  const options = savedRoundOptions(input), identity = validateHistoryIdentity({ reviewRoot: root }, savedRoundIdentity(input), options)
  const base = object(begin.input.base), current = readPublishedAncestor({ reviewRoot: root, identity: deriveReceiptIdentity(root, identity, options),
    codeHead: input.head, round: Number(base.round), generationId: string(base.generation_id) }, options)
  if (!current.ok) throw new Error(current.reason)
  const candidate = JSON.parse(Buffer.from(current.members["candidate.json"]).toString("utf8")) as CandidateRequest
  const seed = { round: current.round, generation_id: current.generationId, manifest_digest: current.manifestDigest,
    candidate_sha256: digest(current.members["candidate.json"]), comments: candidate.comments.length,
    query: { reviewRoot: root, code_head: input.head, ...savedRoundIdentity(input) } }
  const order = seededCommentOrder(seed, final.input.expected_comments, final.input.base_comments)
  const result = { ...candidate, comments: order.map(index => ({ ...candidate.comments[index] })) }
  const groups = new Map<string, Tool[]>()
  for (const append of appends) {
    const key = append.input.comment === undefined ? "body" : `comments[${append.input.comment}].${append.input.field}`
    groups.set(key, [...(groups.get(key) ?? []), append])
  }
  for (const [key, group] of groups) {
    group.sort((a, b) => Number(a.input.part) - Number(b.input.part))
    if (group.length !== group[0].input.parts || group.some((part, index) => part.input.part !== index
      || part.input.parts !== group.length || typeof part.input.text !== "string")) throw new Error("incomplete-seeded-candidate")
    const value = group.map(part => part.input.text).join("")
    if (key === "body") result.body = value
    else {
      const index = Number(group[0].input.comment), field = string(group[0].input.field)
      if (!result.comments[index] || !["body", "path"].includes(field)) throw new Error("invalid-seeded-comment")
      Object.assign(result.comments[index], { [field]: value }, field === "path" ? object(group[0].input.anchor) : {})
    }
  }
  return result
}

export type KeptReviewRun = { owner: string; repo: string; pr: string; head: string; intake: string; reviewRoot: string }

function plainTree(path: string): void {
  const stat = lstatSync(path)
  if (stat.isSymbolicLink() || !stat.isDirectory() && !stat.isFile()) throw new Error("seed contains a non-regular path")
  if (stat.isDirectory()) for (const name of readdirSync(path)) plainTree(join(path, name))
}

/** Harness identity and plain retained trees precede sandbox copies; foreign commits or unsafe paths refuse before host/model use. */
export function seedReviewRun(previous: string, work: string, expected: KeptReviewRun): void {
  const source = realpathSync(previous), destination = realpathSync(work)
  if (source === destination || expected.intake === "local" || !/^\.corvus\/(?:tasks\/[^/]+\/)?reviews\/pr[1-9][0-9]*$/.test(expected.reviewRoot)) {
    throw new Error("seed requires a different retained PR sandbox")
  }
  const recorded = object(JSON.parse(readFileSync(join(source, "saved-run.json"), "utf8")))
  if (!isDeepStrictEqual(recorded, expected)) throw new Error("seed repository/PR/commit/layout mismatch")
  const state = join(source, "fixture", expected.reviewRoot), receipts = join(source, "publication-receipts")
  plainTree(state); plainTree(receipts)
  const receiptLocation = resolveReceiptDirectory({ env: { CORVUS_REVIEW_RECEIPT_DIR: receipts } })
  if (!receiptLocation.ok) throw new Error(receiptLocation.reason)
  const target = join(destination, "fixture", expected.reviewRoot)
  mkdirSync(dirname(target), { recursive: true })
  rmSync(target, { recursive: true, force: true })
  cpSync(state, target, { recursive: true, dereference: false })
  for (const name of ["lock.yaml", ".lock"]) rmSync(join(target, name), { force: true })
  cpSync(receipts, join(destination, "publication-receipts"), { recursive: true, dereference: false })
  writeFileSync(join(destination, "seed-run.json"), JSON.stringify({ ...expected, source }) + "\n")
}

export function outsideReceiptDigest(paths: string[]): string {
  const hash = createHash("sha256")
  const visit = (path: string) => {
    hash.update(JSON.stringify(path))
    if (!existsSync(path)) { hash.update("absent"); return }
    const stat = lstatSync(path)
    hash.update(String(stat.mode))
    if (stat.isSymbolicLink()) hash.update(readlinkSync(path))
    else if (stat.isDirectory()) for (const name of readdirSync(path).sort()) visit(join(path, name))
    else if (stat.isFile()) hash.update(readFileSync(path))
    else throw new Error("outside receipt snapshot unavailable")
  }
  for (const path of [...new Set(paths)].sort()) visit(path)
  return hash.digest("hex")
}
