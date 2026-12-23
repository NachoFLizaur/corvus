import { Buffer } from "node:buffer"
import { dirname } from "node:path"
import type { ReviewPayloadFs } from "./review-payload"
import type { ReviewReceiptFs } from "./review-receipts"

export const REVIEW_UUID_PATTERN = "^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$"
const uuidPattern = new RegExp(REVIEW_UUID_PATTERN)
export const isReviewUuid = (value: unknown): value is string => typeof value === "string" && value.length === 36 && uuidPattern.test(value)
export const isReviewHead = (value: unknown): value is string => isReviewHex(value, 40)
export const isReviewDigest = (value: unknown): value is string => isReviewHex(value, 64)
export const isReviewTimestamp = (value: unknown): value is string => typeof value === "string"
  && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
  && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value

/** Delivery input is normalized before strict record validation; invalid UTC instants return undefined, with no bypass. */
export function normalizeReviewPostedAt(value: unknown): string | undefined {
  if (typeof value !== "string") return
  const canonical = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(value) ? value.slice(0, -1) + ".000Z" : value
  return isReviewTimestamp(canonical) ? canonical : undefined
}

export function isReviewHex(value: unknown, length: 40 | 64 = 40): value is string {
  return typeof value === "string" && value.length === length && /^[a-f0-9]+$/.test(value)
}

function sortedJsonValue(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sortedJsonValue)
  if (value !== null && typeof value === "object") {
    return Object.fromEntries(Object.entries(value)
      .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
      .map(([key, item]) => [key, sortedJsonValue(item)]))
  }
  return value
}

export function canonicalJson(value: unknown): string {
  return JSON.stringify(sortedJsonValue(value))
}

/** Fixed-order stored schemas opt out of sorting; newline policy remains part of each format. */
export function canonicalJsonBytes(value: unknown, sorted = true): Buffer {
  return Buffer.from((sorted ? canonicalJson(value) : JSON.stringify(value)) + "\n", "utf8")
}

export function reviewIoCode(error: unknown): string | undefined {
  if (!error || typeof error !== "object") return
  if ("code" in error && typeof error.code === "string") return error.code
  return "cause" in error ? reviewIoCode(error.cause) : undefined
}

export function unexpectedReviewIo(error: unknown): boolean {
  const code = reviewIoCode(error)
  return code !== undefined && code !== "ENOENT" && code !== "ENOTDIR"
}

export function reviewIoDiagnostic(error: unknown): { code?: string } {
  const code = reviewIoCode(error)
  return code === undefined ? {} : { code }
}

export const STATE_FILE_MAX_BYTES = 16 * 1024 * 1024
export class ReviewStateFileError extends Error {}

export function reviewFileSize(stat: object): number | undefined {
  return "size" in stat && typeof stat.size === "number" && Number.isSafeInteger(stat.size) && stat.size >= 0 ? stat.size : undefined
}

/** A contained regular leaf's stat size is checked before allocation; excess or unknown size rejects, with no bypass. */
export function boundedRegularFileBytes(path: string, fs: Parameters<typeof regularFileBytes>[1], maximum: number,
  invalid: (oversized?: boolean) => never = () => { throw new ReviewStateFileError("Invalid regular file") }): Buffer {
  return regularFileBytes(path, fs, invalid, maximum)
}

/** Callers contain the parent chain first; a symlink or non-file leaf rejects before reading, with no bypass. */
export function regularFileBytes(path: string, fs: Pick<ReviewPayloadFs, "lstatSync" | "statSync" | "readFileSync">,
  invalid: (oversized?: boolean) => never = () => { throw new ReviewStateFileError("Invalid regular file") }, maximum?: number): Buffer {
  if (fs.lstatSync(path).isSymbolicLink()) return invalid()
  const stat = fs.statSync(path), size = reviewFileSize(stat)
  if (!stat.isFile() || maximum !== undefined && size === undefined) return invalid()
  if (maximum !== undefined && size! > maximum) return invalid(true)
  const bytes = fs.readFileSync(path)
  if (maximum !== undefined && bytes.length > maximum) return invalid(true)
  return bytes
}

export function flushPath(path: string, fs: Pick<ReviewReceiptFs, "openSync" | "fsyncSync" | "closeSync">): void {
  const fd = fs.openSync(path, "r")
  try { fs.fsyncSync(fd) } finally { fs.closeSync(fd) }
}

/** Exclusive creation precedes flushing; optional readback rejects mismatches, while callbacks retain caller-owned recovery state. */
export function writeFlushed(path: string, bytes: Buffer, fs: ReviewReceiptFs,
  options: { afterWrite?: () => void; onWriteError?: (error: unknown) => void; readbackError?: string } = {}): void {
  try { fs.writeFileSync(path, bytes, { flag: "wx", mode: 0o600 }) }
  catch (error) { options.onWriteError?.(error); throw error }
  options.afterWrite?.()
  flushPath(path, fs)
  if (options.readbackError && !regularFileBytes(path, fs).equals(bytes)) throw new Error(options.readbackError)
}

/** Rename is the visibility point; recovery state changes before directory flushing can fail. */
export function renameFlushed(from: string, to: string, fs: ReviewReceiptFs, afterRename?: () => void): void {
  fs.renameSync(from, to)
  afterRename?.()
  flushPath(dirname(to), fs)
}
