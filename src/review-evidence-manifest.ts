export type RawRecord = {
  status: "A" | "D" | "M" | "R" | "C" | "T" | "U"
  similarity?: number
  old_mode: string; new_mode: string
  old_oid: string; new_oid: string
  path: string; old_path?: string
}
export type PatchSection = {
  offset: number; length: number
  hunks: { n: number; old_start: number; old_count: number; new_start: number; new_count: number; offset: number; length: number; header: string }[]
  binary: boolean
}

export const isCaptureReviewStatePath = (path: string): boolean => path === ".corvus" || path.startsWith(".corvus/")
export const crossesReviewStateBoundary = (path: string, oldPath: string): boolean => isCaptureReviewStatePath(path) !== isCaptureReviewStatePath(oldPath)

const paths = new WeakMap<RawRecord, { path: Buffer; old_path?: Buffer }>()
type NumstatEntry = { path: Buffer; additions: number | null; deletions: number | null }
const numstatEntries = new WeakMap<Map<string, { additions: number | null; deletions: number | null }>, NumstatEntry[]>()

function terminated(bytes: Buffer, offset: number): { value: Buffer; next: number } {
  const end = bytes.indexOf(0, offset)
  if (end < 0) throw new TypeError("Unterminated Git inventory field")
  return { value: bytes.subarray(offset, end), next: end + 1 }
}

export function parseRawRecords(bytes: Buffer): RawRecord[] {
  const records: RawRecord[] = []
  let offset = 0
  while (offset < bytes.length) {
    const header = terminated(bytes, offset)
    const match = /^:([0-7]{6}) ([0-7]{6}) ([a-f0-9]{40}) ([a-f0-9]{40}) ([ADMRCTU])([0-9]{1,3})?$/.exec(header.value.toString("ascii"))
    if (!match || (match[6] !== undefined && (!/[MRC]/.test(match[5]) || Number(match[6]) > 100)))
      throw new TypeError("Invalid Git raw record")
    const first = terminated(bytes, header.next)
    if (!first.value.length) throw new TypeError("Empty Git inventory path")
    const renamed = match[5] === "R" || match[5] === "C"
    const last = renamed ? terminated(bytes, first.next) : first
    if (!last.value.length) throw new TypeError("Empty Git inventory path")
    const record: RawRecord = {
      status: match[5] as RawRecord["status"], old_mode: match[1], new_mode: match[2],
      old_oid: match[3], new_oid: match[4], path: last.value.toString("utf8"),
      ...(renamed ? { old_path: first.value.toString("utf8") } : {}),
      ...(match[6] !== undefined ? { similarity: Number(match[6]) } : {}),
    }
    paths.set(record, { path: Buffer.from(last.value), ...(renamed ? { old_path: Buffer.from(first.value) } : {}) })
    records.push(record)
    offset = last.next
  }
  return records
}

export function rawRecordPaths(record: RawRecord): { path: Buffer; old_path?: Buffer } {
  const original = paths.get(record)
  return original ?? { path: Buffer.from(record.path), ...(record.old_path !== undefined ? { old_path: Buffer.from(record.old_path) } : {}) }
}

export function parseNumstat(bytes: Buffer): Map<string, { additions: number | null; deletions: number | null }> {
  const records = new Map<string, { additions: number | null; deletions: number | null }>()
  const entries: NumstatEntry[] = [], seen = new Set<string>()
  let offset = 0
  while (offset < bytes.length) {
    const row = terminated(bytes, offset), first = row.value.indexOf(9), second = row.value.indexOf(9, first + 1)
    if (first < 1 || second < first + 2) throw new TypeError("Invalid Git numstat row")
    const counts = [row.value.subarray(0, first), row.value.subarray(first + 1, second)].map(value => {
      const text = value.toString("ascii")
      if (text === "-") return null
      if (!/^[0-9]+$/.test(text) || !Number.isSafeInteger(Number(text))) throw new TypeError("Invalid Git numstat count")
      return Number(text)
    })
    if ((counts[0] === null) !== (counts[1] === null)) throw new TypeError("Inconsistent Git binary counts")
    let path = row.value.subarray(second + 1)
    offset = row.next
    if (!path.length) {
      const oldPath = terminated(bytes, offset), newPath = terminated(bytes, oldPath.next)
      if (!oldPath.value.length || !newPath.value.length) throw new TypeError("Empty Git numstat path")
      path = newPath.value
      offset = newPath.next
    }
    const key = path.toString("utf8")
    const exact = path.toString("hex")
    if (seen.has(exact)) throw new TypeError("Duplicate Git numstat path")
    seen.add(exact)
    entries.push({ path: Buffer.from(path), additions: counts[0], deletions: counts[1] })
    records.set(key, { additions: counts[0], deletions: counts[1] })
  }
  numstatEntries.set(records, entries)
  return records
}

export function rawNumstatEntries(records: Map<string, { additions: number | null; deletions: number | null }>): readonly NumstatEntry[] {
  return numstatEntries.get(records) ?? Array.from(records, ([path, counts]) => ({ path: Buffer.from(path), ...counts }))
}

export function quoteGitPath(path: string | Buffer): string {
  const bytes = typeof path === "string" ? Buffer.from(path) : path
  const escapes: Record<number, string> = { 7: "\\a", 8: "\\b", 9: "\\t", 10: "\\n", 11: "\\v", 12: "\\f", 13: "\\r", 34: '\\"', 92: "\\\\" }
  let quoted = false, result = ""
  for (const byte of bytes) {
    if (escapes[byte] !== undefined) { result += escapes[byte]; quoted = true }
    else if (byte < 32 || byte >= 127) { result += `\\${byte.toString(8).padStart(3, "0")}`; quoted = true }
    else result += String.fromCharCode(byte)
  }
  return quoted ? `"${result}"` : result
}

export function splitPatchSections(patch: Buffer): PatchSection[] {
  const sections: PatchSection[] = []
  let section: PatchSection | undefined
  for (let offset = 0; offset < patch.length;) {
    const newline = patch.indexOf(10, offset), end = newline < 0 ? patch.length : newline + 1
    const line = patch.subarray(offset, newline < 0 ? end : newline).toString("utf8")
    if (line.startsWith("diff --git ")) {
      if (section) section.length = offset - section.offset
      section = { offset, length: patch.length - offset, hunks: [], binary: false }
      sections.push(section)
    } else if (!section) throw new TypeError("Patch has no file header")
    else if (line.startsWith("@@")) {
      const match = /^@@ -([0-9]+)(?:,([0-9]+))? \+([0-9]+)(?:,([0-9]+))? @@(?:.*)$/.exec(line)
      if (!match) throw new TypeError("Invalid captured hunk header")
      const [old_start, old_count, new_start, new_count] = [match[1], match[2] ?? "1", match[3], match[4] ?? "1"].map(Number)
      if ([old_start, old_count, new_start, new_count].some(value => !Number.isSafeInteger(value))) throw new TypeError("Invalid captured hunk range")
      section.hunks.push({ n: section.hunks.length + 1, old_start, old_count, new_start, new_count, offset, length: 0, header: line })
    } else if (line.startsWith("Binary files ") || line === "GIT binary patch") section.binary = true
    offset = end
  }
  for (const section of sections) {
    section.hunks.forEach((hunk, index) => { hunk.length = (section.hunks[index + 1]?.offset ?? section.offset + section.length) - hunk.offset })
  }
  return sections
}

export function sliceHunk(hunkText: string, hunk: { old_start: number; new_start: number }, side: "L" | "R", start: number, end: number): string {
  let oldLine = hunk.old_start, newLine = hunk.new_start, kept = false, result = ""
  for (const line of hunkText.match(/[^\n]*\n|[^\n]+$/g) ?? []) {
    if (line.startsWith("@@")) { kept = false; continue }
    if (line.startsWith("\\ No newline at end of file")) { if (kept) result += line; continue }
    const prefix = line[0], onSide = prefix === " " || prefix === (side === "L" ? "-" : "+")
    const number = side === "L" ? oldLine : newLine
    kept = onSide && number >= start && number <= end
    if (kept) result += line
    if (prefix === " " || prefix === "-") oldLine++
    if (prefix === " " || prefix === "+") newLine++
  }
  return result
}
