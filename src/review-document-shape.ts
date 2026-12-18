import { basename } from "node:path"
import { isDeepStrictEqual } from "node:util"
import yaml from "js-yaml"
import { parseReviewMarker } from "./review-pr"

const AXES = ["standards", "spec"] as const
const DIMENSIONS = ["architecture", "correctness", "conventions", "security"] as const
const LABELS = ["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"] as const
const ORIGINS = ["pr-code", "review-fix"] as const
const PASS_STYLES = ["plain", "v3"] as const
const TIERS = ["production", "tests", "fixtures", "contracts", "config", "docs", "generated_vendor_data"] as const
type Axis = typeof AXES[number]
type Label = typeof LABELS[number]
type Origin = typeof ORIGINS[number]
type Dimension = typeof DIMENSIONS[number]
type PassStyle = typeof PASS_STYLES[number]
type RecordValue = Record<string, unknown>
type Finding = RecordValue & { id: string; axis: Axis; label: Label; origin: Origin; suppressed: boolean }
export type LabelCounts = Record<Label, number>
export type VerdictCounts = Record<Axis, LabelCounts> & { total: LabelCounts; actionable_total: number; by_origin: Record<Origin, Record<Axis, LabelCounts> & { total: LabelCounts }> }
export type DocumentEvidence = { document: RecordValue; counts: VerdictCounts; full: boolean }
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
function finding(value: unknown): Finding {
  const item = mapping(value)
  if (!text(item.id) || !AXES.includes(item.axis as Axis) || !ORIGINS.includes(item.origin as Origin)
    || !LABELS.includes(item.label as Label) || !DIMENSIONS.includes(item.dimension as Dimension)
    || item.pass !== item.dimension || typeof item.suppressed !== "boolean"
    || item.severity !== ({ blocker: 5, critical: 4, major: 3, minor: 2, nitpick: 1, praise: 0, thought: 0, note: 0 }[item.label as Label])
    || !text(item.file) || !integer(item.line_start, 1) || !(item.line_end === null || integer(item.line_end, item.line_start))
    || !text(item.title) || !text(item.body) || !(item.suggestion === null || typeof item.suggestion === "string")
    || typeof item.confidence !== "number" || !Number.isFinite(item.confidence) || item.confidence < 0 || item.confidence > 1
    || !Array.isArray(item.related_to) || !item.related_to.every(text)) return fail("invalid-finding")
  {
    if (!PASS_STYLES.includes(item.pass_style as PassStyle) || !TIERS.includes(item.tier as typeof TIERS[number])
      || (item.title as string).length > 80 || (item.file as string).startsWith("/") || /[\\\0\r\n]/.test(item.file as string)
      || (item.file as string).split("/").some(part => !part || part === "." || part === "..")) return fail("invalid-finding")
  }
  return item as Finding
}
function resultMetadata(value: unknown) {
  const item = mapping(value)
  if (!["completed", "skipped", "error"].includes(item.status as string) || !text(item.reason) || !text(item.summary)) return fail("invalid-coverage")
  return item
}
const reducedStatus = (items: { status: unknown }[]) => items.some(item => item.status === "error") ? "error" : items.some(item => item.status === "completed") ? "completed" : "skipped"
function countFindings(findings: Finding[]): VerdictCounts {
  const counts: VerdictCounts = { ...axisCounts(), actionable_total: 0, by_origin: { "pr-code": axisCounts(), "review-fix": axisCounts() } }
  const ids = new Set<string>()
  for (const item of findings) {
    if (ids.has(item.id)) return fail("duplicate-finding")
    ids.add(item.id)
    if (item.suppressed) continue
    counts[item.axis][item.label]++; counts.total[item.label]++
    counts.by_origin[item.origin][item.axis][item.label]++; counts.by_origin[item.origin].total[item.label]++
    if (["blocker", "critical", "major", "minor"].includes(item.label)) counts.actionable_total++
  }
  return counts
}
function unitContributions(value: RecordValue, findings: Finding[], logs: RecordValue[][], plan?: UnitTuple[]) {
  const [merges, filtered, dedup, edits] = logs
  const presented = new Set(findings.map(item => item.id))
  const removed = new Set(edits.filter(edit => text(edit.operation) && edit.after == null && record(edit.before)
    && edit.before.id === edit.finding_id).map(edit => edit.finding_id))
  const filteredIds = new Set(filtered.map(entry => entry.finding_id))
  const aliases = new Set<unknown>()
  const logged = new Set<unknown>([...filtered, ...dedup].flatMap(entry => [entry.finding_id, entry.into]).filter(text))
  for (const entry of merges) {
    if (!["same_axis", "cross_axis"].includes(entry.kind as string) || !Array.isArray(entry.axes)
      || !entry.axes.every(axis => AXES.includes(axis)) || new Set(entry.axes).size !== entry.axes.length
      || entry.axes.length !== (entry.kind === "same_axis" ? 1 : 2)
      || !Array.isArray(entry.finding_ids) || !entry.finding_ids.length || !entry.finding_ids.every(text)
      || new Set(entry.finding_ids).size !== entry.finding_ids.length
      || !["merged", "singleton", "ambiguous", "distinct"].includes(entry.disposition as string)
      || !text(entry.reason) || !(entry.retained_id === null || text(entry.retained_id))
      || entry.disposition === "merged" && (entry.retained_id === null || !entry.finding_ids.includes(entry.retained_id))) return fail("invalid-unit-contributions")
    for (const id of entry.finding_ids) {
      logged.add(id)
      if (entry.disposition === "merged" && id !== entry.retained_id) aliases.add(id)
    }
    if (entry.retained_id !== null && !presented.has(entry.retained_id as string)
      && !filteredIds.has(entry.retained_id) && !removed.has(entry.retained_id)) return fail("invalid-finding-provenance")
  }
  if ([...aliases].some(id => presented.has(id as string))) return fail("invalid-finding-provenance")
  const allowed = new Set([...presented, ...aliases, ...filteredIds, ...dedup.map(entry => entry.finding_id), ...removed])
  const edited = (item: Finding) => edits.some(edit => text(edit.operation) && edit.finding_id === item.id
    && edit.axis === item.axis && edit.dimension === item.dimension && isDeepStrictEqual(edit.after, item))
  const editIds = new Set(edits.filter(edit => text(edit.operation)).flatMap(edit => [edit.finding_id,
    record(edit.before) ? edit.before.id : undefined, record(edit.after) ? edit.after.id : undefined]).filter(text))
  const seen = new Set<string>()
  const units = Object.entries(value).map(([key, value]) => {
    let tuple: unknown
    try { tuple = JSON.parse(key) } catch { return fail("invalid-unit-contributions") }
    if (!unitTuple(tuple) || key !== JSON.stringify(tuple)) return fail("invalid-unit-contributions")
    const [pass, id, axis, dimension] = tuple
    if (!record(value) || Object.hasOwn(value, "findings") || !["completed", "skipped", "error"].includes(value.status as string)
      || !text(value.reason) || !text(value.summary) || !Array.isArray(value.finding_ids) || !value.finding_ids.every(text)
      || !(text(value.report_id) || value.status !== "completed" && value.report_id === null)
      || !integer(value.attempt, value.status === "completed" ? 1 : 0)
      || value.status !== "completed" && value.finding_ids.length) return fail("invalid-unit-contributions")
    const prefix = { architecture: "arch", correctness: "logic", conventions: "conv", security: "sec" }[dimension]
    for (const findingId of value.finding_ids) {
      const item = findings.find(item => item.id === findingId)
      const stem = `${prefix}-${axis}-${pass}-${id}-`, kind = unitKind(pass, id)!
      if (!allowed.has(findingId) || seen.has(findingId)
        || !findingId.startsWith(stem) || !/^[0-9]{3,}$/.test(findingId.slice(stem.length))
        || item && !edited(item) && (item.axis !== axis || item.dimension !== dimension || item.pass_style !== pass
          || !(item.body as string).startsWith(`[pass:${pass}][unit:${kind}:${id}]`)
          || pass === "v3" && !(item.body as string).startsWith(`[pass:v3][unit:${kind}:${id}][tier:${item.tier}]`))) return fail("invalid-unit-contributions")
      seen.add(findingId)
    }
    return { key, axis, dimension, status: value.status }
  })
  if (plan !== undefined) {
    if (!isUnitPlan(plan)) return fail("invalid-unit-contributions")
    const planned = new Set(plan.map(tuple => JSON.stringify(tuple))), actual = new Set(units.map(unit => unit.key))
    if ([...planned].some(key => !actual.has(key))) return fail("missing-unit-contributions")
    if ([...actual].some(key => !planned.has(key))) return fail("invalid-unit-contributions")
  }
  if (findings.some(item => !seen.has(item.id) && !edited(item))) return fail("invalid-finding-provenance")
  if ([...logged].some(id => typeof id === "string" && /-(plain|v3)-/.test(id) && !seen.has(id) && !editIds.has(id))) return fail("invalid-unit-contributions")
  return units
}

/** Compact offline oracle: presented Findings, disposition logs and explicit ID rows
 * are read before counts or persistence. Row membership and tuple/body provenance
 * replace raw detector copies; missing units are never reconstructed. JSON_SCHEMA
 * merge keys anywhere in unit_results/merge_log reject. Optional plans only reconcile
 * supplied current-head tuples; no plan disables that check, not row validation.
 * Verdict errors close clean-round admission. Persist returns the same first diagnostic
 * as an advisory warning, never a saving/freeze/posting prerequisite. */
export function reviewDocumentEvidence(document: RecordValue, head: string, identity: Identity, plan?: UnitTuple[]): DocumentEvidence {
  const controls = mapping(document.synthesis_controls)
  if (!matchesIdentity(controls, identity) || (controls.code_head ?? controls.head_sha) !== head || !sha(controls.base_sha)) return fail("document-identity-mismatch")
  if (Object.hasOwn(document, "source_findings")) return fail("invalid-document")
  const rawAxes = mapping(document.axis_status), projection = mapping(document.pass_results)
  const context = mapping(document.review_context)
  if (containsMergeKey(document.unit_results) || containsMergeKey(document.merge_log)) return fail("invalid-unit-contributions")
  if (!record(document.unit_results)) return fail("missing-unit-contributions")
  const findings = list(document.findings).map(value => finding(value)), counts = countFindings(findings)
  mapping(document.summary)
  for (const key of ["state_notices", "overflow_log"]) list(document[key])
  for (const value of list(document.inline_comments)) {
    const anchor = mapping(value)
    if (Object.keys(anchor).some(key => !["finding_id", "axis", "dimension", "path", "line", "start_line", "side"].includes(key))
      || !text(anchor.finding_id) || !AXES.includes(anchor.axis as Axis) || !DIMENSIONS.includes(anchor.dimension as Dimension)
      || !text(anchor.path) || !integer(anchor.line, 1) || !["LEFT", "RIGHT"].includes(anchor.side as string)
      || Object.hasOwn(anchor, "start_line") && (!integer(anchor.start_line, 1) || anchor.start_line > anchor.line)) return fail("invalid-document")
  }
  const logs = ["merge_log", "filtered_log", "dedup_log", "edit_history"].map(key => list(document[key]).map(mapping))
  const units = unitContributions(document.unit_results, findings, logs, plan)
  if (!isDeepStrictEqual(Object.keys(rawAxes).sort(), [...AXES].sort())) return fail("invalid-coverage")
  for (const map of [...AXES.map(axis => mapping(rawAxes[axis])), projection]) {
    if (!isDeepStrictEqual(Object.keys(map).sort(), [...DIMENSIONS].sort())) return fail("invalid-coverage")
  }
  const axes = Object.fromEntries(AXES.map(axis => [axis, Object.fromEntries(DIMENSIONS.map(dimension => {
    const item = resultMetadata(mapping(rawAxes[axis])[dimension])
    if (Object.hasOwn(item, "findings")) return fail("invalid-document")
    if (item.status !== reducedStatus(units.filter(unit => unit.axis === axis && unit.dimension === dimension))) return fail("invalid-unit-contributions")
    return [dimension, { status: item.status }]
  }))])) as Record<Axis, Record<Dimension, { status: unknown }>>
  const statuses: string[] = []
  let noErrors = true
  for (const dimension of DIMENSIONS) {
    const contributions = AXES.map(axis => axes[axis][dimension]), status = reducedStatus(contributions)
    const projected = resultMetadata(projection[dimension])
    if (projected.status !== status) return fail("invalid-projection")
    if (Object.hasOwn(projected, "findings")) return fail("invalid-document")
    noErrors &&= contributions.every(item => item.status !== "error")
    statuses.push(status)
  }
  const reviewability = statuses.every(status => status === "completed") ? "complete" : statuses.some(status => status === "completed") ? "partial" : statuses.some(status => status === "error") ? "failed" : "skipped"
  if (document.reviewability !== reviewability) return fail("invalid-coverage")
  if (!["APPROVE", "REQUEST_CHANGES", "COMMENT_ONLY"].includes(document.action as string) || !text(document.action_reasoning)
    || !["converged", "not_converged"].includes(document.verdict as string) || typeof document.overflow !== "boolean"
    || !(document.coverage_warning === null || text(document.coverage_warning)) || typeof document.review_body !== "string" || parseReviewMarker(document.review_body)?.head !== head) return fail("invalid-document")
  const marker = parseReviewMarker(document.review_body)!
  if (marker.path && identity.path && marker.path !== identity.path || marker.round !== undefined && controls.series_round !== undefined && marker.round !== controls.series_round) return fail("document-identity-mismatch")
  const full = reviewability === "complete" && noErrors && document.coverage_warning === null && controls.coverage_complete === true
    && (!Object.hasOwn(context, "coverage_gaps") || Array.isArray(context.coverage_gaps) && context.coverage_gaps.length === 0)
  return { document, counts, full }
}

export function reviewDocumentError(document: unknown, input: DocumentCheckInput): string | undefined {
  try {
    const args = mapping(documentSnapshot(input))
    if (!sha(args.code_head)) return fail("document-identity-mismatch")
    reviewDocumentEvidence(mapping(documentSnapshot(document)), args.code_head, invocationIdentity(input.reviewRoot, args), input.unit_plan)
  } catch (error) { return error instanceof VerdictError ? error.message : "invalid-document" }
}
export function parseReviewCheckpoint(input: Checkpoint): RecordValue {
  const candidates: RecordValue[] = []
  const accept = (source: string, direct = false) => {
    const value: unknown = documentSnapshot(yaml.load(source, { schema: yaml.JSON_SCHEMA }))
    if (record(value) && Object.hasOwn(value, "REVIEW_DOCUMENT")) candidates.push(mapping(value.REVIEW_DOCUMENT))
    else if (direct && record(value) && Object.hasOwn(value, "pass_results")) candidates.push(value)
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
 * No history/input file is read; verdict alone supplies the trusted unit plan. */
export function reviewCheckpointShapeWarnings(checkpoint: Checkpoint, input: Pick<DocumentCheckInput, "reviewRoot" | "code_head">): ReviewDocumentShapeWarning[] {
  try {
    const document = parseReviewCheckpoint(checkpoint), controls = mapping(document.synthesis_controls)
    const repo = typeof controls.repo === "string" ? controls.repo.split("/") : []
    const args = { ...input, ...(controls.pr_number === null ? { pr: null, name: controls.repo, branch: controls.branch ?? controls.code_head ?? controls.head_sha }
      : { pr: controls.pr_number, owner: controls.owner ?? repo[0], name: controls.owner ? controls.repo : repo[1] }) }
    const error = reviewDocumentError(document, args as DocumentCheckInput)
    return error ? [error] : []
  } catch (error) { return [error instanceof VerdictError ? error.message : "invalid-document"] }
}
