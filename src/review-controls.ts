import { isDeepStrictEqual } from "node:util"
import type { Buffer } from "node:buffer"
import { documentSnapshot, unitPlanIssue, type UnitTuple } from "./review-document-shape"
import { interpretCoverage, readCoverageForSeal, unitLabel, validSealedCoverage,
  type CoverageSource, type SealedCoverage } from "./review-coverage"
import type { Identity } from "./review-document-shape"
import type { EvidenceIdentity } from "./review-evidence-identity"
import type { ReferenceEvidence } from "./review-evidence-binding"
import type { CandidateRequest } from "./review-payload"
import type { HistoryView } from "./review-round-compute"
import { completedRow } from "./review-detection"
import { unitRows, VerdictError } from "./review-document-shape"
import { parseFindingId } from "./review-finding-id"
import { acceptedPlan, planEvidence, type PlanExclusion } from "./review-unit-plan"
import { canonicalJsonBytes, isReviewHead as sha, isReviewUuid as uuid, isReviewDigest, STATE_FILE_MAX_BYTES } from "./review-state-io"

export const CONTROLS_MAX_BYTES = STATE_FILE_MAX_BYTES
export type ReviewControls = {
  schema: "controls/5"
  attempt_id: string
  intent: "fresh" | "revision"
  code_head: string
  analysis: {
    coverage_record: SealedCoverage | null
    degradation: string[]
    omissions: { aliases: number; incomplete_units: number; coverage_gaps: number }
    local_snapshot_id: string | null
    evidence_id: string | null
    mode: "pr" | "local"
    owner: string | null
    repo: string
    pr_number: number | null
    branch: string | null
    base_sha: string
    observed_head: string
    dirty: boolean | null
    action: "APPROVE" | "REQUEST_CHANGES" | "COMMENT_ONLY"
    event: "APPROVE" | "REQUEST_CHANGES" | "COMMENT"
    reviewability: "complete" | "partial" | "skipped" | "failed"
    autonomous: boolean
    delta: { available: boolean; reviewed_head_sha: string | null }
    delta_base: string | null
    scope: "full" | "delta"
    coverage_gaps: string[]
    unit_results: Array<{ tuple: UnitTuple; status: "completed" | "skipped" | "error"; reason?: string }>
    coverage_complete: boolean
    sampled: boolean
    reduced_scope: boolean
    coverage_warning: string | null
    ledger_condensed: boolean
    ledger_limitation: string | null
    history: { source: "fetched" | "local" | "unavailable"; complete: boolean; disclosures: string[] }
    aliases: Array<{ alias_id: string; presented_id: string; kind: "same_axis" | "cross_axis" }>
  }
  presentation: { verdict_claim: "converged" | "not_converged"; converged_opening: boolean }
}
type Failure = { ok: false; field: string; reason: string }
class ControlsError extends Error {
  constructor(readonly field: string, reason: string) { super(reason) }
}
const reject = (field: string, reason = "invalid-value"): never => { throw new ControlsError(field, reason) }
const integer = (value: unknown, min = 0): boolean => typeof value === "number" && Number.isSafeInteger(value) && value >= min
const shortText = (value: unknown, max = 240): value is string => typeof value === "string" && value.trim().length > 0 && value.length <= max && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(value)
function object(value: unknown, field: string, required: string[], optional: string[] = []): Record<string, unknown> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return reject(field, "expected-object")
  const item = value as Record<string, unknown>
  for (const key of Object.keys(item)) if (!required.includes(key) && !optional.includes(key)) reject(`${field}.${key}`, "unknown-field")
  for (const key of required) if (!Object.hasOwn(item, key)) reject(`${field}.${key}`, "missing-field")
  return item
}
function check(value: boolean, field: string): void { if (!value) reject(field) }
function texts(value: unknown, field: string, max = 240): void {
  if (!Array.isArray(value)) return reject(field, "expected-array")
  value.forEach((item, index) => check(shortText(item, max), `${field}[${index}]`))
}
export function canonicalControlsBytes(controls: ReviewControls): Buffer {
  return canonicalJsonBytes(controls)
}

/** Closed sealed controls are checked before inheritance; malformed fields or excess bytes invalidate the record, without a bypass. */
export function validateControls(value: unknown): { ok: true; controls: ReviewControls } | Failure {
  try {
    const root = object(documentSnapshot(value), "$", ["schema", "attempt_id", "intent", "code_head", "analysis", "presentation"])
    check(root.schema === "controls/5", "$.schema")
    check(uuid(root.attempt_id), "$.attempt_id")
    check(root.intent === "fresh" || root.intent === "revision", "$.intent")
    check(sha(root.code_head), "$.code_head")
    const a = object(root.analysis, "$.analysis", [
      "coverage_record", "degradation", "omissions", "local_snapshot_id", "delta_base",
      "evidence_id", "mode", "owner", "repo", "pr_number", "branch", "base_sha", "observed_head", "dirty", "action", "event", "reviewability", "autonomous", "delta", "scope",
      "coverage_gaps", "unit_results", "coverage_complete", "sampled", "reduced_scope", "coverage_warning", "ledger_condensed", "ledger_limitation",
      "history", "aliases",
    ])
    check(a.local_snapshot_id === null || isReviewDigest(a.local_snapshot_id), "$.analysis.local_snapshot_id")
    texts(a.degradation, "$.analysis.degradation", Number.MAX_SAFE_INTEGER)
    const omissions = object(a.omissions, "$.analysis.omissions", ["aliases", "incomplete_units", "coverage_gaps"])
    for (const [key, count] of Object.entries(omissions)) check(integer(count), `$.analysis.omissions.${key}`)
    if (a.coverage_record !== null) {
      check(validSealedCoverage(a.coverage_record), "$.analysis.coverage_record")
    }
    check(a.evidence_id === null || isReviewDigest(a.evidence_id), "$.analysis.evidence_id")
    check(a.mode === "pr" || a.mode === "local", "$.analysis.mode")
    check(shortText(a.repo, 100) && /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(a.repo), "$.analysis.repo")
    check(a.mode === "local" ? a.owner === null : shortText(a.owner, 39) && /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?$/.test(a.owner), "$.analysis.owner")
    check(a.mode === "local" ? a.pr_number === null : integer(a.pr_number, 1), "$.analysis.pr_number")
    check(a.mode === "pr" ? a.branch === null : a.branch === null || shortText(a.branch, 256), "$.analysis.branch")
    check(a.mode === "pr" ? a.dirty === null : typeof a.dirty === "boolean", "$.analysis.dirty")
    for (const key of ["base_sha", "observed_head"]) check(sha(a[key]), `$.analysis.${key}`)
    check(["APPROVE", "REQUEST_CHANGES", "COMMENT_ONLY"].includes(a.action as string), "$.analysis.action")
    check(["APPROVE", "REQUEST_CHANGES", "COMMENT"].includes(a.event as string), "$.analysis.event")
    check(a.event === (a.action === "COMMENT_ONLY" ? "COMMENT" : a.action), "$.analysis.event")
    check(["complete", "partial", "skipped", "failed"].includes(a.reviewability as string), "$.analysis.reviewability")
    for (const key of ["autonomous", "coverage_complete", "sampled", "reduced_scope", "ledger_condensed"]) check(typeof a[key] === "boolean", `$.analysis.${key}`)
    for (const key of ["coverage_warning", "ledger_limitation"]) check(a[key] === null || shortText(a[key]), `$.analysis.${key}`)
    check(a.ledger_condensed !== true || shortText(a.ledger_limitation), "$.analysis.ledger_limitation")
    const delta = object(a.delta, "$.analysis.delta", ["available", "reviewed_head_sha"])
    check(typeof delta.available === "boolean", "$.analysis.delta.available")
    check(delta.reviewed_head_sha === null || sha(delta.reviewed_head_sha), "$.analysis.delta.reviewed_head_sha")
    check(delta.available !== true || sha(delta.reviewed_head_sha), "$.analysis.delta.reviewed_head_sha")
    check(a.delta_base === null || sha(a.delta_base), "$.analysis.delta_base")
    check(a.scope === "delta" || a.delta_base === null, "$.analysis.delta_base")
    check(a.scope === "full" || a.scope === "delta", "$.analysis.scope")
    texts(a.coverage_gaps, "$.analysis.coverage_gaps")
    const history = object(a.history, "$.analysis.history", ["source", "complete", "disclosures"])
    check(["fetched", "local", "unavailable"].includes(history.source as string), "$.analysis.history.source")
    check(typeof history.complete === "boolean" && !(history.source === "unavailable" && history.complete), "$.analysis.history.complete")
    texts(history.disclosures, "$.analysis.history.disclosures")
    if (!Array.isArray(a.unit_results)) return reject("$.analysis.unit_results", "expected-array")
    const tuples: UnitTuple[] = []
    a.unit_results.forEach((value, index) => {
      const field = `$.analysis.unit_results[${index}]`, row = object(value, field, ["tuple", "status"], ["reason"])
      if (Array.isArray(row.tuple)) check(shortText(row.tuple[1], 256), `${field}.tuple[1]`)
      const issue = unitPlanIssue([row.tuple])
      if (issue) reject(`${field}.tuple${issue.field.startsWith("unit_plan[0]") ? issue.field.slice(12) : ""}`, "invalid-unit-tuple")
      if (tuples.some(tuple => JSON.stringify(tuple) === JSON.stringify(row.tuple))) reject(`${field}.tuple`, "duplicate-unit")
      tuples.push(row.tuple as UnitTuple)
      check(["completed", "skipped", "error"].includes(row.status as string), `${field}.status`)
      if (Object.hasOwn(row, "reason")) check(shortText(row.reason), `${field}.reason`)
    })
    if (!Array.isArray(a.aliases)) return reject("$.analysis.aliases", "expected-array")
    const aliases = new Set<string>(), targets: string[] = []
    a.aliases.forEach((value, index) => {
      const field = `$.analysis.aliases[${index}]`, row = object(value, field, ["alias_id", "presented_id", "kind"])
      for (const key of ["alias_id", "presented_id"]) check(shortText(row[key], 256) && !!parseFindingId(row[key] as string), `${field}.${key}`)
      check(row.kind === "same_axis" || row.kind === "cross_axis", `${field}.kind`)
      const alias = row.alias_id as string, target = row.presented_id as string
      if (aliases.has(alias)) reject(`${field}.alias_id`, "duplicate-alias")
      check(alias !== target, `${field}.presented_id`)
      const sameAxis = parseFindingId(alias)!.axis === parseFindingId(target)!.axis
      check((row.kind === "same_axis") === sameAxis, `${field}.kind`)
      aliases.add(alias); targets.push(target)
    })
    targets.forEach((target, index) => { if (aliases.has(target)) reject(`$.analysis.aliases[${index}].presented_id`, "alias-chain") })
    const p = object(root.presentation, "$.presentation", ["verdict_claim", "converged_opening"])
    check(p.verdict_claim === "converged" || p.verdict_claim === "not_converged", "$.presentation.verdict_claim")
    check(typeof p.converged_opening === "boolean", "$.presentation.converged_opening")
    const controls = root as unknown as ReviewControls
    if (canonicalControlsBytes(controls).length > CONTROLS_MAX_BYTES) reject("$", "controls-too-large")
    return { ok: true, controls }
  } catch (error) {
    return { ok: false, field: error instanceof ControlsError ? error.field : "$", reason: error instanceof ControlsError ? error.message : "invalid-json" }
  }
}

const ALIASES_MAX = 64
export type FreshDecisions = {
  evidence?: { evidence_id: string } | { unavailable: string }
  scope?: "full" | "delta"; delta_base?: string
  aliases?: Array<[string, string]>; aliases_omitted?: number
}
export const FRESH_DECISION_KEYS = ["evidence", "scope", "aliases", "aliases_omitted", "delta_base"] as const

export function validFreshDecisionTypes(value: Record<string, unknown>): boolean {
  for (const key of FRESH_DECISION_KEYS) {
    if (!Object.hasOwn(value, key)) continue
    const item = value[key]
    if (key === "evidence") {
      if (item === null || typeof item !== "object" || Array.isArray(item)) return false
      const row = item as Record<string, unknown>
      if (Object.keys(row).length !== 1 || !(isReviewDigest(row.evidence_id) || shortText(row.unavailable))) return false
    } else if (key === "scope") { if (item !== "full" && item !== "delta") return false }
    else if (key === "delta_base") { if (!sha(item) || value.scope !== "delta") return false }
    else if (key === "aliases_omitted") { if (!integer(item)) return false }
    else if (!Array.isArray(item) || item.some(pair => !Array.isArray(pair) || pair.length !== 2 || pair.some(id => !shortText(id, 256) || !parseFindingId(id)))) return false
  }
  return true
}

export function candidateConvergedOpening(candidate: CandidateRequest): boolean {
  const opening = candidate.body.replace(/^\s*<!-- corvus-review[^\n]*-->\s*/, "").trimStart().split("\n")[0]
  return /^(?:#{1,6}\s+)?(?:\*\*)?Converged\s*[—–-]/.test(opening)
}

/** The alias list as it is saved: cut at the bound, and empty when a pair repeats an alias or points at one. */
function savedAliases(d: FreshDecisions): { aliases: ReviewControls["analysis"]["aliases"]; omitted: number; invalid: boolean } {
  const all = d.aliases ?? [], aliases = all.slice(0, ALIASES_MAX).map(([alias_id, presented_id]) => ({ alias_id, presented_id,
    kind: parseFindingId(alias_id)!.axis === parseFindingId(presented_id)!.axis ? "same_axis" as const : "cross_axis" as const }))
  const invalid = aliases.some((row, i) => row.alias_id === row.presented_id || aliases.some((other, j) => i !== j
    && (other.alias_id === row.alias_id || other.alias_id === row.presented_id)))
  return { aliases: invalid ? [] : aliases, omitted: Math.max(0, all.length - ALIASES_MAX) + (d.aliases_omitted ?? 0), invalid }
}

/** A row that the config's checks ask for and the plan lacks, or an exclusion no path rule of the config covers, narrows the review. */
function reducedScope(plan: UnitTuple[], exclusions: PlanExclusion[], config: Record<string, unknown>, spec: boolean): boolean {
  const rules = Array.isArray(config.path_rules) ? config.path_rules as { pattern?: unknown; skip_passes?: unknown }[] : []
  return unitRows(plan.map(row => row[1]), config.passes, spec || plan.some(row => row[2] === "spec")).some(needed => !plan.some(row => isDeepStrictEqual(row, needed)))
    || exclusions.some(({ pattern, dimensions }) => !rules.some(rule => rule?.pattern === pattern && Array.isArray(rule.skip_passes) && dimensions.every(value => (rule.skip_passes as unknown[]).includes(value))))
}

/** The plan, settled coverage and explicit analysis decisions are read before sealing; missing inputs degrade, never certify completion. */
export function assembleControls(input: { decisions: FreshDecisions; attempt: string; head: string; identity: Identity; candidate: CandidateRequest;
  name: string; branch: string | null;
  evidence: ReferenceEvidence; resolvedIdentity?: EvidenceIdentity; plan?: UnitTuple[]; planReason?: string; history: HistoryView;
  delta: ReviewControls["analysis"]["delta"]; config: Record<string, unknown>; autonomous: boolean;
  stateDirectory: string; runId: string; coverageSource?: CoverageSource | null }): ReviewControls {
  const d = input.decisions, { aliases, omitted, invalid } = savedAliases(d), reasons: string[] = [], e = input.resolvedIdentity
  if (FRESH_DECISION_KEYS.some(key => key !== "delta_base" && !Object.hasOwn(d, key))) reasons.push("decisions-absent")
  if (d.aliases === undefined || invalid) reasons.push("aliases-absent")
  if (omitted) reasons.push(`aliases-over-bound:${omitted}`)
  const lookup = input.evidence.ok ? readCoverageForSeal(input.stateDirectory, input.evidence.evidence_id, input.coverageSource)
    : { ok: false as const, reason: !input.stateDirectory || input.coverageSource === null ? "coverage-unavailable"
      : input.evidence.reason === "evidence-released" ? "coverage-released" : "coverage-unknown" }
  const required = input.evidence.ok && planEvidence(input.stateDirectory, input.evidence.evidence_id, input.head)
  const checked = required ? acceptedPlan(input.stateDirectory, required.identity.evidence_id) : undefined
  const assessment = lookup.ok && input.evidence.ok ? interpretCoverage(lookup.record, input.plan ?? [], input.evidence.identity,
    { stateDirectory: input.stateDirectory, runId: input.runId }) : null
  if (required && !checked) throw new VerdictError("plan-not-accepted")
  if (checked && (JSON.stringify(checked.unit_plan) !== JSON.stringify(input.plan) || checked.delta_base && checked.delta_base !== d.delta_base)) reasons.push("plan-differs-from-check")
  if (!lookup.ok) reasons.push(lookup.reason)
  if (assessment) reasons.push(...assessment.reasons)
  if (input.planReason) reasons.push(input.planReason)
  if (e && "unavailable" in e.patch) reasons.push(e.patch.unavailable)
  const unit_results: ReviewControls["analysis"]["unit_results"] = (input.plan ?? []).map(tuple => {
    const label = unitLabel(tuple), unit = lookup.ok ? lookup.record.units.find(row => row.unit === label) : undefined
    return { tuple, status: assessment?.covered.has(label) && completedRow(unit, tuple) ? "completed" : "error" }
  })
  const complete = !reasons.length && unit_results.every(row => row.status === "completed")
  return { schema: "controls/5", attempt_id: input.attempt, intent: "fresh", code_head: input.head,
    analysis: { coverage_record: assessment?.projection ?? null, degradation: [...new Set(reasons)], omissions: { aliases: omitted, incomplete_units: 0, coverage_gaps: 0 },
      local_snapshot_id: e?.local_snapshot?.id ?? null, evidence_id: input.evidence.ok ? input.evidence.evidence_id : null,
      mode: input.identity.mode, owner: input.identity.mode === "pr" ? input.identity.owner : null, repo: input.identity.mode === "pr" ? input.identity.repo : input.name,
      pr_number: input.identity.mode === "pr" ? input.identity.pr_number : null, branch: input.identity.mode === "local" ? input.branch : null,
      base_sha: e?.requested_base ?? input.head, observed_head: e?.observed_head ?? input.head,
      dirty: input.identity.mode === "local" ? e?.local_snapshot ? e.local_snapshot.index_tree !== e.local_snapshot.worktree_tree : true : null,
      action: input.candidate.event === "COMMENT" ? "COMMENT_ONLY" : input.candidate.event, event: input.candidate.event,
      reviewability: complete ? "complete" : "partial", autonomous: input.autonomous, delta: input.delta, delta_base: d.delta_base ?? null, scope: d.scope ?? "full",
      coverage_gaps: [], unit_results,
      coverage_complete: complete, sampled: false, reduced_scope: !!input.plan && reducedScope(input.plan, checked?.exclusions ?? [], input.config, !!required && required.spec), coverage_warning: null,
      ledger_condensed: false, ledger_limitation: null,
      history: { source: input.history.history_source, complete: input.history.history_source !== "unavailable",
        disclosures: input.history.history_diagnostic ? [input.history.history_diagnostic.reason] : [] }, aliases },
    presentation: { verdict_claim: "not_converged", converged_opening: candidateConvergedOpening(input.candidate) } }
}
