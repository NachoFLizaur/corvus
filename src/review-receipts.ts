import { Buffer } from "node:buffer"
import { createHash, randomUUID } from "node:crypto"
import * as nodeFs from "node:fs"
import { homedir } from "node:os"
import { dirname, isAbsolute, resolve } from "node:path"
import type { ReviewLockFs } from "./review-lock"
import {
  canonicalJsonBytes, flushPath as flush, isReviewDigest as digest, isReviewHead, isReviewTimestamp as timestamp, isReviewUuid as uuid,
  boundedRegularFileBytes, renameFlushed, writeFlushed, reviewIoCode, reviewIoDiagnostic, unexpectedReviewIo, ReviewStateFileError, STATE_FILE_MAX_BYTES,
} from "./review-state-io"

export const RECEIPT_DIRECTORY_ENV = "CORVUS_REVIEW_RECEIPT_DIR"
export const RECEIPT_DIRECTORY_LEAF = "corvus/review-receipts"
export const RECEIPT_SCHEMA_VERSION = 1
export type ReviewReceiptFs = Omit<ReviewLockFs, "mkdirSync"> & {
  mkdirSync(path: string, options?: { mode?: number }): void
  openSync(path: string, flags: string, mode?: number): number
  fsyncSync(fd: number): void
  closeSync(fd: number): void
  readdirSync(path: string): string[]
}
export type ReceiptIdentity =
  | { mode: "pr"; owner: string; name: string; pr: number; namespace: string }
  | { mode: "local"; stateDirectory: string; namespace: string }
export type ReceiptOptions = {
  fs?: ReviewReceiptFs
  env?: Readonly<Record<string, string | undefined>>
  homeDirectory?: string
  proven?: readonly PublicationReceipt[] // Proven from posted reviews for one verdict call; never written.
}
export type PublicationReceipt = {
  schema_version: 1
  code_head: string
  round: number
  allocation_id: string
  attempt_id: string
  generation_id: string
  manifest_digest: string
  revision: number
  state: "pending" | "published" | "abandoned"
  created_at: string
  updated_at: string
}
export type ReceiptFailure = {
  ok: false
  reason: "receipt-store-unavailable" | "receipt-directory-in-working-tree" | "invalid-receipt-identity" | "invalid-receipt"
    | "receipt-read-error" | "receipt-write-error"
  receiptDirectory: string
  code?: string
  installed?: boolean
  durability?: "indeterminate"
}
export type ReceiptLocation = { ok: true; receiptDirectory: string } | ReceiptFailure
export type ReceiptReadResult = { ok: true; receiptDirectory: string; receipts: PublicationReceipt[] } | ReceiptFailure
export type ReceiptWriteResult = { ok: true; receiptDirectory: string; durability: "flushed" } | ReceiptFailure

const sha256 = (bytes: Uint8Array | string) => createHash("sha256").update(bytes).digest("hex")
const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object" && !Array.isArray(value)
const missing = (error: unknown) => object(error) && error.code === "ENOENT"
class ReceiptDataError extends Error {}
const corruptReceipt = (error: unknown) => !unexpectedReviewIo(error) && (error instanceof ReceiptDataError || error instanceof ReviewStateFileError
  || error instanceof SyntaxError || error instanceof TypeError || ["ENOENT", "ENOTDIR"].includes(reviewIoCode(error) ?? ""))
const regularBytes = (path: string, fs: ReviewReceiptFs) => boundedRegularFileBytes(path, fs, STATE_FILE_MAX_BYTES)
const positive = (value: unknown) => Number.isSafeInteger(value) && (value as number) > 0
const namespace = (value: unknown) => typeof value === "string"
  && /^(?:reviews|tasks\/[^/]+\/reviews)\/[^/]+$/.test(value)
  && !value.split("/").some(part => part === "." || part === "..") && !/[\\\u0000-\u001f\u007f]/.test(value)

function canonicalPath(path: string, fs: ReviewReceiptFs): string {
  const absent: string[] = []
  let current = path
  for (;;) {
    try { return resolve(fs.realpathSync(current), ...absent.reverse()) } catch (error) {
      if (!missing(error)) throw error
      const parent = dirname(current)
      if (parent === current) throw error
      absent.push(current.slice(parent.length + (parent.endsWith("/") ? 0 : 1)))
      current = parent
    }
  }
}

function outsideWorkingTree(path: string, fs: ReviewReceiptFs): boolean {
  for (let current = path;; current = dirname(current)) {
    try { fs.lstatSync(resolve(current, ".git")); return false } catch (error) { if (!missing(error)) throw error }
    if (dirname(current) === current) return true
  }
}

/** All platforms use XDG state plus one host override. Real and lexical ancestor .git markers
 * are read before mutation; a marker or resolution error withholds receipts, with no bypass. */
export function resolveReceiptDirectory(opts: ReceiptOptions = {}): ReceiptLocation {
  const fs = opts.fs ?? nodeFs
  const env = opts.env ?? process.env
  let receiptDirectory = ""
  try {
    const override = env[RECEIPT_DIRECTORY_ENV]
    const base = env.XDG_STATE_HOME || resolve(opts.homeDirectory ?? homedir(), ".local/state")
    const requested = override ?? resolve(base, RECEIPT_DIRECTORY_LEAF)
    if (!isAbsolute(requested) || /[\u0000-\u001f\u007f]/.test(requested) || (!override && !isAbsolute(base))) throw new ReceiptDataError("Invalid state directory")
    receiptDirectory = canonicalPath(requested, fs)
    if (!outsideWorkingTree(receiptDirectory, fs) || !outsideWorkingTree(requested, fs)) {
      return { ok: false, reason: "receipt-directory-in-working-tree", receiptDirectory }
    }
    return { ok: true, receiptDirectory }
  } catch (error) { return { ok: false, reason: corruptReceipt(error) ? "receipt-store-unavailable" : "receipt-read-error",
    receiptDirectory, ...reviewIoDiagnostic(error) } }
}

export function receiptIdentityKey(identity: ReceiptIdentity, opts: ReceiptOptions = {}): string | null {
  try {
    if (!namespace(identity.namespace)) return null
    if (identity.mode === "pr") {
      if (!/^[A-Za-z0-9][A-Za-z0-9-]{0,38}$/.test(identity.owner)
        || !/^(?!\.{1,2}$)[A-Za-z0-9._-]{1,100}$/.test(identity.name) || !positive(identity.pr)) return null
      return sha256(JSON.stringify(["pr", identity.owner.toLowerCase(), identity.name.toLowerCase(), identity.pr, identity.namespace]))
    }
    if (identity.mode !== "local" || !isAbsolute(identity.stateDirectory)) return null
    return sha256(JSON.stringify(["local", canonicalPath(identity.stateDirectory, opts.fs ?? nodeFs), identity.namespace]))
  } catch (error) { if (!corruptReceipt(error)) throw error; return null }
}

export function validPublicationReceipt(value: unknown): value is PublicationReceipt {
  return object(value) && Object.keys(value).sort().join(",") ===
    "allocation_id,attempt_id,code_head,created_at,generation_id,manifest_digest,revision,round,schema_version,state,updated_at"
    && value.schema_version === RECEIPT_SCHEMA_VERSION && isReviewHead(value.code_head)
    && positive(value.round) && positive(value.revision) && uuid(value.allocation_id) && uuid(value.attempt_id) && uuid(value.generation_id)
    && digest(value.manifest_digest) && ["pending", "published", "abandoned"].includes(value.state as string)
    && timestamp(value.created_at) && timestamp(value.updated_at) && !(value.revision === 1 && value.state === "abandoned")
}

function receiptName(receipt: PublicationReceipt): string {
  return `${receipt.allocation_id}-${receipt.revision}-${receipt.generation_id}.json`
}

function makeDirectories(path: string, fs: ReviewReceiptFs): void {
  try {
    if (fs.lstatSync(path).isSymbolicLink() || !fs.statSync(path).isDirectory()) throw new ReceiptDataError("Invalid receipt directory")
  } catch (error) {
    if (!missing(error)) throw error
    makeDirectories(dirname(path), fs)
    fs.mkdirSync(path, { mode: 0o700 })
    flush(path, fs)
    flush(dirname(path), fs)
  }
}

export function readPublicationReceipts(identity: ReceiptIdentity, opts: ReceiptOptions = {}): ReceiptReadResult {
  const location = resolveReceiptDirectory(opts)
  if (!location.ok) return location
  const fs = opts.fs ?? nodeFs
  const withProven = (stored: PublicationReceipt[]) => [...stored,
    ...(opts.proven ?? []).filter(receipt => !stored.some(row => row.allocation_id === receipt.allocation_id))]
  try {
    const key = receiptIdentityKey(identity, opts)
    if (!key) return { ok: false, reason: "invalid-receipt-identity", receiptDirectory: location.receiptDirectory }
    const path = resolve(location.receiptDirectory, key)
    try { fs.lstatSync(path) } catch (error) { if (missing(error)) return { ...location, receipts: withProven([]) }; throw error }
    if (fs.lstatSync(path).isSymbolicLink() || !fs.statSync(path).isDirectory()) throw new ReceiptDataError("Invalid receipt directory")
    const receipts = fs.readdirSync(path).filter(name => !name.startsWith(".")).sort().map(name => {
      const bytes = regularBytes(resolve(path, name), fs)
      const receipt: unknown = JSON.parse(bytes.toString("utf8"))
      if (!validPublicationReceipt(receipt) || receiptName(receipt) !== name) throw new ReceiptDataError("Invalid receipt")
      return receipt
    })
    return { ...location, receipts: withProven(receipts) }
  } catch (error) { return { ok: false, reason: corruptReceipt(error) ? "receipt-store-unavailable" : "receipt-read-error",
    receiptDirectory: location.receiptDirectory, ...reviewIoDiagnostic(error) } }
}

/** Receipt bytes and the real ancestor chain are checked before writes; failures withhold trust, with no bypass. */
export function writePublicationReceipt(identity: ReceiptIdentity, receipt: PublicationReceipt, opts: ReceiptOptions = {}): ReceiptWriteResult {
  const location = resolveReceiptDirectory(opts)
  if (!location.ok) return location
  const { receiptDirectory } = location
  let key: string | null
  try { key = receiptIdentityKey(identity, opts) }
  catch (error) { return { ok: false, reason: "receipt-read-error", receiptDirectory, ...reviewIoDiagnostic(error) } }
  if (!key) return { ok: false, reason: "invalid-receipt-identity", receiptDirectory }
  if (!validPublicationReceipt(receipt)) return { ok: false, reason: "invalid-receipt", receiptDirectory }
  const fs = opts.fs ?? nodeFs
  const directory = resolve(receiptDirectory, key)
  const path = resolve(directory, receiptName(receipt))
  const temp = resolve(directory, `.${randomUUID()}.tmp`)
  const bytes = canonicalJsonBytes(receipt, false)
  let installed = false, owned = false, renameAttempted = false
  let operation = "write"
  try {
    makeDirectories(directory, fs)
    const checked = resolveReceiptDirectory(opts)
    if (!checked.ok) return checked
    if (checked.receiptDirectory !== receiptDirectory) throw new ReceiptDataError("Receipt directory changed")
    operation = "read"
    try {
      const previous: unknown = JSON.parse(regularBytes(path, fs).toString("utf8"))
      if (!validPublicationReceipt(previous)) throw new ReceiptDataError("Invalid receipt")
      const fixed = (value: PublicationReceipt) => JSON.stringify([value.schema_version, value.code_head, value.round, value.allocation_id,
        value.attempt_id, value.generation_id, value.manifest_digest, value.revision, value.created_at])
      if (fixed(previous) !== fixed(receipt) || (previous.state !== "pending" && previous.state !== receipt.state)) throw new ReceiptDataError("Receipt conflict")
    } catch (error) { if (!missing(error)) throw error }
    operation = "write"
    writeFlushed(temp, bytes, fs, {
      afterWrite: () => { owned = true },
      onWriteError: error => { owned = !object(error) || error.code !== "EEXIST" },
    })
    renameAttempted = true
    renameFlushed(temp, path, fs, () => { installed = true; owned = false })
    operation = "read"
    if (!regularBytes(path, fs).equals(bytes)) throw new ReceiptDataError("Receipt readback mismatch")
    return { ...location, durability: "flushed" }
  } catch (error) {
    if (renameAttempted && !installed) {
      // Failed visibility probes cannot prove absence after a rename attempt.
      try { installed = regularBytes(path, fs).equals(bytes) } catch (failure) { installed = !missing(failure) }
    }
    return { ok: false, reason: corruptReceipt(error) ? "receipt-store-unavailable" : operation === "read" ? "receipt-read-error" : "receipt-write-error",
      receiptDirectory, installed,
      ...reviewIoDiagnostic(error), ...(installed ? { durability: "indeterminate" as const } : {}) }
  } finally {
    if (owned) { try { fs.unlinkSync(temp) } catch {} } // Cleanup cannot replace the publication outcome.
  }
}
