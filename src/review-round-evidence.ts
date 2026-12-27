import type { ReviewControls } from "./review-controls"
import { isUnitPlan, type LabelCounts, type UnitTuple } from "./review-document-shape"
import type { ReferenceEvidence } from "./review-evidence-binding"
import { parsePassFindingId } from "./review-finding-id"
import { candidateFindingIdentities, findingsShownOnBase } from "./review-markdown"
import type { CandidateRequest } from "./review-payload"

export type RoundCounts = {
  standards: LabelCounts
  spec: LabelCounts
  total: LabelCounts
  actionable_total: number
  by_dimension: Record<UnitTuple[3], LabelCounts>
  origin_available: boolean
  by_origin: { on_base: LabelCounts } | null
}
export type RoundEvidence = {
  ok: true
  identities: ReturnType<typeof candidateFindingIdentities>["identities"]
  counts: RoundCounts
  on_base?: string[]
  full: boolean
  coverage: string[]
}
export type RoundEvidenceFailure = { ok: false; reason: string; ids?: string[]; coverage?: string[] }
const zero = (): LabelCounts => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 })
const tupleKey = (tuple: UnitTuple) => JSON.stringify(tuple)

/** Presented identities and completed planned tuples are the coverage oracle; hidden/unbalanced text cannot establish a clean full round; edits cannot clear prior reasons except re-derived delta ones. */
export function deriveRoundEvidence(input: {
  candidate: CandidateRequest; controls: ReviewControls; plan?: UnitTuple[]; evidence: ReferenceEvidence; round: number; priorCoverage?: string[]; on_base?: string[]
}): RoundEvidence | RoundEvidenceFailure {
  const { candidate, controls, plan, evidence, round } = input, a = controls.analysis
  if (candidate.event !== a.event || candidate.event !== (a.action === "COMMENT_ONLY" ? "COMMENT" : a.action)) {
    return { ok: false, reason: "event-action-mismatch" }
  }
  const scanned = candidateFindingIdentities(candidate)
  if (!scanned.ok) return { ok: false, reason: "unbalanced-markdown" }
  if (scanned.duplicates.length) return { ok: false, reason: "duplicate-finding", ids: scanned.duplicates }
  const counts: RoundCounts = { standards: zero(), spec: zero(), total: zero(), actionable_total: 0,
    by_dimension: { architecture: zero(), correctness: zero(), conventions: zero(), security: zero() }, origin_available: !!input.on_base, by_origin: input.on_base ? { on_base: zero() } : null }
  const marked = input.on_base && findingsShownOnBase(candidate), on_base = input.on_base?.filter(id => marked!.has(id))
  for (const identity of scanned.identities) {
    if (on_base?.includes(identity.finding_id)) counts.by_origin!.on_base[identity.label]++
    counts[identity.axis][identity.label]++
    counts.total[identity.label]++
    counts.by_dimension[identity.dimension][identity.label]++
    if (["blocker", "critical", "major", "minor"].includes(identity.label)) counts.actionable_total++
  }
  const coverage: string[] = [...a.degradation, ...(input.priorCoverage ?? []).filter(reason => !DELTA_INCOMPLETE_REASONS.some(value => value === reason))]
  const validPlan = plan !== undefined && isUnitPlan(plan)
  if (plan === undefined) {
    if (!coverage.includes("plan-invalid") && !coverage.includes("plan-too-large")) coverage.push("plan-absent")
  }
  else if (!validPlan) coverage.push("plan-invalid")
  else if (plan.length === 0) coverage.push("plan-empty")
  const planned = new Set(validPlan ? plan.map(tupleKey) : [])
  const completed = new Set(a.unit_results.filter(row => row.status === "completed").map(row => tupleKey(row.tuple)))
  for (const tuple of validPlan ? plan : []) if (!completed.has(tupleKey(tuple))) coverage.push(`unit-not-completed:${tupleKey(tuple)}`)
  for (const row of a.unit_results) if (!planned.has(tupleKey(row.tuple))) coverage.push(`unplanned-unit:${tupleKey(row.tuple)}`)
  for (const gap of a.coverage_gaps) coverage.push(`coverage-gap:${gap}`)
  if (a.sampled) coverage.push("sampled")
   if (a.reduced_scope) coverage.push("reduced-scope")
   if (a.scope === "delta") coverage.push("delta-scope")
  if (a.coverage_warning !== null) coverage.push(`coverage-warning:${a.coverage_warning}`)
  if (!a.coverage_complete) coverage.push("coverage-incomplete")
  if (a.reviewability !== "complete") coverage.push(`reviewability:${a.reviewability}`)
  if (!evidence.ok) coverage.push(evidence.reason)
  else if (!evidence.complete) coverage.push(evidence.reason ?? "evidence-incomplete")
  for (const identity of scanned.identities) {
    const pass = parsePassFindingId(identity.finding_id)
    const key = pass && tupleKey([pass.pass_style, pass.unit_id, pass.axis, pass.dimension])
    if (!key || !planned.has(key) || !completed.has(key)) {
      coverage.push(`unmapped-finding:${identity.finding_id}${key && !planned.has(key) ? `:missing-tuple:${key}` : ""}`)
    }
  }
   return { ok: true, identities: scanned.identities, counts, ...(on_base ? { on_base } : {}), full: coverage.length === 0, coverage: [...new Set(coverage)] }
 }

export const DELIVERY_SUMMARY_MAX_LENGTH = 170
export const DELTA_INCOMPLETE_REASONS = ["delta-not-admitted", "delta-base-mismatch", "delta-scope-changed", "delta-same-head"] as const
export type DeltaPredecessor = { code_head: string; merge_base: string | null; plan?: UnitTuple[] }
/** A major that was on the base does not count; without a known origin every finding does. */
export const roundCountsClean = ({ total, by_origin }: RoundCounts): boolean => [total.blocker, total.critical, total.major - (by_origin?.on_base.major ?? 0)].every(count => count === 0)

/** Sealed predecessor scope, current certification and analyzed-base lineage precede publication; any missing chain proof withholds completeness, even under forceDelta. */
export function deriveRoundCompletion(input: { full: boolean; coverage: string[]; controls: ReviewControls; evidence: ReferenceEvidence;
  plan?: UnitTuple[]; predecessor: DeltaPredecessor | null; admitted: boolean }): { complete: boolean; coverage: string[] } {
  if (input.full) return { complete: true, coverage: input.coverage }
  const a = input.controls.analysis, coverage = new Set(input.coverage), previous = input.predecessor
  if (a.scope !== "delta") return { complete: false, coverage: [...coverage] }
  if (!input.admitted || !a.delta.available) coverage.add("delta-not-admitted")
  if (!a.delta_base || !previous || a.delta_base !== previous.code_head) coverage.add("delta-base-mismatch")
  if (a.delta_base === input.controls.code_head) coverage.add("delta-same-head")
  const pairs = new Set(previous?.plan?.map(tuple => JSON.stringify(tuple.slice(2))))
  if (previous && (!input.evidence.ok || input.evidence.identity.merge_base !== previous.merge_base || !previous.plan
    || !input.plan || input.plan.some(tuple => !pairs.has(JSON.stringify(tuple.slice(2)))))) coverage.add("delta-scope-changed")
  return { complete: coverage.size === 1 && coverage.has("delta-scope"), coverage: [...coverage] }
}

export function deliverySummary(reasons: string[], complete = false): string {
  if (!reasons.length) return "Full coverage; details in saved coverage."
  if (complete && reasons.length === 1 && reasons[0] === "delta-scope") return "Delta coverage complete; details in saved coverage."
  const counts = new Map<string, number>()
  for (const reason of reasons) {
    const [code, suffix] = reason.split(":"), omitted = code === "aliases-over-bound" || code === "incomplete-units-over-bound"
    counts.set(code, (counts.get(code) ?? 0) + (omitted ? Number(suffix) : 1))
  }
  const pointer = "; details in saved coverage.", entries = [...counts].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
  let summary = `Degraded:${reasons.length}`
  for (const [index, [code, count]] of entries.entries()) {
    const next = `${summary} ${code}=${count}`, omitted = entries.length - index - 1, tail = omitted ? ` +${omitted} codes` : ""
    if (next.length + tail.length + pointer.length > DELIVERY_SUMMARY_MAX_LENGTH - 1) {
      summary += ` +${entries.length - index} codes`; break
    }
    summary = next
  }
  return summary + pointer
}
