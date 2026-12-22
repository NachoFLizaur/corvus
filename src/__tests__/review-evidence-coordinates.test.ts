import { describe, expect, test } from "bun:test"
import {
  COORDINATE_ERRORS, formatCoordinate, parseCoordinate, resolveCoordinate, resolveCoordinates,
  type CaptureFileRecord, type CaptureManifestView,
} from "../review-evidence-coordinates"

const hunks = [
  { n: 1, old_start: 10, old_count: 3, new_start: 20, new_count: 4 },
  { n: 2, old_start: 30, old_count: 2, new_start: 40, new_count: 0 },
  { n: 3, old_start: 50, old_count: 0, new_start: 60, new_count: 2 },
]
const files: CaptureFileRecord[] = [
  { path: "renamed.ts", old_path: "original.ts", status: "R", kind: "text", hunks },
  { path: "a#1", status: "M", kind: "text", hunks },
  { path: 'literal[*,"].ts', status: "M", kind: "text", hunks },
  { path: "excluded.ts", status: "M", kind: "text", excluded: "review-state", hunks },
  { path: "missing.ts", status: "M", kind: "text", unavailable: "patch-omitted", hunks: [] },
  ...(["binary", "mode-only", "gitlink", "symlink", "empty", "rename-only", "type-change"] as const)
    .map(kind => ({ path: kind, status: "M", kind, hunks: [] })),
]
const manifest: CaptureManifestView = { files, get: path => files.find(file => file.path === path) }

describe("captured evidence coordinates", () => {
  test.each([
    ["renamed.ts#1", { kind: "hunk", n: 1 }],
    ["renamed.ts#1-3", { kind: "range", start: 1, end: 3 }],
    ["renamed.ts#*", { kind: "all" }],
    ["renamed.ts#1:L10-12", { kind: "slice", n: 1, side: "L", start: 10, end: 12 }],
    ["renamed.ts#1:R20-23", { kind: "slice", n: 1, side: "R", start: 20, end: 23 }],
  ] as const)("parses and formats %s", (text, selector) => {
    const result = parseCoordinate(text as string)
    expect(result).toEqual({ ok: true, coordinate: { path: "renamed.ts", selector } })
    if (result.ok) expect(formatCoordinate(result.coordinate)).toBe(text)
  })

  test("the final delimiter separates literal paths from selectors", () => {
    expect(parseCoordinate("a#1#*")).toEqual({ ok: true, coordinate: { path: "a#1", selector: { kind: "all" } } })
    for (const path of ['literal[*,"].ts', "a#1"]) {
      const result = resolveCoordinate(manifest, `${path}#1`)
      expect(result.ok).toBe(true)
      if (result.ok) expect(result.files[0].file.path).toBe(path)
    }
    expect(resolveCoordinate(manifest, "literal*#*")).toMatchObject({ ok: false, error: "unknown-path" })
  })

  test.each(["renamed.ts", "renamed.ts#", "renamed.ts#0", "renamed.ts#01", "renamed.ts#1-02",
    "renamed.ts#01:L1-2", "renamed.ts#1:L01-2", "renamed.ts#1:R1-02", "renamed.ts#1:r1-2",
    "renamed.ts#1:L0-2", "renamed.ts#1:L1", "renamed.ts#-1", "renamed.ts#1.0", "renamed.ts#1\n",
    "renamed.ts#9007199254740992", "#1", "#1-2", "#1:L1-2", "", "#", "renamed.ts#**"])("rejects malformed syntax %s", text => {
    expect(parseCoordinate(text)).toMatchObject({ ok: false, error: "malformed" })
  })

  test.each(["../file#*", "./file#*", "/file#*", "file//child#*", "file/#*", "file\\child#*",
    "C:file#*", "file\nname#*", "file\u0000name#*", "file\u0085name#*", `${"a".repeat(1_025)}#*`])("rejects unsupported paths %s", text => {
    expect(parseCoordinate(text)).toMatchObject({ ok: false, error: "unsupported-path" })
  })

  test("path length limits and literal punctuation do not normalize names", () => {
    for (const path of ["a".repeat(1_024), "file..name", "space name", "-option", ":(glob)*", "file#name", "file'quote"])
      expect(parseCoordinate(`${path}#*`).ok).toBe(true)
  })

  test.each(["renamed.ts#3-1", "renamed.ts#1:L12-10", "renamed.ts#1:R23-20"])("reports reversed ranges %s", text => {
    expect(parseCoordinate(text)).toMatchObject({ ok: false, error: "reversed-range" })
    expect(resolveCoordinate(manifest, text)).toMatchObject({ ok: false, error: "reversed-range" })
  })

  test("hunk ordinals select captured headers and rename metadata", () => {
    for (const [text, expected] of [["renamed.ts#2", [2]], ["renamed.ts#1-2", [1, 2]], ["renamed.ts#2-2", [2]], ["renamed.ts#*", [1, 2, 3]]] as const) {
      const result = resolveCoordinate(manifest, text)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect<readonly number[]>(result.files[0].hunks.map(hunk => hunk.n)).toEqual(expected)
        expect(result.files[0].file.old_path).toBe("original.ts")
        expect(resolveCoordinate(manifest, result.coordinate)).toEqual(result)
      }
    }
    expect(resolveCoordinate(manifest, "original.ts#*")).toMatchObject({ ok: false, error: "unknown-path" })
  })

  test.each([
    ["renamed.ts#1:L1-11", { side: "L", start: 10, end: 11 }],
    ["renamed.ts#1:R22-99", { side: "R", start: 22, end: 23 }],
    ["renamed.ts#1:L12-12", { side: "L", start: 12, end: 12 }],
    ["renamed.ts#2:L30-31", { side: "L", start: 30, end: 31 }],
    ["renamed.ts#3:R60-61", { side: "R", start: 60, end: 61 }],
  ] as const)("clips side-aware slices to captured side ranges %s", (text, slice) => {
    const result = resolveCoordinate(manifest, text as string)
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.files[0].slice).toEqual(slice)
      expect(result.files[0].hunks).toHaveLength(1)
    }
  })

  test.each(["renamed.ts#4", "renamed.ts#1-4", "renamed.ts#4:L1-2", "renamed.ts#1:L1-9",
    "renamed.ts#1:R24-25", "renamed.ts#2:R40-40", "renamed.ts#3:L50-50", "binary#1"])("rejects absent hunks and non-intersecting sides %s", text => {
    expect(resolveCoordinate(manifest, text)).toMatchObject({ ok: false, error: "out-of-range" })
  })

  test("whole-file selectors retain metadata-only records", () => {
    for (const file of files.filter(file => file.hunks.length === 0 && !file.unavailable))
      expect(resolveCoordinate(manifest, `${file.path}#*`)).toMatchObject({ ok: true, files: [{ file, hunks: [] }] })
  })

  test("exclusions and unavailable evidence produce explicit path errors", () => {
    for (const selector of ["*", "1", "1-2", "1:L1-2"])
      expect(resolveCoordinate(manifest, `excluded.ts#${selector}`)).toMatchObject({ ok: false, error: "excluded", reason: "review-state" })
    expect(resolveCoordinate(manifest, "missing.ts#*")).toMatchObject({ ok: false, error: "unavailable", reason: "patch-omitted" })
  })

  test("whole scope skips excluded files in manifest order and retains unavailable metadata", () => {
    const result = resolveCoordinate(manifest, "#*")
    expect(result.ok).toBe(true)
    if (result.ok) {
      expect(result.files.map(record => record.file)).toEqual(files.filter(file => file.excluded === undefined))
      expect(result.files.find(record => record.file.path === "missing.ts")?.file.unavailable).toBe("patch-omitted")
    }
    expect(resolveCoordinate({ files: [], get: () => undefined }, "#*")).toMatchObject({ ok: true, files: [] })
  })

  test("batch resolution preserves order, duplicates and independent errors", () => {
    const list = ["renamed.ts#1", "absent#*", "excluded.ts#*", "missing.ts#*", "renamed.ts#4", "renamed.ts#3-1", "../file#*", "invalid", "renamed.ts#1"]
    const results = resolveCoordinates(manifest, list)
    expect(results).toEqual(list.map(text => resolveCoordinate(manifest, text)))
    expect(results[0]).toEqual(results[8])
    expect(results.slice(1, -1).map(result => result.ok ? undefined : result.error)).toEqual([
      "unknown-path", "excluded", "unavailable", "out-of-range", "reversed-range", "unsupported-path", "malformed",
    ])
    expect(new Set(results.slice(1, -1).map(result => result.ok ? undefined : result.error))).toEqual(new Set(COORDINATE_ERRORS))
  })
})
