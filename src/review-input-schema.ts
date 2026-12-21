import { validateEvidenceKey } from "./review-evidence-identity"

export const REVIEW_INPUT_SCHEMA = "review-input/1"
export const REVIEW_INPUT_MAX_BYTES = 65_536
export const INPUT_CEILING_GAP = "input-ceiling-reached"
export type InputFieldSize = { field: string; bytes: number }

export type ReviewInputValidation = { ok: true } | { ok: false; pointer: string; reason: string; expected?: string }
export type ReviewInputAudit = { ok: true; bytes: number }
  | { ok: false; reason: string; pointer?: string; bytes?: number; limit?: number; largest_fields?: InputFieldSize[] }
export type EvidenceReference = { evidence_id: string }

export function validateEvidenceReference(value: unknown): value is EvidenceReference {
  if (!value || typeof value !== "object" || ![Object.prototype, null].includes(Object.getPrototypeOf(value)) || Object.getOwnPropertySymbols(value).length
    || Object.getOwnPropertyNames(value).join(",") !== "evidence_id") return false
  const field = Object.getOwnPropertyDescriptor(value, "evidence_id")
  return !!field && "value" in field && field.enumerable === true && typeof field.value === "string" && /^[a-f0-9]{64}$/.exec(field.value)?.[0] === field.value
}

type Rule = {
  kind: "enum" | "string" | "pr-number" | "evidence" | "description" | "issues" | "checks" | "flags" | "strings" | "facts"
  required?: boolean
  values?: readonly string[]
  min?: number
  max?: number
  nullable?: boolean
  controls?: boolean
  records?: boolean
}

export const REVIEW_INPUT_FIELDS = {
  schema: { kind: "enum", required: true, values: [REVIEW_INPUT_SCHEMA] },
  mode: { kind: "enum", required: true, values: ["pr", "local"] },
  repo: { kind: "string", required: true, min: 1, max: 140, controls: false },
  pr_number: { kind: "pr-number", required: true },
  pr_url: { kind: "string", max: 300, nullable: true },
  evidence: { kind: "evidence", required: true },
  description: { kind: "description", required: true },
  ci_status: { kind: "enum", values: ["pass", "fail", "pending", "none"] },
  ci_checks: { kind: "checks", max: 200 },
  flags: { kind: "flags", max: 32 },
  elevated_security_paths: { kind: "strings", max: 2_000 },
  open_questions: { kind: "strings", max: 2_000 },
  gaps: { kind: "strings", max: 2_000 },
  linked_issues_detail: { kind: "issues" },
  conventions: { kind: "facts" },
  test_coverage: { kind: "facts" },
  dependency_graph: { kind: "facts" },
  dependency_advisories: { kind: "facts" },
  custom_rules: { kind: "facts" },
  ci_failure_analysis: { kind: "facts" },
  related_prs: { kind: "facts" },
  prior_review: { kind: "facts" },
  delta: { kind: "facts" },
  verified_facts: { kind: "facts" },
  file_notes: { kind: "facts", records: true },
} as const satisfies Record<string, Rule>

const KEY = /^[a-z][a-z0-9_]{0,63}$/
const TRANSPORT_KEYS = new Set(["patch", "patches", "diff", "diffs", "diff_hunks", "hunks", "hunk", "hunk_lines", "hunk_text"])
const pointerOf = (parent: string, key: string): string => `${parent}/${key.replace(/~/g, "~0").replace(/\//g, "~1")}`
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)

class InputIssue extends Error {
  constructor(readonly pointer: string, reason: string, readonly expected?: string) { super(reason) }
}

function requireValue(valid: boolean, pointer: string, reason: string, expected?: string): asserts valid {
  if (!valid) throw new InputIssue(pointer, reason, expected)
}

function jsonData(value: unknown, pointer: string, ancestors = new Set<object>()): void {
  if (value === null || typeof value === "string" || typeof value === "boolean" || (typeof value === "number" && Number.isFinite(value))) return
  requireValue(typeof value === "object" && !ancestors.has(value), pointer, "invalid-json", "acyclic JSON data")
  const array = Array.isArray(value)
  requireValue(array || Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null, pointer, "invalid-json", "plain JSON object")
  requireValue(Object.getOwnPropertySymbols(value).length === 0, pointer, "invalid-json", "string keys")
  const keys = Object.getOwnPropertyNames(value).filter(key => !array || key !== "length")
  requireValue(!array || (keys.length === value.length && keys.every((key, index) => key === String(index))), pointer, "invalid-json", "dense JSON array")
  ancestors.add(value)
  for (const key of keys) {
    const descriptor = Object.getOwnPropertyDescriptor(value, key)!
    requireValue("value" in descriptor && descriptor.enumerable === true, pointerOf(pointer, key), "invalid-json", "JSON data property")
    jsonData(descriptor.value, pointerOf(pointer, key), ancestors)
  }
  ancestors.delete(value)
}

function object(value: unknown, pointer: string, keys?: readonly string[]): Record<string, unknown> {
  requireValue(isObject(value), pointer, "invalid-type", "object")
  if (keys) for (const key of Object.keys(value)) {
    requireValue(keys.includes(key), pointerOf(pointer, key), "unknown-key", keys.join(" | ").slice(0, 160))
  }
  return value
}

function text(value: unknown, pointer: string, rule: Pick<Rule, "min" | "max" | "nullable" | "controls"> = {}, partial = false): void {
  if (value === null && rule.nullable) return
  requireValue(typeof value === "string", pointer, "invalid-type", rule.nullable ? "string | null" : "string")
  requireValue((partial || value.length >= (rule.min ?? 0)) && value.length <= (rule.max ?? Infinity), pointer, "string-length", `string length ${rule.min ?? 0}..${rule.max ?? "unbounded"}`)
  requireValue(rule.controls !== false || !/[\u0000-\u001f\u007f-\u009f]/.test(value), pointer, "control-character", "string without control characters")
}

function member(value: unknown, values: readonly string[], pointer: string, partial = false): void {
  requireValue(typeof value === "string" && (values.includes(value) || (partial && values.some(item => item.startsWith(value)))), pointer, "invalid-value", values.join(" | "))
}

function array(value: unknown, pointer: string, max: number): unknown[] {
  requireValue(Array.isArray(value), pointer, "invalid-type", "array")
  requireValue(value.length <= max, pointer, "array-length", `at most ${max} items`)
  return value
}

function fact(value: unknown, pointer: string, depth = 0): void {
  requireValue(depth <= 6, pointer, "depth-limit", "fact tree depth at most 6")
  if (Array.isArray(value)) {
    array(value, pointer, 2_000).forEach((item, index) => fact(item, pointerOf(pointer, String(index)), depth + 1))
  } else if (isObject(value)) {
    for (const [key, item] of Object.entries(value)) {
      const next = pointerOf(pointer, key)
      requireValue(!TRANSPORT_KEYS.has(key) && !key.endsWith("_chunks"), next, "patch-transport-key", "reference facts without patch transport or chunk keys")
      requireValue(KEY.test(key), next, "invalid-key", "lowercase snake_case key, 1..64 characters; per-file records use a path field")
      fact(item, next, depth + 1)
    }
    if (Object.hasOwn(value, "path")) text(value.path, pointerOf(pointer, "path"))
  }
}

function contextReference(value: Record<string, unknown>, pointer: string, input: Record<string, unknown>): void {
  text(value.context, pointer + "/context")
  requireValue(typeof value.context === "string" && /^[a-f0-9]{64}$/.test(value.context), pointer + "/context", "invalid-value", "64 lowercase hex context id")
  requireValue(isObject(input.evidence) && input.evidence.evidence_id === value.context, pointer + "/context", "context-mismatch", "same identity as evidence")
}

function frozenText(value: Record<string, unknown>, pointer: string): void {
  requireValue(Number.isSafeInteger(value.bytes) && Number(value.bytes) >= 0 && Number(value.bytes) <= 32_768, pointer + "/bytes", "invalid-value", "frozen text byte count, 0..32768")
  requireValue(typeof value.sha256 === "string" && /^[a-f0-9]{64}$/.test(value.sha256), pointer + "/sha256", "invalid-value", "64 lowercase hex digest")
  requireValue(typeof value.truncated === "boolean", pointer + "/truncated", "invalid-type", "boolean")
}

function reasonToken(value: unknown, pointer: string): void {
  requireValue(typeof value === "string" && /^[a-z][a-z0-9-]{0,63}$/.test(value), pointer, "invalid-value", "lowercase reason token, 1..64 characters")
}

function field(value: unknown, rule: Rule, pointer: string, input: Record<string, unknown>, partial: boolean): void {
  switch (rule.kind) {
    case "enum": member(value, rule.values!, pointer, partial); break
    case "string": text(value, pointer, rule, partial); break
    case "pr-number":
      requireValue(value === null || (typeof value === "number" && Number.isSafeInteger(value) && value > 0), pointer, "invalid-value", "positive safe integer for pr; null for local")
      if (input.mode === "pr" || input.mode === "local") requireValue(input.mode === "local" ? value === null : value !== null, pointer, "mode-mismatch", "positive safe integer for pr; null for local")
      break
    case "evidence": {
      const result = validateEvidenceKey(value)
      if (!result.ok && !(partial && result.reason === "Missing field")) throw new InputIssue(pointer + result.pointer, result.reason, "full evidence identity | {unavailable: identity-level reason}")
      break
    }
    case "description": {
      const description = object(value, pointer, ["source", "text", "context", "bytes", "sha256", "truncated", "reason"])
      if (!partial || Object.hasOwn(description, "source")) member(description.source, ["pr-body", "local", "unavailable"], pointer + "/source", partial)
      const reference = Object.hasOwn(description, "context")
      const keys = reference ? ["source", "context", "bytes", "sha256", "truncated"] : description.source === "unavailable" ? ["source", "reason"] : ["source", "text"]
      object(description, pointer, keys)
      if (reference) {
        member(description.source, ["pr-body"], pointer + "/source")
        contextReference(description, pointer, input)
        frozenText(description, pointer)
      } else if (!partial && description.source === "pr-body") requireValue(Object.hasOwn(description, "text"), pointer + "/text", "missing-field", "text fallback or frozen context reference")
      if (Object.hasOwn(description, "reason")) reasonToken(description.reason, pointer + "/reason")
      if (Object.hasOwn(description, "text")) {
        requireValue(description.source !== "unavailable", pointer + "/text", "unexpected-field", "absent when source is unavailable")
        text(description.text, pointer + "/text")
      }
      break
    }
    case "issues": {
      if (!Array.isArray(value) || !value.some(item => isObject(item) && (Object.hasOwn(item, "context") || Object.hasOwn(item, "unavailable")))) { fact(value, pointer); break }
      array(value, pointer, 10).forEach((item, index) => {
        const next = pointerOf(pointer, String(index)), issue = object(item, next)
        object(issue, next, Object.hasOwn(issue, "unavailable") ? ["context", "number", "url", "unavailable"] : ["context", "number", "url", "title", "bytes", "sha256", "truncated"])
        contextReference(issue, next, input)
        requireValue(Number.isSafeInteger(issue.number) && Number(issue.number) > 0, next + "/number", "invalid-value", "positive issue number")
        text(issue.url, next + "/url", { max: 300, controls: false })
        if (Object.hasOwn(issue, "unavailable")) reasonToken(issue.unavailable, next + "/unavailable")
        else { text(issue.title, next + "/title", { max: 640, controls: false }); frozenText(issue, next) }
      })
      break
    }
    case "checks":
      array(value, pointer, rule.max!).forEach((item, index) => {
        const next = pointerOf(pointer, String(index)), check = object(item, next, ["name", "state", "link"])
        for (const key of ["name", "state"]) if (!partial || Object.hasOwn(check, key)) text(check[key], pointerOf(next, key))
        if (Object.hasOwn(check, "link")) text(check.link, next + "/link")
      })
      break
    case "flags": {
      const flags = object(value, pointer)
      requireValue(Object.keys(flags).length <= rule.max!, pointer, "object-size", `at most ${rule.max} flags`)
      for (const [key, item] of Object.entries(flags)) {
        const next = pointerOf(pointer, key)
        requireValue(KEY.test(key), next, "invalid-key", "lowercase snake_case key, 1..64 characters")
        requireValue(!TRANSPORT_KEYS.has(key) && !key.endsWith("_chunks"), next, "patch-transport-key", "boolean flags without patch transport or chunk keys")
        requireValue(typeof item === "boolean", next, "invalid-type", "boolean")
      }
      break
    }
    case "strings": array(value, pointer, rule.max!).forEach((item, index) => text(item, pointerOf(pointer, String(index)))); break
    case "facts":
      if (rule.records) array(value, pointer, 2_000).forEach((item, index) => {
        const next = pointerOf(pointer, String(index)), record = object(item, next)
        if (!partial || Object.hasOwn(record, "path")) text(record.path, next + "/path")
      })
      fact(value, pointer)
      break
  }
}

function validate(value: unknown, complete: boolean, incompleteKeys: readonly string[] = []): ReviewInputValidation {
  try {
    jsonData(value, "")
    const input = object(value, "")
    for (const key of Object.keys(input)) requireValue(Object.hasOwn(REVIEW_INPUT_FIELDS, key), pointerOf("", key), "unknown-key", "documented reference-input field")
    for (const [key, rule] of Object.entries(REVIEW_INPUT_FIELDS) as Array<[string, Rule]>) {
      const pointer = pointerOf("", key)
      if (!Object.hasOwn(input, key)) {
        requireValue(!complete || !rule.required, pointer, "missing-field", rule.kind)
        continue
      }
      field(input[key], rule, pointer, input, key !== "schema" && !complete && incompleteKeys.includes(key))
    }
    return { ok: true }
  } catch (error) {
    return error instanceof InputIssue ? { ok: false, pointer: error.pointer, reason: error.message, ...(error.expected ? { expected: error.expected } : {}) }
      : { ok: false, pointer: "", reason: "invalid-json", expected: "acyclic JSON data" }
  }
}

/** Validates complete reference-input JSON without reading or writing files. */
export function validateReviewInput(value: unknown): ReviewInputValidation {
  return validate(value, true)
}

/** Accumulated fields are checked before append writes; failures withhold receipts, while incomplete fields defer required members. */
export function validateReviewInputFields(value: unknown, incompleteKeys: readonly string[]): ReviewInputValidation {
  return validate(value, false, incompleteKeys)
}

export function largestInputFields(value: unknown): InputFieldSize[] {
  if (!isObject(value)) return []
  return Object.entries(value).map(([field, item]) => ({ field: field.slice(0, 64), bytes: Buffer.byteLength(JSON.stringify(item), "utf8") }))
    .sort((a, b) => b.bytes - a.bytes || a.field.localeCompare(b.field)).slice(0, 5)
}

function restore(value: unknown, pointer = "", depth = 0): unknown {
  if (Array.isArray(value)) return value.map((item, index) => {
    if (Array.isArray(item) && item.length && item.every(part => typeof part === "string" && part.length <= 1_500)) {
      const joined = item.join("")
      if (joined.length > 1_500 || depth * 2 + 3 + JSON.stringify(joined).length > 1_900) return joined
    }
    return restore(item, pointerOf(pointer, String(index)), depth + 1)
  })
  if (!isObject(value)) return value
  const entries: Array<[string, unknown]> = []
  for (const [key, item] of Object.entries(value)) {
    const next = pointerOf(pointer, key)
    if (key.endsWith("_chunks")) {
      const original = key.slice(0, -7)
      requireValue(!Object.hasOwn(value, original), next, "chunk-field-collision")
      requireValue(Array.isArray(item) && item.length > 0 && item.every(part => typeof part === "string" && part.length <= 1_500), next, "invalid-chunks")
      entries.push([original, item.join("")])
    } else entries.push([key, restore(item, next, depth + 1)])
  }
  return Object.fromEntries(entries)
}

/** Audits file bytes independently of write receipts; size, JSON or schema failures reject without content echoes. */
export function auditPersistedReviewInput(bytes: Buffer | string): ReviewInputAudit {
  const size = typeof bytes === "string" ? Buffer.byteLength(bytes, "utf8") : bytes.length
  if (size > REVIEW_INPUT_MAX_BYTES) {
    let largest_fields: InputFieldSize[] = []
    try { largest_fields = largestInputFields(JSON.parse(typeof bytes === "string" ? bytes : bytes.toString("utf8"))) } catch {}
    return { ok: false, reason: "input-too-large", bytes: size, limit: REVIEW_INPUT_MAX_BYTES, largest_fields }
  }
  try {
    const text = typeof bytes === "string" ? bytes : bytes.toString("utf8")
    if (typeof bytes !== "string" && !Buffer.from(text, "utf8").equals(bytes)) return { ok: false, reason: "invalid-json", bytes: size }
    const result = validateReviewInput(restore(JSON.parse(text)))
    return result.ok ? { ok: true, bytes: size } : { ok: false, reason: result.reason, pointer: result.pointer, bytes: size }
  } catch (error) {
    return { ok: false, reason: error instanceof InputIssue ? error.message : "invalid-json", ...(error instanceof InputIssue ? { pointer: error.pointer } : {}), bytes: size }
  }
}
