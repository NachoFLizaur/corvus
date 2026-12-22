import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { parseCoordinate, resolveCoordinate } from "./review-evidence-coordinates"
import type { openCapture } from "./review-evidence-capture"
import { canonicalEvidenceJson, type EvidenceIdentity } from "./review-evidence-identity"
import { captured, digest, evidenceLayout, EVIDENCE_COORDINATE_MAX_LENGTH, EVIDENCE_RESPONSE_MAX_BYTES, readCaptureViews, resolveEvidenceRecord, size, type CaptureViews, type EvidenceOptions, type ReadFailure } from "./review-evidence-ops"
import { cacheRoot, locateCapture, locateCaptureArea, locateIdentityArea, repositoryKey, RUN_AREA_SCAN_LIMIT, type RunArea } from "./review-run-area"

export const COVERAGE_MAX_UNITS = 64
export const COVERAGE_MAX_ARGUMENT_BYTES = 65_536
export const DELIVERY_MAX_RECORDS = 65_536
export const DELIVERY_MAX_REQUEST_BYTES = 256 * 1024
export const COVERAGE_RESULT_MAX_BYTES = 16 * 1024 * 1024
export const COVERAGE_RECORD_SCHEMA = "coverage/1"
export const COVERAGE_MAX_SETTLEMENTS = 4096
export { aggregateCaptures, entries, identityCaptures, publish, readJson }
export type CoverageInput = { evidence_id?: string; units: { unit: string; session?: string; assigned: { capture: string; coordinates: string[] }[] }[]; page?: number }
type Delivery = { session: string; agent: string; unit: string; capture: string; request: string; page: number; pages: number }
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
const locations = new Map<string, string>()
type CaptureScope = { view: ReturnType<typeof openCapture>; binding: { evidence_id: string; view: "primary" | "staged" }; unavailable: Map<string, string>; unavailableReason?: string }
type Settlement = { request: string; call: string; run: string; settled_at: string }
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

function remember(stateDirectory: string, id: string, root: string): void {
  const key = `${repositoryKey(stateDirectory)}\0${id}`
  locations.delete(key)
  while (locations.size >= 1024) locations.delete(locations.keys().next().value!)
  locations.set(key, root)
}

function readJson<T>(path: string, bound: number): T {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    const stat = fs.fstatSync(fd)
    if (!stat.isFile() || stat.size > bound) throw new Error("ledger-unavailable")
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(fs.readFileSync(fd))) as T
  } finally { fs.closeSync(fd) }
}

function entries(directory: string): string[] {
  if (!fs.existsSync(directory)) return []
  checkDirectory(directory)
  return fs.readdirSync(directory).filter(name => !name.startsWith("pending-")).sort()
}

/** Publishes complete bytes once: linking is the atomic claim, and false means the name was already taken. Files are never replaced or removed. */
function publish(directory: string, name: string, value: unknown, limit: number): boolean {
  privateDirectory(directory)
  const path = join(directory, name), temporary = join(directory, `pending-${randomUUID()}`)
  if (fs.existsSync(path)) return false
  if (fs.readdirSync(directory).length >= limit) throw new Error("publication-limit")
  try {
    fs.writeFileSync(temporary, JSON.stringify(value), { flag: "wx", mode: 0o600 })
    fs.linkSync(temporary, path)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error
    return false
  } finally { fs.rmSync(temporary, { force: true }) }
}

/** The name is recomputed from the content on every read; a mismatch rejects the record. */
function readRecord(root: string, id: string): CoverageRecord {
  const directory = join(root, "coverage")
  checkDirectory(directory)
  const record = readJson<CoverageRecord>(join(directory, `${id}.json`), COVERAGE_RESULT_MAX_BYTES)
  if (record.schema !== COVERAGE_RECORD_SCHEMA || record.coverage_id !== id || ![recordId(record), runRecordId(record)].includes(id)) throw new Error("coverage-record-invalid")
  return record
}

/** One file per settlement, in commit order; the last names the current run record. */
function settlements(root: string, evidenceId: string): Settlement[] {
  const directory = join(root, "coverage-order")
  return entries(directory).filter(name => name.startsWith(evidenceId)).map(name => readJson<Settlement>(join(directory, name), 1024))
}

/** Stored views must match the live declared ones, so foreign or altered captures reject; the current run carries the latest settlement time. */
function ownedRecord(record: CoverageRecord, evidenceId: string, scopes: Map<string, CaptureScope>, latest?: Settlement): CoverageRecord {
  if (record.captures.some(capture => capture.evidence_id !== evidenceId || scopes.get(capture.capture)?.binding.view !== capture.view)) throw new Error("coverage-record-invalid")
  return latest?.run === record.coverage_id ? { ...record, settled_at: latest.settled_at } : record
}

/** Live identity lookup and capture ownership gate each repository-scoped read; invalid records reject and release has no bypass. */
export function readCoverageRecord(stateDirectory: string, coverageId: string): { ok: true; record: CoverageRecord } | { ok: false; reason: "coverage-unknown" | "coverage-released" | "coverage-invalid" } {
  if (typeof coverageId !== "string" || !/^[a-f0-9]{24}$/.test(coverageId)) return { ok: false, reason: "coverage-invalid" }
  try {
    const repo = repositoryKey(stateDirectory), parent = join(cacheRoot(), repo), remembered = locations.get(`${repo}\0${coverageId}`)
    const run = fs.existsSync(parent) && boundedNames(parent, RUN_AREA_SCAN_LIMIT).find(name => /^[a-f0-9]{64}$/.test(name) && fs.existsSync(join(parent, name, "coverage", `${coverageId}.json`)))
    if (!run) return { ok: false, reason: remembered && !fs.existsSync(remembered) ? "coverage-released" : "coverage-unknown" }
    const root = join(parent, run), record = readRecord(root, coverageId), { capture, evidence_id } = record.captures[0]
    const identity = resolveEvidenceRecord(stateDirectory, evidence_id), area = locateCaptureArea(stateDirectory, capture)
    if (!identity.ok || area?.root !== root) return { ok: false, reason: "coverage-invalid" }
    const owned = ownedRecord(record, evidence_id, identityCaptures(stateDirectory, identity.identity, area), settlements(root, evidence_id).at(-1))
    remember(stateDirectory, coverageId, root)
    return { ok: true, record: owned }
  } catch { return { ok: false, reason: "coverage-invalid" } }
}

/** Content-derived names are recomputed on every read, so an altered entry rejects the ledger. */
function ledger<T>(directory: string, key: (value: T) => unknown = value => value): T[] {
  return entries(directory).map(name => {
    const value = readJson<T>(join(directory, name), DELIVERY_MAX_REQUEST_BYTES)
    if (name !== `${hash(key(value))}.json`) throw new Error("ledger-unavailable")
    return value
  })
}

/** Live capture ownership gates publication before evidence returns; failures reject, with no attribution bypass.
 * The first atomic claim fixes a host session's label; later labels stay recorded but earn no credit. */
export function recordDelivery(input: { capture: string; coordinates: string[]; unit?: string }, page: number, pages: number, options: EvidenceOptions): ReadFailure | undefined {
  const { capture, coordinates, unit } = input, { agent, sessionId: session } = options
  if (!validUnit(unit) || !agent || !detector(agent) || !session || session === "unattributed" || session.length > 256) return
  const located = options.stateDirectory && locateCapture(options.stateDirectory, capture)
  if (!located || !located.ok) return { ok: false, reason: located ? `capture-${located.reason}` : "state-directory-unavailable" }
  if (size(coordinates) > DELIVERY_MAX_REQUEST_BYTES) return { ok: false, reason: "ledger-limit" }
  try {
    const root = join(located.area.root, "delivery"), request = hash(coordinates), delivery: Delivery = { session, agent, unit, capture, request, page, pages }
    privateDirectory(root)
    publish(join(root, "coordinates"), `${request}.json`, coordinates, DELIVERY_MAX_RECORDS)
    publish(join(root, "deliveries"), `${hash(delivery)}.json`, delivery, DELIVERY_MAX_RECORDS)
    publish(join(root, "labels"), `${hash(session)}.json`, { session, unit }, DELIVERY_MAX_RECORDS)
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "publication-limit" ? "ledger-limit" : "ledger-unavailable" } }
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
    if (value.evidence_id !== undefined && !/^[a-f0-9]{64}$/.test(value.evidence_id) || Object.keys(value).some(key => !["evidence_id", "units", "page"].includes(key)) || !Array.isArray(value.units) || value.units.length < 1) return "invalid-input:units"
    if (value.page !== undefined && (!Number.isSafeInteger(value.page) || value.page < 1)) return "invalid-input:units"
    const labels = new Set<string>()
    const valid = value.units.every(unit => {
      if (!unit || Object.keys(unit).some(key => !["assigned", "unit", "session"].includes(key)) || !validUnit(unit.unit) || labels.has(unit.unit) || (unit.assigned === undefined ? !value.evidence_id : !Array.isArray(unit.assigned) || !unit.assigned.length)
        || unit.session !== undefined && !validSession(unit.session)) return false
      labels.add(unit.unit)
      return (unit.assigned ?? []).every(group => group && Object.keys(group).sort().join(",") === "capture,coordinates" && typeof group.capture === "string" && group.capture.length > 0 && group.capture.length <= 256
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

function aggregateCaptures(scopes: Map<string, CaptureScope>, units: Pick<CoverageRecord["units"][number], "status" | "assigned">[]): CoverageRecord["captures"] {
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

/** Live identity ownership gates the read; the last settlement names one immutable record, and only latest covered assignments are in its union. */
export function readRunCoverage(stateDirectory: string, evidenceId: string): { ok: true; record: CoverageRecord } | { ok: false; reason: "coverage-unknown" | "coverage-released" | "coverage-invalid" } {
  if (typeof evidenceId !== "string" || !/^[a-f0-9]{64}$/.test(evidenceId)) return { ok: false, reason: "coverage-unknown" }
  try {
    const resolved = resolveEvidenceRecord(stateDirectory, evidenceId)
    if (!resolved.ok) {
      const remembered = locations.get(`${repositoryKey(stateDirectory)}\0${evidenceId}`)
      return { ok: false, reason: resolved.reason === "released" || remembered && !fs.existsSync(remembered) ? "coverage-released" : resolved.reason === "invalid" ? "coverage-invalid" : "coverage-unknown" }
    }
    const area = locateIdentityArea(stateDirectory, evidenceId)
    if (!area) return { ok: false, reason: "coverage-invalid" }
    remember(stateDirectory, evidenceId, area.root)
    const scopes = identityCaptures(stateDirectory, resolved.identity, area), latest = settlements(area.root, evidenceId).at(-1)
    if (latest) return { ok: true, record: ownedRecord(readRecord(area.root, latest.run), evidenceId, scopes, latest) }
    return { ok: true, record: mergeRun(scopes, readJson<{ created: string }>(join(area.root, "owner.json"), 1024).created) }
  } catch { return { ok: false, reason: "coverage-invalid" } }
}

function sealRecord(units: CoverageRecord["units"], captures: CoverageRecord["captures"], settled_at: string, id: typeof recordId): CoverageRecord {
  const count = (status: UnitSummary["status"]) => units.filter(unit => unit.status === status).length
  const record: CoverageRecord = { schema: COVERAGE_RECORD_SCHEMA, coverage_id: "", settled_at, units, captures,
    totals: { units: units.length, covered_units: count("covered"), units_with_gaps: count("gaps"), units_without_delivery: count("no-delivery") } }
  record.coverage_id = id(record)
  if (size(record) > COVERAGE_RESULT_MAX_BYTES) throw new Error("coverage-result-limit")
  return record
}

/** Labels keep their first position and take their latest unit; captures are recomputed from the merged units. */
function mergeRun(scopes: Map<string, CaptureScope>, settledAt: string, prior?: CoverageRecord, call?: CoverageRecord): CoverageRecord {
  const units = [...new Map([...prior?.units ?? [], ...call?.units ?? []].map(unit => [unit.unit, unit])).values()]
  if (prior) retainUnavailable(scopes, prior)
  return sealRecord(units, aggregateCaptures(scopes, units), settledAt, runRecordId)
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

type Read = { coordinates: string[]; issues: Exclude<ReturnType<typeof evidenceLayout>, ReadFailure>["issues"] }

/** Only complete page sets in one host session under its first label count; degraded captures always yield limitation gaps. */
function settleUnits(input: CoverageInput, scopes: Map<string, CaptureScope>, root: string, options: EvidenceOptions): CoverageRecord["units"] | ReadFailure {
  const deliveries = ledger<Delivery>(join(root, "deliveries")), requests = new Map(ledger<string[]>(join(root, "coordinates")).map(coordinates => [hash(coordinates), coordinates]))
  const labels = new Map(ledger<{ session: string; unit: string }>(join(root, "labels"), label => label.session).map(label => [label.session, label.unit]))
  const reads = new Map<string, Read>(), received = new Map<string, number>(), completed = new Map<string, Read[]>()
  for (const { page, ...delivery } of deliveries) {
    const { session, agent, unit, capture, request, pages } = delivery, scope = scopes.get(capture), coordinates = requests.get(request)
    if (!scope || !coordinates) continue
    const id = JSON.stringify([capture, request]), group = JSON.stringify(delivery), reader = JSON.stringify([session, agent, unit, capture])
    let read = reads.get(id)
    if (!read) {
      const layout = scope.unavailableReason ? { issues: [] } : evidenceLayout({ capture, coordinates }, options)
      if ("ok" in layout) return layout
      for (const issue of layout.issues) if (issue.path && issue.unavailable) scope.unavailable.set(`${issue.path}#${issue.hunk ?? "*"}`, issue.unavailable)
      reads.set(id, read = { coordinates, issues: layout.issues })
    }
    received.set(group, (received.get(group) ?? 0) + 1)
    if (received.get(group) === pages) completed.set(reader, [...completed.get(reader) ?? [], read])
  }
  const captureOrder = [...scopes.keys()], fileOrder = new Map([...scopes].map(([id, scope]) => [id, new Map(scope.view.manifest.files.map((file, index) => [file.path, index]))]))
  const position = (gap: Gap): number[] => {
    const parsed = parseCoordinate(gap.coordinate), capture = captureOrder.indexOf(gap.capture)
    if (!parsed.ok) return [capture, Number.MAX_SAFE_INTEGER, 0]
    const { path, selector } = parsed.coordinate
    return [capture, path === "" ? -1 : fileOrder.get(gap.capture)!.get(path) ?? Number.MAX_SAFE_INTEGER, selector.kind === "all" ? 0 : selector.kind === "range" ? selector.start : selector.n]
  }
  const gapOf = (capture: string, coordinate: string, reads: Read[]): Gap | undefined => {
    const base = { capture, coordinate }, scope = scopes.get(capture)!, complete = reads.filter(read => read.coordinates.includes(coordinate))
    if (!complete.length) return { ...base, reason: "not-retrieved" }
    const resolved = resolveCoordinate(scope.view, coordinate)
    if (!resolved.ok) return resolved.error === "unavailable" ? { ...base, reason: "unavailable", unavailable: resolved.reason ?? "unavailable" } : { ...base, reason: "coordinate-error", error: resolved.error }
    const unavailable = resolved.files.find(value => value.file.unavailable)?.file.unavailable
      ?? complete.flatMap(read => read.issues).find(issue => issue.coordinate === coordinate && issue.unavailable)?.unavailable
    if (unavailable) return { ...base, reason: "unavailable", unavailable }
    return scope.view.manifest.source === "api-bracketed" ? { ...base, reason: "limitation", limitation: "api-bracketed" } : undefined
  }
  return input.units.map(({ unit, session: dispatched, assigned }) => {
    const total = assigned.reduce((count, group) => count + group.coordinates.length, 0)
    const readers = new Map(deliveries.filter(delivery => delivery.unit === unit).map(({ session, agent }) => [JSON.stringify([session, agent]), { session, agent }]))
    const sessions = [...readers.values()].sort((a, b) => a.session.localeCompare(b.session) || a.agent.localeCompare(b.agent)).map(({ session, agent }) => {
      const gaps = assigned.flatMap(({ capture, coordinates }) => {
        const reads = labels.get(session) === unit ? completed.get(JSON.stringify([session, agent, unit, capture])) ?? [] : []
        return coordinates.flatMap(coordinate => gapOf(capture, coordinate, reads) ?? [])
      }).map(gap => ({ gap, at: position(gap) }))
        .sort((a, b) => a.at[0] - b.at[0] || a.at[1] - b.at[1] || a.at[2] - b.at[2] || a.gap.coordinate.localeCompare(b.gap.coordinate)).map(({ gap }) => gap)
      return { session, agent, status: gaps.length ? "gaps" as const : "covered" as const, covered_count: total - gaps.length, gaps }
    })
    const best = labels.get(dispatched!) === unit ? sessions.filter(result => result.session === dispatched).sort((a, b) => a.gaps.length - b.gaps.length)[0] : undefined
    const gaps: Record<string, number> = best ? {} : { "not-retrieved": total }
    for (const gap of best?.gaps ?? []) gaps[gap.reason] = (gaps[gap.reason] ?? 0) + 1
    return { unit, status: best?.status ?? "no-delivery", assigned: assigned.map(({ capture, coordinates }) => ({ capture, coordinates })), assigned_count: total, covered_count: best?.covered_count ?? 0,
      gaps, settled_session: best?.status === "covered" ? best.session : null, sessions }
  })
}

/** Every page derives from the same stored call and run records, so later pages repeat the original settlement. */
function coverageResponse(input: CoverageInput, call: CoverageRecord, run: CoverageRecord): CoverageSuccess | ReadFailure {
  const others = call.units.map((unit, index) => [...new Set(unit.sessions.map(result => result.session))].filter(session => session !== input.units[index].session))
  const units = call.units.map((unit, index): UnitSummary => ({ unit: unit.unit, status: unit.status, sessions: unit.sessions.length, assigned: unit.assigned_count, covered: unit.covered_count, gaps: unit.gaps,
    other_sessions: [], other_sessions_omitted: others[index].length }))
  const response: CoverageSuccess = { ok: true, settled: true, coverage_id: call.coverage_id, run: runSummary(run), page: Number.MAX_SAFE_INTEGER, pages: Number.MAX_SAFE_INTEGER, details_complete: false,
    totals: call.totals, summary: { units, captures: call.captures.map(captureCounts) }, summary_complete: true, details: [] }
  const envelope = () => size({ ...response, api_calls: 0 })
  if (envelope() > EVIDENCE_RESPONSE_MAX_BYTES) throw new Error("coverage-result-limit")
  for (const [index, [other]] of others.entries()) if (other) {
    const { other_sessions_omitted } = units[index]
    Object.assign(units[index], { other_sessions: [other], other_sessions_omitted: other_sessions_omitted - 1 })
    if (envelope() + 4096 > EVIDENCE_RESPONSE_MAX_BYTES) Object.assign(units[index], { other_sessions: [], other_sessions_omitted })
  }
  const details: Detail[] = [
    ...call.units.flatMap(unit => unit.sessions.flatMap(({ session, agent, status, covered_count, gaps }) => (gaps.length ? gaps.map(gap => [gap]) : [[]])
      .map(gaps => ({ unit: unit.unit, session, agent, status, assigned: unit.assigned_count, covered: covered_count, gaps })))),
    ...call.captures.flatMap(({ capture, uncovered, excluded }) => [...uncovered.map(row => ({ capture, ...row })), ...excluded.map(row => ({ capture, coordinate: row.coordinate, excluded: row.reason }))]),
  ]
  const pages = indexedPages(details, envelope()), page = input.page ?? 1
  if (page > pages.length) return { ok: false, reason: "page-out-of-range", pages: pages.length }
  return { ...response, page, pages: pages.length, details_complete: page === pages.length, details: pages[page - 1] }
}

/** Page one settles; later pages only read. Linking the next settlement number is the compare-and-swap: it succeeds only when the
 * run that was merged is still the last one, otherwise the newer run is merged again. A crashed writer leaves no lock. */
export function coverageEvidence(input: CoverageInput, options: EvidenceOptions): CoverageSuccess | ReadFailure {
  let failure = "ledger-unavailable"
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
    const bindings = [...named].map(([id, view]) => captureBinding(area!, id, view, new Set(named.keys()), options))
    if (new Set(bindings.map(binding => binding.evidence_id)).size !== 1) throw new Error("coverage-identity-unavailable")
    const { root } = area!, evidenceId = bindings[0].evidence_id, identity = resolveEvidenceRecord(options.stateDirectory!, evidenceId)
    if (!identity.ok) throw new Error("coverage-identity-unavailable")
    const scopes = identityCaptures(options.stateDirectory!, identity.identity, area!), request = digest(input.units)
    if ([...named.keys()].some(id => !scopes.has(id))) throw new Error("coverage-identity-unavailable")
    if ((input.page ?? 1) > 1) {
      failure = "coverage-record-unavailable"
      const settled = settlements(root, evidenceId).findLast(settlement => settlement.request === request)
      return settled ? coverageResponse(input, readRecord(root, settled.call), readRecord(root, settled.run)) : { ok: false, reason: failure }
    }
    const units = settleUnits(input, scopes, join(root, "delivery"), options)
    if ("ok" in units) return units
    const call = sealRecord(units, aggregateCaptures(scopes, units), new Date().toISOString(), recordId)
    failure = "coverage-record-unavailable"
    // Each lost claim means another settlement committed, so the settlement limit bounds the retries.
    for (;;) {
      const settled = settlements(root, evidenceId), latest = settled.at(-1), prior = latest && ownedRecord(readRecord(root, latest.run), evidenceId, scopes)
      const run = mergeRun(scopes, new Date().toISOString(), prior, call), response = coverageResponse(input, call, run)
      for (const record of [call, run]) {
        if (!publish(join(root, "coverage"), `${record.coverage_id}.json`, record, DELIVERY_MAX_RECORDS)) readRecord(root, record.coverage_id)
        remember(options.stateDirectory!, record.coverage_id, root)
      }
      const next: Settlement = { request, call: call.coverage_id, run: run.coverage_id, settled_at: run.settled_at }
      if (publish(join(root, "coverage-order"), `${evidenceId}-${String(settled.length + 1).padStart(8, "0")}.json`, next, COVERAGE_MAX_SETTLEMENTS)) return response
    }
  } catch (error) {
    const reason = error instanceof Error ? error.message : ""
    return { ok: false, reason: reason.endsWith("-limit") ? "coverage-result-limit" : reason.startsWith("coverage-") ? reason : failure }
  }
}
