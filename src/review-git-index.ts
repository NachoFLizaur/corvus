import { createHash } from "node:crypto"
import { TextDecoder } from "node:util"

export type IndexEntryInfo = { path: string; mode: number; oid: string; stage: 0 | 1 | 2 | 3; skipWorktree: boolean; assumeValid: boolean; intentToAdd: boolean }
export type IndexInfo = {
  version: 2 | 3 | 4; entries: IndexEntryInfo[] | null
  split: { sharedIndexOid: string } | null; sparse: boolean; unmergedPaths: string[]; extensions: string[]
}

/** Supplied bytes provide the header, entry bounds, extensions and checksum before index plumbing.
 * Malformed or unsupported input throws; no option bypasses validation. */
export function parseIndex(bytes: Buffer): IndexInfo {
  const invalid = (): never => { throw new TypeError("Malformed or unsupported Git index") }
  if (bytes.length < 32 || bytes.toString("ascii", 0, 4) !== "DIRC") return invalid()
  const version = bytes.readUInt32BE(4)
  if (version !== 2 && version !== 3 && version !== 4) return invalid()
  const end = bytes.length - 20
  if (!createHash("sha1").update(bytes.subarray(0, end)).digest().equals(bytes.subarray(end))) return invalid()
  const count = bytes.readUInt32BE(8), entries: IndexEntryInfo[] = [], extensions: string[] = []
  let at = 12, previous = Buffer.alloc(0), split: IndexInfo["split"] = null, sparse = false
  const requireBytes = (size: number) => { if (!Number.isSafeInteger(size) || size < 0 || at + size > end) invalid() }
  const decoder = new TextDecoder("utf-8", { fatal: true })
  for (let i = 0; i < count; i++) {
    requireBytes(62)
    const start = at, mode = bytes.readUInt32BE(at + 24), oid = bytes.subarray(at + 40, at + 60).toString("hex"), flags = bytes.readUInt16BE(at + 60)
    at += 62
    let extended = 0
    if (flags & 0x4000) {
      if (version === 2) return invalid()
      requireBytes(2); extended = bytes.readUInt16BE(at); at += 2
      if (extended & ~0x6000) return invalid()
    }
    let strip = 0
    if (version === 4) {
      requireBytes(1)
      let c = bytes[at++]
      strip = c & 0x7f
      while (c & 0x80) {
        requireBytes(1); c = bytes[at++]; strip = (strip + 1) * 128 + (c & 0x7f)
        if (!Number.isSafeInteger(strip)) return invalid()
      }
      if (strip > previous.length) return invalid()
    }
    const nul = bytes.indexOf(0, at)
    if (nul < at || nul >= end) return invalid()
    const name = version === 4 ? Buffer.concat([previous.subarray(0, previous.length - strip), bytes.subarray(at, nul)]) : bytes.subarray(at, nul)
    let path: string
    try { path = decoder.decode(name) } catch { return invalid() }
    if ((flags & 0xfff) !== Math.min(name.length, 0xfff)) return invalid()
    if (![0o100644, 0o100755, 0o120000, 0o160000, 0o040000].includes(mode)) return invalid()
    if (path && (path.startsWith("/") || path.split("/").some((part, n, parts) => part === "." || part === ".." || part.toLowerCase() === ".git" || (!part && n !== parts.length - 1)))) return invalid()
    if (path.endsWith("/") !== (mode === 0o040000) && path !== "") return invalid()
    at = version === 4 ? nul + 1 : start + Math.ceil((nul + 1 - start) / 8) * 8
    if (at > end || (version !== 4 && bytes.subarray(nul, at).some(byte => byte !== 0))) return invalid()
    previous = Buffer.from(name)
    entries.push({ path, mode, oid, stage: ((flags >> 12) & 3) as 0 | 1 | 2 | 3, skipWorktree: !!(extended & 0x4000), assumeValid: !!(flags & 0x8000), intentToAdd: !!(extended & 0x2000) })
  }
  while (at < end) {
    requireBytes(8)
    const signature = bytes.toString("ascii", at, at + 4), size = bytes.readUInt32BE(at + 4)
    if (!/^[A-Za-z]{4}$/.test(signature) || extensions.includes(signature)) return invalid()
    extensions.push(signature); at += 8; requireBytes(size)
    if (signature === "link") {
      if (size < 20) return invalid()
      split = { sharedIndexOid: bytes.subarray(at, at + 20).toString("hex") }
      const limit = at + size
      let bitmap = at + 20
      for (let n = 0; bitmap < limit && n < 2; n++) {
        if (bitmap + 8 > limit) return invalid()
        const words = bytes.readUInt32BE(bitmap + 4)
        if (words < 1 || bitmap + 12 + words * 8 > limit) return invalid()
        if (bytes.readUInt32BE(bitmap + 8 + words * 8) >= words) return invalid()
        bitmap += 12 + words * 8
      }
      if (bitmap !== limit) return invalid()
    } else if (signature === "sdir") {
      if (size !== 0) return invalid()
      sparse = true
    } else if (signature[0] === signature[0].toLowerCase()) return invalid()
    at += size
  }
  if (!split && entries.some(entry => !entry.path)) return invalid()
  if (!split && entries.some((entry, i) => i > 0 && (Buffer.compare(Buffer.from(entries[i - 1].path), Buffer.from(entry.path)) > 0
    || (entries[i - 1].path === entry.path && entries[i - 1].stage >= entry.stage)))) return invalid()
  if (entries.some(entry => entry.mode === 0o040000) && !sparse) return invalid()
  return { version, entries: split ? null : entries, split, sparse, unmergedPaths: [...new Set(entries.filter(entry => entry.stage !== 0 && entry.path).map(entry => entry.path))].sort(), extensions }
}
