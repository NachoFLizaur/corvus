import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { parseCoordinate, resolveCoordinate } from "./review-evidence-coordinates"
import type { openCapture } from "./review-evidence-capture"
import { canonicalEvidenceJson, type EvidenceIdentity } from "./review-evidence-identity"
import { captured, evidenceLayout, EVIDENCE_COORDINATE_MAX_LENGTH, EVIDENCE_RESPONSE_MAX_BYTES, readCaptureViews, resolveEvidenceRecord, size, type CaptureViews, type EvidenceOptions, type ReadFailure } from "./review-evidence-ops"
import { cacheRoot, locateCapture, locateCaptureArea, locateIdentityArea, repositoryKey, RUN_AREA_SCAN_LIMIT, type RunArea } from "./review-run-area"

export const COVERAGE_MAX_UNITS = 64
export const COVERAGE_PLANNED_COORDINATES = 256
export const COVERAGE_MAX_ARGUMENT_BYTES = 65_536
export const DELIVERY_MAX_RECORDS = 65_536
export const DELIVERY_MAX_RECORD_BYTES = 2048
export const DELIVERY_MAX_REQUESTS = DELIVERY_MAX_RECORDS
export const DELIVERY_MAX_REQUEST_BYTES = 256 * 1024
export const DELIVERY_REQUEST_SPACE_BYTES = 64 * 1024 * 1024
const DELIVERY_REQUEST_BLOCK_BYTES = 1024
const LEGACY_DELIVERY_MAX_REQUESTS = 256
export const COVERAGE_RESULT_MAX_BYTES = 16 * 1024 * 1024
export const COVERAGE_RECORD_SCHEMA = "coverage/1"
export const COVERAGE_MAX_SETTLEMENTS = 4096
export const COVERAGE_JOURNAL_ENTRY_MAX_BYTES = 64 * 1024
export type CoverageInput = { units: { unit: string; session?: string; assigned: { capture: string; coordinates: string[] }[] }[]; page?: number }
export type Delivery = { session: string; agent: string; unit: string | null; capture: string; request: string; page: number; pages: number; binding?: "first-label/1" }
type Request = { key: string; coordinates: string[] }
type Gap = { capture: string; coordinate: string; reason: "not-retrieved" | "coordinate-error" | "unavailable" | "limitation"; error?: string; unavailable?: string; limitation?: string }
type UnitSummary = { unit: string; status: "covered" | "gaps" | "no-delivery"; sessions: number; assigned: number; covered: number; gaps: Record<string, number>; other_sessions: string[]; other_sessions_omitted: number }
type CaptureSummary = { capture: string; view: "primary" | "staged"; source: string; reviewable_files: number; hunks: number; covered_hunks: number; uncovered_hunks: number; uncovered_records: number }
type Uncovered = { coordinate: string; reason: "not-covered" | "base-side-uncovered" | "head-side-uncovered" | "unavailable" | "limitation"; detail: string }
type CaptureCounts = CaptureSummary & { uncovered_by_reason: Record<Uncovered["reason"], number>; limitation: "api-bracketed" | null }
type RunSummary = { coverage_id: string; totals: CoverageRecord["totals"]; captures: CaptureCounts[] }
export type CoverageRecord = {
  schema: typeof COVERAGE_RECORD_SCHEMA; coverage_id: string; settled_at: string
  totals: { units: number; covered_units: number; units_with_gaps: number; units_without_delivery: number }
  units: { unit: string; status: UnitSummary["status"]; assigned: CoverageInput["units"][number]["assigned"]; assigned_count: number; covered_count: number; gaps: Record<string, number>
    sessions: { session: string; agent: string; status: "covered" | "gaps"; covered_count: number; gaps: Gap[] }[]; settled_session: string | null }[]
  captures: (Omit<CaptureSummary, "source"> & { evidence_id: string; view: "primary" | "staged"; source: "git-objects" | "api-bracketed"; uncovered: Uncovered[]; excluded: { coordinate: string; reason: string }[] })[]
}
type Detail = { unit: string; session: string; agent: string; status: "covered" | "gaps"; assigned: number; covered: number; gaps: Gap[] }
  | ({ capture: string } & Uncovered)
  | { capture: string; coordinate: string; excluded: string }
export type CoverageSuccess = { ok: true; settled: true; coverage_id: string; run: RunSummary; page: number; pages: number; details_complete: boolean; totals: { units: number; covered_units: number; units_with_gaps: number; units_without_delivery: number }; summary: { units: UnitSummary[]; captures: CaptureCounts[] }; summary_complete: true; details: Detail[] }
const coverageLocations = new Map<string, string>()
const runLocations = new Map<string, string>()
type CaptureScope = { view: ReturnType<typeof openCapture>; binding: { evidence_id: string; view: "primary" | "staged" }; unavailable: Map<string, string>; unavailableReason?: string }
type CaptureState = CaptureScope & { deliveries: Delivery[]; requests: Request[] }
type Settlement = { sequence: number; coverage_id: string; units: string[]; settled_at: string }
const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const recordId = ({ coverage_id, settled_at, ...record }: CoverageRecord) => createHash("sha256").update(canonicalEvidenceJson(record)).digest("hex").slice(0, 24)
const runRecordId = ({ coverage_id, settled_at, ...record }: CoverageRecord) => createHash("sha256").update("run\0").update(canonicalEvidenceJson(record)).digest("hex").slice(0, 24)
const detector = (agent: string) => agent === "pr-code-reviewer" || agent === "security-reviewer"
export const validUnit = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)
const validSession = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 256 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)

function captureCounts(capture: CoverageRecord["captures"][number]): CaptureCounts {
  const { evidence_id, uncovered, excluded, ...counts } = capture
  const reasons: CaptureCounts["uncovered_by_reason"] = { "not-covered": 0, "base-side-uncovered": 0, "head-side-uncovered": 0, unavailable: 0, limitation: 0 }
  for (const row of uncovered) reasons[row.reason]++
  return { ...counts, uncovered_by_reason: reasons, limitation: capture.source === "api-bracketed" ? "api-bracketed" : null }
}

function runSummary(record: CoverageRecord): RunSummary {
  return { coverage_id: record.coverage_id, totals: record.totals, captures: record.captures.map(captureCounts) }
}

function maximumCounts(run: RunSummary): RunSummary {
  const maximum = (counts: Record<string, number>) => Object.fromEntries(Object.keys(counts).map(key => [key, Number.MAX_SAFE_INTEGER]))
  return { coverage_id: run.coverage_id, totals: maximum(run.totals) as RunSummary["totals"], captures: run.captures.map(capture => ({ ...capture,
    reviewable_files: Number.MAX_SAFE_INTEGER, hunks: Number.MAX_SAFE_INTEGER, covered_hunks: Number.MAX_SAFE_INTEGER, uncovered_hunks: Number.MAX_SAFE_INTEGER, uncovered_records: Number.MAX_SAFE_INTEGER,
    uncovered_by_reason: maximum(capture.uncovered_by_reason) as CaptureCounts["uncovered_by_reason"] })) }
}

function checkDirectory(path: string): void {
  const stat = fs.lstatSync(path)
  if (!stat.isDirectory() || fs.realpathSync(path) !== path || (stat.mode & 0o022) || typeof process.getuid === "function" && stat.uid !== process.getuid()) throw new Error("ledger-unavailable")
}

function privateDirectory(path: string): void {
  try { fs.mkdirSync(path, { mode: 0o700 }) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
  checkDirectory(path)
}

function boundedNames(path: string, limit: number): string[] {
  checkDirectory(path)
  const directory = fs.opendirSync(path), names: string[] = []
  try {
    let entry: fs.Dirent | null
    while ((entry = directory.readSync()) !== null) {
      if (names.length >= limit) throw new Error("coverage-record-invalid")
      names.push(entry.name)
    }
  } finally { directory.closeSync() }
  return names.sort()
}

function identityView(identity: EvidenceIdentity, id: string, view: ReturnType<typeof openCapture>, options: EvidenceOptions): "primary" | "staged" | null {
  if (!("id" in identity.patch)) return null
  if (identity.patch.id === id) return "primary"
  const snapshot = identity.local_snapshot
  if (identity.mode !== "local" || !snapshot || snapshot.index_tree === snapshot.worktree_tree || view.manifest.head !== snapshot.index_tree) return null
  const primary = captured(options.stateDirectory, identity.patch.id)
  return !("ok" in primary) && primary.manifest.base === view.manifest.base && primary.manifest.head === snapshot.worktree_tree ? "staged" : null
}

function captureBinding(area: RunArea, id: string, view: ReturnType<typeof openCapture>, named: Set<string>, options: EvidenceOptions): { evidence_id: string; view: "primary" | "staged" } {
  const candidates: { evidence_id: string; view: "primary" | "staged"; named: boolean }[] = []
  const parent = join(area.root, "identities")
  if (!fs.existsSync(parent)) throw new Error("coverage-identity-unavailable")
  for (const name of boundedNames(parent, 1024)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const resolved = resolveEvidenceRecord(options.stateDirectory!, name.slice(0, -5))
    if (!resolved.ok || !("id" in resolved.identity.patch)) continue
    const primary = locateCapture(options.stateDirectory!, resolved.identity.patch.id)
    if (!primary.ok || primary.area.root !== area.root) continue
    const declared = readCaptureViews(area, resolved.identity)
    if (!declared.ok && declared.reason === "invalid") throw new Error("coverage-identity-unavailable")
    const kind = resolved.identity.patch.id === id ? "primary" : declared.ok ? declared.record.staged.capture === id ? "staged" : null : identityView(resolved.identity, id, view, options)
    if (kind) candidates.push({ evidence_id: resolved.identity.evidence_id, view: kind, named: named.has(resolved.identity.patch.id) })
  }
  const preferred = candidates.filter(candidate => candidate.view === "primary" || candidate.named)
  const selected = preferred.length ? preferred : candidates
  if (selected.length !== 1) throw new Error("coverage-identity-unavailable")
  return { evidence_id: selected[0].evidence_id, view: selected[0].view }
}

function identityCaptures(stateDirectory: string, identity: EvidenceIdentity, area: RunArea): Map<string, CaptureScope> {
  const result = new Map<string, CaptureScope>()
  if (!("id" in identity.patch)) return result
  const primary = captured(stateDirectory, identity.patch.id), located = locateCapture(stateDirectory, identity.patch.id)
  if ("ok" in primary || !located.ok || located.area.root !== area.root) throw new Error("coverage-identity-unavailable")
  result.set(identity.patch.id, { view: primary, binding: { evidence_id: identity.evidence_id, view: "primary" }, unavailable: new Map() })
  const snapshot = identity.local_snapshot
  if (identity.mode !== "local" || !snapshot || snapshot.index_tree === snapshot.worktree_tree) return result
  const declared = readCaptureViews(area, identity)
  if (declared.ok) {
    result.set(declared.record.staged.capture, declaredScope(stateDirectory, area, declared.record))
    return result
  }
  if (declared.reason === "invalid") throw new Error("coverage-identity-unavailable")
  const candidates: { id: string; view: ReturnType<typeof openCapture>; created: number }[] = []
  for (const suffix of boundedNames(join(area.root, "captures"), 1024)) {
    if (!/^[a-f0-9]{32}$/.test(suffix)) continue
    const id = `capture-${area.repoKey}-${area.runKey}-${suffix}`
    if (id === identity.patch.id || !fs.existsSync(join(area.root, "captures", suffix, "manifest.json"))) continue
    const view = captured(stateDirectory, id)
    if ("ok" in view) throw new Error("coverage-identity-unavailable")
    if (identityView(identity, id, view, { stateDirectory }) === "staged") candidates.push({ id, view, created: fs.statSync(join(area.root, "captures", suffix, "manifest.json")).birthtimeMs })
  }
  candidates.sort((a, b) => a.created - b.created || a.id.localeCompare(b.id))
  if (candidates.length && candidates.some(candidate => candidate.view.manifest.sha256 !== candidates[0].view.manifest.sha256)) throw new Error("coverage-identity-unavailable")
  if (candidates[0]) result.set(candidates[0].id, { view: candidates[0].view, binding: { evidence_id: identity.evidence_id, view: "staged" }, unavailable: new Map() })
  else {
    const id = `capture-${area.repoKey}-${area.runKey}-${hash([identity.evidence_id, "staged"]).slice(0, 32)}`
    const manifest = { ...primary.manifest, capture_id: id, head: snapshot.index_tree, files: [], bytes: 0, hunks: 0, reviewable_files: 0 }
    result.set(id, declaredScope(stateDirectory, area, { schema: "capture-views/1", evidence_id: identity.evidence_id, primary: identity.patch.id, staged: { capture: id, manifest, unavailable: "capture-unavailable" }, sha256: "" }))
  }
  return result
}

function declaredScope(stateDirectory: string, area: RunArea, record: CaptureViews): CaptureScope {
  const path = join(area.root, "captures", record.staged.capture.slice(-32), "manifest.json")
  let present = true
  try { fs.lstatSync(path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; present = false }
  if (present) {
    const view = captured(stateDirectory, record.staged.capture)
    if ("ok" in view) throw new Error("coverage-identity-unavailable")
    if (!record.staged.unavailable) {
      if (canonicalEvidenceJson({ ...view.manifest, gaps: [] }) !== canonicalEvidenceJson({ ...record.staged.manifest, gaps: [] })) throw new Error("coverage-identity-unavailable")
      return { view, binding: { evidence_id: record.evidence_id, view: "staged" }, unavailable: new Map() }
    }
  }
  const reason = record.staged.unavailable ?? "capture-unavailable"
  const files = record.staged.manifest.files.map(file => ({ ...file, unavailable: reason })), indexed = new Map(files.map(file => [file.path, file]))
  const view: ReturnType<typeof openCapture> = { manifest: { ...record.staged.manifest, files }, files, get: path => indexed.get(path), read: () => { throw new Error("capture-unavailable") } }
  return { view, binding: { evidence_id: record.evidence_id, view: "staged" }, unavailable: new Map(), unavailableReason: reason }
}

function coverageView(stateDirectory: string | undefined, id: string): ReturnType<typeof captured> {
  const view = captured(stateDirectory, id)
  if (!("ok" in view) || !stateDirectory) return view
  const area = locateCaptureArea(stateDirectory, id)
  if (!area) return view
  const parent = join(area.root, "identities")
  for (const name of boundedNames(parent, 1024)) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const identity = resolveEvidenceRecord(stateDirectory, name.slice(0, -5))
    if (!identity.ok) continue
    const declaration = readCaptureViews(area, identity.identity)
    if (declaration.ok && declaration.record.staged.capture === id) return declaredScope(stateDirectory, area, declaration.record).view
    if (!declaration.ok && declaration.reason === "absent") {
      const scope = identityCaptures(stateDirectory, identity.identity, area).get(id)
      if (scope) return scope.view
    }
  }
  return view
}

function validRecord(value: unknown, id: string, run = false): value is CoverageRecord {
  try {
    const record = value as CoverageRecord
    const keys = (value: object, expected: string) => value && Object.keys(value).sort().join(",") === expected
    const natural = (value: number) => Number.isSafeInteger(value) && value >= 0
    const reasons = ["not-retrieved", "coordinate-error", "unavailable", "limitation"]
    const validGap = (gap: Gap) => gap && typeof gap.capture === "string" && typeof gap.coordinate === "string" && reasons.includes(gap.reason)
      && Object.keys(gap).every(key => ["capture", "coordinate", "reason", "error", "unavailable", "limitation"].includes(key))
      && [gap.error, gap.unavailable, gap.limitation].every(value => value === undefined || typeof value === "string")
      && (gap.reason !== "coordinate-error" || typeof gap.error === "string") && (gap.reason !== "unavailable" || typeof gap.unavailable === "string")
      && (gap.reason !== "limitation" || gap.limitation === "api-bracketed")
    if (!record || record.schema !== COVERAGE_RECORD_SCHEMA || record.coverage_id !== id || (run ? runRecordId(record) : recordId(record)) !== id
      || !keys(record, "captures,coverage_id,schema,settled_at,totals,units")
      || new Date(record.settled_at).toISOString() !== record.settled_at || !Array.isArray(record.captures) || !record.captures.length
      || !Array.isArray(record.units) || !record.units.every(unit => validCoverageInput({ units: [{ unit: unit.unit, assigned: unit.assigned }] }))) return false
    const counts = [record.totals.units, record.totals.covered_units, record.totals.units_with_gaps, record.totals.units_without_delivery]
    if (!keys(record.totals, "covered_units,units,units_with_gaps,units_without_delivery") || !counts.every(natural)
      || counts[0] !== record.units.length || counts[0] !== counts[1] + counts[2] + counts[3]
      || counts[1] !== record.units.filter(unit => unit.status === "covered").length || counts[2] !== record.units.filter(unit => unit.status === "gaps").length
      || counts[3] !== record.units.filter(unit => unit.status === "no-delivery").length) return false
    const captures = [...new Set(record.units.flatMap(unit => unit.assigned.map(group => group.capture)))]
    return record.units.every(unit => keys(unit, "assigned,assigned_count,covered_count,gaps,sessions,settled_session,status,unit")
      && ["covered", "gaps", "no-delivery"].includes(unit.status) && natural(unit.assigned_count) && natural(unit.covered_count)
      && unit.assigned_count === unit.assigned.reduce((count, group) => count + group.coordinates.length, 0) && unit.covered_count <= unit.assigned_count
      && unit.gaps && Object.entries(unit.gaps).every(([reason, count]) => reasons.includes(reason) && natural(count))
      && Object.values(unit.gaps).reduce((count, value) => count + value, 0) === unit.assigned_count - unit.covered_count
      && Array.isArray(unit.sessions) && unit.sessions.every(session => keys(session, "agent,covered_count,gaps,session,status")
        && typeof session.session === "string" && session.session !== "unattributed" && detector(session.agent) && Array.isArray(session.gaps) && session.gaps.every(validGap)
        && session.gaps.every(gap => unit.assigned.some(group => group.capture === gap.capture && group.coordinates.includes(gap.coordinate)))
        && session.covered_count === unit.assigned_count - session.gaps.length && session.status === (session.gaps.length ? "gaps" : "covered"))
      && unit.covered_count <= Math.max(0, ...unit.sessions.map(session => session.covered_count))
      && (unit.status !== "no-delivery" || unit.covered_count === 0)
      && (unit.status === "covered" ? unit.sessions.some(session => session.session === unit.settled_session && session.status === "covered") : unit.settled_session === null))
      && new Set(record.captures.map(capture => capture.capture)).size === record.captures.length && captures.every(id => record.captures.some(capture => capture.capture === id))
      && record.captures.every(capture => keys(capture, "capture,covered_hunks,evidence_id,excluded,hunks,reviewable_files,source,uncovered,uncovered_hunks,uncovered_records,view")
        && /^[a-f0-9]{64}$/.test(capture.evidence_id) && ["primary", "staged"].includes(capture.view)
        && ["git-objects", "api-bracketed"].includes(capture.source) && Array.isArray(capture.uncovered) && Array.isArray(capture.excluded)
        && [capture.reviewable_files, capture.hunks, capture.covered_hunks, capture.uncovered_hunks, capture.uncovered_records].every(natural)
        && capture.covered_hunks + capture.uncovered_hunks === capture.hunks && capture.uncovered_records <= capture.reviewable_files
        && capture.uncovered.every(row => keys(row, "coordinate,detail,reason") && typeof row.coordinate === "string" && typeof row.detail === "string"
          && ["not-covered", "base-side-uncovered", "head-side-uncovered", "unavailable", "limitation"].includes(row.reason))
        && capture.excluded.every(row => keys(row, "coordinate,reason") && typeof row.coordinate === "string" && typeof row.reason === "string"))
  } catch { return false }
}

function readRecordFile(path: string, id: string, run = false): CoverageRecord {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-record-invalid")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd)), value: unknown = JSON.parse(text)
    if (!validRecord(value, id, run) || canonicalEvidenceJson(value) !== text) throw new Error("coverage-record-invalid")
    return value
  } finally { fs.closeSync(fd) }
}

function rememberCoverage(stateDirectory: string, record: CoverageRecord, root: string): void {
  const key = `${repositoryKey(stateDirectory)}\0${record.coverage_id}`
  coverageLocations.delete(key)
  while (coverageLocations.size >= 1024) coverageLocations.delete(coverageLocations.keys().next().value!)
  coverageLocations.set(key, root)
}

function publishRecord(area: RunArea, record: CoverageRecord, options: EvidenceOptions, collection = "coverage"): void {
  const bytes = canonicalEvidenceJson(record)
  if (Buffer.byteLength(bytes) > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
  const directory = join(area.root, collection), path = join(directory, `${record.coverage_id}.json`), temporary = join(directory, `pending-${randomUUID()}`)
  try {
    const live = locateCapture(options.stateDirectory!, record.captures[0].capture)
    if (!live.ok || live.area.root !== area.root) throw new Error("coverage-record-unavailable")
    privateDirectory(directory)
    if (collection === "coverage-run" && !fs.existsSync(path) && boundedNames(directory, COVERAGE_MAX_SETTLEMENTS + 1).length >= COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-result-limit")
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 })
    try { fs.linkSync(temporary, path) } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      const prior = readRecordFile(path, record.coverage_id, collection === "coverage-run")
      if (canonicalEvidenceJson({ ...prior, settled_at: "" }) !== canonicalEvidenceJson({ ...record, settled_at: "" })) throw new Error("coverage-record-invalid")
    }
    rememberCoverage(options.stateDirectory!, record, area.root)
  } catch (error) {
    if (error instanceof Error && ["coverage-record-invalid", "coverage-result-limit"].includes(error.message)) throw error
    throw new Error("coverage-record-unavailable")
  } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}

function journalFiles(area: RunArea): string[] {
  const directory = join(area.root, "coverage-order")
  if (!fs.existsSync(directory)) return []
  checkDirectory(directory)
  const opened = fs.opendirSync(directory), paths: string[] = []
  let count = 0, scanned = 0
  try {
    let entry: fs.Dirent | null
    while ((entry = opened.readSync()) !== null) {
      if (++scanned > COVERAGE_MAX_SETTLEMENTS * 2 + 1) throw new Error("coverage-journal-invalid")
      if (entry.name.startsWith("pending-")) continue
      const match = /^([0-9]{8})\.json$/.exec(entry.name), sequence = Number(match?.[1])
      if (!match || sequence < 1 || sequence > COVERAGE_MAX_SETTLEMENTS || ++count > COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-journal-invalid")
      paths[sequence - 1] = join(directory, entry.name)
    }
  } finally { opened.closeSync() }
  if (paths.length !== count) throw new Error("coverage-journal-invalid")
  for (let index = 0; index < count; index++) if (!paths[index]) throw new Error("coverage-journal-invalid")
  return paths
}

function settleRecord(area: RunArea, record: CoverageRecord, options: EvidenceOptions): void {
  const prior = journalFiles(area)
  if (prior.length >= COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-journal-limit")
  publishRecord(area, record, options)
  const directory = join(area.root, "coverage-order")
  privateDirectory(directory)
  const temporary = join(directory, `pending-${randomUUID()}`)
  let committed = false
  try {
    for (let sequence = prior.length + 1; sequence <= COVERAGE_MAX_SETTLEMENTS; sequence++) {
      const entry: Settlement = { sequence, coverage_id: record.coverage_id, units: record.units.map(unit => unit.unit), settled_at: new Date().toISOString() }
      const bytes = canonicalEvidenceJson(entry)
      if (Buffer.byteLength(bytes) > COVERAGE_JOURNAL_ENTRY_MAX_BYTES) throw new Error("coverage-journal-limit")
      fs.writeFileSync(temporary, bytes, { mode: 0o600 })
      try { fs.linkSync(temporary, join(directory, `${String(sequence).padStart(8, "0")}.json`)); committed = true; return }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    }
    throw new Error("coverage-journal-limit")
  } catch (error) {
    if (error instanceof Error && error.message === "coverage-journal-limit") throw error
    throw new Error("coverage-journal-unavailable")
  } finally {
    try { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) } catch (error) { if (!committed) throw error }
  }
}

function readSettlement(path: string, sequence: number): Settlement {
  const entry = readJson<Settlement>(path, COVERAGE_JOURNAL_ENTRY_MAX_BYTES, true)
  if (Object.keys(entry).sort().join(",") !== "coverage_id,sequence,settled_at,units" || entry.sequence !== sequence || !/^[a-f0-9]{24}$/.test(entry.coverage_id)
    || new Date(entry.settled_at).toISOString() !== entry.settled_at || !Array.isArray(entry.units) || !entry.units.length || entry.units.length > COVERAGE_MAX_UNITS
    || !entry.units.every(validUnit) || new Set(entry.units).size !== entry.units.length) throw new Error("coverage-journal-invalid")
  return entry
}

/** Live identity lookup and capture ownership gate each repository-scoped read; invalid records reject and release has no bypass. */
export function readCoverageRecord(stateDirectory: string, coverageId: string): { ok: true; record: CoverageRecord } | { ok: false; reason: "coverage-unknown" | "coverage-released" | "coverage-invalid" } {
  if (typeof coverageId !== "string" || !/^[a-f0-9]{24}$/.test(coverageId)) return { ok: false, reason: "coverage-invalid" }
  try {
    const repo = repositoryKey(stateDirectory), parent = join(cacheRoot(), repo), remembered = coverageLocations.get(`${repo}\0${coverageId}`)
    const absent = () => ({ ok: false as const, reason: remembered && !fs.existsSync(remembered) ? "coverage-released" as const : "coverage-unknown" as const })
    if (!fs.existsSync(parent)) return absent()
    for (const run of boundedNames(parent, RUN_AREA_SCAN_LIMIT)) {
      if (!/^[a-f0-9]{64}$/.test(run)) continue
      const root = join(parent, run)
      const collection = ["coverage-run", "coverage"].find(name => fs.existsSync(join(root, name, `${coverageId}.json`)))
      if (!collection) continue
      const directory = join(root, collection), path = join(directory, `${coverageId}.json`)
      checkDirectory(root); checkDirectory(directory)
      let record = readRecordFile(path, coverageId, collection === "coverage-run")
      for (const capture of record.captures) {
        const identity = resolveEvidenceRecord(stateDirectory, capture.evidence_id), area = locateCaptureArea(stateDirectory, capture.capture), view = coverageView(stateDirectory, capture.capture)
        if (!identity.ok || !area || area.root !== root || "ok" in view || identityView(identity.identity, capture.capture, view, { stateDirectory }) !== capture.view) return { ok: false, reason: "coverage-invalid" }
      }
      if (collection === "coverage-run") {
        const current = computeRunCoverage(stateDirectory, record.captures[0].evidence_id)
        if (!current.ok) return { ok: false, reason: "coverage-invalid" }
        if (current.record.coverage_id === coverageId) record = current.record
      }
      rememberCoverage(stateDirectory, record, root)
      return { ok: true, record }
    }
    return absent()
  } catch { return { ok: false, reason: "coverage-invalid" } }
}
function readJson<T>(path: string, bound: number, canonical = false): T {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > bound) throw new Error("ledger-unavailable")
    const text = new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd)), value = JSON.parse(text) as T
    if (canonical && canonicalEvidenceJson(value) !== text) throw new Error("coverage-record-invalid")
    return value
  } finally { fs.closeSync(fd) }
}

function records<T>(directory: string, limit: number, bound: number): T[] {
  if (!fs.existsSync(directory)) return []
  privateDirectory(directory)
  const names = fs.readdirSync(directory).filter(name => /^[0-9]+\.json$/.test(name)).sort((a, b) => Number(a.split(".")[0]) - Number(b.split(".")[0]))
  if (names.length > limit || names.some(name => Number(name.split(".")[0]) >= limit)) throw new Error("ledger-limit")
  return names.map(name => readJson<T>(join(directory, name), bound))
}

function credited(delivery: Delivery): boolean {
  return delivery.session !== "unattributed" && !!delivery.session && detector(delivery.agent) && delivery.unit !== null && validUnit(delivery.unit)
}

function delivered(root: string): Delivery[] {
  return [...records<Delivery>(join(root, "pages"), DELIVERY_MAX_RECORDS, DELIVERY_MAX_RECORD_BYTES).filter(credited),
    ...records<Delivery>(join(root, "detector-pages"), DELIVERY_MAX_RECORDS, DELIVERY_MAX_RECORD_BYTES)]
}

function deliveryRequests(root: string, deliveries: Delivery[]): Request[] {
  const keys = new Set(deliveries.map(delivery => delivery.request))
  const directory = join(root, "request-data"), current: Request[] = []
  let bytes = 0
  for (const key of keys) {
    if (!/^[a-f0-9]{64}$/.test(key)) continue
    const path = join(directory, `${key}.json`)
    if (!fs.existsSync(path)) continue
    bytes += fs.lstatSync(path).size
    if (bytes > DELIVERY_REQUEST_SPACE_BYTES) throw new Error("ledger-limit")
    const request = readJson<Request>(path, DELIVERY_MAX_REQUEST_BYTES)
    if (request.key !== key || hash(request.coordinates) !== key) throw new Error("ledger-unavailable")
    current.push(request)
  }
  const known = new Set(current.map(request => request.key))
  if ([...keys].some(key => !known.has(key))) {
    for (const request of [...records<Request>(join(root, "requests"), LEGACY_DELIVERY_MAX_REQUESTS, DELIVERY_MAX_REQUEST_BYTES),
      ...records<Request>(join(root, "detector-requests"), LEGACY_DELIVERY_MAX_REQUESTS, DELIVERY_MAX_REQUEST_BYTES)]) if (keys.has(request.key) && !known.has(request.key)) {
      current.push(request); known.add(request.key)
    }
  }
  return current
}

function insertRequest(root: string, request: Request): void {
  const directory = join(root, "request-data"), space = join(root, "request-space"), bytes = JSON.stringify(request)
  if (Buffer.byteLength(bytes) > DELIVERY_MAX_REQUEST_BYTES) throw new Error("ledger-limit")
  privateDirectory(directory)
  const path = join(directory, `${request.key}.json`)
  if (fs.existsSync(path)) {
    if (JSON.stringify(readJson<Request>(path, DELIVERY_MAX_REQUEST_BYTES)) !== bytes) throw new Error("ledger-unavailable")
    return
  }
  privateDirectory(space)
  const marker = join(space, `pending-${randomUUID()}`), temporary = join(directory, `pending-${randomUUID()}`), claimed: string[] = []
  const slots = DELIVERY_REQUEST_SPACE_BYTES / DELIVERY_REQUEST_BLOCK_BYTES, needed = Math.ceil(Buffer.byteLength(bytes) / DELIVERY_REQUEST_BLOCK_BYTES)
  if (fs.readdirSync(space).filter(name => /^[0-9]+$/.test(name)).length + needed > slots) throw new Error("ledger-limit")
  fs.writeFileSync(marker, request.key, { flag: "wx", mode: 0o600 })
  let published = false
  try {
    const start = Number.parseInt(request.key.slice(0, 8), 16) % slots
    for (let offset = 0; offset < slots && claimed.length < needed; offset++) {
      const claim = join(space, `${(start + offset) % slots}`)
      try { fs.linkSync(marker, claim); claimed.push(claim) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    }
    if (claimed.length !== needed) throw new Error("ledger-limit")
    fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 })
    try { fs.linkSync(temporary, path); published = true } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
      if (JSON.stringify(readJson<Request>(path, DELIVERY_MAX_REQUEST_BYTES)) !== bytes) throw new Error("ledger-unavailable")
    }
  } finally {
    if (fs.existsSync(temporary)) fs.unlinkSync(temporary)
    if (!published) for (const claim of claimed) fs.unlinkSync(claim)
    fs.unlinkSync(marker)
  }
}

function insert<T>(directory: string, record: T, limit: number, bound: number): void {
  privateDirectory(directory)
  const bytes = JSON.stringify(record)
  if (Buffer.byteLength(bytes) > bound) throw new Error("ledger-limit")
  const temporary = join(directory, `pending-${randomUUID()}`)
  fs.writeFileSync(temporary, bytes, { flag: "wx", mode: 0o600 })
  try {
    const start = Number.parseInt(hash(record).slice(0, 8), 16) % limit
    for (let offset = 0; offset < limit; offset++) {
      const path = join(directory, `${(start + offset) % limit}.json`)
      try { fs.linkSync(temporary, path); return } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
        if (JSON.stringify(readJson<T>(path, bound)) === bytes) return
      }
    }
    throw new Error("ledger-limit")
  } finally { fs.unlinkSync(temporary) }
}

/** The first atomic host-session claim fixes its label before receipt return; ambiguous older labels reject credit, without an opt-out. */
function firstLabel(root: string, session: string, attempted?: string): string | undefined {
  const directory = join(root, "session-labels"), path = join(directory, `${hash(session)}.json`)
  const existing = () => {
    const value = readJson<{ session: string; unit: string }>(path, DELIVERY_MAX_RECORD_BYTES, true)
    if (value.session !== session || !validUnit(value.unit)) throw new Error("ledger-unavailable")
    return value.unit
  }
  if (fs.existsSync(path)) return existing()
  let legacy: string | undefined, ambiguous = false
  for (const collection of ["pages", "detector-pages"]) {
    const parent = join(root, collection)
    if (!fs.existsSync(parent)) continue
    for (const name of boundedNames(parent, DELIVERY_MAX_RECORDS + 1)) {
      if (!/^[0-9]+\.json$/.test(name)) continue
      const file = join(parent, name), delivery = readJson<Delivery>(file, DELIVERY_MAX_RECORD_BYTES)
      if (delivery.session !== session || delivery.binding || !credited(delivery)) continue
      if (legacy !== undefined && legacy !== delivery.unit) ambiguous = true
      legacy ??= delivery.unit!
    }
  }
  if (ambiguous) return undefined
  const unit = legacy ?? attempted
  if (!unit || attempted === undefined) return unit
  privateDirectory(directory)
  if (boundedNames(directory, DELIVERY_MAX_RECORDS + 1).length >= DELIVERY_MAX_RECORDS) throw new Error("ledger-limit")
  const temporary = join(directory, `pending-${randomUUID()}`)
  try {
    fs.writeFileSync(temporary, canonicalEvidenceJson({ session, unit }), { flag: "wx", mode: 0o600 })
    try { fs.linkSync(temporary, path) } catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error }
    return existing()
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** Live capture ownership gates immutable slot publication before returning evidence; failures reject, with no attribution bypass. */
export function recordDelivery(input: { capture: string; coordinates: string[]; unit?: string }, page: number, pages: number, options: EvidenceOptions): { receipt?: string } | ReadFailure {
  if (!validUnit(input.unit) || !options.agent || !detector(options.agent) || !options.sessionId || options.sessionId === "unattributed" || options.sessionId.length > 256) return {}
  const located = options.stateDirectory && locateCapture(options.stateDirectory, input.capture)
  if (!located || !located.ok) return { ok: false, reason: located ? `capture-${located.reason}` : "state-directory-unavailable" }
  try {
    const root = join(located.area.root, "delivery")
    privateDirectory(root)
    const request = hash(input.coordinates)
    insertRequest(root, { key: request, coordinates: input.coordinates })
    const session = typeof options.sessionId === "string" && options.sessionId.length > 0 && options.sessionId.length <= 256 ? options.sessionId : "unattributed"
    const agent = typeof options.agent === "string" && options.agent.length <= 128 ? options.agent : "unattributed"
    const record: Delivery = { session, agent, unit: input.unit ?? null, capture: input.capture, request, page, pages, binding: "first-label/1" }
    insert(join(root, "detector-pages"), record, DELIVERY_MAX_RECORDS, DELIVERY_MAX_RECORD_BYTES)
    if (firstLabel(root, session, input.unit) !== input.unit) return {}
    const received = new Set(delivered(root)
      .filter(value => value.capture === input.capture && value.session === session && value.agent === agent && value.unit === record.unit && value.request === request && value.pages === pages).map(value => value.page))
    return received.size === pages && Array.from({ length: pages }, (_, index) => index + 1).every(index => received.has(index))
      ? { receipt: hash([session, agent, record.unit, input.capture, request]).slice(0, 24) } : {}
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "ledger-limit" ? "ledger-limit" : "ledger-unavailable" } }
}

/** Closed assignments are checked before capture reads; no supplied status can establish delivery. */
export function validCoverageInput(input: unknown): input is CoverageInput {
  return coverageInputReason(input) === undefined
}

export function coverageInputReason(input: unknown): string | undefined {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "invalid-input:units"
  try {
    const plain = (value: unknown, depth = 0): boolean => {
      if (value === null || typeof value !== "object") return typeof value !== "function"
      if (depth > 7 || Object.getOwnPropertySymbols(value).length || !Array.isArray(value) && ![Object.prototype, null].includes(Object.getPrototypeOf(value))) return false
      if (Array.isArray(value) && Object.keys(value).length !== value.length) return false
      return Object.values(Object.getOwnPropertyDescriptors(value)).every(descriptor => "value" in descriptor && plain(descriptor.value, depth + 1))
    }
    if (!plain(input)) return "invalid-input:units"
    const value = input as CoverageInput
    if (Array.isArray(value.units) && value.units.length > COVERAGE_MAX_UNITS) return "coverage-too-many-units"
    if (size({ op: "coverage", ...value }) > COVERAGE_MAX_ARGUMENT_BYTES) return "coverage-arguments-too-large"
    if (Object.keys(value).some(key => !["units", "page"].includes(key)) || !Array.isArray(value.units) || value.units.length < 1) return "invalid-input:units"
    if (value.page !== undefined && (!Number.isSafeInteger(value.page) || value.page < 1)) return "invalid-input:units"
    const labels = new Set<string>()
    const valid = value.units.every(unit => {
      if (!unit || Object.keys(unit).some(key => !["assigned", "unit", "session"].includes(key)) || !validUnit(unit.unit) || labels.has(unit.unit) || !Array.isArray(unit.assigned) || !unit.assigned.length
        || unit.session !== undefined && !validSession(unit.session)) return false
      labels.add(unit.unit)
      return unit.assigned.every(group => group && Object.keys(group).sort().join(",") === "capture,coordinates" && typeof group.capture === "string" && group.capture.length > 0 && group.capture.length <= 256
        && Array.isArray(group.coordinates) && group.coordinates.length > 0
        && group.coordinates.every(coordinate => typeof coordinate === "string" && coordinate.length > 0 && coordinate.length <= EVIDENCE_COORDINATE_MAX_LENGTH))
    })
    return valid ? undefined : "invalid-input:units"
  } catch { return "invalid-input:units" }
}

/** A fixed maximum envelope reserves page indexes and caller-added fields before packing; each row is serialized once. */
export function indexedPages<T>(rows: Iterable<T>, envelopeBytes: number): T[][] {
  const pages: T[][] = [[]]
  let bytes = envelopeBytes
  for (const row of rows) {
    const length = size(row) + 1
    if (envelopeBytes + length > EVIDENCE_RESPONSE_MAX_BYTES) throw new Error("page-item-exceeds-limit")
    if (bytes + length > EVIDENCE_RESPONSE_MAX_BYTES) { pages.push([]); bytes = envelopeBytes }
    pages.at(-1)!.push(row); bytes += length
  }
  return pages
}

function contains(ranges: [number, number][], start: number, count: number): boolean {
  if (!count) return true
  let sorted = [...ranges], target = new Array<[number, number]>(ranges.length)
  if (ranges.length > 1) for (let shift = 0; shift <= 48; shift += 8) {
    const counts = new Uint32Array(256), divisor = 2 ** shift
    for (const range of sorted) counts[Math.floor(range[0] / divisor) % 256]++
    let offset = 0
    for (let bucket = 0; bucket < counts.length; bucket++) { const length = counts[bucket]; counts[bucket] = offset; offset += length }
    for (const range of sorted) target[counts[Math.floor(range[0] / divisor) % 256]++] = range
    const prior = sorted; sorted = target; target = prior
  }
  let next = start
  for (const [left, right] of sorted) {
    if (left > next) return false
    next = Math.max(next, right + 1)
    if (next >= start + count) return true
  }
  return false
}

function aggregateCaptures(scopes: Map<string, CaptureScope>, units: CoverageRecord["units"]): CoverageRecord["captures"] {
  type Selection = { whole: boolean; ranges?: Int32Array; slices: Map<number, { L: [number, number][]; R: [number, number][] }> }
  const selected = new Map<string, { whole: boolean; files: Map<string, Selection> }>()
  for (const unit of units) if (unit.status === "covered") for (const group of unit.assigned) {
    const scope = scopes.get(group.capture)
    if (!scope) throw new Error("coverage-record-invalid")
    if (scope.unavailableReason) continue
    const selection = selected.get(group.capture) ?? { whole: false, files: new Map<string, Selection>() }
    selected.set(group.capture, selection)
    for (const coordinate of group.coordinates) {
      const parsed = parseCoordinate(coordinate)
      if (!parsed.ok) throw new Error("coverage-record-invalid")
      const { path, selector } = parsed.coordinate
      if (path === "") { selection.whole = true; continue }
      const file = scope.view.get(path)
      if (!file || file.excluded !== undefined || file.unavailable !== undefined) throw new Error("coverage-record-invalid")
      const entry: Selection = selection.files.get(path) ?? { whole: false, slices: new Map() }
      selection.files.set(path, entry)
      if (selector.kind === "all") { entry.whole = true; continue }
      const first = selector.kind === "range" ? selector.start : selector.n, last = selector.kind === "range" ? selector.end : selector.n
      if (last > file.hunks.length) throw new Error("coverage-record-invalid")
      if (selector.kind !== "slice") {
        entry.ranges ??= new Int32Array(file.hunks.length + 1)
        entry.ranges[first - 1]++; entry.ranges[last]--; continue
      }
      const hunk = file.hunks[first - 1], start = selector.side === "L" ? hunk.old_start : hunk.new_start, count = selector.side === "L" ? hunk.old_count : hunk.new_count
      const left = Math.max(start, selector.start), right = Math.min(start + count - 1, selector.end)
      if (!count || left > right) throw new Error("coverage-record-invalid")
      const sides = entry.slices.get(first) ?? { L: [], R: [] }
      sides[selector.side].push([left, right]); entry.slices.set(first, sides)
    }
  }
  const result: CoverageRecord["captures"] = []
  let bytes = 0
  for (const [id, scope] of scopes) {
    const selection = selected.get(id), manifest = scope.view.manifest
    if (scope.unavailableReason && !manifest.files.length) {
      result.push({ capture: id, ...scope.binding, source: manifest.source, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks, covered_hunks: 0,
        uncovered_hunks: manifest.hunks, uncovered_records: manifest.reviewable_files, uncovered: [{ coordinate: "#*", reason: "unavailable", detail: scope.unavailableReason }], excluded: [] })
      continue
    }
    const uncovered: Uncovered[] = [], excluded: { coordinate: string; reason: string }[] = []
    let coveredHunks = 0, uncoveredRecords = 0
    const add = (coordinate: string, reason: Uncovered["reason"], detail: string) => {
      const row = { coordinate, reason, detail }
      bytes += size(row)
      if (bytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
      uncovered.push(row)
    }
    for (const file of manifest.files) {
      if (file.excluded !== undefined) {
        const row = { coordinate: `${file.path}#*`, reason: file.excluded }
        bytes += size(row)
        if (bytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
        excluded.push(row); continue
      }
      const entry = selection?.files.get(file.path), whole = selection?.whole || entry?.whole
      const unavailable = file.unavailable ?? scope.unavailable.get(`${file.path}#*`)
      const recordUnavailable = unavailable ?? file.hunks.map(hunk => scope.unavailable.get(`${file.path}#${hunk.n}`)).find(reason => reason !== undefined)
      if (!file.hunks.length || file.kind !== "text" || recordUnavailable) if (!whole || recordUnavailable) {
        uncoveredRecords++
        add(`${file.path}#*`, recordUnavailable ? "unavailable" : manifest.source === "api-bracketed" ? "limitation" : "not-covered", recordUnavailable ?? (manifest.source === "api-bracketed" ? "api-bracketed" : "not-retrieved"))
      }
      let ranges = 0
      for (const [index, hunk] of file.hunks.entries()) {
        ranges += entry?.ranges?.[index] ?? 0
        const slices = entry?.slices.get(hunk.n), hunkUnavailable = unavailable ?? scope.unavailable.get(`${file.path}#${hunk.n}`)
        const base = whole || ranges > 0 || contains(slices?.L ?? [], hunk.old_start, hunk.old_count)
        const head = whole || ranges > 0 || contains(slices?.R ?? [], hunk.new_start, hunk.new_count)
        const covered = !hunkUnavailable && manifest.source !== "api-bracketed" && (file.kind === "text" ? (whole || ranges > 0 || slices) && base && head : whole)
        if (covered) coveredHunks++
        else if (hunkUnavailable) add(`${file.path}#${hunk.n}`, "unavailable", hunkUnavailable)
        else if (manifest.source === "api-bracketed") add(`${file.path}#${hunk.n}`, "limitation", "api-bracketed")
        else if (file.kind === "text" && slices) {
          if (!base) add(`${file.path}#${hunk.n}`, "base-side-uncovered", "base-range-not-covered")
          if (!head) add(`${file.path}#${hunk.n}`, "head-side-uncovered", "head-range-not-covered")
        } else add(`${file.path}#${hunk.n}`, "not-covered", "not-retrieved")
      }
    }
    result.push({ capture: id, ...scope.binding, source: manifest.source, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks,
      covered_hunks: coveredHunks, uncovered_hunks: manifest.hunks - coveredHunks, uncovered_records: uncoveredRecords, uncovered, excluded })
  }
  return result
}

/** Live identity ownership gates journal-ordered settlement reads; invalid state rejects, and only latest covered assignments enter the union. */
export function readRunCoverage(stateDirectory: string, evidenceId: string): { ok: true; record: CoverageRecord } | { ok: false; reason: "coverage-unknown" | "coverage-released" | "coverage-invalid" } {
  const result = computeRunCoverage(stateDirectory, evidenceId)
  if (result.ok) return result
  return { ok: false, reason: result.reason === "coverage-unknown" || result.reason === "coverage-released" ? result.reason : "coverage-invalid" }
}

function computeRunCoverage(stateDirectory: string, evidenceId: string, pending?: CoverageRecord): { ok: true; record: CoverageRecord } | ReadFailure {
  if (typeof evidenceId !== "string" || !/^[a-f0-9]{64}$/.test(evidenceId)) return { ok: false, reason: "coverage-unknown" }
  try {
    const key = `${repositoryKey(stateDirectory)}\0${evidenceId}`, resolved = resolveEvidenceRecord(stateDirectory, evidenceId)
    if (!resolved.ok) {
      const remembered = runLocations.get(key)
      return { ok: false, reason: resolved.reason === "released" || remembered && !fs.existsSync(remembered) ? "coverage-released" : resolved.reason === "invalid" ? "coverage-invalid" : "coverage-unknown" }
    }
    const area = locateIdentityArea(stateDirectory, evidenceId)
    if (!area) return { ok: false, reason: "coverage-invalid" }
    runLocations.delete(key)
    while (runLocations.size >= 1024) runLocations.delete(runLocations.keys().next().value!)
    runLocations.set(key, area.root)
    const scopes = identityCaptures(stateDirectory, resolved.identity, area), journal = journalFiles(area)
    const latest = new Map<string, string>(), expected = new Map<string, string>()
    let settledAt = readJson<{ created: string }>(join(area.root, "owner.json"), 1024).created, labelBytes = 0
    for (const [index, path] of journal.entries()) {
      const entry = readSettlement(path, index + 1), labels = hash(entry.units), prior = expected.get(entry.coverage_id)
      if (prior !== undefined && prior !== labels) throw new Error("coverage-record-invalid")
      expected.set(entry.coverage_id, labels)
      for (const label of entry.units) {
        if (!latest.has(label)) labelBytes += Buffer.byteLength(label) + 64
        if (labelBytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
        latest.set(label, entry.coverage_id)
      }
      settledAt = entry.settled_at
    }
    if (pending) for (const unit of pending.units) latest.set(unit.unit, pending.coverage_id)
    const selected = new Map<string, CoverageRecord["units"][number]>(), seen = new Set<string>(), used = new Set(latest.values())
    let unitBytes = 0
    const directory = join(area.root, "coverage")
    if (fs.existsSync(directory)) {
      checkDirectory(directory)
      const opened = fs.opendirSync(directory)
      let count = 0, scanned = 0
      try {
        let file: fs.Dirent | null
        while ((file = opened.readSync()) !== null) {
          if (++scanned > COVERAGE_MAX_SETTLEMENTS * 2 + 1) throw new Error("coverage-record-invalid")
          if (file.name.startsWith("pending-")) continue
          if (!/^[a-f0-9]{24}\.json$/.test(file.name) || ++count > COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-record-invalid")
          const id = file.name.slice(0, -5), record = readRecordFile(join(directory, file.name), id)
          if (record.captures.some(capture => capture.evidence_id !== evidenceId || !scopes.has(capture.capture))) throw new Error("coverage-record-invalid")
          const labels = expected.get(id)
          if (labels !== undefined && labels !== hash(record.units.map(unit => unit.unit))) throw new Error("coverage-record-invalid")
          seen.add(id)
          for (const unit of record.units) if (latest.get(unit.unit) === id) {
            unitBytes += size(unit)
            if (unitBytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
            selected.set(unit.unit, unit)
          }
          if (used.has(id)) retainUnavailable(scopes, record)
        }
      } finally { opened.closeSync() }
    }
    if ([...expected.keys()].some(id => !seen.has(id))) throw new Error("coverage-record-invalid")
    if (pending) {
      if (pending.captures.some(capture => capture.evidence_id !== evidenceId || !scopes.has(capture.capture))) throw new Error("coverage-record-invalid")
      for (const unit of pending.units) {
        unitBytes += size(unit) - (selected.has(unit.unit) ? size(selected.get(unit.unit)) : 0)
        if (unitBytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
        selected.set(unit.unit, unit)
      }
      retainUnavailable(scopes, pending)
      settledAt = pending.settled_at
    }
    const units = [...latest.keys()].map(label => { const unit = selected.get(label); if (!unit) throw new Error("coverage-record-invalid"); return unit })
    const totals = { units: units.length, covered_units: 0, units_with_gaps: 0, units_without_delivery: 0 }
    for (const unit of units) {
      if (unit.status === "covered") totals.covered_units++
      else if (unit.status === "gaps") totals.units_with_gaps++
      else totals.units_without_delivery++
    }
    const record: CoverageRecord = { schema: COVERAGE_RECORD_SCHEMA, coverage_id: "", settled_at: settledAt, totals, units, captures: aggregateCaptures(scopes, units) }
    record.coverage_id = runRecordId(record)
    if (size(record) > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
    return { ok: true, record }
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "coverage-result-limit" ? error.message : "coverage-invalid" } }
}

function retainUnavailable(scopes: Map<string, CaptureScope>, record: CoverageRecord): void {
  for (const capture of record.captures) {
    const scope = scopes.get(capture.capture)!
    for (const row of capture.uncovered) if (row.reason === "unavailable") {
      const coordinate = parseCoordinate(row.coordinate)
      if (!coordinate.ok) continue
      const file = scope.view.get(coordinate.coordinate.path)
      if (coordinate.coordinate.selector.kind === "all" && file?.hunks.length) continue
      const prior = scope.unavailable.get(row.coordinate)
      if (prior === undefined || row.detail < prior) scope.unavailable.set(row.coordinate, row.detail)
    }
  }
}

type ResponseIndex = { response_id: string; pages: number; sha256: string[] }
const responseDigest = (value: unknown) => createHash("sha256").update(canonicalEvidenceJson(value)).digest("hex")

function responseDirectory(area: RunArea, units: CoverageInput["units"]): string {
  return join(area.root, "coverage-responses", responseDigest(units))
}

function writeResponse(area: RunArea, units: CoverageInput["units"], pages: CoverageSuccess[], activate: boolean): void {
  const parent = join(area.root, "coverage-responses"), request = responseDirectory(area, units), responseId = responseDigest(pages)
  privateDirectory(parent)
  if (!fs.existsSync(request) && boundedNames(parent, COVERAGE_MAX_SETTLEMENTS + 1).length >= COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-result-limit")
  privateDirectory(request)
  const directory = join(request, responseId)
  if (!fs.existsSync(directory)) {
    if (boundedNames(request, COVERAGE_MAX_SETTLEMENTS + 2).filter(name => /^[a-f0-9]{64}$/.test(name)).length >= COVERAGE_MAX_SETTLEMENTS) throw new Error("coverage-result-limit")
    const staging = join(request, `pending-${randomUUID()}`)
    fs.mkdirSync(staging, { mode: 0o700 })
    try {
      for (const [index, page] of pages.entries()) fs.writeFileSync(join(staging, `${index + 1}.json`), canonicalEvidenceJson(page), { flag: "wx", mode: 0o600 })
      try { fs.renameSync(staging, directory) } catch (error) { if (!["EEXIST", "ENOTEMPTY"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error }
    } finally { fs.rmSync(staging, { recursive: true, force: true }) }
  }
  if (activate) {
    const temporary = join(request, `pending-${randomUUID()}`), index: ResponseIndex = { response_id: responseId, pages: pages.length, sha256: pages.map(responseDigest) }
    try {
      fs.writeFileSync(temporary, canonicalEvidenceJson(index), { flag: "wx", mode: 0o600 })
      fs.renameSync(temporary, join(request, "current.json"))
    } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
  }
}

function readResponsePage(area: RunArea, units: CoverageInput["units"], page: number): CoverageSuccess | ReadFailure {
  try {
    const request = responseDirectory(area, units)
    checkDirectory(request)
    const index = readJson<ResponseIndex>(join(request, "current.json"), COVERAGE_RESULT_MAX_BYTES, true)
    if (!/^[a-f0-9]{64}$/.test(index.response_id) || !Number.isSafeInteger(index.pages) || index.pages < 1 || !Array.isArray(index.sha256) || index.sha256.length !== index.pages) throw new Error("coverage-record-invalid")
    if (page > index.pages) return { ok: false, reason: "page-out-of-range", pages: index.pages }
    const directory = join(request, index.response_id)
    checkDirectory(directory)
    const result = readJson<CoverageSuccess>(join(directory, `${page}.json`), EVIDENCE_RESPONSE_MAX_BYTES, true)
    if (!result.ok || result.settled !== true || result.page !== page || result.pages !== index.pages || responseDigest(result) !== index.sha256[page - 1]) throw new Error("coverage-record-invalid")
    return result
  } catch { return { ok: false, reason: "coverage-record-unavailable" } }
}

/** Only prior, labelled detector deliveries in one host session count; degraded captures always yield limitation gaps. */
export function coverageEvidence(input: CoverageInput, options: EvidenceOptions): CoverageSuccess | ReadFailure {
  const invalid = coverageInputReason(input)
  if (invalid) return { ok: false, reason: invalid }
  try {
    const named = new Map<string, ReturnType<typeof openCapture>>()
    let area: RunArea | undefined
    for (const unit of input.units) for (const group of unit.assigned) {
      if (named.has(group.capture)) continue
      const view = coverageView(options.stateDirectory, group.capture)
      if ("ok" in view) return view
      const owner = locateCaptureArea(options.stateDirectory!, group.capture)
      if (!owner) return { ok: false, reason: "capture-unknown" }
      if (area && area.root !== owner.root) return { ok: false, reason: "invalid-input:units" }
      area = owner
      named.set(group.capture, view)
    }
    if ((input.page ?? 1) > 1) return readResponsePage(area!, input.units, input.page!)
    const bindings = [...named].map(([id, view]) => captureBinding(area!, id, view, new Set(named.keys()), options))
    if (new Set(bindings.map(binding => binding.evidence_id)).size !== 1) throw new Error("coverage-identity-unavailable")
    const identity = resolveEvidenceRecord(options.stateDirectory!, bindings[0].evidence_id)
    if (!identity.ok) throw new Error("coverage-identity-unavailable")
    const scopes = identityCaptures(options.stateDirectory!, identity.identity, area!), captures = new Map<string, CaptureState>()
    const root = join(area!.root, "delivery"), runDeliveries = delivered(root)
    const runRequests = deliveryRequests(root, runDeliveries)
    const labels = new Map([...new Set(runDeliveries.map(delivery => delivery.session))].map(session => [session, firstLabel(root, session)]))
    for (const [id, scope] of scopes) {
      const deliveries = runDeliveries.filter(delivery => delivery.capture === id)
      const keys = new Set(deliveries.map(delivery => delivery.request))
      captures.set(id, { ...scope, deliveries, requests: runRequests.filter(request => keys.has(request.key)) })
    }
    if ([...named.keys()].some(id => !captures.has(id))) throw new Error("coverage-identity-unavailable")
    for (const [id, capture] of captures) if (!capture.unavailableReason) for (const request of capture.requests) {
      const layout = evidenceLayout({ capture: id, coordinates: request.coordinates }, options)
      if ("ok" in layout) return layout
      for (const issue of layout.issues) if (issue.path && issue.unavailable) capture.unavailable.set(`${issue.path}#${issue.hunk ?? "*"}`, issue.unavailable)
    }
    const units: UnitSummary[] = [], summaries: CaptureCounts[] = [], details: Detail[] = []
    const recordUnits: CoverageRecord["units"] = []
    const captureOrder = new Map([...captures.keys()].map((id, index) => [id, index]))
    const fileOrder = new Map([...captures].map(([id, value]) => [id, new Map(value.view.manifest.files.map((file, index) => [file.path, index]))]))
    const gapPosition = (gap: Gap): number[] => {
      const parsed = parseCoordinate(gap.coordinate)
      if (!parsed.ok) return [captureOrder.get(gap.capture)!, Number.MAX_SAFE_INTEGER, 0]
      const { path, selector } = parsed.coordinate
      return [captureOrder.get(gap.capture)!, path === "" ? -1 : fileOrder.get(gap.capture)!.get(path) ?? Number.MAX_SAFE_INTEGER,
        selector.kind === "all" ? 0 : selector.kind === "range" ? selector.start : selector.n]
    }
    let detailBytes = 0
    const addDetail = (detail: Detail) => {
      detailBytes += size(detail)
      if (detailBytes > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
      details.push(detail)
    }
    for (const unit of input.units) {
      const sessions = new Map<string, Delivery>()
      for (const delivery of runDeliveries) {
        if (delivery.unit === unit.unit && delivery.session !== "unattributed" && detector(delivery.agent)) sessions.set(JSON.stringify([delivery.session, delivery.agent]), delivery)
      }
      const assigned = unit.assigned.reduce((count, group) => count + group.coordinates.length, 0)
      const results: { session: string; agent: string; gaps: Gap[] }[] = []
      for (const delivery of [...sessions.values()].sort((a, b) => a.session.localeCompare(b.session) || a.agent.localeCompare(b.agent))) {
        const gaps: Gap[] = []
        for (const group of unit.assigned) {
          const capture = captures.get(group.capture)!
          const requests = labels.get(delivery.session) === unit.unit ? capture.requests.filter(request => {
            const received = capture.deliveries.filter(value => value.session === delivery.session && value.agent === delivery.agent && value.unit === unit.unit && value.request === request.key)
            const pages = received[0]?.pages ?? 0, indexes = new Set(received.filter(value => value.pages === pages).map(value => value.page))
            return pages > 0 && indexes.size === pages && Array.from({ length: pages }, (_, index) => index + 1).every(index => indexes.has(index))
          }) : []
          for (const coordinate of group.coordinates) {
            const base = { capture: group.capture, coordinate }
            const completed = requests.filter(request => request.coordinates.includes(coordinate))
            if (!completed.length) { gaps.push({ ...base, reason: "not-retrieved" }); continue }
            const resolved = resolveCoordinate(capture.view, coordinate)
            if (!resolved.ok) {
              gaps.push(resolved.error === "unavailable" ? { ...base, reason: "unavailable", unavailable: resolved.reason ?? "unavailable" } : { ...base, reason: "coordinate-error", error: resolved.error }); continue
            }
            let unavailable = resolved.files.find(value => value.file.unavailable)?.file.unavailable
            if (!capture.unavailableReason) for (const request of completed) {
              const layout = evidenceLayout({ capture: group.capture, coordinates: request.coordinates }, options)
              if ("ok" in layout) return layout
              unavailable ??= layout.issues.find(issue => issue.coordinate === coordinate && issue.unavailable)?.unavailable
            }
            if (unavailable) gaps.push({ ...base, reason: "unavailable", unavailable })
            else if (capture.view.manifest.source === "api-bracketed") gaps.push({ ...base, reason: "limitation", limitation: "api-bracketed" })
          }
        }
        gaps.sort((a, b) => {
          const left = gapPosition(a), right = gapPosition(b)
          return left[0] - right[0] || left[1] - right[1] || left[2] - right[2] || a.coordinate.localeCompare(b.coordinate)
        })
        results.push({ session: delivery.session, agent: delivery.agent, gaps })
      }
      const matching = unit.session && labels.get(unit.session) === unit.unit ? results.filter(result => result.session === unit.session) : []
      const winner = matching.find(result => result.gaps.length === 0)
      const best = winner ?? [...matching].sort((a, b) => a.gaps.length - b.gaps.length)[0]
      const gaps: Record<string, number> = {}
      for (const gap of best?.gaps ?? []) gaps[gap.reason] = (gaps[gap.reason] ?? 0) + 1
      if (!best) gaps["not-retrieved"] = assigned
      const others = [...new Set(results.map(result => result.session))].filter(session => session !== unit.session)
      units.push({ unit: unit.unit, status: winner ? "covered" : best ? "gaps" : "no-delivery", sessions: results.length, assigned, covered: best ? assigned - best.gaps.length : 0, gaps,
        other_sessions: [], other_sessions_omitted: others.length })
      recordUnits.push({ unit: unit.unit, status: winner ? "covered" : best ? "gaps" : "no-delivery", assigned: unit.assigned.map(group => ({ capture: group.capture, coordinates: [...group.coordinates] })),
        assigned_count: assigned, covered_count: best ? assigned - best.gaps.length : 0, gaps, settled_session: winner?.session ?? null,
        sessions: results.map(result => ({ session: result.session, agent: result.agent, status: result.gaps.length ? "gaps" : "covered", covered_count: assigned - result.gaps.length, gaps: result.gaps })) })
      for (const result of results) {
        if (!result.gaps.length) addDetail({ unit: unit.unit, session: result.session, agent: result.agent, status: "covered", assigned, covered: assigned, gaps: [] })
        else for (const gap of result.gaps) addDetail({ unit: unit.unit, session: result.session, agent: result.agent, status: "gaps", assigned, covered: assigned - result.gaps.length, gaps: [gap] })
      }
    }
    const recordCaptures = aggregateCaptures(captures, recordUnits)
    for (const capture of recordCaptures) {
      const { uncovered, excluded } = capture
      summaries.push(captureCounts(capture))
      const byPath = new Map<string, Detail[]>()
      for (const row of [...uncovered.map(gap => ({ capture: capture.capture, ...gap })), ...excluded.map(row => ({ capture: capture.capture, coordinate: row.coordinate, excluded: row.reason }))]) {
        const path = row.coordinate.slice(0, row.coordinate.lastIndexOf("#")), rows = byPath.get(path) ?? []
        rows.push(row); byPath.set(path, rows)
      }
      for (const file of captures.get(capture.capture)!.view.manifest.files) for (const row of byPath.get(file.path) ?? []) addDetail(row)
    }
    const totals = { units: units.length, covered_units: units.filter(unit => unit.status === "covered").length, units_with_gaps: units.filter(unit => unit.status === "gaps").length, units_without_delivery: units.filter(unit => unit.status === "no-delivery").length }
    const record: CoverageRecord = { schema: COVERAGE_RECORD_SCHEMA, coverage_id: "", settled_at: new Date().toISOString(), totals, units: recordUnits, captures: recordCaptures }
    record.coverage_id = recordId(record)
    if (size(record) > COVERAGE_RESULT_MAX_BYTES) return { ok: false, reason: "coverage-result-limit" }
    if (journalFiles(area!).length >= COVERAGE_MAX_SETTLEMENTS) return { ok: false, reason: "coverage-journal-limit" }
    const recordDirectory = join(area!.root, "coverage")
    if (fs.existsSync(recordDirectory) && !fs.lstatSync(recordDirectory).isDirectory()) return { ok: false, reason: "coverage-record-unavailable" }
    const preview = computeRunCoverage(options.stateDirectory!, identity.identity.evidence_id, record)
    if (!preview.ok) return { ok: false, reason: preview.reason === "coverage-result-limit" ? preview.reason : "coverage-record-invalid" }
    const summary = { units, captures: summaries }, run = runSummary(preview.record)
    const envelope = { ok: true, settled: true, coverage_id: record.coverage_id, run: maximumCounts(run), page: Number.MAX_SAFE_INTEGER, pages: Number.MAX_SAFE_INTEGER, details_complete: false, totals, summary, summary_complete: true, details: [], api_calls: 0 }
    if (size(envelope) > EVIDENCE_RESPONSE_MAX_BYTES || size(run) > EVIDENCE_RESPONSE_MAX_BYTES) return { ok: false, reason: "coverage-result-limit" }
    for (const [index, unit] of input.units.entries()) {
      const other = [...new Set(recordUnits[index].sessions.map(session => session.session))].find(session => session !== unit.session)
      if (!other) continue
      units[index].other_sessions = [other]; units[index].other_sessions_omitted--
      if (size(envelope) + 4096 > EVIDENCE_RESPONSE_MAX_BYTES) { units[index].other_sessions = []; units[index].other_sessions_omitted++ }
    }
    const pages = indexedPages(details, size(envelope))
    const results: CoverageSuccess[] = pages.map((details, index) => ({ ok: true, settled: true, coverage_id: record.coverage_id, run, page: index + 1, pages: pages.length, details_complete: index + 1 === pages.length, totals, summary, summary_complete: true, details }))
    if (results.reduce((count, value) => count + size(value), 0) > COVERAGE_RESULT_MAX_BYTES) return { ok: false, reason: "coverage-result-limit" }
    writeResponse(area!, input.units, results, false)
    settleRecord(area!, record, options)
    const settled = computeRunCoverage(options.stateDirectory!, identity.identity.evidence_id)
    if (!settled.ok) return { ok: false, reason: settled.reason === "coverage-result-limit" ? settled.reason : "coverage-record-invalid" }
    const settledRun = runSummary(settled.record)
    publishRecord(area!, settled.record, options, "coverage-run")
    for (const result of results) result.run = settledRun
    if (results.some(result => size({ ...result, api_calls: 0 }) > EVIDENCE_RESPONSE_MAX_BYTES)) return { ok: false, reason: "coverage-result-limit" }
    writeResponse(area!, input.units, results, true)
    return readResponsePage(area!, input.units, 1)
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "page-item-exceeds-limit" ? "coverage-result-limit" : error instanceof Error && ["ledger-limit", "coverage-result-limit", "coverage-record-unavailable", "coverage-record-invalid", "coverage-identity-unavailable", "coverage-journal-limit", "coverage-journal-invalid", "coverage-journal-unavailable"].includes(error.message) ? error.message : "ledger-unavailable" } }
}
