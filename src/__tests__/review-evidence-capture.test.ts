import { describe, expect, test } from "bun:test"
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary, REVIEW_STATE_EXCLUSION, type PrFilesApi, type PrHeadsApi, type RawPrFileRecord } from "../review-evidence-capture"
import { createGitRunner, type GitRunner } from "../review-git"
import { createRunArea, initEvidenceStore } from "../review-run-area"
import { resolveCoordinates } from "../review-evidence-coordinates"
import { createBoundaryRenameTrees, createEvidenceTrees, LITERAL_PATHS, makeEvidenceSourceHostile } from "./fixtures/review-evidence-trees"
import { diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory, type FixtureRepository } from "./fixtures/review-repo-preservation"

async function withTrees<T extends { repo: FixtureRepository; base: string; head: string }>(fixture: T, callback: (context: {
  fixture: T; directory: string; runner: GitRunner
  capture: (name: string, options?: { runner?: GitRunner; ceilingBytes?: number; base?: string; head?: string }) => ReturnType<typeof captureTrees>
}) => Promise<void>) {
  try {
    await withTemporaryDirectory(async directory => {
      const area = createRunArea(fixture.repo.root, "capture", { env: { ...process.env, XDG_CACHE_HOME: directory } })
      const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
      await callback({
        fixture, directory, runner,
        capture: async (name, options = {}) => {
          const path = join(directory, name)
          mkdirSync(path, { mode: 0o700 })
          return captureTrees({ runner, profile: store.read, base: fixture.base, head: fixture.head, directory: path, captureId: "frozen-capture", ceilingBytes: 1024 * 1024, ...options })
        },
      })
    })
  } finally { fixture.repo.cleanup() }
}

describe("object-backed captures", () => {
  test("splits boundary-crossing renames into complete per-path changes and discloses disabled pairing", async () => {
    await withTrees(createBoundaryRenameTrees(), async ({ capture, directory }) => {
      const result = await capture("boundary")
      if (!result.ok) throw new Error(result.reason)
      const view = openCapture(join(directory, "boundary"))
      expect(result.manifest.rename_detection).toBe("disabled")
      expect(result.manifest.gaps.join(" ")).toContain("rename crossed the review-state boundary")
      expect(result.manifest).toMatchObject({ reviewable_files: 5, hunks: 5 })
      for (const path of ["src/pure.ts", "src/edited.ts", "new-name.txt"]) expect(view.get(path)).toMatchObject({ status: "A", kind: "text", additions: 30, deletions: 0 })
      for (const path of ["src/incoming.ts", "old-name.txt"]) expect(view.get(path)).toMatchObject({ status: "D", kind: "text", additions: 0, deletions: 30 })
      for (const path of [".corvus/pure.txt", ".corvus/edited.txt", ".corvus/incoming.txt"]) expect(view.get(path)!.excluded).toBe(REVIEW_STATE_EXCLUSION)
      expect(result.manifest.files.every(file => !file.old_path && file.status !== "R" && file.status !== "C")).toBe(true)
      expect(view.read(view.get("src/edited.ts")!.hunk_spans[0]).toString()).toContain("+edited changed 10\n")
      const [whole] = resolveCoordinates(view, ["#*"])
      expect(whole.ok && whole.files.map(item => item.file.path).sort()).toEqual(["new-name.txt", "old-name.txt", "src/edited.ts", "src/incoming.ts", "src/pure.ts"])
    })
  })

  test("captures literal paths and every file kind from explicit trees", async () => {
    await withTrees(createEvidenceTrees(), async ({ fixture, capture, directory }) => {
      const result = await capture("objects")
      if (!result.ok) throw new Error(result.reason)
      const { manifest } = result, view = openCapture(join(directory, "objects"))
      const expected: Record<string, [string, string, number]> = {
        "added.txt": ["A", "text", 1], "old-name.txt": ["D", "text", 1], "deleted.txt": ["D", "text", 1], "modified.txt": ["M", "text", 1],
        "new-name.txt": ["A", "text", 1], "edited-new.txt": ["A", "text", 1], "mode.txt": ["M", "mode-only", 0],
        "link-add": ["A", "symlink", 1], "link-change": ["M", "symlink", 1],
        "file-to-link": ["T", "type-change", 2], "link-to-file": ["T", "type-change", 2],
        "gitlink-add": ["A", "gitlink", 1], "gitlink-change": ["M", "gitlink", 1],
        "binary.dat": ["M", "binary", 0], "no-newline.txt": ["M", "text", 1], "empty-added.txt": ["A", "empty", 0],
      }
      for (const [path, [status, kind, hunks]] of Object.entries(expected)) expect(view.get(path)).toMatchObject({ status, kind, hunks: Array.from({ length: hunks }, (_, n) => expect.objectContaining({ n: n + 1 })) })
      expect(view.get("file-to-link")!.sections).toHaveLength(2)
      expect(view.get("mode.txt")).toMatchObject({ old_mode: "100644", new_mode: "100755" })
      expect(view.get("binary.dat")).toMatchObject({ additions: null, deletions: null })
      for (const path of LITERAL_PATHS) expect(view.get(path)).toBeDefined()
      for (const path of ["with\ttab.txt", "with\nnewline.txt", "with\\slash.txt"]) expect(view.get(path)!.unavailable).toBe("unsupported-path")
      expect(view.get("unicode-é.txt")!.unavailable).toBeUndefined()
      expect(view.get(".corvus/reviews/state.json")!.excluded).toBe(REVIEW_STATE_EXCLUSION)
      expect(manifest.reviewable_files).toBe(manifest.files.length - 2)
      expect(manifest.hunks).toBe(manifest.files.filter(file => !file.excluded).reduce((n, file) => n + file.hunks.length, 0))
      expect(view.read(view.get("gitlink-change")!.hunk_spans[0]).toString()).toContain("Subproject commit")
      expect(view.read(view.get("no-newline.txt")!.hunk_spans[0]).toString()).toContain("\\ No newline at end of file")
      expect(patchSummary(manifest)).toEqual({ policy: "canonical-patch/1", id: "frozen-capture", source: "git-objects", sha256: manifest.sha256, files: manifest.files.length, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks, bytes: manifest.bytes })
      expect(statSync(join(directory, "objects", "manifest.json")).mode & 0o777).toBe(0o600)
      const trees = await capture("trees", { base: fixture.oldTree, head: fixture.newTree })
      expect(trees.ok && trees.manifest.sha256).toBe(manifest.sha256)
    })
  })

  test("is byte-identical under hostile source settings and preserves the source", async () => {
    await withTrees(createEvidenceTrees(), async ({ fixture, capture, directory }) => {
      const bytes = (name: string) => ["patch", "manifest.json"].map(file => readFileSync(join(directory, name, file), "utf8"))
      expect((await capture("clean")).ok).toBe(true)
      const runner = createGitRunner({ env: makeEvidenceSourceHostile(fixture.repo) }), before = fingerprintRepository(fixture.repo.root)
      expect((await capture("hostile", { runner })).ok).toBe(true)
      expect(bytes("hostile")).toEqual(bytes("clean"))
      expect(readMarkers(fixture.repo)).toEqual([])
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root), { objectMtimes: "ignore" })).toEqual([])
    })
  })

  test("exceeding the byte ceiling keeps the file inventory without leaving partial capture files", async () => {
    await withTrees(createEvidenceTrees(), async ({ capture, directory }) => {
      const complete = await capture("complete"), refused = await capture("small", { ceilingBytes: 1 })
      if (!complete.ok) throw new Error(complete.reason)
      const files = complete.manifest.files.map(file => ({ ...file, hunks: [], sections: [], hunk_spans: [] }))
      expect(refused).toEqual({ ok: false, reason: "patch-too-large", files })
      expect(readdirSync(join(directory, "small"))).toEqual([])
    })
  })

  test("records rename-limit warnings without rejecting the capture", async () => {
    await withTrees(createEvidenceTrees(), async ({ capture, runner, fixture }) => {
      const warning: GitRunner = { ...runner, run: async (...args) => ({ ...await runner.run(...args), stderr: "warning: exhaustive rename detection was skipped due to too many files.\nwarning: you may want to set your diff.renameLimit variable to at least 2001 and retry the command.\n" }) }
      const result = await capture("limited", { runner: warning, base: fixture.head, head: fixture.head })
      expect(result.ok && result.manifest.rename_detection).toBe("limited")
      expect(result.ok && result.manifest.gaps.some(gap => gap.includes("rename limit"))).toBe(true)
    })
  })

  test("rejects mismatched headers instead of guessing section ownership", async () => {
    await withTemporaryDirectory(async directory => {
      const oid = "a".repeat(40), runner = createGitRunner({ exec: async argv => ({ code: 0, stderr: "", stdout: Buffer.from(argv.includes("--raw") ? `:100644 100644 ${oid} ${oid} M\0expected\0` : argv.includes("--numstat") ? "1\t1\texpected\0" : "diff --git a/other b/other\n@@ -1 +1 @@\n-old\n+new\n") }) })
      expect(await captureTrees({ runner, profile: { cwd: directory }, base: oid, head: oid, directory, captureId: "capture", ceilingBytes: 4096 })).toMatchObject({ ok: false, reason: "capture-failed", files: [{ path: "expected", hunks: [] }] })
      expect(readdirSync(directory)).toEqual([])
    })
  })

  test("keeps non-UTF-8 paths in the inventory with an explicit gap", async () => {
    await withTemporaryDirectory(async directory => {
      const oid = "a".repeat(40), name = Buffer.from([0x66, 0xff])
      const runner = createGitRunner({ exec: async argv => ({ code: 0, stderr: "", stdout: argv.includes("--raw")
        ? Buffer.concat([Buffer.from(`:100644 100644 ${oid} ${oid} M\0`), name, Buffer.from([0])])
        : argv.includes("--numstat") ? Buffer.concat([Buffer.from("1\t1\t"), name, Buffer.from([0])])
          : Buffer.from('diff --git "a/f\\377" "b/f\\377"\n@@ -1 +1 @@\n-old\n+new\n') }) })
      const result = await captureTrees({ runner, profile: { cwd: directory }, base: oid, head: oid, directory, captureId: "capture", ceilingBytes: 4096 })
      expect(result.ok && result.manifest.files[0]).toMatchObject({ path: "f�", unavailable: "unsupported-path" })
    })
  })

  test("an opened capture rejects modified bytes, invalid spans and unrecognized policies without regeneration", async () => {
    await withTrees(createEvidenceTrees(), async ({ capture, directory }) => {
      const result = await capture("immutable")
      if (!result.ok) throw new Error(result.reason)
      const root = join(directory, "immutable"), patch = readFileSync(join(root, "patch")), manifest = readFileSync(join(root, "manifest.json"))
      const view = openCapture(root), span = view.get("added.txt")!.hunk_spans[0], read = view.read(span)
      read.fill(0)
      expect(view.read(span)[0]).toBe(64)
      expect(() => view.read({ offset: -1, length: 1 })).toThrow()
      expect(() => view.read({ offset: patch.length, length: 1 })).toThrow()
      const tampered = Buffer.from(patch)
      tampered[tampered.length - 2] ^= 1
      writeFileSync(join(root, "patch"), tampered)
      expect(() => view.read(span)).toThrow()
      expect(() => openCapture(root)).toThrow()
      writeFileSync(join(root, "patch"), patch)
      expect(openCapture(root).manifest.sha256).toBe(result.manifest.sha256)
      writeFileSync(join(root, "manifest.json"), JSON.stringify({ ...result.manifest, policy: "unknown" }))
      expect(() => openCapture(root)).toThrow()
      writeFileSync(join(root, "manifest.json"), manifest)
      const rejected = await captureTrees({ runner: createGitRunner(), profile: { cwd: root }, base: "HEAD", head: "HEAD", directory: root, captureId: "replacement", ceilingBytes: 1024 })
      expect(rejected).toEqual({ ok: false, reason: "capture-failed" })
      expect(readFileSync(join(root, "manifest.json")).equals(manifest)).toBe(true)
      expect(readFileSync(join(root, "patch")).equals(patch)).toBe(true)
    })
  })
})

const heads = { head: "b".repeat(40), base: "a".repeat(40) }
function fakeApi(items: RawPrFileRecord[], options: { complete?: boolean; moved?: "head" | "base"; failFirst?: boolean } = {}): PrHeadsApi & PrFilesApi & { calls: string[] } {
  const calls: string[] = []
  let reads = 0
  return {
    calls,
    heads: async () => { calls.push("heads"); reads++; return reads === 1 && options.failFirst ? { ok: false, reason: "unavailable" } : { ok: true, ...heads, ...(reads === 2 && options.moved ? { [options.moved]: "c".repeat(40) } : {}) } },
    files: async () => { calls.push("files"); return { complete: options.complete ?? true, items } },
  }
}

describe("API-bracketed captures", () => {
  test("splits boundary-crossing rename and copy listings without claiming complete additions or deletions", async () => {
    await withTemporaryDirectory(async directory => {
      const patch = "@@ -10,2 +10,2 @@\n context\n-old\n+new\n"
      const items: RawPrFileRecord[] = [
        { filename: "src/out.ts", previous_filename: ".corvus/out.txt", status: "renamed", additions: 1, deletions: 1, patch },
        { filename: ".corvus/in.txt", previous_filename: "src/in.ts", status: "renamed", additions: 1, deletions: 1, patch },
        { filename: "src/pure.ts", previous_filename: ".corvus/pure.txt", status: "renamed", additions: 0, deletions: 0 },
        { filename: "src/copy-out.ts", previous_filename: ".corvus/copy-out.txt", status: "copied", additions: 1, deletions: 1, patch },
        { filename: ".corvus/copy-in.txt", previous_filename: "src/copy-in.ts", status: "copied", additions: 1, deletions: 1, patch },
      ]
      const result = await captureApiBracketed({ api: fakeApi(items), expected: heads, directory, captureId: "boundary", ceilingBytes: 4096, gaps: [] })
      if (!result.ok) throw new Error(result.reason)
      const view = openCapture(directory), [whole, omitted] = resolveCoordinates(view, ["#*", "src/pure.ts#*"])
      expect(result.manifest.rename_detection).toBe("not-applicable")
      expect(result.manifest).toMatchObject({ reviewable_files: 5, hunks: 4 })
      expect(whole.ok && whole.files.map(file => file.file.path).sort()).toEqual(["src/out.ts", "src/in.ts", "src/pure.ts", "src/copy-out.ts", "src/copy-in.ts"].sort())
      expect(omitted).toMatchObject({ ok: false, error: "unavailable", reason: "patch-omitted" })
      for (const path of ["src/out.ts", "src/in.ts", "src/copy-out.ts", "src/copy-in.ts"]) {
        expect(view.get(path)).toMatchObject({ status: "M", kind: "text", hunks: [{ n: 1, old_start: 10, old_count: 2, new_start: 10, new_count: 2 }] })
        expect(view.get(path)!.old_path).toBeUndefined()
        expect(view.read(view.get(path)!.hunk_spans[0]).toString()).toBe(patch)
        expect(result.manifest.gaps.some(gap => gap.includes(JSON.stringify(path)) && gap.includes("full content must be read through other evidence"))).toBe(true)
      }
      expect(result.manifest.files.filter(file => file.excluded)).toHaveLength(5)
      expect(result.manifest.files.every(file => file.status !== "R" && file.status !== "C")).toBe(true)
      expect(view.get(".corvus/out.txt")!.status).toBe("D")
      expect(view.get(".corvus/copy-out.txt")!.status).toBe("M")
    })
  })

  test("freezes a complete listing once with optional patches and disclosed endpoint limits", async () => {
    await withTemporaryDirectory(async directory => {
      const items: RawPrFileRecord[] = [
        { filename: "text.txt", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new" },
        { filename: "missing.txt", status: "modified", additions: 5000, deletions: 5000 },
        { filename: "image.png", status: "added", additions: 0, deletions: 0 },
        { filename: 'new "é.txt', previous_filename: "old name.txt", status: "renamed", additions: 0, deletions: 0 },
        { filename: "renamed.txt", previous_filename: "old.txt", status: "renamed", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new\n" },
        { filename: "state-export.txt", previous_filename: ".corvus/old.txt", status: "renamed", additions: 0, deletions: 0 },
        { filename: ".corvus/state.json", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+state\n" },
      ]
      const api = fakeApi(items), result = await captureApiBracketed({ api, expected: heads, directory, captureId: "api", ceilingBytes: 4096, gaps: ["Exact Git objects were unavailable."] })
      expect(api.calls).toEqual(["heads", "files", "heads"])
      if (!result.ok) throw new Error(result.reason)
      const { manifest } = result, view = openCapture(directory)
      expect(manifest).toMatchObject({ source: "api-bracketed", rename_detection: "not-applicable", bytes: readFileSync(join(directory, "patch")).length, reviewable_files: 6, hunks: 2 })
      expect(view.get("missing.txt")).toMatchObject({ unavailable: "patch-omitted", kind: "binary", sections: [], hunks: [] })
      expect(view.get('new "é.txt')).toMatchObject({ old_path: "old name.txt", unavailable: "patch-omitted", kind: "rename-only" })
      expect(view.get("state-export.txt")).toMatchObject({ status: "M", unavailable: "patch-omitted" })
      expect(view.get("state-export.txt")!.excluded).toBeUndefined()
      expect(view.get(".corvus/old.txt")!.excluded).toBe(REVIEW_STATE_EXCLUSION)
      expect(view.get("renamed.txt")).toMatchObject({ kind: "text", old_path: "old.txt" })
      expect(view.read(view.get("renamed.txt")!.sections[0]).toString()).toContain("rename from old.txt\nrename to renamed.txt\n")
      for (const limit of ["3,000", "optional", "A→B→A"]) expect(manifest.gaps.join(" ")).toContain(limit)
    })
  })

  test("uses C-quoted headers for literal paths including renamed patched files", async () => {
    await withTemporaryDirectory(async directory => {
      const items = LITERAL_PATHS.map(filename => ({ filename, previous_filename: `old ${filename}`, status: "renamed", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-old\n+new\n" }))
      const result = await captureApiBracketed({ api: fakeApi(items), expected: heads, directory, captureId: "api", ceilingBytes: 16384, gaps: [] })
      expect(result.ok).toBe(true)
      expect(readFileSync(join(directory, "patch"), "utf8")).toContain('"b/unicode-\\303\\251.txt"')
      expect(openCapture(directory).get("with\nnewline.txt")!.unavailable).toBe("unsupported-path")
    })
  })

  test("refuses moved or unverifiable heads and incomplete listings without writing evidence", async () => {
    await withTemporaryDirectory(async directory => {
      for (const options of [{ moved: "head" as const }, { moved: "base" as const }, { failFirst: true }, { complete: false }]) {
        const path = join(directory, JSON.stringify(options).replace(/\W/g, ""))
        mkdirSync(path)
        const gaps: string[] = [], api = fakeApi([], options)
        expect(await captureApiBracketed({ api, expected: heads, directory: path, captureId: "api", ceilingBytes: 4096, gaps })).toEqual({ ok: false, reason: options.complete === false ? "listing-incomplete" : "capture-failed" })
        expect(readdirSync(path)).toEqual([])
        if (options.complete !== false) expect(gaps.join(" ")).toContain("moved during capture")
      }
    })
  })

  test("enforces the same byte ceiling and rejects injected file sections", async () => {
    await withTemporaryDirectory(async directory => {
      for (const [name, patch, ceiling] of [["large", "@@ -1 +1 @@\n-a\n+b\n", 1], ["injected", "@@ -1 +1 @@\n-a\n+b\ndiff --git a/other b/other\n", 4096]] as const) {
        const path = join(directory, name)
        mkdirSync(path)
        expect(await captureApiBracketed({ api: fakeApi([{ filename: "text", status: "modified", additions: 1, deletions: 1, patch }]), expected: heads, directory: path, captureId: "api", ceilingBytes: ceiling, gaps: [] })).toEqual({ ok: false, reason: name === "large" ? "patch-too-large" : "capture-failed" })
        expect(readdirSync(path)).toEqual([])
      }
    })
  })
})
