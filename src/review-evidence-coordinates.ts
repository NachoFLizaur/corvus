export const COORDINATE_ERRORS = [
  "malformed", "unknown-path", "excluded", "out-of-range", "reversed-range", "unsupported-path", "unavailable",
] as const

export type CoordinateError = typeof COORDINATE_ERRORS[number]
export type CoordinateSelector = { kind: "all" } | { kind: "hunk"; n: number }
  | { kind: "range"; start: number; end: number }
  | { kind: "slice"; n: number; side: "L" | "R"; start: number; end: number }
export type Coordinate = { path: string; selector: CoordinateSelector }
export type CoordinateFailure = { ok: false; error: CoordinateError; text: string; path?: string; reason?: string }
export type CoordinateParseResult = { ok: true; coordinate: Coordinate }
  | (CoordinateFailure & { error: "malformed" | "unsupported-path" | "reversed-range" })

export type CaptureHunk = { n: number; old_start: number; old_count: number; new_start: number; new_count: number }
export type CaptureFileRecord = {
  path: string
  old_path?: string
  status: string
  kind: "text" | "binary" | "mode-only" | "gitlink" | "symlink" | "empty" | "rename-only" | "type-change"
  excluded?: string
  unavailable?: string
  hunks: readonly CaptureHunk[]
}
export interface CaptureManifestView<T extends CaptureFileRecord = CaptureFileRecord> {
  get(path: string): T | undefined
  files: Iterable<T>
}
export type ResolvedCoordinateFile<T extends CaptureFileRecord = CaptureFileRecord> = {
  file: T
  hunks: readonly CaptureHunk[]
  slice?: { side: "L" | "R"; start: number; end: number }
}
export type CoordinateResolution<T extends CaptureFileRecord = CaptureFileRecord> = {
  ok: true
  coordinate: Coordinate
  files: ResolvedCoordinateFile<T>[]
} | CoordinateFailure

function validFilePath(path: string): boolean {
  return path.length <= 1_024
    && !/[\u0000-\u001f\u007f-\u009f\\]/.test(path) && !/^[A-Za-z]:/.test(path)
    && !path.split("/").some(segment => segment === "" || segment === "." || segment === "..")
}

export function parseCoordinate(text: string): CoordinateParseResult {
  const separator = text.lastIndexOf("#")
  if (separator < 0) return { ok: false, error: "malformed", text }
  const path = text.slice(0, separator), raw = text.slice(separator + 1)
  let selector: CoordinateSelector
  if (raw === "*") selector = { kind: "all" }
  else {
    const match = /^([1-9][0-9]*)(?:-([1-9][0-9]*)|:([LR])([1-9][0-9]*)-([1-9][0-9]*))?$/.exec(raw)
    if (!match || match[0] !== raw) return { ok: false, error: "malformed", text }
    const numbers = [match[1], match[2], match[4], match[5]].filter(value => value !== undefined).map(Number)
    if (numbers.some(value => !Number.isSafeInteger(value))) return { ok: false, error: "malformed", text }
    selector = match[3] ? { kind: "slice", n: Number(match[1]), side: match[3] as "L" | "R", start: Number(match[4]), end: Number(match[5]) }
      : match[2] ? { kind: "range", start: Number(match[1]), end: Number(match[2]) }
      : { kind: "hunk", n: Number(match[1]) }
  }
  if (path === "" && selector.kind !== "all") return { ok: false, error: "malformed", text }
  if (path !== "" && !validFilePath(path)) return { ok: false, error: "unsupported-path", text, path }
  if ((selector.kind === "range" || selector.kind === "slice") && selector.start > selector.end)
    return { ok: false, error: "reversed-range", text, path }
  return { ok: true, coordinate: { path, selector } }
}

export function formatCoordinate(coordinate: Coordinate): string {
  const selector = coordinate.selector
  const text = selector.kind === "all" ? "*" : selector.kind === "hunk" ? String(selector.n)
    : selector.kind === "range" ? `${selector.start}-${selector.end}`
    : `${selector.n}:${selector.side}${selector.start}-${selector.end}`
  return `${coordinate.path}#${text}`
}

export function resolveCoordinate<T extends CaptureFileRecord>(manifest: CaptureManifestView<T>, input: string | Coordinate): CoordinateResolution<T> {
  const text = typeof input === "string" ? input : formatCoordinate(input)
  const parsed = parseCoordinate(text)
  if (!parsed.ok) return parsed
  const coordinate = parsed.coordinate, { path, selector } = coordinate
  if (path === "") return {
    ok: true, coordinate,
    files: Array.from(manifest.files).filter(file => file.excluded === undefined).map(file => ({ file, hunks: file.hunks })),
  }
  const file = manifest.get(path)
  if (!file) return { ok: false, error: "unknown-path", text, path }
  if (file.excluded !== undefined) return { ok: false, error: "excluded", text, path, reason: file.excluded }
  if (file.unavailable !== undefined) return { ok: false, error: "unavailable", text, path, reason: file.unavailable }
  if (selector.kind === "all") return { ok: true, coordinate, files: [{ file, hunks: file.hunks }] }
  const start = selector.kind === "range" ? selector.start : selector.n
  const end = selector.kind === "range" ? selector.end : selector.n
  const hunks = file.hunks.filter(hunk => hunk.n >= start && hunk.n <= end)
  if (hunks.length !== end - start + 1) return { ok: false, error: "out-of-range", text, path }
  if (selector.kind !== "slice") return { ok: true, coordinate, files: [{ file, hunks }] }
  const hunk = hunks[0]
  const first = selector.side === "L" ? hunk.old_start : hunk.new_start
  const count = selector.side === "L" ? hunk.old_count : hunk.new_count
  const clippedStart = Math.max(first, selector.start), clippedEnd = Math.min(first + count - 1, selector.end)
  if (count === 0 || clippedStart > clippedEnd) return { ok: false, error: "out-of-range", text, path }
  return { ok: true, coordinate, files: [{ file, hunks, slice: { side: selector.side, start: clippedStart, end: clippedEnd } }] }
}

export function resolveCoordinates<T extends CaptureFileRecord>(manifest: CaptureManifestView<T>, list: readonly (string | Coordinate)[]): CoordinateResolution<T>[] {
  return list.map(coordinate => resolveCoordinate(manifest, coordinate))
}
