import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as nodeFs from "node:fs"
import { basename, dirname, relative, resolve } from "node:path"
import { status } from "./review-lock"
import { resolveReviewDirectory, ReviewDirectoryError } from "./review-persist"
import { isTrustedGeneration, makeDeliveryRecord, savedRoundGapReason, validateDeliveryRecord, type DeliveryResult } from "./review-generation-contract"
import {
  canonicalJsonBytes, flushPath as flush, isReviewDigest as digest, isReviewHead as head, isReviewTimestamp, isReviewUuid as uuid,
  boundedRegularFileBytes, renameFlushed, writeFlushed as writeStateFlushed, reviewFileSize, reviewIoCode, reviewIoDiagnostic, unexpectedReviewIo,
  ReviewStateFileError, STATE_FILE_MAX_BYTES,
} from "./review-state-io"
import {
  readPublicationReceipts, writePublicationReceipt, resolveReceiptDirectory,
  type PublicationReceipt, type ReceiptIdentity, type ReceiptOptions, type ReviewReceiptFs,
} from "./review-receipts"
import { GENERATION_POINTER_FILE, GENERATION_MANIFEST_FILE, GENERATION_MEMBER_NAMES, ROUND_DELIVERY_FILE, roundEntryName, parseRoundEntryName,
  generationDirectoryName, generationTemporaryName, parseGenerationDirectoryName, type GenerationMemberName } from "./review-storage-class"

export const GENERATION_SCHEMA_VERSION = 1
export type GenerationMembers = Record<Exclude<GenerationMemberName, "unit-plan.json">, Uint8Array> & { "unit-plan.json"?: Uint8Array }
export type ReviewGenerationFs = ReviewReceiptFs & {
  rmSync(path: string, options: { recursive: true; force: true }): void
  readlinkSync(path: string): string
}
export type GenerationOptions = {
  reviewStateRoot: string
  fs?: ReviewGenerationFs
  receipts?: ReceiptOptions
  postedRounds?: readonly number[] // Round numbers of the own account's posted markers.
  now?: () => Date
}
export type GenerationReference = { generation_id: string; manifest_digest: string }
export type GenerationManifest = {
  schema_version: 1
  generation_id: string
  allocation_id: string
  code_head: string
  round: number
  revision: number
  base_generation: GenerationReference | null
  attempt_id: string
  evidence_identity_digest: string
  authenticated_author: string | null
  mode: "pr" | "local"
  namespace: string
  created_at: string
  ancestry: GenerationReference[]
  members: Partial<Record<GenerationMemberName, { sha256: string; bytes: number }>>
}
export type GenerationQuery = { reviewRoot: string; identity: ReceiptIdentity }
export type CurrentGenerationQuery = GenerationQuery & { codeHead: string; round: number; allocationId: string; generationId?: string }
export type PublishGenerationInput = GenerationQuery & {
  codeHead: string
  runId: string
  round: number
  revision: number
  attemptId: string
  evidenceIdentityDigest: string
  authenticatedAuthor: string | null
  createdAt: string
  members: GenerationMembers
  intent: { kind: "fresh" } | { kind: "revision"; allocationId: string; baseGenerationId: string }
}
export type GenerationFailure = {
  ok: false
  reason: string
  receiptDirectory: string
  round?: number
  allocationId?: string
  generationId?: string
  manifestDigest?: string
  numberConsumed?: boolean
  code?: string
}
export type CurrentGeneration = {
  ok: true
  state: "current"
  round: number
  allocationId: string
  generationId: string
  manifestDigest: string
  manifest: GenerationManifest
  members: GenerationMembers
  receipt: PublicationReceipt
  receiptDirectory: string
  diagnostics: string[]
}
export type GenerationGap = GenerationFailure & { state: "gap"; round: number; allocationId: string }
export type UnattributableLocation = { kind: "round-entry"; path: string; round: number }
export type GenerationInventory = {
  ok: true
  receiptDirectory: string
  receiptStatus: "available" | "unavailable"
  receiptDiagnostic?: string
  receiptCode?: string
  receipts: PublicationReceipt[]
  allocations: Array<CurrentGeneration | GenerationGap>
  observedRoundNumbers: number[]
  outliers?: number[]
  recordLocations: UnattributableLocation[]
}
export type GenerationPublication = {
  ok: true
  state: "published" | "recovered"
  durability: "flushed" | "indeterminate"
  receiptStatus: "published" | "pending" | "indeterminate"
  receiptDirectory: string
  round: number
  revision: number
  allocationId: string
  generationId: string
  manifestDigest: string
  diagnostics: string[]
}

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const positive = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) > 0
const missing = (error: unknown) => object(error) && error.code === "ENOENT"
class GenerationDataError extends Error {}
const corruptGeneration = (error: unknown) => !unexpectedReviewIo(error) && (error instanceof GenerationDataError || error instanceof ReviewStateFileError
  || error instanceof SyntaxError || error instanceof ReviewDirectoryError && !error.cause || ["ENOENT", "ENOTDIR"].includes(reviewIoCode(error) ?? ""))
const canonical = (value: unknown) => canonicalJsonBytes(value, false)
const regularBytes = (path: string, fs: ReviewGenerationFs, maximum = STATE_FILE_MAX_BYTES) => boundedRegularFileBytes(path, fs, maximum)
const reference = (value: unknown): value is GenerationReference => object(value)
  && Object.keys(value).sort().join(",") === "generation_id,manifest_digest" && uuid(value.generation_id) && digest(value.manifest_digest)
const memberNames = Object.values(GENERATION_MEMBER_NAMES).sort()

function receiptOptions(opts: GenerationOptions): ReceiptOptions {
  return { ...opts.receipts, fs: opts.receipts?.fs ?? opts.fs ?? nodeFs }
}
function namespaceRoot(input: GenerationQuery, opts: GenerationOptions): string {
  const fs = opts.fs ?? nodeFs
  const location = resolveReviewDirectory(input.reviewRoot, opts.reviewStateRoot, fs, false)
  const suffix = basename(location.root) === "reviews" && basename(dirname(location.root)) === ".corvus"
    ? `reviews/${relative(location.root, location.path)}` : relative(location.root, location.path)
  if (suffix !== input.identity.namespace || !/^(?:reviews|tasks\/[^/]+\/reviews)\/(?:pr[1-9][0-9]*|local-[A-Za-z0-9._-]+)$/.test(suffix)) {
    throw new Error("Invalid review namespace")
  }
  return location.path
}
function directory(path: string, fs: ReviewGenerationFs): void {
  if (fs.lstatSync(path).isSymbolicLink() || !fs.statSync(path).isDirectory()) throw new GenerationDataError("Invalid generation directory")
}
function containedHead(root: string, codeHead: string, opts: GenerationOptions, create: boolean): string {
  if (!head(codeHead)) throw new Error("Invalid reviewed head")
  const expected = resolve(root, codeHead)
  const path = resolveReviewDirectory(expected, opts.reviewStateRoot, opts.fs ?? nodeFs, create).path
  if (path !== expected) throw new Error("Invalid head directory")
  return path
}
function entryPath(root: string, receipt: Pick<PublicationReceipt, "code_head" | "round" | "allocation_id">, opts: GenerationOptions): string {
  const path = resolve(containedHead(root, receipt.code_head, opts, false), roundEntryName(receipt.round, receipt.allocation_id))
  directory(path, opts.fs ?? nodeFs)
  return path
}

/** Fresh holders from lock.status are checked before mutation and again at visibility; failure rejects without a bypass. */
export function requireGenerationLock(reviewRoot: string, runId: string, opts: GenerationOptions): void {
  const current = status({ reviewRoot }, { reviewStateRoot: opts.reviewStateRoot, fs: opts.fs, now: opts.now })
  if (!runId || !("holders" in current) || current.holders.length === 0 || current.holders.some(holder => holder.run_id !== runId)) {
    throw new Error("not-lock-owner")
  }
}

function manifestBytes(manifest: GenerationManifest): Buffer {
  return canonical({
    schema_version: manifest.schema_version, generation_id: manifest.generation_id, allocation_id: manifest.allocation_id,
    code_head: manifest.code_head, round: manifest.round, revision: manifest.revision, base_generation: manifest.base_generation === null ? null
      : { generation_id: manifest.base_generation.generation_id, manifest_digest: manifest.base_generation.manifest_digest },
    attempt_id: manifest.attempt_id, evidence_identity_digest: manifest.evidence_identity_digest,
    authenticated_author: manifest.authenticated_author, mode: manifest.mode, namespace: manifest.namespace,
    created_at: manifest.created_at, ancestry: manifest.ancestry.map(item => ({ generation_id: item.generation_id, manifest_digest: item.manifest_digest })),
    members: Object.fromEntries(Object.keys(manifest.members).sort().map(name => {
      const member = manifest.members[name as GenerationMemberName]!
      return [name, { sha256: member.sha256, bytes: member.bytes }]
    })),
  })
}
function validManifest(value: unknown): value is GenerationManifest {
  if (!object(value) || Object.keys(value).sort().join(",") !==
    "allocation_id,ancestry,attempt_id,authenticated_author,base_generation,code_head,created_at,evidence_identity_digest,generation_id,members,mode,namespace,revision,round,schema_version"
    || value.schema_version !== GENERATION_SCHEMA_VERSION || !uuid(value.generation_id) || !uuid(value.allocation_id) || !head(value.code_head)
    || !positive(value.round) || !positive(value.revision) || !uuid(value.attempt_id) || !digest(value.evidence_identity_digest)
    || (value.authenticated_author !== null && (typeof value.authenticated_author !== "string" || !/^[A-Za-z0-9][A-Za-z0-9\[\]-]{0,99}$/.test(value.authenticated_author)))
    || !["pr", "local"].includes(value.mode as string) || typeof value.namespace !== "string"
    || !isReviewTimestamp(value.created_at)
    || !Array.isArray(value.ancestry) || !value.ancestry.every(reference) || !object(value.members)) return false
  const ancestry = value.ancestry as GenerationReference[]
  if (new Set([...ancestry.map(item => item.generation_id), value.generation_id]).size !== ancestry.length + 1
    || (value.revision === 1 ? value.base_generation !== null || ancestry.length !== 0
      : !reference(value.base_generation) || JSON.stringify(value.base_generation) !== JSON.stringify(ancestry.at(-1)))) return false
  const names = Object.keys(value.members)
  return names.every(name => memberNames.includes(name as GenerationMemberName))
    && memberNames.filter(name => name !== GENERATION_MEMBER_NAMES.plan).every(name => names.includes(name))
    && Object.values(value.members).every(member => object(member) && Object.keys(member).sort().join(",") === "bytes,sha256"
      && digest(member.sha256) && Number.isSafeInteger(member.bytes) && (member.bytes as number) >= 0)
}
function pointerBytes(receipt: Pick<PublicationReceipt, "generation_id" | "manifest_digest">): Buffer {
  return canonical({ schema_version: GENERATION_SCHEMA_VERSION, generation_id: receipt.generation_id, manifest_digest: receipt.manifest_digest })
}
function pointerSnapshot(entry: string, fs: ReviewGenerationFs): Buffer | null {
  try { return regularBytes(resolve(entry, GENERATION_POINTER_FILE), fs) }
  catch (error) { if (error instanceof ReviewStateFileError || ["ENOENT", "ENOTDIR"].includes(reviewIoCode(error) ?? "")) return null; throw error }
}
function readVerified(entry: string, receipt: PublicationReceipt, identity: ReceiptIdentity, fs: ReviewGenerationFs): { manifest: GenerationManifest; members: GenerationMembers } {
  const path = resolve(entry, generationDirectoryName(receipt.generation_id))
  directory(path, fs)
  // Ancestry references cost less than 256 bytes each; fixed fields and five member descriptors fit within 16 KiB.
  const bytes = regularBytes(resolve(path, GENERATION_MANIFEST_FILE), fs, 16_384 + receipt.revision * 256)
  if (sha256(bytes) !== receipt.manifest_digest) throw new GenerationDataError("generation-manifest-digest-mismatch")
  const manifest: unknown = JSON.parse(bytes.toString("utf8"))
  if (!validManifest(manifest) || !manifestBytes(manifest).equals(bytes) || manifest.code_head !== receipt.code_head
    || manifest.round !== receipt.round || manifest.revision !== receipt.revision || manifest.allocation_id !== receipt.allocation_id
    || manifest.generation_id !== receipt.generation_id || manifest.attempt_id !== receipt.attempt_id
    || manifest.mode !== identity.mode || manifest.namespace !== identity.namespace) throw new GenerationDataError("Invalid generation manifest")
  if (fs.readdirSync(path).sort().join(",") !== [...Object.keys(manifest.members), GENERATION_MANIFEST_FILE].sort().join(",")) {
    throw new GenerationDataError("Unexpected generation member")
  }
  const members: Partial<GenerationMembers> = {}
  for (const name of Object.keys(manifest.members) as GenerationMemberName[]) {
    const expected = manifest.members[name]!
    const member = boundedRegularFileBytes(resolve(path, name), fs, expected.bytes,
      oversized => { throw new GenerationDataError(oversized ? "generation-member-digest-mismatch" : "Invalid regular file") })
    if (sha256(member) !== expected.sha256 || member.length !== expected.bytes) throw new GenerationDataError("generation-member-digest-mismatch")
    members[name] = member
  }
  return { manifest, members: members as GenerationMembers }
}
function validateAncestry(manifest: GenerationManifest, receipts: PublicationReceipt[]): void {
  const prior = receipts.filter(receipt => receipt.state === "published" && receipt.revision < manifest.revision).sort((a, b) => a.revision - b.revision)
  if (new Set(prior.map(receipt => receipt.revision)).size !== prior.length
    || receipts.some(receipt => receipt.round !== manifest.round || receipt.code_head !== manifest.code_head || receipt.attempt_id !== manifest.attempt_id)
    || JSON.stringify(manifest.ancestry) !== JSON.stringify(prior.map(receipt => ({ generation_id: receipt.generation_id, manifest_digest: receipt.manifest_digest })))) {
    throw new GenerationDataError("Invalid generation ancestry")
  }
}

function currentAllocation(root: string, receipts: PublicationReceipt[], identity: ReceiptIdentity, receiptDirectory: string,
  opts: GenerationOptions, detailed = false): CurrentGeneration | GenerationGap {
  const published = receipts.filter(receipt => receipt.state === "published").sort((a, b) => b.revision - a.revision)
  const receipt = published[0] ?? receipts[0]
  const gap = (reason: string, error?: unknown): GenerationGap => ({ ok: false, state: "gap", reason, round: receipt.round,
    allocationId: receipt.allocation_id, receiptDirectory, ...reviewIoDiagnostic(error) })
  if (!published.length) return gap("publication-outcome-unknown")
  if (published.length !== new Set(published.map(item => item.revision)).size) return gap("missing-or-corrupt")
  try {
    const entry = entryPath(root, receipt, opts)
    const pointer = pointerSnapshot(entry, opts.fs ?? nodeFs)
    const generation = readVerified(entry, receipt, identity, opts.fs ?? nodeFs)
    validateAncestry(generation.manifest, receipts)
    return {
      ok: true, state: "current", round: receipt.round, allocationId: receipt.allocation_id,
      generationId: receipt.generation_id, manifestDigest: receipt.manifest_digest, ...generation,
      receipt, receiptDirectory, diagnostics: pointer?.equals(pointerBytes(receipt)) ? [] : ["pointer-disagreement"],
    }
  } catch (error) {
    const reason = detailed && error instanceof Error && ["generation-manifest-digest-mismatch", "generation-member-digest-mismatch"].includes(error.message)
      ? error.message : "missing-or-corrupt"
    return gap(corruptGeneration(error) ? reason : "generation-read-error", error)
  }
}

// Generous record limits exceed delivery's 48 KB ceiling and compact controls' 128 KiB ceiling without unbounded legacy reads.
export const RECORD_LIMITS = Object.freeze({ fileBytes: STATE_FILE_MAX_BYTES, totalBytes: 64 * 1024 * 1024, entries: 4096, depth: 64 })
// Content scans are capped separately; directory listings still preserve every observed round number.
export const RECORD_SCAN_LIMIT = 1024

/** Each record starts a fresh bounded traversal; content/limit markers bind only that record and never grant evidence. */
export function inspectRecord(path: string, fs: ReviewGenerationFs, selectedNames?: readonly string[]):
  { digest: string; reason?: string } {
  const hash = createHash("sha256"), budget = { entries: 0, bytes: 0 }
  let reason: string | undefined
  const oversized = (name: string, size: number) => {
    reason ??= "record-over-limit"
    hash.update(JSON.stringify([name, size, "oversized"]) + "\n")
  }
  const visit = (target: string, name: string, depth: number): void => {
    if (++budget.entries > RECORD_LIMITS.entries || depth > RECORD_LIMITS.depth) { oversized(name, 0); return }
    try {
      if (fs.lstatSync(target).isSymbolicLink()) {
        const bytes = Buffer.from(fs.readlinkSync(target))
        hash.update(JSON.stringify([name, "symlink", bytes.length]) + "\n").update(bytes)
      } else if (fs.statSync(target).isDirectory()) {
        hash.update(JSON.stringify([name, "directory"]) + "\n")
        const names = fs.readdirSync(target).filter(child => name !== "" || !selectedNames || selectedNames.includes(child)).sort()
        const remaining = Math.max(0, RECORD_LIMITS.entries - budget.entries)
        for (const child of names.slice(0, remaining)) visit(resolve(target, child), `${name}/${child}`, depth + 1)
        if (names.length > remaining) oversized(name, names.length)
      } else if (fs.statSync(target).isFile()) {
        const size = reviewFileSize(fs.statSync(target))
        if (size === undefined || size > RECORD_LIMITS.fileBytes || budget.bytes + size > RECORD_LIMITS.totalBytes) { oversized(name, size ?? -1); return }
        const bytes = regularBytes(target, fs, Math.min(RECORD_LIMITS.fileBytes, RECORD_LIMITS.totalBytes - budget.bytes))
        budget.bytes += bytes.length
        hash.update(JSON.stringify([name, "file", bytes.length]) + "\n").update(bytes)
      } else hash.update(JSON.stringify([name, "special"]) + "\n")
    } catch (error) {
      reason = corruptGeneration(error) ? reason ?? "missing-or-corrupt" : "record-read-error"
      hash.update(JSON.stringify([name, "unreadable", reviewIoCode(error) ?? "invalid"]) + "\n")
    }
  }
  visit(path, "", 0)
  return { digest: hash.digest("hex"), ...(reason ? { reason } : {}) }
}

export type SelectedGeneration = { ok: true; current: CurrentGeneration; newerGapRounds: Array<{ round: number; reason: string }> }

/** Receipts and one head listing select candidates newest-first; only attempted selections read members, never older rounds.
 * Duplicate entries and unreadable current revisions remain gaps; the pointer cannot select a fallback revision. */
export function selectGeneration(input: GenerationQuery & { codeHead: string; round?: number; generationId?: string },
  opts: GenerationOptions): SelectedGeneration | GenerationFailure {
  const store = readPublicationReceipts(input.identity, receiptOptions(opts))
  if (!store.ok) return store
  const receiptDirectory = store.receiptDirectory, fs = opts.fs ?? nodeFs
  try {
    const root = namespaceRoot(input, opts), groups = new Map<string, PublicationReceipt[]>()
    const atHead = new Set(store.receipts.filter(row => row.code_head === input.codeHead).map(row => row.allocation_id))
    for (const receipt of store.receipts.filter(row => atHead.has(row.allocation_id))) {
      groups.set(receipt.allocation_id, [...(groups.get(receipt.allocation_id) ?? []), receipt])
    }
    let names: string[] = []
    try { names = fs.readdirSync(containedHead(root, input.codeHead, opts, false)) }
    catch (error) { if (reviewIoCode(error) !== "ENOENT") throw error }
    const disk = names.flatMap(name => { const parsed = parseRoundEntryName(name); return parsed ? [parsed] : [] })
    const rounds = input.round === undefined
      ? [...new Set([...groups.values()].map(group => group[0].round).concat(disk.map(row => row.round)))].sort((a, b) => b - a)
      : [input.round]
    const newerGapRounds: SelectedGeneration["newerGapRounds"] = []
    let last: GenerationFailure = { ok: false, reason: "not-found", receiptDirectory }
    let firstFailure: GenerationFailure | undefined
    for (const round of rounds) {
      const rows = [...groups.values()].filter(group => group[0].round === round)
      const unreceipted = disk.filter(row => row.round === round && !groups.has(row.allocationId))
      if (rows.length + unreceipted.length > 1) last = { ok: false, reason: "duplicate-or-contradictory", receiptDirectory }
      else if (!rows.length) last = { ok: false, reason: unreceipted.length ? "saved-elsewhere-no-local-receipt" : "not-found", receiptDirectory }
      else {
        const published = rows[0].filter(row => row.state === "published").sort((a, b) => b.revision - a.revision)[0]
        if (input.round !== undefined && input.generationId && published && published.generation_id !== input.generationId) {
          return { ok: false, reason: "stale-generation", receiptDirectory }
        }
        const current = currentAllocation(root, rows[0], input.identity, receiptDirectory, opts, true)
        if (isTrustedGeneration(current, store.receipts)) {
          if (input.generationId && current.generationId !== input.generationId) return { ok: false, reason: "stale-generation", receiptDirectory }
          return { ok: true, current, newerGapRounds }
        }
        last = current.ok ? { ok: false, reason: "missing-or-corrupt", receiptDirectory } : current
      }
      newerGapRounds.push({ round, reason: savedRoundGapReason(last.reason) })
      firstFailure ??= last
      if (input.round !== undefined) return last
    }
    return firstFailure ?? last
  } catch (error) { return { ok: false, reason: "generation-read-error", receiptDirectory, ...reviewIoDiagnostic(error) } }
}

/** Directories without a receipt and own posts form one ordered stream above the receipted rounds. A step of more than 100
 * makes a number an outlier, so one absurd number cannot move the numbering. */
export function acceptRounds(receipts: PublicationReceipt[], directories: number[], opts: GenerationOptions) {
  const accepted = new Set(receipts.map(receipt => receipt.round)), outliers: number[] = []
  let highest = Math.max(0, ...accepted)
  for (const round of [...directories, ...(opts.postedRounds ?? [])].sort((a, b) => a - b)) {
    if (round > highest + 100) outliers.push(round)
    else { accepted.add(round); highest = Math.max(highest, round) }
  }
  return { observedRoundNumbers: [...accepted].sort((a, b) => a - b), outliers }
}

/** Rebuilds the receipts of the generation that a posted digest names, with its ancestry. The caller has to know who posted the digest,
 * and readCurrentGeneration has to verify the result; this only reads bounded manifests of one round entry. */
export function receiptsFromDigest(input: CurrentGenerationQuery, manifestDigest: string, opts: GenerationOptions): PublicationReceipt[] {
  const fs = opts.fs ?? nodeFs
  const entry = entryPath(namespaceRoot(input, opts), { code_head: input.codeHead, round: input.round, allocation_id: input.allocationId }, opts)
  const rows = fs.readdirSync(entry).filter(parseGenerationDirectoryName).slice(0, RECORD_SCAN_LIMIT).map(name => {
    directory(resolve(entry, name), fs)
    const bytes = regularBytes(resolve(entry, name, GENERATION_MANIFEST_FILE), fs, 16_384 + RECORD_SCAN_LIMIT * 256)
    const manifest: unknown = JSON.parse(bytes.toString("utf8"))
    if (!validManifest(manifest)) throw new GenerationDataError("Invalid generation manifest")
    return { manifest, manifest_digest: sha256(bytes) }
  })
  const ancestry = rows.find(row => row.manifest_digest === manifestDigest)?.manifest.ancestry.map(row => row.manifest_digest) ?? []
  return rows.filter(row => [...ancestry, manifestDigest].includes(row.manifest_digest)).map(({ manifest, manifest_digest }) => ({
    schema_version: 1, code_head: manifest.code_head, round: manifest.round, allocation_id: manifest.allocation_id, attempt_id: manifest.attempt_id,
    generation_id: manifest.generation_id, manifest_digest, revision: manifest.revision, state: "published",
    created_at: manifest.created_at, updated_at: manifest.created_at }))
}

/** Contained directories precede reads; receipted generations are always fully verified.
 * Opaque locations let history apply one sorted scan cap without discarding round numbers.
 * No option bypasses trust or permits unreceipted evidence. */
export function inspectGenerations(input: GenerationQuery, opts: GenerationOptions):
  GenerationInventory | GenerationFailure {
  const receiptOpts = receiptOptions(opts)
  const store = readPublicationReceipts(input.identity, receiptOpts)
  const receiptDirectory = store.receiptDirectory
  const fs = opts.fs ?? nodeFs
  try {
    const root = namespaceRoot(input, opts)
    const receipts = store.ok ? store.receipts : []
    const groups = new Map<string, PublicationReceipt[]>()
    for (const receipt of receipts) groups.set(receipt.allocation_id, [...(groups.get(receipt.allocation_id) ?? []), receipt])
    const allocations = [...groups.values()].map(group => currentAllocation(root, group, input.identity, receiptDirectory, opts))
    const recordLocations: UnattributableLocation[] = []
    for (const codeHead of fs.readdirSync(root).filter(head).sort()) {
      const parent = containedHead(root, codeHead, opts, false)
      for (const name of fs.readdirSync(parent).sort()) {
        const parsed = parseRoundEntryName(name)
        if (!parsed) continue
        if (receipts.some(receipt => receipt.code_head === codeHead && receipt.round === parsed.round && receipt.allocation_id === parsed.allocationId)) continue
        recordLocations.push({ kind: "round-entry", path: `${codeHead}/${name}`, round: parsed.round })
      }
    }
    return { ok: true, receiptDirectory, receiptStatus: store.ok ? "available" : "unavailable",
      ...(!store.ok ? { receiptDiagnostic: store.reason, ...(store.code ? { receiptCode: store.code } : {}) } : {}), receipts, allocations,
      ...acceptRounds(receipts, recordLocations.map(row => row.round), opts), recordLocations }
  } catch (error) { return { ok: false, reason: "generation-read-error", receiptDirectory, ...reviewIoDiagnostic(error) } }
}

/** One receipt snapshot selects currentness; schema, member digests and receipted ancestry fail closed before returning bytes.
 * The pointer is diagnostic, never a fallback selector, and no option bypasses verification. */
export function readCurrentGeneration(input: CurrentGenerationQuery, opts: GenerationOptions): CurrentGeneration | GenerationGap | GenerationFailure {
  const store = readPublicationReceipts(input.identity, receiptOptions(opts))
  if (!store.ok) return store
  try {
    const root = namespaceRoot(input, opts)
    const receipts = store.receipts.filter(receipt => receipt.allocation_id === input.allocationId)
    if (!receipts.length) return { ok: false, reason: "saved-elsewhere-no-local-receipt", receiptDirectory: store.receiptDirectory }
    const current = currentAllocation(root, receipts, input.identity, store.receiptDirectory, opts)
    if (current.round !== input.round || receipts.some(receipt => receipt.code_head !== input.codeHead)) throw new Error("Invalid allocation identity")
    if (current.ok && input.generationId && input.generationId !== current.generationId) {
      return { ok: false, reason: "stale-generation", receiptDirectory: store.receiptDirectory }
    }
    return current
  } catch (error) { return { ok: false, reason: "generation-read-error", receiptDirectory: store.receiptDirectory, ...reviewIoDiagnostic(error) } }
}

/** A receipt-selected current generation authenticates ancestry before historical audit reads; this accessor grants neither resume nor write authority. */
export function readPublishedAncestor(input: GenerationQuery & { codeHead: string; round: number; generationId: string },
  opts: GenerationOptions): CurrentGeneration | GenerationFailure {
  const selected = selectGeneration(input, opts)
  if (selected.ok) return selected.current
  if (selected.reason !== "stale-generation") return selected
  const latest = selectGeneration({ ...input, generationId: undefined }, opts)
  if (!latest.ok) return latest
  const current = latest.current, reference = current.manifest.ancestry.find(row => row.generation_id === input.generationId)
  const receipts = readPublicationReceipts(input.identity, receiptOptions(opts))
  if (!receipts.ok) return receipts
  const receipt = receipts.receipts.find(row => row.state === "published" && row.allocation_id === current.allocationId
    && row.generation_id === reference?.generation_id && row.manifest_digest === reference.manifest_digest)
  if (!receipt) return { ok: false, reason: "stale-generation", receiptDirectory: current.receiptDirectory }
  try {
    const verified = readVerified(entryPath(namespaceRoot(input, opts), receipt, opts), receipt, input.identity, opts.fs ?? nodeFs)
    validateAncestry(verified.manifest, receipts.receipts.filter(row => row.allocation_id === current.allocationId))
    return { ...current, ...verified, generationId: receipt.generation_id, manifestDigest: receipt.manifest_digest, receipt }
  } catch (error) {
    return { ok: false, reason: corruptGeneration(error) ? "generation-invalid" : "generation-read-error",
      receiptDirectory: current.receiptDirectory, ...reviewIoDiagnostic(error) }
  }
}

export function recoverGenerations(input: GenerationQuery & { runId: string }, opts: GenerationOptions): GenerationInventory | GenerationFailure {
  const receiptOpts = receiptOptions(opts)
  const store = readPublicationReceipts(input.identity, receiptOpts)
  if (!store.ok) return inspectGenerations(input, opts)
  try {
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    const root = namespaceRoot(input, opts)
    const receipts = store.receipts
    for (const receipt of receipts.filter(item => item.state === "pending").sort((a, b) => a.revision - b.revision)) {
      let valid = false, visible = false
      try {
        const entry = entryPath(root, receipt, opts)
        const pointer = pointerSnapshot(entry, opts.fs ?? nodeFs)
        const generation = readVerified(entry, receipt, input.identity, opts.fs ?? nodeFs)
        validateAncestry(generation.manifest, receipts.filter(item => item.allocation_id === receipt.allocation_id))
        valid = true
        visible = pointer?.equals(pointerBytes(receipt)) === true
      } catch (error) { if (!corruptGeneration(error)) return { ok: false, reason: "generation-read-error",
        receiptDirectory: store.receiptDirectory, ...reviewIoDiagnostic(error) } }
      if (receipt.revision === 1 && !valid) continue
      const state = valid && (receipt.revision === 1 || visible) ? "published" : "abandoned"
      const updated = { ...receipt, state, updated_at: (opts.now ?? (() => new Date()))().toISOString() } as PublicationReceipt
      if (state === "published") {
        const entry = entryPath(root, receipt, opts)
        flush(entry, opts.fs ?? nodeFs)
        flush(dirname(entry), opts.fs ?? nodeFs)
      }
      requireGenerationLock(input.reviewRoot, input.runId, opts)
      const written = writePublicationReceipt(input.identity, updated, receiptOpts)
      if (!written.ok) return written
      Object.assign(receipt, updated)
    }
    return inspectGenerations(input, opts)
  } catch (error) { return { ok: false, reason: !unexpectedReviewIo(error) && error instanceof Error && /^[a-z]+(?:-[a-z]+)*$/.test(error.message)
    ? error.message : "generation-recovery-error", receiptDirectory: store.receiptDirectory, ...reviewIoDiagnostic(error) } }
}

function writeFlushed(path: string, bytes: Buffer, fs: ReviewGenerationFs): void {
  writeStateFlushed(path, bytes, fs, { readbackError: "Generation readback mismatch" })
}
function absent(path: string, fs: ReviewGenerationFs): void {
  try { fs.lstatSync(path) } catch (error) { if (missing(error)) return; throw error }
  throw new Error("Generation destination exists")
}

function deliveryCurrent(input: CurrentGenerationQuery, opts: GenerationOptions): CurrentGeneration {
  const selected = selectGeneration(input, opts)
  if (!selected.ok) throw Object.assign(new Error(selected.reason), reviewIoDiagnostic(selected))
  const current = selected.current
  if (current.allocationId !== input.allocationId || input.generationId && current.generationId !== input.generationId) throw new Error("stale-generation")
  return current
}

function deliveryPath(input: CurrentGenerationQuery, current: CurrentGeneration, opts: GenerationOptions): string {
  return resolve(entryPath(namespaceRoot(input, opts), current.receipt, opts), ROUND_DELIVERY_FILE)
}
function deliveryFailure(error: unknown, operation = "read"): Extract<DeliveryResult, { ok: false }> {
  return { ok: false, reason: error instanceof Error && /^[a-z]+(?:-[a-z]+)*$/.test(error.message)
    && (!unexpectedReviewIo(error) || /-(?:read|write)-error$/.test(error.message)) ? error.message
    : `delivery-${operation}-error`, ...reviewIoDiagnostic(error), ...(object(error) && object(error.problem) ? error.problem : {}) }
}

/** Receipt-current selection precedes a contained regular-file read; invalid bindings withhold the record, with no fallback or bypass. */
export function readDeliveryRecord(input: CurrentGenerationQuery, opts: GenerationOptions): DeliveryResult {
  try {
    const current = deliveryCurrent(input, opts), fs = opts.fs ?? nodeFs
    const path = deliveryPath(input, current, opts)
    let bytes: Buffer
    try { bytes = regularBytes(path, fs) } catch (error) { if (missing(error)) return { ok: true, exists: false }; throw error }
    const record: unknown = JSON.parse(bytes.toString("utf8"))
    if (!Buffer.from(bytes.toString("utf8")).equals(bytes) || !validateDeliveryRecord(record, input.identity)
      || record.code_head !== current.manifest.code_head || record.round !== current.round || record.allocation_id !== current.allocationId) throw new Error("invalid-delivery")
    if (record.generation_id === current.generationId && record.manifest_digest === current.manifestDigest) return { ok: true, exists: true, delivery: record }
    if (!current.manifest.ancestry.some(row => row.generation_id === record.generation_id && row.manifest_digest === record.manifest_digest)) throw new Error("invalid-delivery")
    return { ok: true, exists: false, superseded_delivery: record }
  } catch (error) { return deliveryFailure(error) }
}

/** Fresh ownership and trusted currentness are checked before writes and rename; failed installs restore prior bytes or report rollback failure.
 * No option bypasses admission, and a delivery record never grants posting authority. */
export function writeDeliveryRecord(input: CurrentGenerationQuery & { runId: string; delivery: unknown }, opts: GenerationOptions): DeliveryResult {
  const fs = opts.fs ?? nodeFs
  let temporary: string | undefined, backup: string | undefined, path: string | undefined, replacing = false, prior = false, rollbackFailed = false
  let operation = "write"
  const owned = new Set<string>()
  const writeTemporary = (path: string, bytes: Buffer) => {
    owned.add(path)
    try { writeFlushed(path, bytes, fs) }
    catch (error) { if (object(error) && error.code === "EEXIST") owned.delete(path); throw error }
  }
  try {
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    const current = deliveryCurrent(input, opts)
    const record = makeDeliveryRecord(input.delivery, current, input.identity, (opts.now ?? (() => new Date()))())
    const bytes = canonical(record)
    path = deliveryPath(input, current, opts)
    temporary = resolve(dirname(path), `.${ROUND_DELIVERY_FILE}.${randomUUID()}.tmp`)
    backup = resolve(dirname(path), `.${ROUND_DELIVERY_FILE}.${randomUUID()}.previous`)
    let previous: Buffer | undefined
    operation = "read"
    try { previous = regularBytes(path, fs) } catch (error) { if (!missing(error)) throw error }
    operation = "write"
    if (previous) { writeTemporary(backup, previous); prior = true }
    writeTemporary(temporary, bytes)
    deliveryCurrent(input, opts)
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    replacing = true
    renameFlushed(temporary, path, fs)
    operation = "read"
    if (!regularBytes(path, fs).equals(bytes)) throw new Error("delivery-readback-mismatch")
    return { ok: true, exists: true, delivery: record }
  } catch (error) {
    if (replacing && path) {
      try {
        if (prior && backup) renameFlushed(backup, path, fs)
        else {
          try { fs.unlinkSync(path) } catch (failure) { if (!missing(failure)) throw failure }
          flush(dirname(path), fs)
        }
      } catch (failure) { rollbackFailed = true; return { ok: false, reason: "delivery-rollback-error", ...reviewIoDiagnostic(failure) } }
    }
    return deliveryFailure(error, operation)
  } finally {
    // Cleanup cannot replace the primary outcome or destroy the only rollback copy.
    for (const file of owned) if (!rollbackFailed || file !== backup) { try { fs.unlinkSync(file) } catch {} }
  }
}

/** Containment and member bytes are checked before writes; fresh lock ownership is rechecked at visibility.
 * Failed admission withholds publication; visible installs are never rolled back, and no option bypasses admission. */
export function publishGeneration(input: PublishGenerationInput, opts: GenerationOptions): GenerationPublication | GenerationFailure {
  const receiptOpts = receiptOptions(opts)
  const location = resolveReceiptDirectory(receiptOpts)
  const receiptDirectory = location.receiptDirectory
  if (!location.ok) return location
  const fs = opts.fs ?? nodeFs
  let temporary: string | undefined, pointerTemp: string | undefined, visible = false, commitAttempted = false, pending = false
  let receipt: PublicationReceipt | undefined, finalEntry = ""
  const diagnostics: string[] = []
  try {
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    const root = namespaceRoot(input, opts)
    if (!head(input.codeHead) || !positive(input.round) || !positive(input.revision) || !uuid(input.attemptId)
      || !digest(input.evidenceIdentityDigest) || !object(input.members)) throw new Error("invalid-generation-input")
    const inventory = recoverGenerations(input, opts)
    if (!inventory.ok) return inventory
    if (inventory.receiptStatus !== "available") return { ok: false, reason: inventory.receiptDiagnostic ?? "receipt-store-unavailable", receiptDirectory,
      ...(inventory.receiptCode ? { code: inventory.receiptCode } : {}) }
    let base: CurrentGeneration | undefined
    if (input.intent.kind === "fresh") {
      const prior = inventory.allocations.filter((item): item is CurrentGeneration => item.ok && item.receipt.attempt_id === input.attemptId)
      if (prior.length) {
        const saved = prior[0]
        const same = input.round === saved.round && input.codeHead === saved.manifest.code_head
          && input.evidenceIdentityDigest === saved.manifest.evidence_identity_digest && input.authenticatedAuthor === saved.manifest.authenticated_author
          && Object.keys(input.members).sort().join(",") === Object.keys(saved.members).sort().join(",")
          && Object.entries(input.members).every(([name, bytes]) => Buffer.from(saved.members[name as GenerationMemberName]!).equals(Buffer.from(bytes)))
        if (!same || prior.length !== 1) throw new Error("attempt-conflict")
        return { ok: true, state: "recovered", durability: "flushed", receiptStatus: "published", receiptDirectory,
          round: saved.round, revision: saved.manifest.revision, allocationId: saved.allocationId, generationId: saved.generationId,
          manifestDigest: saved.manifestDigest, diagnostics: saved.diagnostics }
      }
      if (input.revision !== 1 || inventory.observedRoundNumbers.some(round => round >= input.round)) throw new Error("round-already-consumed")
    } else {
      const selected = readCurrentGeneration({ ...input, allocationId: input.intent.allocationId, generationId: input.intent.baseGenerationId }, opts)
      if (!selected.ok) return selected
      base = selected
      const previous = inventory.receipts.filter(item => item.allocation_id === base!.allocationId)
      if (input.revision !== Math.max(...previous.map(item => item.revision)) + 1 || input.attemptId !== base.receipt.attempt_id) throw new Error("invalid-revision")
    }
    const allocationId = base?.allocationId ?? randomUUID()
    const generationId = randomUUID()
    const ancestry = base ? [...base.manifest.ancestry, { generation_id: base.generationId, manifest_digest: base.manifestDigest }] : []
    if (Object.keys(input.members).some(name => !memberNames.includes(name as GenerationMemberName))) throw new Error("invalid-generation-input")
    const clone = (name: GenerationMemberName): Buffer => {
      const value = input.members[name]
      if (!(value instanceof Uint8Array)) throw new Error("invalid-generation-input")
      return Buffer.from(value)
    }
    const members: GenerationMembers = {
      "candidate.json": clone("candidate.json"), "controls.json": clone("controls.json"),
      "evidence.json": clone("evidence.json"), "verdict.json": clone("verdict.json"),
    }
    if (Object.hasOwn(input.members, "unit-plan.json")) members["unit-plan.json"] = clone("unit-plan.json")
    const manifest: GenerationManifest = {
      schema_version: GENERATION_SCHEMA_VERSION, generation_id: generationId, allocation_id: allocationId,
      code_head: input.codeHead, round: input.round, revision: input.revision, base_generation: ancestry.at(-1) ?? null,
      attempt_id: input.attemptId, evidence_identity_digest: input.evidenceIdentityDigest, authenticated_author: input.authenticatedAuthor,
      mode: input.identity.mode, namespace: input.identity.namespace, created_at: input.createdAt, ancestry,
      members: Object.fromEntries(Object.entries(members).map(([name, bytes]) => [name, { sha256: sha256(bytes), bytes: bytes.length }])),
    }
    if (!validManifest(manifest)) throw new Error("invalid-generation-input")
    const bytes = manifestBytes(manifest)
    receipt = { schema_version: 1, code_head: input.codeHead, round: input.round, allocation_id: allocationId,
      attempt_id: input.attemptId, generation_id: generationId, manifest_digest: sha256(bytes), revision: input.revision,
      state: "pending", created_at: input.createdAt, updated_at: input.createdAt }
    const parent = containedHead(root, input.codeHead, opts, true)
    finalEntry = resolve(parent, roundEntryName(input.round, allocationId))
    if (!base) absent(finalEntry, fs)
    else directory(finalEntry, fs)
    temporary = resolve(base ? finalEntry : parent, generationTemporaryName(base ? generationDirectoryName(generationId) : roundEntryName(input.round, allocationId), randomUUID()))
    absent(temporary, fs)
    fs.mkdirSync(temporary, { mode: 0o700 })
    const generation = base ? temporary : resolve(temporary, generationDirectoryName(generationId))
    if (!base) fs.mkdirSync(generation, { mode: 0o700 })
    for (const name of Object.keys(members).sort() as GenerationMemberName[]) writeFlushed(resolve(generation, name), Buffer.from(members[name]!), fs)
    writeFlushed(resolve(generation, GENERATION_MANIFEST_FILE), bytes, fs)
    flush(generation, fs)
    if (!base) { writeFlushed(resolve(temporary, GENERATION_POINTER_FILE), pointerBytes(receipt), fs); flush(temporary, fs) }
    flush(parent, fs)
    flush(root, fs)
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    const written = writePublicationReceipt(input.identity, receipt, receiptOpts)
    if (!written.ok) { pending = written.installed === true; return { ...written, round: input.round, allocationId, generationId, manifestDigest: receipt.manifest_digest, numberConsumed: pending } }
    pending = true
    if (base) {
      const destination = resolve(finalEntry, generationDirectoryName(generationId))
      absent(destination, fs)
      renameFlushed(temporary, destination, fs, () => { temporary = undefined })
      pointerTemp = resolve(finalEntry, generationTemporaryName(GENERATION_POINTER_FILE, randomUUID()))
      writeFlushed(pointerTemp, pointerBytes(receipt), fs)
    }
    if (!base) absent(finalEntry, fs)
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    commitAttempted = true
    if (!base && !temporary) throw new Error("generation-write-error")
    renameFlushed(base ? pointerTemp! : temporary!, base ? resolve(finalEntry, GENERATION_POINTER_FILE) : finalEntry, fs, () => {
      visible = true
      if (base) pointerTemp = undefined
      else temporary = undefined
    })
    if (!pointerSnapshot(finalEntry, fs)?.equals(pointerBytes(receipt))) throw new Error("generation-readback-mismatch")
    requireGenerationLock(input.reviewRoot, input.runId, opts)
    const published = writePublicationReceipt(input.identity, { ...receipt, state: "published" }, receiptOpts)
    if (!published.ok) return { ok: true, state: "published", durability: "indeterminate", receiptStatus: published.installed ? "indeterminate" : "pending",
      receiptDirectory, round: receipt.round, revision: receipt.revision, allocationId, generationId, manifestDigest: receipt.manifest_digest,
       diagnostics: [published.reason, ...(published.code ? [`${published.reason}:${published.code}`] : [])] }
    return { ok: true, state: "published", durability: "flushed", receiptStatus: "published", receiptDirectory,
      round: receipt.round, revision: receipt.revision, allocationId, generationId, manifestDigest: receipt.manifest_digest, diagnostics }
  } catch (error) {
    if (commitAttempted && !visible && receipt) {
      // A failed visibility probe leaves the outcome unknown, never absent or trusted.
      try { visible = pointerSnapshot(finalEntry, fs)?.equals(pointerBytes(receipt)) === true } catch {}
    }
    if (visible && receipt) return { ok: true, state: "published", durability: "indeterminate", receiptStatus: "pending", receiptDirectory,
      round: receipt.round, revision: receipt.revision, allocationId: receipt.allocation_id, generationId: receipt.generation_id,
      manifestDigest: receipt.manifest_digest, diagnostics: ["publication-durability-indeterminate",
        ...(reviewIoCode(error) ? [`generation-write-error:${reviewIoCode(error)}`] : [])] }
    return { ok: false, reason: commitAttempted ? "publication-outcome-unknown"
       : !unexpectedReviewIo(error) && error instanceof Error && /^[a-z]+(?:-[a-z]+)*$/.test(error.message) ? error.message : "generation-write-error",
      receiptDirectory, numberConsumed: pending && input.intent.kind === "fresh", ...(receipt ? { round: receipt.round,
        allocationId: receipt.allocation_id, generationId: receipt.generation_id, manifestDigest: receipt.manifest_digest } : {}),
      ...(object(error) && typeof error.code === "string" ? { code: error.code } : {}) }
  } finally {
    // Best-effort cleanup follows the reported publication outcome.
    if (temporary && !visible && !commitAttempted) { try { fs.rmSync(temporary, { recursive: true, force: true }) } catch {} }
    if (pointerTemp && !visible && !commitAttempted) { try { fs.unlinkSync(pointerTemp) } catch {} }
  }
}
