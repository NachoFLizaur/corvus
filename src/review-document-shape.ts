import { basename } from "node:path"
import yaml from "js-yaml"
import { parseReviewMarker } from "./review-pr"
import { measure, type CandidateRequest } from "./review-payload"
import { parseFindingIdentityPrefix, parsePassFindingId } from "./review-finding-id"
import { unfencedLines } from "./review-presentation"

const AXES = ["standards", "spec"] as const
const DIMENSIONS = ["architecture", "correctness", "conventions", "security"] as const
const LABELS = ["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"] as const
const ORIGINS = ["pr-code", "review-fix"] as const
const PASS_STYLES = ["plain", "v3"] as const
type Axis = typeof AXES[number]
type Label = typeof LABELS[number]
type Origin = typeof ORIGINS[number]
type Dimension = typeof DIMENSIONS[number]
type PassStyle = typeof PASS_STYLES[number]
type RecordValue = Record<string, unknown>
export type LabelCounts = Record<Label, number>
export type VerdictCounts = Record<Axis, LabelCounts> & { total: LabelCounts; actionable_total: number; origin_available: false; by_origin: Record<Origin, Record<Axis, LabelCounts> & { total: LabelCounts }> }
export type DocumentEvidence = { document: RecordValue; counts: VerdictCounts; full: boolean; reviewability: string }
export type Identity = ({ mode: "pr"; owner: string; repo: string; pr_number: number } | { mode: "local"; namespace: string }) & { path?: string }
export type UnitTuple = [PassStyle, string, Axis, Dimension]
export type DocumentCheckInput = { reviewRoot: string; code_head: string; owner?: string; name?: string; pr?: number | null; branch?: string; unit_plan?: UnitTuple[] }
export type ReviewDocumentShapeWarning = string
type Checkpoint = { sections: { heading: string; body: string }[]; frontmatterYaml: string | null }
const record = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value)
const integer = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const sha = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{40}$/.test(value)
export class VerdictError extends Error {}
const fail = (reason: string): never => { throw new VerdictError(reason) }
const mapping = (value: unknown): RecordValue => record(value) ? value : fail("invalid-document")
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : fail("invalid-document")
const zero = (): LabelCounts => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0 })
const axisCounts = () => ({ standards: zero(), spec: zero(), total: zero() })

/** Snapshot JSON descriptors before validation; accessors/cycles reject without a bypass. */
export function documentSnapshot(value: unknown, ancestors = new Set<object>()): unknown {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value
  if (typeof value === "number" && Number.isFinite(value)) return value
  if (typeof value !== "object" || ancestors.has(value) || Object.getOwnPropertySymbols(value).length) return fail("invalid-arguments")
  if (!Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return fail("invalid-arguments")
  const keys = Object.keys(value)
  if (Array.isArray(value) && (keys.length !== value.length || keys.some((key, i) => key !== String(i)))) return fail("invalid-arguments")
  ancestors.add(value)
  const entries = keys.map(key => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    if (!("value" in descriptor)) return fail("invalid-arguments")
    return [key, documentSnapshot(descriptor.value, ancestors)] as const
  })
  ancestors.delete(value)
  return Array.isArray(value) ? entries.map(([, item]) => item) : Object.fromEntries(entries)
}

/** Repo spelling and branch/head are read before path I/O. Invalid inputs reject;
 * every non-slug character becomes one hyphen. No override disables derivation;
 * filesystem containment remains the caller's separate oracle. */
export function localReviewNamespace(repo: string, branch: string): string {
  if (typeof repo !== "string" || !/^[A-Za-z0-9._-]{1,100}$/.test(repo) || /[\r\n]/.test(repo)
    || repo === "." || repo === ".." || typeof branch !== "string" || branch.length === 0) throw new Error("invalid-review-identity")
  return `local__${repo}__${branch.replace(/[^A-Za-z0-9._-]/g, "-")}`
}
export function matchesIdentity(value: RecordValue, identity: Identity): boolean {
  if (identity.mode === "local") {
    if (value.mode !== "local" || value.pr_number !== null || typeof value.repo !== "string") return false
    const branch = value.branch === null ? value.code_head ?? value.head_sha : value.branch
    if (typeof branch !== "string") return false
    try { return localReviewNamespace(value.repo, branch) === identity.namespace } catch { return false }
  }
  return (value.repo === `${identity.owner}/${identity.repo}` || (value.owner === identity.owner && value.repo === identity.repo)) && value.pr_number === identity.pr_number
}
export function identityFromRoot(root: string): Identity {
  const namespace = basename(root)
  const local = /^local__([A-Za-z0-9._-]{1,100})__([A-Za-z0-9._-]+)$/.exec(namespace)
  if (local && local[0] === namespace && ![".", ".."].includes(local[1])) return { mode: "local", namespace }
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,37}[A-Za-z0-9])?)__([A-Za-z0-9._-]{1,100})__pr([1-9][0-9]*)$/.exec(namespace)
  if (!match || match[0] !== namespace || [".", ".."].includes(match[2]) || !integer(Number(match[3]), 1)) return fail("invalid-review-identity")
  return { mode: "pr", owner: match[1], repo: match[2], pr_number: Number(match[3]) }
}
/** Invocation identity is checked before document/history reads. No document or config field overrides it. */
export function invocationIdentity(root: string, args: RecordValue): Identity {
  const name = basename(root)
  if (!/^(?:pr[1-9][0-9]*|local-.+)$/.test(name)) return identityFromRoot(root)
  const path = root.includes(".corvus/") ? root.slice(root.indexOf(".corvus/")) : undefined
  if (args.pr === null && typeof args.name === "string" && typeof args.branch === "string") {
    if (name !== `local-${args.branch.replace(/[^A-Za-z0-9._-]/g, "-")}`) return fail("invalid-review-identity")
    return { mode: "local", namespace: localReviewNamespace(args.name, args.branch), path }
  }
  if (!integer(args.pr, 1) || name !== `pr${args.pr}` || typeof args.owner !== "string" || typeof args.name !== "string") return fail("invalid-review-identity")
  return { ...identityFromRoot(`${args.owner}__${args.name}__pr${args.pr}`), path }
}

function containsMergeKey(value: unknown): boolean {
  const pending = [value], seen = new Set<object>()
  while (pending.length) {
    const item = pending.pop()
    if (item === null || typeof item !== "object" || seen.has(item)) continue
    seen.add(item)
    if (!Array.isArray(item) && Object.hasOwn(item, "<<")) return true
    for (const child of Object.values(item)) pending.push(child)
  }
  return false
}
function unitKind(pass: string, id: string): string | undefined {
  const kinds: Record<string, string> = pass === "plain" ? { std: "whole_diff", sec: "whole_diff" }
    : { security: "security" }
  return kinds[id] ?? (pass === "v3" ? ({ m: "module", q: "requirement", c: "contract_diff", k: "contract_consumers", b: "boundary", t: "test_area", x: "config_docs", i: "inventory" } as Record<string, string>)[/^([mqckbtxi])[0-9]{3,}$/.exec(id)?.[1] ?? ""] : undefined)
}
function unitTuple(value: unknown): value is UnitTuple {
  return Array.isArray(value) && value.length === 4 && PASS_STYLES.includes(value[0]) && text(value[1])
    && !!unitKind(value[0], value[1]) && AXES.includes(value[2]) && DIMENSIONS.includes(value[3])
}
export type UnitPlanIssue = { index: number; field: string; value: unknown; expected: string }
/** Snapshotted tuples are inspected in order before metadata writes or head
 * reconciliation. The first malformed/duplicate row rejects; no option bypasses
 * row validation. An absent optional plan disables only reconciliation. Shape
 * errors use meta and index -1 when no row exists; cells use zero-based indexes. */
export function unitPlanIssue(value: unknown): UnitPlanIssue | undefined {
  if (!Array.isArray(value)) return { index: -1, field: "meta", value: value ?? null, expected: "unit_plan must be an array of four-entry tuples" }
  const seen = new Set<string>()
  for (const [index, row] of value.entries()) {
    if (!Array.isArray(row) || row.length !== 4) return { index, field: "meta", value: row, expected: "unit_plan row must be [pass_style, unit_id, axis, dimension]" }
    const hints = ["plain | v3", row[0] === "plain" ? "std | sec" : "m/q/c/k/b/t/x/i plus 3+ digits, or security", "standards | spec", DIMENSIONS.join(" | ")]
    const valid = [PASS_STYLES.includes(row[0]), text(row[1]) && !!unitKind(row[0], row[1]), AXES.includes(row[2]), DIMENSIONS.includes(row[3])]
    const cell = valid.indexOf(false)
    if (cell !== -1) return { index, field: `unit_plan[${index}][${cell}]`, value: row[cell], expected: hints[cell] }
    const key = JSON.stringify(row)
    if (seen.has(key)) return { index, field: "meta", value: row, expected: "unit_plan tuples must be unique" }
    seen.add(key)
  }
}
export function isUnitPlan(value: unknown): value is UnitTuple[] {
  return unitPlanIssue(value) === undefined
}
const reducedStatus = (items: { status: unknown }[]) => items.some(item => item.status === "error") ? "error" : items.some(item => item.status === "completed") ? "completed" : "skipped"

/** Required control values are read before identity/marker comparison. Missing or
 * malformed fields reject as document errors, not candidate faults; neither a
 * missing snapshot nor coverage_complete:false disables this shape check. */
function requiredControls(document: RecordValue): RecordValue {
  const controls = mapping(document.synthesis_controls)
  const head = controls.code_head ?? controls.head_sha
  if (!sha(head) || !sha(controls.base_sha)
    || !integer(controls.series_round, 1) || typeof controls.coverage_complete !== "boolean"
    || typeof controls.candidate_sha256 !== "string" || controls.candidate_sha256.length !== 64 || !/^[a-f0-9]{64}$/.test(controls.candidate_sha256)) return fail("invalid-document")
  try {
    if (controls.pr_number === null) {
      if (controls.mode !== "local" || typeof controls.repo !== "string") return fail("invalid-document")
      const branch = controls.branch === null ? head : controls.branch
      if (typeof branch !== "string") return fail("invalid-document")
      localReviewNamespace(controls.repo, branch)
    } else {
      if (!integer(controls.pr_number, 1) || typeof controls.repo !== "string") return fail("invalid-document")
      if (controls.owner === undefined && controls.repo.split("/").length !== 2) return fail("invalid-document")
      const [owner, repo] = controls.owner === undefined ? controls.repo.split("/") : [controls.owner, controls.repo]
      if (typeof owner !== "string" || typeof repo !== "string") return fail("invalid-document")
      identityFromRoot(`${owner}__${repo}__pr${controls.pr_number}`)
    }
  } catch { return fail("invalid-document") }
  return controls
}

/** Document-only oracle, also used before persistence. Identity, controls and unit
 * status rows are inspected before any verdict write. Unknown presentation fields
 * are ignored. Merge keys reject within unit_results; an optional plan reconciles
 * tuple sets but never reconstructs rows. Missing plans or incomplete projections
 * prevent full coverage. Save warnings are advisory, not gates. */
function controlDocument(document: RecordValue, head: string, identity: Identity, plan?: UnitTuple[]) {
  const controls = requiredControls(document), context = mapping(document.review_context)
  if (!matchesIdentity(controls, identity) || (controls.code_head ?? controls.head_sha) !== head) return fail("document-identity-mismatch")
  if (!record(context.delta) || typeof context.delta.available !== "boolean"
    || !Array.isArray(context.coverage_gaps) || !context.coverage_gaps.every(text)
    || !(document.coverage_warning === null || text(document.coverage_warning))
    || !["APPROVE", "REQUEST_CHANGES", "COMMENT_ONLY"].includes(document.action as string)
    || !["converged", "not_converged"].includes(document.verdict as string)) return fail("invalid-document")
  if (containsMergeKey(document.unit_results)) return fail("invalid-unit-contributions")
  if (!record(document.unit_results)) return fail("missing-unit-contributions")
  const units = Object.entries(document.unit_results).map(([key, value]) => {
    let tuple: unknown
    try { tuple = JSON.parse(key) } catch { return fail("invalid-unit-contributions") }
    if (!unitTuple(tuple) || key !== JSON.stringify(tuple) || !record(value)
      || !["completed", "error", "skipped"].includes(value.status as string) || !text(value.reason)) return fail("invalid-unit-contributions")
    return { key, axis: tuple[2], dimension: tuple[3], status: value.status }
  })
  if (plan !== undefined) {
    if (!isUnitPlan(plan)) return fail("invalid-unit-contributions")
    const planned = new Set(plan.map(tuple => JSON.stringify(tuple))), actual = new Set(units.map(unit => unit.key))
    if ([...planned].some(key => !actual.has(key))) return fail("missing-unit-contributions")
    if ([...actual].some(key => !planned.has(key))) return fail("invalid-unit-contributions")
  }
  const statuses = DIMENSIONS.map(dimension => reducedStatus(AXES.map(axis => ({ status: reducedStatus(units.filter(unit => unit.axis === axis && unit.dimension === dimension)) }))))
  const reviewability = statuses.every(status => status === "completed") ? "complete" : statuses.some(status => status === "completed") ? "partial" : statuses.some(status => status === "error") ? "failed" : "skipped"
  const full = plan !== undefined && reviewability === "complete" && units.every(unit => unit.status === "completed") && context.coverage_gaps.length === 0
    && document.coverage_warning === null && controls.coverage_complete === true
  return { controls, units, reviewability, full }
}

/** Candidate schema and column-zero identities are read before counting. A single
 * ID anywhere across body/comments counts once and a repeated ID rejects. IDs
 * must agree with their axis/dimension tags; indexes/quoted mentions do not match.
 * Candidates carry no origin field: origin_available is false and compatibility
 * by_origin groups stay zero rather than inferring origin from prose. */
export function candidateFindingCounts(candidate: unknown): VerdictCounts {
  const result = measure(candidate)
  if ("reason" in result) return fail("invalid-candidate")
  const request = candidate as CandidateRequest
  const counts: VerdictCounts = { ...axisCounts(), actionable_total: 0, origin_available: false, by_origin: { "pr-code": axisCounts(), "review-fix": axisCounts() } }
  const seen = new Set<string>()
  for (const body of [request.body, ...request.comments.map(comment => comment.body)]) for (const line of unfencedLines(body)) {
    const item = parseFindingIdentityPrefix(line)
    if (!item) continue
    if (seen.has(item.finding_id)) return fail("duplicate-finding")
    seen.add(item.finding_id)
    const identity = parsePassFindingId(item.finding_id)
    if (!identity || identity.axis !== item.axis || identity.dimension !== item.dimension) return fail("invalid-finding-provenance")
    counts[item.axis][item.label]++; counts.total[item.label]++
    if (["blocker", "critical", "major", "minor"].includes(item.label)) counts.actionable_total++
  }
  return counts
}

/** Round oracle: the control document and pre-fit head candidate are read before
 * counts/convergence. Commit, marker and snapshot SHA bind presentation to controls;
 * decoded-only callers use the canonical digest. Each pass ID needs a completed
 * owning tuple. Missing/invalid evidence
 * closes history admission. No action/config flag bypasses these checks. */
function candidateControls(controls: RecordValue, head: string, identity: Identity, candidate: unknown, candidateSha256?: string): void {
  const request = record(candidate) ? candidate : fail("invalid-candidate")
  const marker = typeof request.body === "string" ? parseReviewMarker(request.body) : undefined
  if (request.commit_id !== head || !marker || marker.head !== head || marker.round !== controls.series_round
    || marker.path && identity.path && marker.path !== identity.path) return fail("invalid-candidate")
  const measured = measure(candidate)
  if ("reason" in measured || controls.candidate_sha256 !== (candidateSha256 ?? measured.sha256)) return fail("invalid-candidate")
}

export function reviewDocumentEvidence(document: RecordValue, head: string, identity: Identity, candidate: unknown, plan?: UnitTuple[], candidateSha256?: string): DocumentEvidence {
  const { controls, units, reviewability, full } = controlDocument(document, head, identity, plan)
  candidateControls(controls, head, identity, candidate, candidateSha256)
  const counts = candidateFindingCounts(candidate), request = candidate as CandidateRequest
  for (const body of [request.body, ...request.comments.map(comment => comment.body)]) for (const line of unfencedLines(body)) {
    const item = parseFindingIdentityPrefix(line)
    if (!item) continue
    const id = parsePassFindingId(item.finding_id)!
    if (!units.some(unit => unit.key === JSON.stringify([id.pass_style, id.unit_id, id.axis, id.dimension]) && unit.status === "completed")) return fail("invalid-finding-provenance")
  }
  return { document, counts, full, reviewability }
}

export function reviewDocumentError(document: unknown, input: DocumentCheckInput): string | undefined {
  try {
    const args = mapping(documentSnapshot(input))
    if (!sha(args.code_head)) return fail("document-identity-mismatch")
    controlDocument(mapping(documentSnapshot(document)), args.code_head, invocationIdentity(input.reviewRoot, args), input.unit_plan)
  } catch (error) { return error instanceof VerdictError ? error.message : "invalid-document" }
}
export function parseReviewCheckpoint(input: Checkpoint): RecordValue {
  const candidates: RecordValue[] = []
  const accept = (source: string, direct = false) => {
    const value: unknown = documentSnapshot(yaml.load(source, { schema: yaml.JSON_SCHEMA }))
    if (record(value) && Object.hasOwn(value, "REVIEW_DOCUMENT")) candidates.push(mapping(value.REVIEW_DOCUMENT))
    else if (direct && record(value) && Object.hasOwn(value, "synthesis_controls")) candidates.push(value)
  }
  if (input.frontmatterYaml !== null) accept(input.frontmatterYaml, true)
  for (const section of input.sections) {
    let fence: { marker: string; length: number; yaml: boolean; lines: string[] } | undefined
    for (const line of section.body.split("\n")) {
      const marker = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
      if (!fence && marker) fence = { marker: marker[1][0], length: marker[1].length, yaml: /^(yaml|yml)$/i.test(marker[2].trim()), lines: [] }
      else if (fence && marker && marker[1][0] === fence.marker && marker[1].length >= fence.length && !marker[2].trim()) {
        if (fence.yaml) accept(fence.lines.join("\n"), section.heading === "REVIEW_DOCUMENT")
        fence = undefined
      } else if (fence) fence.lines.push(line)
    }
  }
  if (candidates.length !== 1) return fail(candidates.length ? "ambiguous-document" : "invalid-document")
  return candidates[0]
}

/** Document writers validate formatted checkpoint values before mutation. Their
 * head/path are the oracle; namespace identity is inferred from the document only
 * where persist lacks invocation owner/repo fields. This is advisory, not identity
 * admission. Unparseable/missing checkpoint shapes also yield advisory diagnostics.
 * No history/input file is read; verdict alone supplies the trusted unit plan.
 * An optional already-read head candidate checks marker/digest binding after valid
 * controls. Absence skips that advisory comparison, never required-field checks. */
export function reviewCheckpointShapeWarnings(checkpoint: Checkpoint, input: Pick<DocumentCheckInput, "reviewRoot" | "code_head">, candidate?: unknown, candidateSha256?: string): ReviewDocumentShapeWarning[] {
  try {
    const document = parseReviewCheckpoint(checkpoint), controls = requiredControls(document)
    const repo = typeof controls.repo === "string" ? controls.repo.split("/") : []
    const args = { ...input, ...(controls.pr_number === null ? { pr: null, name: controls.repo, branch: controls.branch ?? controls.code_head ?? controls.head_sha }
      : { pr: controls.pr_number, owner: controls.owner ?? repo[0], name: controls.owner ? controls.repo : repo[1] }) }
    const error = reviewDocumentError(document, args as DocumentCheckInput)
    if (error) return [error === "document-identity-mismatch" || error === "invalid-review-identity" ? "invalid-document" : error]
    if (candidate !== undefined) candidateControls(controls, input.code_head, invocationIdentity(input.reviewRoot, args), candidate, candidateSha256)
    return []
  } catch (error) { return [error instanceof VerdictError && error.message !== "invalid-review-identity" ? error.message : "invalid-document"] }
}
