import { randomBytes } from "node:crypto"
import * as fs from "node:fs"
import { dirname, join } from "node:path"
import { openCapture, type CaptureManifest } from "./review-evidence-capture"
import { parseCoordinate } from "./review-evidence-coordinates"
import { DELIVERY_MAX_RECORDS, publish } from "./review-evidence-coverage"
import type { EvidenceIdentity } from "./review-evidence-identity"
import { parseRawRecords, quoteGitPath, rawRecordPaths, splitPatchSections } from "./review-evidence-manifest"
import { captured, cursor, digest, EVIDENCE_CAPTURE_MAX_BYTES, EVIDENCE_RESPONSE_MAX_BYTES, position, size, type EvidenceOptions, type ReadFailure } from "./review-evidence-ops"
import { CANONICAL_DIFF_CONFIG, CANONICAL_DIFF_FLAGS, createGitRunner, GitFailure, type GitProfile, type GitRunner } from "./review-git"
import { captureDirectory, findIdentityRecord, locateCapture, openEvidenceStore, type RunArea } from "./review-run-area"

export const CONTENT_MAX_BYTES = 2 * 1024 * 1024
export const HISTORY_MAX_COMMITS = 20
export const BLAME_MAX_LINES = 400
export const LINEAGE_MAX_COMMITS = 100
export const READ_METADATA_MAX_BYTES = 2 * 1024 * 1024
export const LINEAGE_RENAME_BOUNDARY_NOTE = "rename-detection-disabled:review-state-boundary"
export type ContentInput = { capture: string; path: string; side?: "head" | "base"; start_line?: number; end_line?: number; cursor?: string }
export type HistoryInput = { capture: string; path: string; limit?: number }
export type BlameInput = { capture: string; path: string; side?: "head" | "base"; start_line: number; end_line: number }
export type LineageInput = { capture: string; reviewed_head: string; path?: string; cursor?: string }
type Success = { ok: true; capture: string; unavailable?: string }
export type ContentSuccess = Success & {
  path: string; side: "head" | "base"; kind?: "text" | "binary" | "symlink" | "gitlink" | "directory" | "absent"
  oid?: string; mode?: string; size?: number; total_lines?: number; start_line?: number; end_line?: number; text?: string; complete: boolean; next?: string
}
export type HistoryCommit = { commit: string; author_time: number; author_name: string; subject: string }
export type HistorySuccess = Success & { path: string; commits: HistoryCommit[]; truncated: boolean; reason?: string }
type Attribution = { start_line: number; end_line: number; commit: string | null; boundary?: true; uncommitted?: true }
type CommitSummary = { author_time: number; subject: string }
export type BlameSuccess = Success & { path: string; side: "head" | "base"; basis: "head-commit" | "merge-base"; ranges: Attribution[]; commits: Record<string, CommitSummary>; complete: boolean; next_start_line?: number }
type LineRange = { old_start: number; old_count: number; new_start: number; new_count: number }
export type LineageChange = { path: string; old_path?: string; status: string; ranges: LineRange[]; touched?: boolean }
export type LineageSuccess = Success & {
  reviewed_head: string; code_head?: string; relation?: "same" | "ancestor" | "diverged"; merge_base?: string
  commits_after: string[]; truncated: boolean; reason?: string; notes?: string[]; changed: LineageChange[]; complete: boolean; next?: string
}
type Context = { area: RunArea; manifest: CaptureManifest; identity: EvidenceIdentity; runner: GitRunner; profile: GitProfile }
type Unavailable = { ok: true; unavailable: string }
type Opened = Context | ReadFailure | Unavailable
const SHA = /^[a-f0-9]{40}$/
const excluded = (path: string) => path === ".corvus" || path.startsWith(".corvus/")
export const validReadPath = (path: unknown): path is string => typeof path === "string" && path.length > 0
  && Buffer.from(path).toString("utf8") === path && parseCoordinate(`${path}#*`).ok
const literal = (profile: GitProfile): GitProfile => ({ ...profile, env: { ...profile.env, GIT_LITERAL_PATHSPECS: "1" } })
const clean = (text: string, bytes: number) => {
  let result = "", length = 0
  for (const character of text.replace(/[\u0000-\u001f\u007f-\u009f]/g, "")) {
    length += Buffer.byteLength(character)
    if (length > bytes) break
    result += character
  }
  return result
}
const readReason = (error: unknown) => error instanceof GitFailure && ["timeout", "output-limit", "diff-incomplete"].includes(error.reason)
  ? error.reason === "timeout" ? "read-timeout" : error.reason === "output-limit" ? "read-limit" : "diff-incomplete" : "objects-unavailable"

function identityFor(state: string, area: RunArea, manifest: CaptureManifest): EvidenceIdentity | null {
  const directory = join(area.root, "identities"), names: string[] = []
  const entries = fs.opendirSync(directory)
  try {
    let entry: fs.Dirent | null
    while ((entry = entries.readSync()) !== null) {
      if (names.length >= 1024) return null
      names.push(entry.name)
    }
  } finally { entries.closeSync() }
  const matches: EvidenceIdentity[] = []
  for (const name of names.sort()) {
    if (!/^[a-f0-9]{64}\.json$/.test(name)) continue
    const record = findIdentityRecord(state, name.slice(0, -5))
    if (!record.ok || !("id" in record.identity.patch)) continue
    const identity = record.identity
    if (!("id" in identity.patch)) continue
    if (identity.patch.id === manifest.capture_id) return identity
    if (!identity.local_snapshot || identity.local_snapshot.index_tree !== manifest.head) continue
    const primary = openCapture(captureDirectory(area, identity.patch.id)).manifest
    if (primary.base === manifest.base && primary.source === manifest.source && primary.head === identity.local_snapshot.worktree_tree) matches.push(identity)
  }
  if (!matches.length || matches.some(identity => identity.local_snapshot!.head !== matches[0].local_snapshot!.head || identity.merge_base !== matches[0].merge_base)) return null
  return matches[0]
}

/** Live capture and identity records plus store ownership gate every read before Git; mismatch fails closed without a fallback. */
export async function openReadContext(capture: string, options: EvidenceOptions): Promise<Opened> {
  const view = captured(options.stateDirectory, capture)
  if ("ok" in view) return view
  if (view.manifest.source === "api-bracketed") return { ok: true, unavailable: "api-bracketed" }
  try {
    const location = locateCapture(options.stateDirectory!, capture)
    if (!location.ok) return { ok: false, reason: `capture-${location.reason}` }
    const identity = identityFor(options.stateDirectory!, location.area, view.manifest)
    if (!identity) return { ok: false, reason: "capture-unavailable" }
    const runner = createGitRunner({ timeoutMs: options.timeoutMs, exec: options.gitExec })
    const alternates = fs.readFileSync(join(location.area.root, "store.git", "objects", "info", "alternates"), "utf8").trimEnd().split("\n")
    const store = await openEvidenceStore(location.area, runner, { commonDir: alternates.length === 2 ? dirname(alternates[0]) : null })
    return { area: location.area, manifest: view.manifest, identity, runner, profile: { ...store.read, config: [...store.read.config ?? [], ...CANONICAL_DIFF_CONFIG] } }
  } catch { return { ok: false, reason: "capture-unavailable" } }
}

async function streamed(context: Context, args: string[], ceiling = READ_METADATA_MAX_BYTES): Promise<Buffer> {
  const path = join(context.area.root, `read-${randomBytes(16).toString("hex")}`)
  try {
    const result = await context.runner.stream(literal(context.profile), args, { path, ceilingBytes: ceiling })
    if (result.exceeded) throw new GitFailure("output-limit")
    if (result.code !== 0) throw new GitFailure("git-failed")
    if (args[0] === "diff" && /rename detection was skipped|too many files.*rename/i.test(result.stderr)) throw new GitFailure("diff-incomplete")
    return fs.readFileSync(path)
  } finally { fs.rmSync(path, { force: true }) }
}

async function hasCommit(context: Context, oid: string): Promise<boolean> {
  return (await context.runner.run(context.profile, ["cat-file", "-t", oid], { maxBytes: 64 })).stdout.toString("ascii").trim() === "commit"
}

async function shallow(context: Context): Promise<boolean> {
  return (await context.runner.read(context.profile, ["rev-parse", "--is-shallow-repository"], { maxBytes: 16 })).toString("ascii").trim() === "true"
}

async function blob(context: Context, tree: string, path: string): Promise<{ kind: "absent" } | { kind: "text" | "binary" | "symlink" | "gitlink" | "directory"; oid: string; mode: string; size?: number; bytes?: Buffer; unavailable?: string }> {
  const output = await context.runner.read(literal(context.profile), ["ls-tree", "-z", "--full-tree", tree, "--", path], { maxBytes: 16 * 1024 })
  if (!output.length) return { kind: "absent" }
  const match = /^([0-7]{6}) (blob|commit|tree) ([a-f0-9]{40})\t([^\0]+)\0$/.exec(output.toString("utf8"))
  if (!match || match[4] !== path) throw new GitFailure("git-failed")
  const mode = match[1], oid = match[3]
  if (mode === "160000") return { kind: "gitlink", mode, oid }
  if (match[2] !== "blob") return { kind: "directory", mode, oid, unavailable: "not-a-file" }
  const bytes = await context.runner.read(context.profile, ["cat-file", "-s", oid], { maxBytes: 32 }), length = Number(bytes.toString("ascii").trim())
  if (!Number.isSafeInteger(length) || length < 0) throw new GitFailure("git-failed")
  const kind = mode === "120000" ? "symlink" : "text", metadata = { kind, mode, oid, size: length } as const
  if (length > CONTENT_MAX_BYTES) return { ...metadata, unavailable: "file-too-large" }
  const content = await streamed(context, ["cat-file", "blob", oid], CONTENT_MAX_BYTES)
  if (content.length !== length) throw new GitFailure("git-failed")
  if (content.includes(0)) return { ...metadata, kind: "binary", unavailable: "binary-content" }
  try { new TextDecoder("utf-8", { fatal: true }).decode(content) }
  catch { return { ...metadata, unavailable: "non-utf8-content" } }
  return { ...metadata, bytes: content }
}

function lines(bytes: Buffer): string[] {
  return bytes.toString("utf8").match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Frozen tree IDs and request-bound cursors precede line paging; oversized lines become gaps and no option removes the byte ceiling. */
export async function readContent(input: ContentInput, options: EvidenceOptions): Promise<ContentSuccess | ReadFailure> {
  const side = input.side ?? "head", result: ContentSuccess = { ok: true, capture: input.capture, path: input.path, side, complete: true }
  if (excluded(input.path)) return { ok: false, reason: "review-state-excluded" }
  const request = digest({ op: "content", path: input.path, side, start_line: input.start_line ?? 1, end_line: input.end_line ?? null }), start = position(input, request)
  if (!start || start.offset || start.part || start.old !== undefined) return { ok: false, reason: "invalid-cursor" }
  const context = await openReadContext(input.capture, options)
  if ("ok" in context) return context.ok ? { ...result, unavailable: context.unavailable } : context
  try {
    const file = await blob(context, context.manifest[side], input.path)
    const { bytes, ...metadata } = { bytes: undefined as Buffer | undefined, ...file }
    Object.assign(result, metadata)
    if (!bytes) return start.index ? { ok: false, reason: "invalid-cursor" } : result
    const rows = lines(bytes), first = input.start_line ?? 1, last = Math.min(input.end_line ?? rows.length, rows.length)
    result.total_lines = rows.length
    if (first > rows.length && (rows.length || input.start_line !== undefined)) return { ...result, unavailable: "range-out-of-bounds" }
    if (start.index > Math.max(0, last - first + 1)) return { ok: false, reason: "invalid-cursor" }
    const begin = first + start.index
    let at = begin, text = ""
    const next = (line: number) => cursor(input.capture, request, { index: line - first, offset: 0, part: 0 })
    for (; at <= last; at++) {
      const candidate = { ...result, start_line: begin, end_line: at, text: text + rows[at - 1], complete: at === last, next: next(at + 1), api_calls: 0 }
      if (size(candidate) <= EVIDENCE_RESPONSE_MAX_BYTES) { text += rows[at - 1]; continue }
      if (text) break
      return { ...result, start_line: at, end_line: at, complete: at === last, ...(at === last ? {} : { next: next(at + 1) }), unavailable: "line-exceeds-limit" }
    }
    return { ...result, start_line: begin, end_line: at - 1, text, complete: at > last, ...(at > last ? {} : { next: next(at) }) }
  } catch (error) { return { ...result, unavailable: readReason(error) } }
}

export async function readHistory(input: HistoryInput, options: EvidenceOptions): Promise<HistorySuccess | ReadFailure> {
  const result: HistorySuccess = { ok: true, capture: input.capture, path: input.path, commits: [], truncated: false }
  if (excluded(input.path)) return { ok: false, reason: "review-state-excluded" }
  const context = await openReadContext(input.capture, options)
  if ("ok" in context) return context.ok ? { ...result, unavailable: context.unavailable } : context
  try {
    const head = context.identity.local_snapshot?.head ?? context.identity.code_head, limit = input.limit ?? 5
    if (!await hasCommit(context, head)) return { ...result, unavailable: "objects-unavailable" }
    const output = await streamed(context, ["log", "--no-ext-diff", "--no-textconv", "--no-show-signature", "--no-decorate", "--encoding=UTF-8", `--max-count=${limit + 1}`, "--format=%H%x00%at%x00%an%x00%s%x00", "-z", head, "--", input.path])
    const fields = output.toString("utf8").split("\0")
    while (fields.length && fields.at(-1) === "") fields.pop()
    for (let index = 0; index < fields.length; index += 5) {
      const [commit, time, author, subject, separator] = fields.slice(index, index + 5)
      if (!SHA.test(commit) || !/^-?[0-9]+$/.test(time) || !Number.isSafeInteger(Number(time)) || separator !== undefined && separator !== "") throw new GitFailure("git-failed")
      result.commits.push({ commit, author_time: Number(time), author_name: clean(author, 256), subject: clean(subject, 512) })
    }
    const isShallow = await shallow(context), limited = result.commits.length > limit
    result.commits = result.commits.slice(0, limit)
    result.truncated = isShallow || limited
    if (result.truncated) result.reason = isShallow ? "history-shallow" : "limit-reached"
    return size({ ...result, api_calls: 0 }) > EVIDENCE_RESPONSE_MAX_BYTES ? { ...result, commits: [], truncated: false, reason: undefined, unavailable: "read-limit" } : result
  } catch (error) { return { ...result, commits: [], truncated: false, reason: undefined, unavailable: readReason(error) } }
}

async function diff(context: Context, base: string, head: string, path?: string, noRenames = false): Promise<LineageChange[]> {
  const flags = [...CANONICAL_DIFF_FLAGS, ...(path === undefined && !noRenames ? [] : ["--no-renames"])]
  const pair = [base, head, "--", ...(path === undefined ? [] : [path])]
  const records = parseRawRecords(await streamed(context, ["diff", ...flags, "--raw", "-z", ...pair], EVIDENCE_CAPTURE_MAX_BYTES))
  const patch = await streamed(context, ["diff", ...flags, "-p", "--unified=0", ...pair], EVIDENCE_CAPTURE_MAX_BYTES), sections = splitPatchSections(patch)
  let index = 0
  const changed = records.map(record => {
    const paths = rawRecordPaths(record), owned = sections.slice(index, index += record.status === "T" ? 2 : 1)
    if (owned.length !== (record.status === "T" ? 2 : 1) || !Buffer.from(record.path).equals(paths.path)
      || paths.old_path && !Buffer.from(record.old_path!).equals(paths.old_path)
      || !validReadPath(record.path) || record.old_path !== undefined && !validReadPath(record.old_path)) throw new GitFailure("git-failed")
    const header = `diff --git ${quoteGitPath(Buffer.concat([Buffer.from("a/"), paths.old_path ?? paths.path]))} ${quoteGitPath(Buffer.concat([Buffer.from("b/"), paths.path]))}`
    if (owned.some(section => patch.subarray(section.offset, patch.indexOf(10, section.offset)).toString("utf8") !== header)) throw new GitFailure("git-failed")
    return { path: record.path, ...(record.old_path === undefined ? {} : { old_path: record.old_path }), status: record.status,
      ranges: owned.flatMap(section => section.hunks.map(({ old_start, old_count, new_start, new_count }) => ({ old_start, old_count, new_start, new_count }))) }
  })
  if (index !== sections.length) throw new GitFailure("git-failed")
  return changed
}

async function blameRange(context: Context, revision: string, path: string, start: number, end: number): Promise<{ lines: Map<number, { commit: string; boundary?: true }>; commits: Record<string, CommitSummary> }> {
  const output = await streamed(context, ["blame", "--no-textconv", "--line-porcelain", "--encoding=UTF-8", "-L", `${start},${end}`, revision, "--", path], CONTENT_MAX_BYTES + READ_METADATA_MAX_BYTES)
  const result = { lines: new Map<number, { commit: string; boundary?: true }>(), commits: {} as Record<string, CommitSummary> }
  let current: { commit: string; number: number; author_time?: number; subject?: string; boundary?: true } | undefined
  for (const row of output.toString("utf8").split("\n")) {
    const header = /^([a-f0-9]{40}) [0-9]+ ([0-9]+)(?: [0-9]+)?$/.exec(row)
    if (header) current = { commit: header[1], number: Number(header[2]) }
    else if (current && row.startsWith("author-time ")) current.author_time = Number(row.slice(12))
    else if (current && row.startsWith("summary ")) current.subject = clean(row.slice(8), 512)
    else if (current && row === "boundary") current.boundary = true
    else if (current && row.startsWith("\t")) {
      if (!Number.isSafeInteger(current.author_time) || current.subject === undefined || current.number < start || current.number > end || result.lines.has(current.number)) throw new GitFailure("git-failed")
      result.lines.set(current.number, { commit: current.commit, ...(current.boundary ? { boundary: true } : {}) })
      result.commits[current.commit] = { author_time: current.author_time!, subject: current.subject }
      current = undefined
    }
  }
  if (result.lines.size !== end - start + 1) throw new GitFailure("git-failed")
  return result
}

/** Serialized prefix size gates output after attribution; only referenced commits are kept, and overflow continues at the next line without a bypass. */
export async function readBlame(input: BlameInput, options: EvidenceOptions): Promise<BlameSuccess | ReadFailure> {
  const side = input.side ?? "head", result: BlameSuccess = { ok: true, capture: input.capture, path: input.path, side, basis: side === "head" ? "head-commit" : "merge-base", ranges: [], commits: {}, complete: true }
  if (excluded(input.path)) return { ok: false, reason: "review-state-excluded" }
  const context = await openReadContext(input.capture, options)
  if ("ok" in context) return context.ok ? { ...result, unavailable: context.unavailable } : context
  try {
    const revision = side === "base" ? context.identity.merge_base : context.identity.local_snapshot?.head ?? context.identity.code_head
    if (revision === null || !await hasCommit(context, revision)) return { ...result, unavailable: "objects-unavailable" }
    if (await shallow(context)) return { ...result, unavailable: "history-incomplete" }
    const file = await blob(context, context.manifest[side], input.path)
    if (file.kind !== "text" || !file.bytes) return { ...result, unavailable: "unavailable" in file && file.unavailable ? file.unavailable : "path-unavailable" }
    if (input.end_line > lines(file.bytes).length) return { ...result, unavailable: "range-out-of-bounds" }
    const edits = side === "head" && context.identity.local_snapshot ? (await diff(context, revision, context.manifest.head, input.path)).flatMap(file => file.ranges) : []
    const mapping = new Map<number, number | null>()
    for (let line = input.start_line; line <= input.end_line; line++) {
      let delta = 0, uncommitted = false
      for (const edit of edits) {
        if (edit.new_count > 0 && line >= edit.new_start && line < edit.new_start + edit.new_count) { uncommitted = true; break }
        if (line >= edit.new_start + Math.max(1, edit.new_count)) delta += edit.old_count - edit.new_count
      }
      mapping.set(line, uncommitted ? null : line + delta)
    }
    const attributed = new Map<number, { commit: string; boundary?: true }>(), wanted = [...mapping.values()].filter((line): line is number => line !== null)
    for (let index = 0; index < wanted.length;) {
      const start = wanted[index]
      let end = start
      while (++index < wanted.length && wanted[index] === end + 1) end = wanted[index]
      const blamed = await blameRange(context, revision, input.path, start, end)
      for (const [line, attribution] of blamed.lines) attributed.set(line, attribution)
      Object.assign(result.commits, blamed.commits)
    }
    for (const [line, original] of mapping) {
      const item: Omit<Attribution, "start_line" | "end_line"> = original === null ? { commit: null, uncommitted: true } : attributed.get(original)!
      const previous = result.ranges.at(-1)
      if (previous && previous.commit === item.commit && previous.boundary === item.boundary && previous.uncommitted === ("uncommitted" in item ? item.uncommitted : undefined)) previous.end_line = line
      else result.ranges.push({ start_line: line, end_line: line, ...item })
    }
    const ranges = result.ranges, commits = result.commits
    result.ranges = []; result.commits = {}
    for (const range of ranges) {
      const introduced = range.commit !== null && !Object.hasOwn(result.commits, range.commit)
      result.ranges.push(range)
      if (range.commit !== null) result.commits[range.commit] = commits[range.commit]
      result.complete = range.end_line === input.end_line
      if (!result.complete) result.next_start_line = range.end_line + 1
      else delete result.next_start_line
      if (size({ ...result, api_calls: 0 }) > EVIDENCE_RESPONSE_MAX_BYTES) {
        result.ranges.pop()
        if (introduced) delete result.commits[range.commit!]
        result.complete = false; result.next_start_line = range.start_line
        break
      }
    }
    return result
  } catch (error) { return { ...result, ranges: [], commits: {}, unavailable: readReason(error) } }
}

/** Ancestry and whole-pair paths precede exclusion; crossing namespace pairs disable renames, while incomplete history and bounds fail unavailable without bypass. */
export async function readLineage(input: LineageInput, options: EvidenceOptions): Promise<LineageSuccess | ReadFailure> {
  const result: LineageSuccess = { ok: true, capture: input.capture, reviewed_head: input.reviewed_head, commits_after: [], truncated: false, changed: [], complete: true }
  if (input.path !== undefined && excluded(input.path)) return { ok: false, reason: "review-state-excluded" }
  const request = digest({ op: "lineage", reviewed_head: input.reviewed_head, path: input.path ?? null }), start = position(input, request)
  if (!start || start.part || start.old !== undefined) return { ok: false, reason: "invalid-cursor" }
  const context = await openReadContext(input.capture, options)
  if ("ok" in context) return context.ok ? { ...result, unavailable: context.unavailable } : context
  try {
    const head = context.identity.code_head
    result.code_head = head
    if (!await hasCommit(context, input.reviewed_head)) return { ...result, unavailable: "reviewed-object-unavailable" }
    if (!await hasCommit(context, head)) return { ...result, unavailable: "objects-unavailable" }
    if (input.reviewed_head === head) return start.index || start.offset ? { ok: false, reason: "invalid-cursor" } : { ...result, relation: "same" }
    const ancestry = await context.runner.run(context.profile, ["merge-base", "--is-ancestor", input.reviewed_head, head], { maxBytes: 64 })
    const incomplete = await shallow(context)
    if (ancestry.code !== 0) {
      if (incomplete) return { ...result, unavailable: "history-incomplete" }
      if (ancestry.code !== 1) return { ...result, unavailable: "history-incomplete" }
      const merge = await context.runner.run(context.profile, ["merge-base", "--all", input.reviewed_head, head], { maxBytes: READ_METADATA_MAX_BYTES })
      if (merge.code !== 0 && merge.code !== 1) throw new GitFailure("git-failed")
      const bases = merge.stdout.toString("ascii").trim().split("\n").filter(Boolean)
      if (bases.some(oid => !SHA.test(oid))) throw new GitFailure("git-failed")
      return { ...result, relation: "diverged", ...(bases.length === 1 ? { merge_base: bases[0] } : {}), ...(bases.length > 1 ? { reason: "multiple-merge-bases" } : {}) }
    }
    if (incomplete) return { ...result, unavailable: "history-incomplete" }
    const commits = (await streamed(context, ["rev-list", `--max-count=${LINEAGE_MAX_COMMITS + 1}`, `${input.reviewed_head}..${head}`, "--"])).toString("ascii").trim().split("\n").filter(Boolean)
    if (commits.some(oid => !SHA.test(oid))) throw new GitFailure("git-failed")
    result.relation = "ancestor"; result.commits_after = commits.slice(0, LINEAGE_MAX_COMMITS); result.truncated = commits.length > LINEAGE_MAX_COMMITS
    if (result.truncated) result.reason = "limit-reached"
    let changes = await diff(context, input.reviewed_head, head)
    if (changes.some(file => file.old_path !== undefined && ["R", "C"].includes(file.status) && excluded(file.path) !== excluded(file.old_path))) {
      changes = await diff(context, input.reviewed_head, head, undefined, true)
      result.notes = [LINEAGE_RENAME_BOUNDARY_NOTE]
    }
    changes = changes.filter(file => !excluded(file.path))
    if (input.path === undefined && !result.truncated) try { publish(join(context.area.root, "lineage"), `${input.reviewed_head}-${head}.json`, changes, DELIVERY_MAX_RECORDS) }
    catch { /* A delta plan then covers the whole capture. */ }
    if (input.path !== undefined) {
      changes = changes.filter(file => file.path === input.path || file.old_path === input.path)
      if (!changes.length) changes = [{ path: input.path, status: "unchanged", ranges: [], touched: false }]
      else changes = changes.map(file => ({ ...file, touched: true }))
    }
    if (start.index > changes.length || start.index === changes.length && start.offset || start.index < changes.length && start.offset > changes[start.index].ranges.length) return { ok: false, reason: "invalid-cursor" }
    let index = start.index, offset = start.offset
    const fits = (nextIndex: number, nextOffset: number) => size({ ...result, complete: false, next: cursor(input.capture, request, { index: nextIndex, offset: nextOffset, part: 0 }), api_calls: 0 }) <= EVIDENCE_RESPONSE_MAX_BYTES
    pages: for (; index < changes.length; index++, offset = 0) {
      const change = changes[index], item = { ...change, ranges: [] as LineRange[] }
      result.changed.push(item)
      if (!fits(index + 1, 0)) { result.changed.pop(); break }
      for (; offset < change.ranges.length; offset++) {
        item.ranges.push(change.ranges[offset])
        if (!fits(index, offset + 1)) { item.ranges.pop(); if (!item.ranges.length) result.changed.pop(); break pages }
      }
    }
    result.complete = index === changes.length
    if (!result.complete) result.next = cursor(input.capture, request, { index, offset, part: 0 })
    return !result.complete && !result.changed.length ? { ...result, changed: [], next: undefined, complete: true, unavailable: "read-limit" } : result
  } catch (error) { return { ...result, relation: undefined, commits_after: [], changed: [], unavailable: readReason(error) } }
}
