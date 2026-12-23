import { createHash, randomUUID } from "node:crypto"
import * as fs from "node:fs"
import { join } from "node:path"
import { parseCoordinate, resolveCoordinate } from "./review-evidence-coordinates"
import type { openCapture } from "./review-evidence-capture"
import { canonicalEvidenceJson, type EvidenceIdentity } from "./review-evidence-identity"
import { captured, evidenceLayout, EVIDENCE_RESPONSE_MAX_BYTES, readCaptureViews, size, type CaptureViews, type EvidenceOptions, type ReadFailure } from "./review-evidence-ops"
import { locateCapture, type RunArea } from "./review-run-area"

export const DELIVERY_MAX_RECORDS = 65_536
export const DELIVERY_MAX_REQUEST_BYTES = 256 * 1024
export const COVERAGE_RESULT_MAX_BYTES = 16 * 1024 * 1024
export { aggregateCaptures, entries, identityCaptures, publish, readJson }
type Assigned = { capture: string; coordinates: string[] }[]
type Delivery = { session: string; capture: string; request: string; page: number; pages: number; call: string; text: string }
/** `run_id` marks the session that captured; `unit` marks the one unit a reviewer session owns. */
export type SessionRecord = { session: string; run_id?: string; evidence_id?: string; unit?: string }
type Uncovered = { coordinate: string; reason: "not-covered" | "base-side-uncovered" | "head-side-uncovered" | "unavailable" | "limitation"; detail: string }
export type CoverageRecord = {
  coverage_id: string
  units: { unit: string; status: "covered" | "gaps" | "no-delivery"; assigned: Assigned; gaps: Record<string, number>; session: string | null; unfinished: { axis: string; dimension: string; reason: string }[] | null }[]
  captures: { capture: string; evidence_id: string; view: "primary" | "staged"; source: "git-objects" | "api-bracketed"; reviewable_files: number; hunks: number; covered_hunks: number; uncovered_hunks: number; uncovered_records: number; uncovered: Uncovered[]; excluded: { coordinate: string; reason: string }[] }[]
}
type CaptureScope = { view: ReturnType<typeof openCapture>; binding: { evidence_id: string; view: "primary" | "staged" }; unavailable: Map<string, string>; unavailableReason?: string }
export const hash = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex")
const detector = (agent: string) => agent === "pr-code-reviewer" || agent === "security-reviewer"
export const validUnit = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= 128 && !/[\u0000-\u001f\u007f-\u009f]/.test(value)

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
function publish(directory: string, name: string, value: unknown, limit = DELIVERY_MAX_RECORDS): boolean {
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

export function sessionRecord(root: string, session: string): SessionRecord | undefined {
  const path = join(root, "sessions", `${hash(session)}.json`)
  return fs.existsSync(path) ? readJson<SessionRecord>(path, 4096) : undefined
}
export const recordSession = (root: string, record: SessionRecord) => publish(join(root, "sessions"), `${hash(record.session)}.json`, record)

/** The tool results in each reviewer's latest model request, by call id. In memory only: after a restart the next request fills it again. */
const shown = new Map<string, Map<string, string>>(), NEW_RESULT = "not in a request yet"
/** Requests are read, never changed. A request that cannot be read shows nothing, so its pages stay uncounted and the reviewer runs on. */
export function watchRequest(request: { sessionID: string; agent: string; messages: readonly { content: unknown }[] }): void {
  if (detector(request.agent)) try {
    shown.set(request.sessionID, new Map(request.messages.flatMap(({ content }) => Array.isArray(content) ? content : [])
      .flatMap(part => part?.type === "tool-result" && typeof part.result?.value === "string" ? [[part.id, hash(part.result.value)] as const] : [])))
  } catch { shown.delete(request.sessionID) }
}
/** A released run needs no request of its sessions any more. */
export function forgetRequests(root: string): void {
  for (const name of entries(join(root, "sessions"))) shown.delete(readJson<SessionRecord>(join(root, "sessions", name), 4096).session)
}
/** Every page read, with its place: handed in by a report, in the latest request, too new for one, or lost to a compaction. */
function pagesOf(root: string) {
  const handed = new Set(entries(join(root, "handed-in")))
  return ledger<Delivery>(join(root, "delivery", "deliveries")).map(read => {
    const name = `${hash(read)}.json`, now = shown.get(read.session)?.get(read.call)
    return { ...read, name, place: handed.has(name) ? "handed-in" as const : now === read.text ? "shown" as const : now === NEW_RESULT ? "new" as const : "lost" as const }
  })
}
/** A report vouches for exactly the pages whose full text was in the request that led to it. */
export function handIn(root: string, session: string): void {
  for (const page of pagesOf(root)) if (page.session === session && page.place === "shown") publish(join(root, "handed-in"), page.name, {})
}
/** Pages of the unit's own request per capture, chosen by where the session has them. A capture that cannot be read asks for none. */
export function plannedPages(root: string, session: string, assigned: Assigned, options: EvidenceOptions, wanted: (places: string[]) => boolean): { capture: string; pages: number[] }[] {
  const read = pagesOf(root).filter(row => row.session === session)
  return assigned.flatMap(({ capture, coordinates }) => {
    const layout = evidenceLayout({ capture, coordinates }, options), own = read.filter(row => row.capture === capture && row.request === hash(coordinates))
    const pages = "ok" in layout ? [] : layout.starts.map((_, index) => index + 1).filter(page => wanted(own.filter(row => row.page === page).map(row => row.place)))
    return pages.length ? [{ capture, pages }] : []
  })
}

/** Content-derived names are recomputed on every read, so an altered entry rejects the ledger. */
function ledger<T>(directory: string): T[] {
  return entries(directory).map(name => {
    const value = readJson<T>(join(directory, name), DELIVERY_MAX_REQUEST_BYTES)
    if (name !== `${hash(value)}.json`) throw new Error("ledger-unavailable")
    return value
  })
}

/** Live capture ownership gates publication before evidence returns; failures reject, with no attribution bypass. Only the session that owns the unit earns credit. */
export function recordDelivery(input: { capture: string; coordinates: string[]; unit?: string }, page: number, pages: number, text: string, options: EvidenceOptions): ReadFailure | undefined {
  const { capture, coordinates, unit } = input, { agent, sessionId: session, callId: call } = options
  if (!validUnit(unit) || !agent || !detector(agent) || !session || !call) return
  const located = options.stateDirectory && locateCapture(options.stateDirectory, capture)
  if (!located || !located.ok) return { ok: false, reason: located ? `capture-${located.reason}` : "state-directory-unavailable" }
  if (size(coordinates) > DELIVERY_MAX_REQUEST_BYTES) return { ok: false, reason: "ledger-limit" }
  try {
    const root = join(located.area.root, "delivery"), request = hash(coordinates)
    if (sessionRecord(located.area.root, session)?.unit !== unit) return
    const delivery: Delivery = { session, capture, request, page, pages, call, text: hash(text) }
    privateDirectory(root)
    publish(join(root, "coordinates"), `${request}.json`, coordinates, DELIVERY_MAX_RECORDS)
    publish(join(root, "deliveries"), `${hash(delivery)}.json`, delivery, DELIVERY_MAX_RECORDS)
    shown.get(session)?.set(call, NEW_RESULT)
  } catch (error) { return { ok: false, reason: error instanceof Error && error.message === "publication-limit" ? "ledger-limit" : "ledger-unavailable" } }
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

type Read = { coordinates: string[]; issues: Exclude<ReturnType<typeof evidenceLayout>, ReadFailure>["issues"] }

/** Counted pages of one session for its assignment. Sessions are never pooled; degraded captures always leave limitation gaps. */
export function sessionGaps(scopes: Map<string, CaptureScope>, root: string, options: EvidenceOptions): ReadFailure | ((session: string, assigned: Assigned) => { delivered: boolean; gaps: Record<string, number> }) {
  const requests = new Map(ledger<string[]>(join(root, "delivery", "coordinates")).map(coordinates => [hash(coordinates), coordinates]))
  const reads = new Map<string, Read>(), counted = new Map<string, Set<number>>(), completed = new Map<string, Read[]>()
  for (const { session, capture, request, page, pages, place } of pagesOf(root)) {
    const scope = scopes.get(capture), coordinates = requests.get(request)
    if (!scope || !coordinates) continue
    const id = JSON.stringify([capture, request]), group = JSON.stringify([session, capture, request]), reader = JSON.stringify([session, capture])
    let read = reads.get(id)
    if (!read) {
      const layout = scope.unavailableReason ? { issues: [] } : evidenceLayout({ capture, coordinates }, options)
      if ("ok" in layout) return layout
      for (const issue of layout.issues) if (issue.path && issue.unavailable) scope.unavailable.set(`${issue.path}#${issue.hunk ?? "*"}`, issue.unavailable)
      reads.set(id, read = { coordinates, issues: layout.issues })
    }
    completed.set(reader, completed.get(reader) ?? [])
    if (place !== "handed-in") continue
    counted.set(group, (counted.get(group) ?? new Set()).add(page))
    if (counted.get(group)!.size === pages) completed.get(reader)!.push(read)
  }
  const gapOf = (capture: string, coordinate: string, reads: Read[]): string | undefined => {
    const scope = scopes.get(capture)!, complete = reads.filter(read => read.coordinates.includes(coordinate))
    if (!complete.length) return "not-retrieved"
    const resolved = resolveCoordinate(scope.view, coordinate)
    if (!resolved.ok) return resolved.error === "unavailable" ? "unavailable" : "coordinate-error"
    if (resolved.files.some(value => value.file.unavailable) || complete.some(read => read.issues.some(issue => issue.coordinate === coordinate && issue.unavailable))) return "unavailable"
    return scope.view.manifest.source === "api-bracketed" ? "limitation" : undefined
  }
  return (session, assigned) => {
    const gaps: Record<string, number> = {}
    for (const { capture, coordinates } of assigned) for (const coordinate of coordinates) {
      const gap = gapOf(capture, coordinate, completed.get(JSON.stringify([session, capture])) ?? [])
      if (gap) gaps[gap] = (gaps[gap] ?? 0) + 1
    }
    return { delivered: assigned.some(({ capture }) => completed.has(JSON.stringify([session, capture]))), gaps }
  }
}
