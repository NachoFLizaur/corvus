import { isUnitPlan, type UnitTuple } from "./review-document-shape"
import { readRunCoverage, type CoverageRecord } from "./review-evidence-coverage"
import { captured } from "./review-evidence-ops"
import { acceptedPlan, pathOf } from "./review-unit-plan"
import { captureRunOwnership, stableEvidenceIdentity } from "./review-evidence-binding"
import type { EvidenceIdentity } from "./review-evidence-identity"
import { isReviewDigest } from "./review-state-io"
export type { CoverageRecord } from "./review-evidence-coverage"

export const UNIT_LABEL_MAX_LENGTH = 128
export const UNIT_PAIR_PATTERN = "^(?:plain/(?:std|sec)|v3/(?:security|[mqckbtxi][0-9]{3,}))$"
const unitPattern = new RegExp(`^(${UNIT_PAIR_PATTERN.slice(1, -1)})(?:#([2-9]|[1-9][0-9]+))?$`)
export const UNIT_COVERAGE_GAPS = ["unavailable", "coordinate-error", "limitation", "not-retrieved"] as const
export const COVERAGE_CERTIFICATION_GAPS = ["capture-evidence-mismatch", "capture-foreign", "capture-unavailable", "capture-primary-mismatch",
  "capture-degraded", "inventory-mismatch", "unplanned-coverage", "superseded-coverage"] as const
export const COVERAGE_CERTIFICATION_PREFIXES = ["view-missing", "view-uncovered", "hunks-uncovered", "records-uncovered"] as const
export type CoverageCertificationGap = typeof COVERAGE_CERTIFICATION_GAPS[number] | `${typeof COVERAGE_CERTIFICATION_PREFIXES[number]}:${string}`
export type CoverageLookup = ReturnType<typeof readRunCoverage> | { ok: false; reason: "coverage-unavailable" }
export type CoverageSource = typeof readRunCoverage
export type SealedUnitCoverage = { label: string; settled_label: string | null; status: CoverageRecord["units"][number]["status"] | "not-in-record";
  gaps: Record<string, number> }
export type SealedViewCoverage = { view: "primary" | "staged"; patch_sha256: string | null; reviewable_files: number; hunks: number;
  covered_hunks: number; uncovered_hunks: number; uncovered_records: number }
export type SealedCoverage = { coverage_id: string; units: SealedUnitCoverage[]; views: SealedViewCoverage[] }

export function unitLabel(tuple: UnitTuple, attempt = 1): string {
  const label = tuple.slice(0, 2).join("/") + (attempt === 1 ? "" : `#${attempt}`)
  if (!isUnitPlan([tuple]) || !Number.isSafeInteger(attempt) || attempt < 1 || label.length > UNIT_LABEL_MAX_LENGTH) throw new TypeError("Invalid unit label")
  return label
}

export function parseUnitLabel(value: unknown): { label: string; attempt: number; pass_style: UnitTuple[0]; unit_id: string } | null {
  if (typeof value !== "string" || value.length > UNIT_LABEL_MAX_LENGTH) return null
  const match = unitPattern.exec(value)
  if (!match || match[0] !== value) return null
  const [pass, unit_id] = match[1].split("/"), attempt = match[2] === undefined ? 1 : Number(match[2])
  return Number.isSafeInteger(attempt) ? { label: match[1], attempt, pass_style: pass as UnitTuple[0], unit_id } : null
}

// The live bound session's agent is checked against pair routing before sealing; mismatch withholds every tuple, without a bypass.
function settledIdentityMatches(unit: CoverageRecord["units"][number], pair: NonNullable<ReturnType<typeof parseUnitLabel>>): boolean {
  const specialist = pair.pass_style === "plain" ? pair.unit_id === "sec" : pair.unit_id === "security" || pair.unit_id.startsWith("q")
  const agent = specialist ? "security-reviewer" : "pr-code-reviewer"
  return unit.sessions.some(session => session.session === unit.settled_session && session.agent === agent && session.status === "covered")
}

export function readCoverageForSeal(stateDirectory: string, evidenceId: string, source: CoverageSource | null = readRunCoverage): CoverageLookup {
  return stateDirectory && source ? source(stateDirectory, evidenceId) : { ok: false, reason: "coverage-unavailable" }
}

const object = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v)
const shape = (v: unknown, keys: string): v is Record<string, unknown> => object(v) && Object.keys(v).sort().join(",") === keys.split(",").sort().join(",")
const count = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

/** Only the saved projection is validated here; the source reader owns record integrity and its opaque identifier. */
export function validSealedCoverage(value: unknown): value is SealedCoverage {
  if (!shape(value, "coverage_id,units,views") || typeof value.coverage_id !== "string" || !value.coverage_id
    || !Array.isArray(value.units) || !Array.isArray(value.views)) return false
  const labels = new Set<string>()
  for (const row of value.units) {
    if (!shape(row, "label,settled_label,status,gaps")) return false
    const parsed = parseUnitLabel(row.label), settled = parseUnitLabel(row.settled_label)
    if (!parsed || parsed.attempt !== 1 || labels.has(parsed.label) || !object(row.gaps)
      || Object.entries(row.gaps).some(([reason, n]) => !UNIT_COVERAGE_GAPS.includes(reason as typeof UNIT_COVERAGE_GAPS[number]) || !count(n))) return false
    if (row.status === "not-in-record" ? row.settled_label !== null : !["covered", "gaps", "no-delivery"].includes(row.status as string)
      || !settled || settled.label !== parsed.label) return false
    labels.add(parsed.label)
  }
  return value.views.every(row => shape(row, "view,patch_sha256,reviewable_files,hunks,covered_hunks,uncovered_hunks,uncovered_records")
    && (row.view === "primary" || row.view === "staged") && (row.patch_sha256 === null || isReviewDigest(row.patch_sha256))
    && [row.reviewable_files, row.hunks, row.covered_hunks, row.uncovered_hunks, row.uncovered_records].every(count)
    && count(row.covered_hunks) && count(row.uncovered_hunks) && count(row.hunks)
    && row.covered_hunks + row.uncovered_hunks === row.hunks)
}

/** Highest pair labels and the dispatched session precede sealing; unused assignments cannot establish plan completeness or inflate a narrow union. */
export function interpretCoverage(record: CoverageRecord, plan: UnitTuple[], evidence: EvidenceIdentity,
  context: { stateDirectory: string; runId: string }): { projection: SealedCoverage; covered: Set<string>; reasons: string[] } {
  const selected = new Map<string, { attempt: number; unit: CoverageRecord["units"][number] }>(), gaps: CoverageCertificationGap[] = [], reasons: string[] = []
  const planned = [...new Set(plan.map(tuple => unitLabel(tuple)))], covered = new Set<string>(), used = new Set<CoverageRecord["units"][number]>()
  const currentPlan = acceptedPlan(context.stateDirectory, evidence.evidence_id)
  const filesChecked = currentPlan?.unit_plan.some(tuple => tuple[1] === "std" && tuple[2] === "standards")
  const named = new Set(Object.values(currentPlan?.assigned ?? {}).flat().flatMap(group => group.coordinates.map(coordinate => group.capture + pathOf(coordinate))))
  for (const unit of record.units) {
    const pair = parseUnitLabel(unit.unit)
    if (pair && (selected.get(pair.label)?.attempt ?? 0) < pair.attempt) selected.set(pair.label, { attempt: pair.attempt, unit })
  }
  const units: SealedUnitCoverage[] = planned.map(label => {
    const latest = selected.get(label)?.unit, assigned = currentPlan?.assigned[parseUnitLabel(label)!.unit_id]
    const unit = assigned && JSON.stringify(assigned) !== JSON.stringify(latest?.assigned) ? undefined : latest
    if (unit?.status === "covered" && settledIdentityMatches(unit, parseUnitLabel(label)!)) { covered.add(label); used.add(unit) }
    else {
      const dominant = UNIT_COVERAGE_GAPS.reduce<typeof UNIT_COVERAGE_GAPS[number]>((best, reason) =>
        (unit?.gaps[reason] ?? 0) > (unit?.gaps[best] ?? 0) ? reason : best, UNIT_COVERAGE_GAPS[0])
      const reason = !unit ? "not-in-record" : unit.status === "covered" ? "identity-mismatch" : unit.status === "no-delivery" ? "no-delivery"
        : (unit.gaps[dominant] ?? 0) > 0 ? dominant : "not-retrieved"
      reasons.push(`unit-not-covered:${label}:${reason}`)
    }
    return { label, settled_label: unit?.unit ?? null, status: unit?.status ?? "not-in-record", gaps: unit ? { ...unit.gaps } : {} }
  })
  const plannedWholeScope = record.captures.every(capture => [...used].some(unit =>
    unit.assigned.some(group => group.capture === capture.capture && group.coordinates.includes("#*"))))
  if (covered.size === planned.length && !plannedWholeScope && !filesChecked) for (const unit of record.units) if (unit.status === "covered" && !used.has(unit)) {
    const pair = parseUnitLabel(unit.unit), latest = pair && selected.get(pair.label)
    gaps.push(latest && latest.unit !== unit ? "superseded-coverage" : "unplanned-coverage")
  }
  const primaryPatch = stableEvidenceIdentity(evidence).patch
  const views: SealedViewCoverage[] = record.captures.map(capture => {
    const ownership = captureRunOwnership(context.stateDirectory, context.runId, capture.capture)
    if (capture.evidence_id !== evidence.evidence_id) gaps.push("capture-evidence-mismatch")
    if (!ownership.ok) gaps.push(ownership.reason === "evidence-run-mismatch" ? "capture-foreign" : "capture-unavailable")
    let patch_sha256: string | null = null
    if (capture.view === "primary") {
      if (!("id" in evidence.patch) || capture.capture !== evidence.patch.id) gaps.push("capture-primary-mismatch")
      if (primaryPatch.available) patch_sha256 = primaryPatch.sha256
      if (!("unavailable" in evidence.patch) && (capture.reviewable_files !== evidence.patch.reviewable_files || capture.hunks !== evidence.patch.hunks)) gaps.push("inventory-mismatch")
    } else if (ownership.ok) {
      const staged = captured(context.stateDirectory, capture.capture)
      if ("ok" in staged) gaps.push("capture-unavailable")
      else patch_sha256 = staged.manifest.sha256
    }
    if (capture.source !== "git-objects") gaps.push("capture-degraded")
    // The plan check names every staged file that differs from disk, so an unnamed one was read in the primary view.
    const readOnDisk = filesChecked && capture.view === "staged" && capture.uncovered.every(row => row.reason === "not-covered" && ![pathOf(row.coordinate), ""].some(path => named.has(capture.capture + path)))
    if (capture.uncovered_hunks && !readOnDisk) gaps.push(`hunks-uncovered:${capture.uncovered_hunks}`)
    if (capture.uncovered_records && !readOnDisk) gaps.push(`records-uncovered:${capture.uncovered_records}`)
    if ((capture.uncovered_hunks || capture.uncovered_records) && !readOnDisk) gaps.push(`view-uncovered:${capture.view}`)
    return { view: capture.view, patch_sha256, reviewable_files: capture.reviewable_files, hunks: capture.hunks,
      covered_hunks: capture.covered_hunks, uncovered_hunks: capture.uncovered_hunks, uncovered_records: capture.uncovered_records }
  })
  const required = ["primary", ...(evidence.local_snapshot && evidence.local_snapshot.index_tree !== evidence.local_snapshot.worktree_tree ? ["staged"] : [])]
  for (const view of required) if (!views.some(row => row.view === view)) gaps.push(`view-missing:${view}`)
  return { projection: { coverage_id: record.coverage_id, units, views }, covered,
    reasons: [...new Set([...gaps.map(gap => `coverage-incomplete:${gap}`), ...reasons])] }
}
