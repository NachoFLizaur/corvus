import { describe, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { parseIndex } from "../review-git-index"
import { createLocalState } from "./fixtures/review-local-states"

function index(version: 2 | 3 | 4, options: { flags?: number; extended?: number; mode?: number; stage?: number; extensions?: [string, Buffer][] } = {}) {
  const header = Buffer.alloc(12); header.write("DIRC"); header.writeUInt32BE(version, 4); header.writeUInt32BE(1, 8)
  const entry = Buffer.alloc(62 + (options.extended === undefined ? 0 : 2))
  entry.writeUInt32BE(options.mode ?? 0o100644, 24); entry.fill(0xab, 40, 60)
  entry.writeUInt16BE(8 | (options.flags ?? 0) | ((options.stage ?? 0) << 12) | (options.extended === undefined ? 0 : 0x4000), 60)
  if (options.extended !== undefined) entry.writeUInt16BE(options.extended, 62)
  const name = Buffer.from("file.txt\0"), path = version === 4 ? Buffer.concat([Buffer.from([0]), name]) : name
  const raw = Buffer.concat([entry, path]), padded = version === 4 ? raw : Buffer.concat([raw, Buffer.alloc((8 - raw.length % 8) % 8)])
  const extensions = (options.extensions ?? []).map(([signature, data]) => {
    const header = Buffer.alloc(8); header.write(signature); header.writeUInt32BE(data.length, 4)
    return Buffer.concat([header, data])
  })
  const bytes = Buffer.concat([header, padded, ...extensions])
  return Buffer.concat([bytes, createHash("sha1").update(bytes).digest()])
}

describe("Git index parsing", () => {
  test.each([2, 3, 4] as const)("reads version %i entry metadata without Git", version => {
    expect(parseIndex(index(version))).toEqual({ version, split: null, sparse: false, unmergedPaths: [], extensions: [], entries: [
      { path: "file.txt", mode: 0o100644, oid: "ab".repeat(20), stage: 0, skipWorktree: false, assumeValid: false, intentToAdd: false },
    ] })
  })

  test("reads extended flags and unmerged stages", () => {
    const parsed = parseIndex(index(3, { extended: 0x6000, flags: 0x8000, stage: 2 }))
    expect(parsed.entries?.[0]).toMatchObject({ stage: 2, skipWorktree: true, assumeValid: true, intentToAdd: true })
    expect(parsed.unmergedPaths).toEqual(["file.txt"])
  })

  test("records optional extensions and refuses unknown required extensions", () => {
    expect(parseIndex(index(2, { extensions: [["TEST", Buffer.from("opaque")]] })).extensions).toEqual(["TEST"])
    expect(() => parseIndex(index(2, { extensions: [["test", Buffer.alloc(0)]] }))).toThrow()
  })

  test.each(["split", "sparse-index"] as const)("classifies a real %s before index plumbing", state => {
    const fixture = createLocalState(state)
    try {
      const parsed = parseIndex(readFileSync(join(fixture.repo.root, ".git", "index")))
      if (state === "split") { expect(parsed.entries).toBeNull(); expect(parsed.split?.sharedIndexOid).toMatch(/^[a-f0-9]{40}$/); expect(parsed.extensions).toContain("link") }
      else { expect(parsed.sparse).toBe(true); expect(parsed.extensions).toContain("sdir"); expect(parsed.entries?.some(entry => entry.mode === 0o040000)).toBe(true) }
    } finally { fixture.cleanup() }
  })

  test("decodes compressed paths in a real version-four index", () => {
    const fixture = createLocalState("clean")
    try {
      fixture.repo.git(["update-index", "--index-version=4"])
      const result = parseIndex(readFileSync(join(fixture.repo.root, ".git", "index")))
      expect(result.version).toBe(4)
      expect(result.entries?.map(entry => entry.path)).toEqual(["file.txt", "inside/a.txt", "outside/b.txt"])
    } finally { fixture.cleanup() }
  })

  test("rejects malformed headers, checksums, extended flags, modes and extension bounds", () => {
    const good = index(2), badChecksum = Buffer.from(good); badChecksum[20] ^= 1
    const short = good.subarray(0, good.length - 1)
    for (const bytes of [Buffer.alloc(0), Buffer.from("DIRC"), badChecksum, short, index(2, { extended: 0x4000 }), index(3, { extended: 1 }), index(2, { mode: 0o010000 }), index(3, { extensions: [["link", Buffer.alloc(4)]] }), index(3, { extensions: [["sdir", Buffer.alloc(1)]] })]) {
      expect(() => parseIndex(bytes)).toThrow("Malformed or unsupported Git index")
    }
  })
})
