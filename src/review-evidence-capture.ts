import { createHash } from "node:crypto"
import crypto from "node:crypto"
import fs from "node:fs"
import { join } from "node:path"
import { parseCoordinate, type CaptureFileRecord, type CaptureManifestView } from "./review-evidence-coordinates"
import type { EvidencePatch, PatchUnavailableReason } from "./review-evidence-identity"
import { crossesReviewStateBoundary, isCaptureReviewStatePath, parseNumstat, parseRawRecords, quoteGitPath, rawNumstatEntries, rawRecordPaths, splitPatchSections, type PatchSection, type RawRecord } from "./review-evidence-manifest"
import { CANONICAL_DIFF_CONFIG, CANONICAL_DIFF_FLAGS, type GitProfile, type GitRunner } from "./review-git"
import type { PrHeadsApi } from "./review-evidence-acquire"
export type { PrHeadsApi } from "./review-evidence-acquire"

export type RawPrFileRecord = { filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string }
export type PrFilesApi = { files(): Promise<{ complete: boolean; items: RawPrFileRecord[]; error?: { reason: string; http_status?: number } }> }
export type CaptureFile = CaptureFileRecord & {
  old_mode?: string; new_mode?: string; old_oid?: string; new_oid?: string; similarity?: number
  additions: number | null; deletions: number | null
  sections: readonly { offset: number; length: number }[]
  hunk_spans: readonly { offset: number; length: number }[]
}
export type CaptureManifest = {
  policy: "canonical-patch/1"; capture_id: string; source: "git-objects" | "api-bracketed"
  base: string; head: string; git_version?: string; rename_detection: "complete" | "limited" | "disabled" | "not-applicable"
  files: CaptureFile[]; sha256: string; bytes: number; hunks: number; reviewable_files: number; gaps: string[]
}
type CaptureResult = { ok: true; manifest: CaptureManifest } | { ok: false; reason: PatchUnavailableReason; files?: CaptureFile[] }
type Span = { offset: number; length: number }

export const REVIEW_STATE_EXCLUSION = "review-state"
export const CAPTURE_OPEN_CACHE_LIMIT = 8
const MOVED_GAP = "The PR moved during capture; the bracketed listing was discarded."
const API_GAPS = [
  "The pull-request files endpoint lists at most 3,000 files.",
  "API patches are optional and may omit binary or large text changes.",
  "A live endpoint can change and return to the same revisions between the two head reads (A→B→A).",
]
const RENAME_LIMIT_GAP = "Git's rename limit was exceeded; some inexact renames may appear as additions and deletions."
const BOUNDARY_RENAME_GAP = "Rename detection was disabled because a rename crossed the review-state boundary; all renames and copies are represented as independent path changes."

class CaptureFailure extends Error {
  constructor(readonly reason: PatchUnavailableReason = "capture-failed") { super(reason) }
}

function eligiblePath(path: string): boolean {
  return path.length > 0 && parseCoordinate(`${path}#*`).ok && Buffer.from(path).toString("utf8") === path
}

function pathFlags(path: string, oldPath?: string): Pick<CaptureFile, "excluded" | "unavailable"> {
  const names = [path, ...(oldPath === undefined ? [] : [oldPath])]
  return {
    ...(isCaptureReviewStatePath(path) ? { excluded: REVIEW_STATE_EXCLUSION } : {}),
    ...(names.some(name => !eligiblePath(name)) ? { unavailable: "unsupported-path" } : {}),
  }
}

function layout(sections: PatchSection[]): Pick<CaptureFile, "sections" | "hunks" | "hunk_spans"> {
  const hunks = sections.flatMap(section => section.hunks)
  return {
    sections: sections.map(({ offset, length }) => ({ offset, length })),
    hunks: hunks.map(({ old_start, old_count, new_start, new_count }, index) => ({ n: index + 1, old_start, old_count, new_start, new_count })),
    hunk_spans: hunks.map(({ offset, length }) => ({ offset, length })),
  }
}

function kind(record: RawRecord, sections: PatchSection[]): CaptureFile["kind"] {
  if (record.status === "T") return "type-change"
  if ([record.old_mode, record.new_mode].includes("160000")) return "gitlink"
  if ([record.old_mode, record.new_mode].includes("120000")) return "symlink"
  if (sections.some(section => section.binary)) return "binary"
  if (sections.some(section => section.hunks.length)) return "text"
  if (record.status === "R" || record.status === "C") return "rename-only"
  if (record.status === "A" || record.status === "D") return "empty"
  if (record.old_oid === record.new_oid && record.old_mode !== record.new_mode) return "mode-only"
  throw new CaptureFailure()
}

function header(oldPath: Buffer | string, path: Buffer | string): string {
  const prefixed = (prefix: string, value: Buffer | string) => quoteGitPath(Buffer.concat([Buffer.from(prefix), typeof value === "string" ? Buffer.from(value) : value]))
  return `diff --git ${prefixed("a/", oldPath)} ${prefixed("b/", path)}`
}

function gitFiles(raw: Buffer, numstat: Buffer, patch: Buffer): CaptureFile[] {
  const records = parseRawRecords(raw), counts = new Map(rawNumstatEntries(parseNumstat(numstat)).map(entry => [entry.path.toString("hex"), entry])), sections = splitPatchSections(patch)
  let cursor = 0
  const files = records.map(record => {
    const original = rawRecordPaths(record), owned = sections.slice(cursor, cursor += record.status === "T" ? 2 : 1)
    const expected = header(original.old_path ?? original.path, original.path)
    if (owned.length !== (record.status === "T" ? 2 : 1) || owned.some(section => {
      const newline = patch.indexOf(10, section.offset)
      return newline < 0 || patch.subarray(section.offset, newline).toString("utf8") !== expected
    })) throw new CaptureFailure()
    const count = counts.get(original.path.toString("hex"))
    if (!count) throw new CaptureFailure()
    const invalidUtf8 = !Buffer.from(record.path).equals(original.path)
      || (original.old_path !== undefined && !Buffer.from(record.old_path!).equals(original.old_path))
    return {
      ...record, kind: kind(record, owned), additions: count.additions, deletions: count.deletions, ...layout(owned), ...pathFlags(record.path, record.old_path),
      ...(invalidUtf8 ? { unavailable: "unsupported-path" } : {}),
    }
  })
  if (cursor !== sections.length || counts.size !== records.length) throw new CaptureFailure()
  return files
}

function unavailableInventory(raw: Buffer, numstat: Buffer): CaptureFile[] {
  const counts = new Map(rawNumstatEntries(parseNumstat(numstat)).map(entry => [entry.path.toString("hex"), entry]))
  return parseRawRecords(raw).map(record => {
    const original = rawRecordPaths(record), count = counts.get(original.path.toString("hex"))
    if (!count) throw new CaptureFailure()
    const modes = [record.old_mode, record.new_mode]
    const kind: CaptureFile["kind"] = record.status === "T" ? "type-change" : modes.includes("160000") ? "gitlink" : modes.includes("120000") ? "symlink"
      : count.additions === null ? "binary" : record.old_oid === record.new_oid && record.old_mode !== record.new_mode ? "mode-only"
      : record.status === "R" && record.old_oid === record.new_oid ? "rename-only" : count.additions === 0 && count.deletions === 0 ? "empty" : "text"
    return { ...record, kind, additions: count.additions, deletions: count.deletions, ...pathFlags(record.path, record.old_path), hunks: [], sections: [], hunk_spans: [] }
  })
}

function totals(files: CaptureFile[]): Pick<CaptureManifest, "hunks" | "reviewable_files"> {
  const reviewable = files.filter(file => file.excluded === undefined)
  return { hunks: reviewable.reduce((count, file) => count + file.hunks.length, 0), reviewable_files: reviewable.length }
}

function fresh(directory: string, ceilingBytes: number): void {
  if (!Number.isSafeInteger(ceilingBytes) || ceilingBytes < 0 || fs.readdirSync(directory).length !== 0) throw new CaptureFailure()
}

function publish(directory: string, manifest: CaptureManifest): void {
  const patch = fs.openSync(join(directory, "patch"), fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW)
  try { fs.fsyncSync(patch) } finally { fs.closeSync(patch) }
  const temporary = join(directory, "manifest.tmp"), fd = fs.openSync(temporary, "wx", 0o600)
  try { fs.writeFileSync(fd, JSON.stringify(manifest)); fs.fsyncSync(fd) }
  finally { fs.closeSync(fd) }
  fs.renameSync(temporary, join(directory, "manifest.json"))
}

function discard(directory: string): boolean {
  try { for (const name of ["patch", "manifest.tmp"]) fs.rmSync(join(directory, name), { force: true }); return true }
  catch { return false }
}

function failure(error: unknown): CaptureResult {
  return { ok: false, reason: error instanceof CaptureFailure ? error.reason : "capture-failed" }
}

/** Raw inventory is checked before patch generation; a review-state boundary crossing disables rename detection for the whole pair.
 * Empty directories, matching raw headers and the byte ceiling gate publication; failure discards partial output without bypass. */
export async function captureTrees(input: {
  runner: GitRunner; profile: GitProfile; base: string; head: string; directory: string
  captureId: string; ceilingBytes: number; gitVersion?: string; gaps?: string[]
}): Promise<CaptureResult> {
  let started = false, inventory: CaptureFile[] | undefined
  try {
    fresh(input.directory, input.ceilingBytes)
    if ([input.base, input.head].some(ref => !ref || ref.startsWith("-") || ref.includes("\0"))) throw new CaptureFailure()
    started = true
    const profile = { ...input.profile, config: [...(input.profile.config ?? []), ...CANONICAL_DIFF_CONFIG] }
    let flags: readonly string[] = CANONICAL_DIFF_FLAGS
    const args = (format: string[]) => ["diff", ...format, ...flags, input.base, input.head]
    let raw = await input.runner.run(profile, args(["--raw", "-z"]))
    if (raw.code !== 0) throw new CaptureFailure()
    const disabled = parseRawRecords(raw.stdout).some(record => (record.status === "R" || record.status === "C")
      && record.old_path !== undefined && crossesReviewStateBoundary(record.path, record.old_path))
    if (disabled) {
      flags = [...CANONICAL_DIFF_FLAGS.filter(flag => !/^-[MCl]/.test(flag)), "--no-renames"]
      raw = await input.runner.run(profile, args(["--raw", "-z"]))
      if (raw.code !== 0 || parseRawRecords(raw.stdout).some(record => record.status === "R" || record.status === "C")) throw new CaptureFailure()
    }
    const counts = await input.runner.run(profile, args(["--numstat", "-z"]))
    if (counts.code !== 0) throw new CaptureFailure()
    inventory = unavailableInventory(raw.stdout, counts.stdout)
    const streamed = await input.runner.stream(profile, args(["-p", "--unified=3"]), { path: join(input.directory, "patch"), ceilingBytes: input.ceilingBytes })
    if (streamed.exceeded) throw new CaptureFailure("patch-too-large")
    if (streamed.code !== 0) throw new CaptureFailure()
    const patch = fs.readFileSync(join(input.directory, "patch"))
    if (patch.length !== streamed.bytes || patch.length > input.ceilingBytes || createHash("sha256").update(patch).digest("hex") !== streamed.sha256) throw new CaptureFailure()
    const files = gitFiles(raw.stdout, counts.stdout, patch)
    const limited = [raw.stderr, counts.stderr, streamed.stderr].some(text => /(?:exhaustive )?rename detection was skipped|inexact rename detection was skipped|too many files.*rename/i.test(text))
    const manifest: CaptureManifest = {
      policy: "canonical-patch/1", capture_id: input.captureId, source: "git-objects", base: input.base, head: input.head,
      ...(input.gitVersion === undefined ? {} : { git_version: input.gitVersion }), rename_detection: disabled ? "disabled" : limited ? "limited" : "complete",
      files, sha256: streamed.sha256, bytes: streamed.bytes, ...totals(files), gaps: [...(input.gaps ?? []), ...(disabled ? [BOUNDARY_RENAME_GAP] : limited ? [RENAME_LIMIT_GAP] : [])],
    }
    publish(input.directory, manifest)
    return { ok: true, manifest }
  } catch (error) {
    if (started && !discard(input.directory)) return { ok: false, reason: "capture-failed", ...(inventory ? { files: inventory } : {}) }
    return { ...failure(error), ...(inventory ? { files: inventory } : {}) }
  }
}

/** Matching before/after heads and a complete listing gate all writes; movement adds a caller gap instead of publishing evidence.
 * Optional patches remain explicit inventory gaps, and neither revision check has an override. */
export async function captureApiBracketed(input: {
  api: PrHeadsApi & PrFilesApi; expected: { head: string; base: string }; directory: string
  captureId: string; ceilingBytes: number; gaps: string[]
}): Promise<CaptureResult> {
  let started = false
  try {
    fresh(input.directory, input.ceilingBytes)
    const before = await input.api.heads()
    const matches = (value: Awaited<ReturnType<PrHeadsApi["heads"]>>) => value.ok && value.head === input.expected.head && value.base === input.expected.base
    if (!matches(before)) { input.gaps.push(MOVED_GAP); throw new CaptureFailure() }
    const listing = await input.api.files(), after = await input.api.heads()
    if (!matches(after)) { input.gaps.push(MOVED_GAP); throw new CaptureFailure() }
    if (!listing.complete || listing.error || listing.items.length > 3_000) throw new CaptureFailure("listing-incomplete")
    let bytes = 0
    const chunks: Buffer[] = [], files: CaptureFile[] = [], seen = new Set<string>(), boundaryGaps: string[] = []
    for (const listed of listing.items) {
      if (!["added", "removed", "modified", "renamed", "copied", "changed", "unchanged"].includes(listed.status)) throw new CaptureFailure()
      let item = listed
      const crossing = listed.previous_filename !== undefined && crossesReviewStateBoundary(listed.filename, listed.previous_filename)
      const statePath = crossing ? isCaptureReviewStatePath(listed.filename) ? listed.filename : listed.previous_filename! : undefined
      if (crossing) {
        const codePath = isCaptureReviewStatePath(listed.filename) ? listed.previous_filename! : listed.filename
        boundaryGaps.push(`API rename/copy from ${JSON.stringify(listed.previous_filename)} to ${JSON.stringify(listed.filename)} crossed the review-state boundary. ${JSON.stringify(codePath)} has at most changed-line hunks, not a complete addition or deletion; full content must be read through other evidence.`)
        item = { ...listed, filename: codePath, previous_filename: undefined, status: "modified" }
      }
      if (seen.has(item.filename) || !Number.isSafeInteger(item.additions) || item.additions < 0 || !Number.isSafeInteger(item.deletions) || item.deletions < 0) throw new CaptureFailure()
      seen.add(item.filename)
      const status = ({ added: "A", removed: "D", modified: "M", renamed: "R", copied: "C", changed: "T", unchanged: "M" } as Record<string, string>)[item.status]
      if (!status) throw new CaptureFailure()
      let sections: PatchSection[] = []
      if (item.patch !== undefined) {
        const prefix = `${header(item.previous_filename ?? item.filename, item.filename)}\n`
          + (item.previous_filename === undefined ? "" : `rename from ${quoteGitPath(item.previous_filename)}\nrename to ${quoteGitPath(item.filename)}\n`)
        if (item.patch.length && !item.patch.startsWith("@@ ")) throw new CaptureFailure()
        const suffix = item.patch.length && !item.patch.endsWith("\n") ? "\n" : ""
        const length = Buffer.byteLength(prefix) + Buffer.byteLength(item.patch) + Buffer.byteLength(suffix)
        if (bytes + length > input.ceilingBytes) throw new CaptureFailure("patch-too-large")
        const chunk = Buffer.from(prefix + item.patch + suffix)
        sections = splitPatchSections(chunk)
        if (sections.length !== 1) throw new CaptureFailure()
        sections = sections.map(section => ({ ...section, offset: section.offset + bytes, hunks: section.hunks.map(hunk => ({ ...hunk, offset: hunk.offset + bytes })) }))
        chunks.push(chunk)
        bytes += chunk.length
      }
      files.push({
        path: item.filename, ...(item.previous_filename === undefined ? {} : { old_path: item.previous_filename }), status,
        kind: item.patch !== undefined ? "text" : status === "R" && item.additions === 0 && item.deletions === 0 ? "rename-only" : "binary",
        additions: item.additions, deletions: item.deletions, ...layout(sections), ...pathFlags(item.filename, item.previous_filename),
        ...(item.patch === undefined && eligiblePath(item.filename) && (item.previous_filename === undefined || eligiblePath(item.previous_filename)) ? { unavailable: "patch-omitted" } : {}),
      })
      if (statePath !== undefined) {
        if (seen.has(statePath)) throw new CaptureFailure()
        seen.add(statePath)
        files.push({
          path: statePath, status: isCaptureReviewStatePath(listed.filename) ? "A" : listed.status === "copied" ? "M" : "D",
          kind: "binary", additions: null, deletions: null, ...layout([]), ...pathFlags(statePath), unavailable: "patch-omitted",
        })
      }
    }
    const patch = Buffer.concat(chunks, bytes)
    started = true
    fs.writeFileSync(join(input.directory, "patch"), patch, { flag: "wx", mode: 0o600 })
    const manifest: CaptureManifest = {
      policy: "canonical-patch/1", capture_id: input.captureId, source: "api-bracketed", ...input.expected,
      rename_detection: "not-applicable", files, sha256: createHash("sha256").update(patch).digest("hex"), bytes,
      ...totals(files), gaps: [...input.gaps, ...API_GAPS, ...boundaryGaps],
    }
    publish(input.directory, manifest)
    return { ok: true, manifest }
  } catch (error) { if (started && !discard(input.directory)) return { ok: false, reason: "capture-failed" }; return failure(error) }
}

function readRegular(path: string): Buffer {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (!fs.fstatSync(fd).isFile()) throw new CaptureFailure()
    return fs.readFileSync(fd)
  } finally { fs.closeSync(fd) }
}

type OpenedCapture = CaptureManifestView<CaptureFile> & { manifest: CaptureManifest; read(span: Span): Buffer }
type FileStamp = { key: string; bytes: number }
const openedCaptures = new Map<string, { manifest: FileStamp; patch: FileStamp; view: OpenedCapture }>()

function stamp(stat: fs.BigIntStats): FileStamp {
  if (!stat.isFile() || stat.size > BigInt(Number.MAX_SAFE_INTEGER)) throw new CaptureFailure()
  return { key: [stat.dev, stat.ino, stat.mode, stat.size, stat.mtimeNs, stat.ctimeNs].join(":"), bytes: Number(stat.size) }
}

const fileStamp = (path: string) => stamp(fs.lstatSync(path, { bigint: true }))
const sameFile = (path: string, expected: FileStamp) => fileStamp(path).key === expected.key

function openRegular(path: string, expected: FileStamp): number {
  const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK)
  try {
    if (stamp(fs.fstatSync(fd, { bigint: true })).key !== expected.key) throw new CaptureFailure()
    return fd
  } catch (error) { fs.closeSync(fd); throw error }
}

function verifyPatch(path: string, expected: FileStamp, digest: string): void {
  const fd = openRegular(path, expected), hash = crypto.createHash("sha256"), buffer = Buffer.alloc(64 * 1024)
  try {
    let offset = 0
    while (offset < expected.bytes) {
      const length = fs.readSync(fd, buffer, 0, Math.min(buffer.length, expected.bytes - offset), offset)
      if (!length) throw new CaptureFailure()
      hash.update(buffer.subarray(0, length)); offset += length
    }
    if (hash.digest("hex") !== digest || stamp(fs.fstatSync(fd, { bigint: true })).key !== expected.key || !sameFile(path, expected)) throw new CaptureFailure()
  } finally { fs.closeSync(fd) }
}

/** First open verifies policy, spans and the streamed digest; eight cached manifests revalidate both file stamps before reuse.
 * Changed files reverify; span reads recheck descriptor/path identity before and after I/O and fail closed without bypass. */
export function openCapture(directory: string): OpenedCapture {
  directory = fs.realpathSync(directory)
  const manifestPath = join(directory, "manifest.json"), patchPath = join(directory, "patch")
  const manifestStamp = fileStamp(manifestPath), patchStamp = fileStamp(patchPath), cached = openedCaptures.get(directory)
  openedCaptures.delete(directory)
  if (cached && cached.manifest.key === manifestStamp.key && cached.patch.key === patchStamp.key) {
    openedCaptures.set(directory, cached)
    return cached.view
  }
  const manifest = JSON.parse(readRegular(manifestPath).toString("utf8")) as CaptureManifest
  if (manifest?.policy !== "canonical-patch/1" || !Number.isSafeInteger(manifest.bytes) || manifest.bytes < 0 || !Array.isArray(manifest.files)
    || patchStamp.bytes !== manifest.bytes) throw new CaptureFailure()
  verifyPatch(patchPath, patchStamp, manifest.sha256)
  const validSpan = (span: Span) => span && Number.isSafeInteger(span.offset) && Number.isSafeInteger(span.length) && span.offset >= 0 && span.length >= 0 && span.offset <= patchStamp.bytes - span.length
  const files = new Map<string, CaptureFile>()
  for (const file of manifest.files) {
    if (typeof file.path !== "string" || !Array.isArray(file.sections) || !Array.isArray(file.hunks) || !Array.isArray(file.hunk_spans)
      || file.hunk_spans.length !== file.hunks.length || [...file.sections, ...file.hunk_spans].some(span => !validSpan(span))) throw new CaptureFailure()
    for (const array of [file.sections, file.hunks, file.hunk_spans]) { array.forEach(Object.freeze); Object.freeze(array) }
    Object.freeze(file)
    files.set(file.path, file)
  }
  Object.freeze(manifest.files); Object.freeze(manifest.gaps); Object.freeze(manifest)
  if (!sameFile(manifestPath, manifestStamp) || !sameFile(patchPath, patchStamp)) throw new CaptureFailure()
  const view: OpenedCapture = {
    manifest, files: manifest.files, get: path => files.get(path),
    read: span => {
      if (!validSpan(span)) throw new RangeError("Invalid capture span")
      if (!sameFile(manifestPath, manifestStamp) || !sameFile(patchPath, patchStamp)) throw new CaptureFailure()
      const fd = openRegular(patchPath, patchStamp), bytes = Buffer.alloc(span.length)
      try {
        let offset = 0
        while (offset < span.length) {
          const length = fs.readSync(fd, bytes, offset, span.length - offset, span.offset + offset)
          if (!length) throw new CaptureFailure()
          offset += length
        }
        if (stamp(fs.fstatSync(fd, { bigint: true })).key !== patchStamp.key || !sameFile(patchPath, patchStamp) || !sameFile(manifestPath, manifestStamp)) throw new CaptureFailure()
        return bytes
      } finally { fs.closeSync(fd) }
    },
  }
  Object.freeze(view)
  openedCaptures.set(directory, { manifest: manifestStamp, patch: patchStamp, view })
  if (openedCaptures.size > CAPTURE_OPEN_CACHE_LIMIT) openedCaptures.delete(openedCaptures.keys().next().value!)
  return view
}

export function patchSummary(manifest: CaptureManifest): Extract<EvidencePatch, { policy: "canonical-patch/1" }> {
  return {
    policy: manifest.policy, id: manifest.capture_id, source: manifest.source, sha256: manifest.sha256,
    files: manifest.files.length, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks, bytes: manifest.bytes,
  }
}
