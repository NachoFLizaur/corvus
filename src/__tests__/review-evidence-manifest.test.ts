import { describe, expect, test } from "bun:test"
import { crossesReviewStateBoundary, isCaptureReviewStatePath, parseNumstat, parseRawRecords, quoteGitPath, rawNumstatEntries, rawRecordPaths, sliceHunk, splitPatchSections } from "../review-evidence-manifest"
import { LITERAL_PATHS } from "./fixtures/review-evidence-trees"

const oldOid = "a".repeat(40), newOid = "b".repeat(40)
const raw = (status: string, ...paths: (string | Buffer)[]) => Buffer.concat([
  Buffer.from(`:100644 100644 ${oldOid} ${newOid} ${status}\0`),
  ...paths.flatMap(path => [typeof path === "string" ? Buffer.from(path) : path, Buffer.from([0])]),
])

describe("raw and numstat inventories", () => {
  test("classifies review-state paths independently and detects crossings in both directions", () => {
    for (const path of [".corvus", ".corvus/notes.txt", ".corvus/reviews/state.json"]) expect(isCaptureReviewStatePath(path)).toBe(true)
    for (const path of ["src/code.ts", "nested/.corvus/notes.txt", ".corvus-backup/notes.txt"]) expect(isCaptureReviewStatePath(path)).toBe(false)
    expect(crossesReviewStateBoundary("src/code.ts", ".corvus/notes.txt")).toBe(true)
    expect(crossesReviewStateBoundary(".corvus/notes.txt", "src/code.ts")).toBe(true)
    expect(crossesReviewStateBoundary("src/new.ts", "src/old.ts")).toBe(false)
    expect(crossesReviewStateBoundary(".corvus/new.txt", ".corvus/old.txt")).toBe(false)
  })

  test("keeps literal paths and both rename and copy names", () => {
    const records = parseRawRecords(Buffer.concat([
      ...LITERAL_PATHS.map(path => raw("M", path)), raw("R085", "old\tname", "new\nname"), raw("C100", "copy source", "copy target"),
      ...["A", "D", "T", "U"].map(status => raw(status, `${status}.txt`)),
    ]))
    expect(records.slice(0, LITERAL_PATHS.length).map(record => record.path)).toEqual(LITERAL_PATHS)
    expect(records[LITERAL_PATHS.length]).toEqual({ status: "R", similarity: 85, old_mode: "100644", new_mode: "100644", old_oid: oldOid, new_oid: newOid, old_path: "old\tname", path: "new\nname" })
    expect(records[LITERAL_PATHS.length + 1]).toMatchObject({ status: "C", similarity: 100, old_path: "copy source", path: "copy target" })
  })

  test("retains original non-UTF-8 bytes for header verification", () => {
    const bytes = Buffer.from([0x66, 0xff]), [record] = parseRawRecords(raw("M", bytes))
    expect(record.path).toBe("f�")
    expect(rawRecordPaths(record).path.equals(bytes)).toBe(true)
    expect(quoteGitPath(Buffer.concat([Buffer.from("a/"), bytes]))).toBe('"a/f\\377"')
  })

  test("parses binary rows and zero-terminated rename pairs", () => {
    const stats = parseNumstat(Buffer.from("2\t3\twith\ttab\nname\0-\t-\tbinary.dat\0" + "4\t5\t\0old name\0new name\0"))
    expect([...stats]).toEqual([
      ["with\ttab\nname", { additions: 2, deletions: 3 }], ["binary.dat", { additions: null, deletions: null }],
      ["new name", { additions: 4, deletions: 5 }],
    ])
    for (const path of LITERAL_PATHS) expect(parseNumstat(Buffer.from(`1\t0\t${path}\0`)).get(path)).toEqual({ additions: 1, deletions: 0 })
  })

  test("preserves byte-distinct numstat paths even when UTF-8 decoding collides", () => {
    const first = Buffer.from([0x66, 0xfe]), second = Buffer.from([0x66, 0xff])
    const stats = parseNumstat(Buffer.concat([Buffer.from("1\t2\t"), first, Buffer.from("\0"), Buffer.from("3\t4\t"), second, Buffer.from("\0")]))
    expect(rawNumstatEntries(stats).map(entry => [entry.path.toString("hex"), entry.additions, entry.deletions])).toEqual([["66fe", 1, 2], ["66ff", 3, 4]])
  })

  test("rejects truncated records and malformed counts", () => {
    for (const bytes of [raw("R100", "only one"), raw("Z", "path"), raw("R101", "old", "new"), raw("M", "").subarray(0, -1)])
      expect(() => parseRawRecords(bytes)).toThrow()
    for (const text of ["1\t2\tpath", "x\t2\tpath\0", "-\t0\tpath\0", "1\t2\t\0old\0", "9007199254740992\t0\tp\0"])
      expect(() => parseNumstat(Buffer.from(text))).toThrow()
    expect(parseRawRecords(Buffer.alloc(0))).toEqual([])
    expect(parseNumstat(Buffer.alloc(0)).size).toBe(0)
  })

  test("quotes bytes the same way as quoted Git headers", () => {
    expect(quoteGitPath("a/with space#*.txt")).toBe("a/with space#*.txt")
    expect(quoteGitPath('a/with\tline\n"\\é')).toBe('"a/with\\tline\\n\\"\\\\\\303\\251"')
    expect(quoteGitPath(Buffer.from([7, 8, 11, 12, 13, 127]))).toBe('"\\a\\b\\v\\f\\r\\177"')
  })
})

describe("frozen patch sections", () => {
  const patch = Buffer.from([
    "diff --git a/binary b/binary\nBinary files a/binary and b/binary differ\n",
    "diff --git a/mode b/mode\nold mode 100644\nnew mode 100755\n",
    "diff --git a/empty b/empty\nnew file mode 100644\nindex 0000000..e69de29\n",
    "diff --git a/old b/new\nsimilarity index 100%\nrename from old\nrename to new\n",
    "diff --git a/type b/type\ndeleted file mode 100644\n--- a/type\n+++ /dev/null\n@@ -1 +0,0 @@\n-regular\n",
    "diff --git a/type b/type\nnew file mode 120000\n--- /dev/null\n+++ b/type\n@@ -0,0 +1 @@\n+target\n\\ No newline at end of file\n",
    "diff --git a/sub b/sub\nindex a..b 160000\n--- a/sub\n+++ b/sub\n@@ -1 +1 @@\n-Subproject commit a\n+Subproject commit b\n",
    "diff --git a/text b/text\n--- a/text\n+++ b/text\n@@ -1,2 +1,2 @@ heading é\n-old\n+new\n shared\n@@ -20 +20,2 @@\n-last\n+next\n+extra\n\\ No newline at end of file\n",
  ].join(""))

  test("splits metadata-only and two-section type changes without losing a byte", () => {
    const sections = splitPatchSections(patch)
    expect(sections).toHaveLength(8)
    expect(Buffer.concat(sections.map(section => patch.subarray(section.offset, section.offset + section.length))).equals(patch)).toBe(true)
    expect(sections.slice(0, 4).map(section => [section.binary, section.hunks.length])).toEqual([[true, 0], [false, 0], [false, 0], [false, 0]])
    expect(sections[4].hunks[0]).toMatchObject({ n: 1, old_start: 1, old_count: 1, new_start: 0, new_count: 0 })
    expect(sections[5].hunks[0]).toMatchObject({ n: 1, old_start: 0, old_count: 0, new_start: 1, new_count: 1 })
    expect(patch.subarray(sections[6].hunks[0].offset, sections[6].hunks[0].offset + sections[6].hunks[0].length).toString()).toContain("Subproject commit")
  })

  test("indexes hunk byte spans including headers and no-newline markers", () => {
    const [first, second] = splitPatchSections(patch)[7].hunks
    expect([first.n, second.n]).toEqual([1, 2])
    expect(patch.subarray(first.offset, first.offset + first.length).toString()).toBe("@@ -1,2 +1,2 @@ heading é\n-old\n+new\n shared\n")
    expect(patch.subarray(second.offset, second.offset + second.length).toString()).toBe("@@ -20 +20,2 @@\n-last\n+next\n+extra\n\\ No newline at end of file\n")
    expect(splitPatchSections(Buffer.from("diff --git a/x b/x\nGIT binary patch\nliteral 0\n"))[0].binary).toBe(true)
    expect(splitPatchSections(Buffer.alloc(0))).toEqual([])
    expect(() => splitPatchSections(Buffer.from("not a patch\n"))).toThrow()
    expect(() => splitPatchSections(Buffer.from("diff --git a/x b/x\n@@ invalid @@\n"))).toThrow()
  })
})

describe("side-aware hunk slices", () => {
  const hunk = { old_start: 10, new_start: 20 }
  const text = "@@ -10,3 +20,3 @@\n same\n-deleted\n+added\n end\n"

  test("returns only selected side lines with context, without the hunk header", () => {
    expect(sliceHunk(text, hunk, "L", 10, 12)).toBe(" same\n-deleted\n end\n")
    expect(sliceHunk(text, hunk, "R", 20, 22)).toBe(" same\n+added\n end\n")
    expect(sliceHunk(text, hunk, "L", 11, 11)).toBe("-deleted\n")
    expect(sliceHunk(text, hunk, "R", 21, 21)).toBe("+added\n")
    expect(sliceHunk(text, hunk, "R", 1, 5)).toBe("")
  })

  test("keeps deletion-only and addition-only evidence on the correct side", () => {
    const deleted = "@@ -5,2 +4,0 @@\n-one\n-two\n\\ No newline at end of file\n"
    expect(sliceHunk(deleted, { old_start: 5, new_start: 4 }, "L", 6, 6)).toBe("-two\n\\ No newline at end of file\n")
    expect(sliceHunk(deleted, { old_start: 5, new_start: 4 }, "R", 1, 99)).toBe("")
    const added = "@@ -0,0 +1,2 @@\n+one\n+two\n\\ No newline at end of file"
    expect(sliceHunk(added, { old_start: 0, new_start: 1 }, "R", 1, 1)).toBe("+one\n")
    expect(sliceHunk(added, { old_start: 0, new_start: 1 }, "R", 2, 2)).toBe("+two\n\\ No newline at end of file")
    expect(sliceHunk(added, { old_start: 0, new_start: 1 }, "L", 1, 99)).toBe("")
  })
})
