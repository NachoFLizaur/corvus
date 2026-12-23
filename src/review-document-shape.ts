import { basename } from "node:path"

export const AXES = ["standards", "spec"] as const
export const DIMENSIONS = ["architecture", "correctness", "conventions", "security"] as const
const LABELS = ["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"] as const
const PASS_STYLES = ["plain", "v3"] as const
type Axis = typeof AXES[number]
type Label = typeof LABELS[number]
type Dimension = typeof DIMENSIONS[number]
type PassStyle = typeof PASS_STYLES[number]
type RecordValue = Record<string, unknown>
export type LabelCounts = Record<Label, number>
export type Identity = ({ mode: "pr"; owner: string; repo: string; pr_number: number } | { mode: "local"; namespace: string }) & { path?: string }
export type UnitTuple = [PassStyle, string, Axis, Dimension]
const integer = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
export class VerdictError extends Error {}
const fail = (reason: string): never => { throw new VerdictError(reason) }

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
/** Invocation identity is checked before history reads. No saved state or config field overrides it. */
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

export function unitKind(pass: string, id: string): string | undefined {
  const kinds: Record<string, string> = pass === "plain" ? { std: "whole_diff", sec: "whole_diff" }
    : { security: "security" }
  return kinds[id] ?? (pass === "v3" ? ({ m: "module", q: "requirement", c: "contract_diff", k: "contract_consumers", b: "boundary", t: "test_area", x: "config_docs", i: "inventory" } as Record<string, string>)[/^([mqckbtxi])[0-9]{3,}$/.exec(id)?.[1] ?? ""] : undefined)
}
/** The rows of a plan follow from its unit ids, the enabled checks and whether there is a Spec source; the whole-scope units always belong to it. The plan write makes them and the seal asks for the same ones. */
export function unitRows(ids: string[], passes: unknown, spec: boolean): UnitTuple[] {
  const named = [...new Set(ids)].filter(id => id !== "security" && unitKind("v3", id)), on = DIMENSIONS.filter(check => (passes as RecordValue | null | undefined)?.[check] !== false)
  const general = on.filter(check => check !== "security"), security = on.filter(check => check === "security")
  const rows = (pass: PassStyle, id: string, axis: Axis, checks: Dimension[]) => checks.map((check): UnitTuple => [pass, id, axis, check])
  return [...rows("plain", "std", "standards", general), ...rows("plain", "sec", "spec", spec || named.some(id => id.startsWith("q")) ? on : []), ...rows("plain", "sec", "standards", security),
    ...rows("v3", "security", "standards", security), ...named.flatMap(id => id.startsWith("q") ? rows("v3", id, "spec", on) : rows("v3", id, "standards", general))]
}
export type UnitPlanIssue = { index: number; field: string; value: unknown; expected: string }
/** Snapshotted tuples are checked in order before metadata writes; the first malformed/duplicate row rejects.
 * Shape errors use meta and index -1 when no row exists; cells use zero-based indexes. No option bypasses validation. */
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
