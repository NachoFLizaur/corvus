import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { syncBuiltinESMExports } from "node:module"
import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed, captureTrees, openCapture, patchSummary, REVIEW_STATE_EXCLUSION, type CaptureFile, type CaptureManifest, type PrFilesApi, type PrHeadsApi, type RawPrFileRecord } from "../review-evidence-capture"
import { createGitRunner, type GitRunner } from "../review-git"
import { createRunArea, initEvidenceStore, releaseRunArea } from "../review-run-area"
import { resolveCoordinates } from "../review-evidence-coordinates"
import { createBoundaryRenameTrees, createEvidenceTrees, LITERAL_PATHS, makeEvidenceSourceHostile } from "./fixtures/review-evidence-trees"
import { commitFiles, createFixtureRepository, diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

async function withTrees(callback: (context: {
  fixture: ReturnType<typeof createEvidenceTrees>; directory: string; runner: GitRunner
  capture: (name: string, options?: { runner?: GitRunner; ceilingBytes?: number; base?: string; head?: string }) => ReturnType<typeof captureTrees>
}) => Promise<void>) {
  const fixture = createEvidenceTrees()
  try {
    await withTemporaryDirectory(async directory => {
      const env = { ...process.env, XDG_CACHE_HOME: directory }, area = createRunArea(fixture.repo.root, "capture", { env })
      try {
        const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
        await callback({
          fixture, directory, runner,
          capture: async (name, options = {}) => {
            const path = join(directory, name)
            mkdirSync(path, { mode: 0o700 })
            return captureTrees({ runner: options.runner ?? runner, profile: store.read, base: options.base ?? fixture.base, head: options.head ?? fixture.head, directory: path, captureId: "frozen-capture", ceilingBytes: options.ceilingBytes ?? 1024 * 1024 })
          },
        })
      } finally { releaseRunArea(fixture.repo.root, "capture", env) }
    })
  } finally { fixture.repo.cleanup() }
}

describe("object-backed captures", () => {
  test("splits boundary-crossing renames into complete per-path changes and discloses disabled pairing", async () => {
    const fixture = createBoundaryRenameTrees()
    try {
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: directory }, area = createRunArea(fixture.repo.root, "boundary", { env }), calls: string[][] = []
        try {
          const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
          const recorded: GitRunner = {
            ...runner,
            run: async (profile, argv, io) => { calls.push(argv); return runner.run(profile, argv, io) },
            stream: async (profile, argv, sink) => { calls.push(argv); return runner.stream(profile, argv, sink) },
          }
          const root = join(directory, "capture"); mkdirSync(root)
          const result = await captureTrees({ runner: recorded, profile: store.read, base: fixture.base, head: fixture.head, directory: root, captureId: "boundary", ceilingBytes: 1024 * 1024 })
          if (!result.ok) throw new Error(result.reason)
          const view = openCapture(root)
          expect(result.manifest.rename_detection).toBe("disabled")
          expect(result.manifest.gaps.join(" ")).toContain("rename crossed the review-state boundary")
          expect(calls).toHaveLength(4)
          expect(calls[0]).toContain("-M50%")
          for (const argv of calls.slice(1)) {
            expect(argv).toContain("--no-renames")
            expect(argv.some(arg => /^-[MCl]/.test(arg))).toBe(false)
            expect(argv.slice(-2)).toEqual([fixture.base, fixture.head])
          }
          expect(result.manifest.files).toHaveLength(8)
          expect(result.manifest.reviewable_files).toBe(5)
          expect(result.manifest.hunks).toBe(5)
          for (const path of ["src/pure.ts", "src/edited.ts", "new-name.txt"]) expect(view.get(path)).toMatchObject({ status: "A", kind: "text", additions: 30, deletions: 0 })
          for (const path of ["src/incoming.ts", "old-name.txt"]) expect(view.get(path)).toMatchObject({ status: "D", kind: "text", additions: 0, deletions: 30 })
          for (const path of [".corvus/pure.txt", ".corvus/edited.txt", ".corvus/incoming.txt"]) expect(view.get(path)!.excluded).toBe(REVIEW_STATE_EXCLUSION)
          expect(result.manifest.files.every(file => !file.old_path && file.status !== "R" && file.status !== "C")).toBe(true)
          expect(view.read(view.get("src/pure.ts")!.hunk_spans[0]).toString()).toContain("+pure content 0\n")
          expect(view.read(view.get("src/edited.ts")!.hunk_spans[0]).toString()).toContain("+edited changed 10\n")
          const [whole, direct, removed] = resolveCoordinates(view, ["#*", "src/pure.ts#1", "src/incoming.ts#1:L1-30"])
          expect(whole.ok && whole.files.map(item => item.file.path).sort()).toEqual(["src/pure.ts", "src/edited.ts", "src/incoming.ts", "old-name.txt", "new-name.txt"].sort())
          expect(direct.ok).toBe(true); expect(removed.ok).toBe(true)
        } finally { releaseRunArea(fixture.repo.root, "boundary", env) }
      })
    } finally { fixture.repo.cleanup() }
  })

  test("disables copy detection too when an inventory contains a boundary-crossing copy", async () => {
    await withTemporaryDirectory(async directory => {
      const oid = "a".repeat(40), calls: string[][] = []
      const runner = createGitRunner({ exec: async argv => {
        calls.push(argv)
        return { code: 0, stderr: "", stdout: Buffer.from(argv.includes("--raw")
          ? argv.includes("--no-renames") ? `:000000 100644 ${"0".repeat(40)} ${oid} A\0src/copied.ts\0` : `:100644 100644 ${oid} ${oid} C100\0.corvus/source.txt\0src/copied.ts\0`
          : argv.includes("--numstat") ? "1\t0\tsrc/copied.ts\0" : "diff --git a/src/copied.ts b/src/copied.ts\n@@ -0,0 +1 @@\n+copied content\n") }
      } })
      const result = await captureTrees({ runner, profile: { cwd: directory }, base: oid, head: oid, directory, captureId: "copy", ceilingBytes: 4096 })
      expect(result.ok && result.manifest.rename_detection).toBe("disabled")
      expect(result.ok && result.manifest.files[0]).toMatchObject({ path: "src/copied.ts", status: "A", kind: "text" })
      expect(calls.filter(argv => argv.includes("--no-renames"))).toHaveLength(3)
    })
  })

  test("preserves ordinary rename patch bytes and manifest contents when no boundary is crossed", async () => {
    const repo = createFixtureRepository({ files: { "old.txt": "ordinary rename\n" } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), head = commitFiles(repo, { "old.txt": null, "new.txt": "ordinary rename\n" })
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: directory }, area = createRunArea(repo.root, "ordinary", { env })
        try {
          const runner = createGitRunner(), store = await initEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") }), root = join(directory, "capture")
          mkdirSync(root)
          const result = await captureTrees({ runner, profile: store.read, base, head, directory: root, captureId: "ordinary", ceilingBytes: 4096 })
          if (!result.ok) throw new Error(result.reason)
          expect(result.manifest.rename_detection).toBe("complete")
          expect(result.manifest.gaps).toEqual([])
          expect(result.manifest.files).toHaveLength(1)
          expect(result.manifest.files[0]).toMatchObject({ path: "new.txt", old_path: "old.txt", kind: "rename-only", status: "R" })
          expect(readFileSync(join(root, "patch"), "utf8")).toBe("diff --git a/old.txt b/new.txt\nsimilarity index 100%\nrename from old.txt\nrename to new.txt\n")
        } finally { releaseRunArea(repo.root, "ordinary", env) }
      })
    } finally { repo.cleanup() }
  })

  test("captures literal paths and every file kind from explicit trees in a criss-cross history", async () => {
    await withTrees(async ({ fixture, capture, directory }) => {
      const mergeBases = fixture.repo.git(["merge-base", "--all", fixture.base, fixture.head]).toString().trim().split("\n")
      expect(mergeBases.sort()).toEqual([...fixture.mergeBases].sort())
      const result = await capture("objects")
      expect(result.ok).toBe(true)
      if (!result.ok) return
      const { manifest } = result, view = openCapture(join(directory, "objects"))
      const expected: Record<string, [string, string, number]> = {
        "added.txt": ["A", "text", 1], "deleted.txt": ["D", "text", 1], "modified.txt": ["M", "text", 1],
        "new-name.txt": ["A", "text", 1], "edited-new.txt": ["A", "text", 1], "mode.txt": ["M", "mode-only", 0],
        "link-add": ["A", "symlink", 1], "link-change": ["M", "symlink", 1],
        "file-to-link": ["T", "type-change", 2], "link-to-file": ["T", "type-change", 2],
        "gitlink-add": ["A", "gitlink", 1], "gitlink-change": ["M", "gitlink", 1],
        "binary.dat": ["M", "binary", 0], "no-newline.txt": ["M", "text", 1], "empty-added.txt": ["A", "empty", 0],
      }
      for (const [path, [status, kind, hunks]] of Object.entries(expected)) expect(view.get(path)).toMatchObject({ status, kind, hunks: Array.from({ length: hunks }, (_, n) => expect.objectContaining({ n: n + 1 })) })
      expect(view.get("old-name.txt")).toMatchObject({ status: "D", kind: "text" })
      expect(view.get("edited-old.txt")).toMatchObject({ status: "D", kind: "text" })
      expect(manifest.rename_detection).toBe("disabled")
      expect(manifest.files.every(file => file.old_path === undefined)).toBe(true)
      expect(view.get("file-to-link")!.sections).toHaveLength(2)
      expect(view.get("file-to-link")!.hunks.map(hunk => hunk.n)).toEqual([1, 2])
      expect(view.get("mode.txt")).toMatchObject({ old_mode: "100644", new_mode: "100755" })
      expect(view.get("binary.dat")).toMatchObject({ additions: null, deletions: null })
      for (const path of LITERAL_PATHS) expect(view.get(path)).toBeDefined()
      for (const path of ["with\ttab.txt", "with\nnewline.txt", "with\\slash.txt"]) expect(view.get(path)!.unavailable).toBe("unsupported-path")
      expect(view.get("unicode-é.txt")!.unavailable).toBeUndefined()
      expect(view.get(".corvus/reviews/state.json")!.excluded).toBe(REVIEW_STATE_EXCLUSION)
      expect(view.get(".corvus/moved.txt")).toMatchObject({ status: "D", excluded: REVIEW_STATE_EXCLUSION })
      expect(view.get("state-export.txt")).toMatchObject({ status: "A", kind: "text" })
      expect(view.get("state-export.txt")!.excluded).toBeUndefined()
      expect(manifest.reviewable_files).toBe(manifest.files.length - 2)
      expect(manifest.hunks).toBe(manifest.files.filter(file => !file.excluded).reduce((n, file) => n + file.hunks.length, 0))
      expect(manifest.hunks).toBeLessThan(manifest.files.reduce((n, file) => n + file.hunks.length, 0))
      const whole = resolveCoordinates(view, ["#*"])[0]
      expect(whole.ok && whole.files.length).toBe(manifest.reviewable_files)
      expect(view.read(view.get("gitlink-change")!.hunk_spans[0]).toString()).toContain("Subproject commit")
      expect(view.read(view.get("no-newline.txt")!.hunk_spans[0]).toString()).toContain("\\ No newline at end of file")
      expect(patchSummary(manifest)).toEqual({ policy: "canonical-patch/1", id: "frozen-capture", source: "git-objects", sha256: manifest.sha256, files: manifest.files.length, reviewable_files: manifest.reviewable_files, hunks: manifest.hunks, bytes: manifest.bytes })
      expect(statSync(join(directory, "objects", "manifest.json")).mode & 0o777).toBe(0o600)
      const trees = await capture("trees", { base: fixture.oldTree, head: fixture.newTree })
      expect(trees.ok && trees.manifest.sha256).toBe(manifest.sha256)
    })
  })

  test("is byte-identical under hostile source settings and preserves the source", async () => {
    const fixture = createEvidenceTrees()
    try {
      await withTemporaryDirectory(async directory => {
        const env = { ...process.env, XDG_CACHE_HOME: directory }
        async function run(name: string, sourceEnv: NodeJS.ProcessEnv): Promise<{ manifest: CaptureManifest; patch: Buffer; json: Buffer }> {
          const area = createRunArea(fixture.repo.root, name, { env }), runner = createGitRunner({ env: sourceEnv })
          try {
            const store = await initEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") }), path = join(area.root, "capture")
            mkdirSync(path, { mode: 0o700 })
            const captured = await captureTrees({ runner, profile: store.read, base: fixture.base, head: fixture.head, directory: path, captureId: "same-capture", ceilingBytes: 1024 * 1024 })
            if (!captured.ok) throw new Error(captured.reason)
            return { manifest: captured.manifest, patch: readFileSync(join(path, "patch")), json: readFileSync(join(path, "manifest.json")) }
          } finally { releaseRunArea(fixture.repo.root, name, env) }
        }
        const beforeClean = fingerprintRepository(fixture.repo.root), clean = await run("clean", fixture.repo.env)
        expect(diffFingerprints(beforeClean, fingerprintRepository(fixture.repo.root), { objectMtimes: "ignore" })).toEqual([])
        const hostileEnv = makeEvidenceSourceHostile(fixture.repo), beforeHostile = fingerprintRepository(fixture.repo.root)
        const hostile = await run("hostile", hostileEnv), repeated = await run("repeated", hostileEnv)
        expect(hostile.patch.equals(clean.patch)).toBe(true)
        expect(hostile.json.equals(clean.json)).toBe(true)
        expect(repeated.patch.equals(hostile.patch)).toBe(true)
        expect(repeated.json.equals(hostile.json)).toBe(true)
        expect(readMarkers(fixture.repo)).toEqual([])
        expect(diffFingerprints(beforeHostile, fingerprintRepository(fixture.repo.root), { objectMtimes: "ignore" })).toEqual([])
      })
    } finally { fixture.repo.cleanup() }
  })

  test("enforces the byte ceiling without leaving partial capture files", async () => {
    await withTrees(async ({ fixture, capture, directory }) => {
      const entries = (tree: string) => new Map(fixture.repo.git(["ls-tree", "-r", "-z", tree]).toString().split("\0").filter(Boolean).map(row => {
        const separator = row.indexOf("\t"), [mode, , oid] = row.slice(0, separator).split(" ")
        return [row.slice(separator + 1), { mode, oid }]
      }))
      const before = entries(fixture.oldTree), after = entries(fixture.newTree)
      const changes: [string, CaptureFile["status"], CaptureFile["kind"], number | null, number | null][] = [
        [".corvus/moved.txt", "D", "text", 0, 1], [".corvus/reviews/state.json", "M", "text", 1, 1],
        ["added.txt", "A", "text", 1, 0], ["binary.dat", "M", "binary", null, null], ["deleted.txt", "D", "text", 0, 1],
        ["edited-new.txt", "A", "text", 20, 0], ["edited-old.txt", "D", "text", 0, 20], ["empty-added.txt", "A", "empty", 0, 0],
        ["file-to-link", "T", "type-change", 1, 1], ["gitlink-add", "A", "gitlink", 1, 0], ["gitlink-change", "M", "gitlink", 1, 1],
        ["link-add", "A", "symlink", 1, 0], ["link-change", "M", "symlink", 1, 1], ["link-to-file", "T", "type-change", 1, 1],
        ["mode.txt", "M", "mode-only", 0, 0], ["modified.txt", "M", "text", 1, 1], ["new-name.txt", "A", "text", 1, 0],
        ["no-newline.txt", "M", "text", 1, 1], ["old-name.txt", "D", "text", 0, 1], ["state-export.txt", "A", "text", 1, 0],
      ]
      for (const path of LITERAL_PATHS) changes.push([path, "A", "text", 1, 0])
      const files: CaptureFile[] = changes.sort(([left], [right]) => Buffer.compare(Buffer.from(left), Buffer.from(right))).map(([path, status, kind, additions, deletions]) => ({
        path, status, kind, additions, deletions,
        old_mode: before.get(path)?.mode ?? "000000", new_mode: after.get(path)?.mode ?? "000000",
        old_oid: before.get(path)?.oid ?? "0".repeat(40), new_oid: after.get(path)?.oid ?? "0".repeat(40),
        ...(path.startsWith(".corvus/") ? { excluded: REVIEW_STATE_EXCLUSION } : {}),
        ...(["with\ttab.txt", "with\nnewline.txt", "with\\slash.txt"].includes(path) ? { unavailable: "unsupported-path" } : {}),
        hunks: [], sections: [], hunk_spans: [],
      }))
      expect(await capture("small", { ceilingBytes: 1 })).toEqual({ ok: false, reason: "patch-too-large", files })
      expect(readdirSync(join(directory, "small"))).toEqual([])
    })
  })

  test("records rename-limit warnings without rejecting the capture", async () => {
    await withTrees(async ({ capture, runner, fixture }) => {
      const warning: GitRunner = { ...runner, run: async (...args) => ({ ...await runner.run(...args), stderr: "warning: exhaustive rename detection was skipped due to too many files.\nwarning: you may want to set your diff.renameLimit variable to at least 2001 and retry the command.\n" }) }
      const result = await capture("limited", { runner: warning, base: fixture.head, head: fixture.head })
      expect(result.ok && result.manifest.rename_detection).toBe("limited")
      expect(result.ok && result.manifest.gaps.some(gap => gap.includes("rename limit"))).toBe(true)
    })
  })

  test("rejects mismatched headers instead of guessing section ownership", async () => {
    await withTemporaryDirectory(async directory => {
      const oid = "a".repeat(40), runner = createGitRunner({ exec: async argv => ({ code: 0, stderr: "", stdout: Buffer.from(argv.includes("--raw") ? `:100644 100644 ${oid} ${oid} M\0expected\0` : argv.includes("--numstat") ? "1\t1\texpected\0" : "diff --git a/other b/other\n@@ -1 +1 @@\n-old\n+new\n") }) })
      expect(await captureTrees({ runner, profile: { cwd: directory }, base: oid, head: oid, directory, captureId: "capture", ceilingBytes: 4096 })).toEqual({
        ok: false, reason: "capture-failed", files: [{
          path: "expected", status: "M", kind: "text", old_mode: "100644", new_mode: "100644", old_oid: oid, new_oid: oid,
          additions: 1, deletions: 1, hunks: [], sections: [], hunk_spans: [],
        }],
      })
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

  test("rejects modified bytes, invalid spans and unrecognized policies without regeneration", async () => {
    await withTrees(async ({ capture, directory }) => {
      const result = await capture("immutable")
      if (!result.ok) throw new Error(result.reason)
      const root = join(directory, "immutable"), patch = readFileSync(join(root, "patch")), manifest = readFileSync(join(root, "manifest.json"))
      const view = openCapture(root), span = view.get("added.txt")!.hunk_spans[0], read = view.read(span)
      read.fill(0)
      expect(view.read(span)[0]).toBe(64)
      expect(() => view.read({ offset: -1, length: 1 })).toThrow()
      expect(() => view.read({ offset: patch.length, length: 1 })).toThrow()
      writeFileSync(join(root, "patch"), patch.subarray(1))
      expect(() => openCapture(root)).toThrow()
      const tampered = Buffer.from(patch)
      tampered[tampered.length - 2] ^= 1
      writeFileSync(join(root, "patch"), tampered)
      expect(() => openCapture(root)).toThrow()
      writeFileSync(join(root, "patch"), patch)
      writeFileSync(join(root, "manifest.json"), JSON.stringify({ ...result.manifest, policy: "unknown" }))
      expect(() => openCapture(root)).toThrow()
      writeFileSync(join(root, "manifest.json"), manifest)
      const rejected = await captureTrees({ runner: createGitRunner(), profile: { cwd: root }, base: "HEAD", head: "HEAD", directory: root, captureId: "replacement", ceilingBytes: 1024 })
      expect(rejected).toEqual({ ok: false, reason: "capture-failed" })
      expect(readFileSync(join(root, "manifest.json")).equals(manifest)).toBe(true)
      expect(readFileSync(join(root, "patch")).equals(patch)).toBe(true)
    })
  })

  test("verifies a capture once across repeated opens and reads only requested spans", async () => {
    await withTrees(async ({ capture, directory }) => {
      const result = await capture("cached")
      if (!result.ok) throw new Error(result.reason)
      const root = join(directory, "cached"), patchPath = join(root, "patch")
      const fs = require("node:fs") as typeof import("node:fs"), crypto = require("node:crypto") as typeof import("node:crypto")
      const original = { open: fs.openSync, close: fs.closeSync, read: fs.readSync, hash: crypto.createHash }, descriptors = new Map<number, string>()
      let patchBytes = 0, hashes = 0
      fs.openSync = ((...args: Parameters<typeof fs.openSync>) => { const fd = original.open(...args); descriptors.set(fd, String(args[0])); return fd }) as typeof fs.openSync
      fs.closeSync = fd => { descriptors.delete(fd); original.close(fd) }
      fs.readSync = ((...args: Parameters<typeof fs.readSync>) => { const length = original.read(...args); if (descriptors.get(args[0]) === patchPath) patchBytes += length; return length }) as typeof fs.readSync
      crypto.createHash = ((...args: Parameters<typeof crypto.createHash>) => { hashes++; return original.hash(...args) }) as typeof crypto.createHash
      syncBuiltinESMExports()
      try {
        const view = openCapture(root), span = view.get("added.txt")!.hunk_spans[0]
        expect(patchBytes).toBe(result.manifest.bytes)
        for (let page = 0; page < 64; page++) {
          expect(openCapture(root)).toBe(view)
          expect(openCapture(root).read(span)[0]).toBe(64)
        }
        expect(hashes).toBe(1)
        expect(patchBytes).toBe(result.manifest.bytes + 64 * span.length)
      } finally {
        fs.openSync = original.open; fs.closeSync = original.close; fs.readSync = original.read; crypto.createHash = original.hash
        syncBuiltinESMExports()
      }
    })
  })

  test("invalidates cached verification on mutation and rejects tampering in a fresh process", async () => {
    await withTrees(async ({ capture, directory }) => {
      const result = await capture("changed")
      if (!result.ok) throw new Error(result.reason)
      const root = join(directory, "changed"), path = join(root, "patch"), view = openCapture(root), bytes = readFileSync(path)
      const modified = Buffer.from(bytes); modified[modified.length - 2] ^= 1
      writeFileSync(path, modified)
      expect(() => view.read(view.get("added.txt")!.hunk_spans[0])).toThrow()
      expect(() => openCapture(root)).toThrow()
      const module = new URL("../review-evidence-capture.ts", import.meta.url).href
      const fresh = spawnSync(process.execPath, ["--eval", `import { openCapture } from ${JSON.stringify(module)}; try { openCapture(${JSON.stringify(root)}); process.exit(1) } catch { console.log("rejected") }`], { encoding: "utf8" })
      expect(fresh.status).toBe(0)
      expect(fresh.stdout.trim()).toBe("rejected")
      writeFileSync(path, bytes)
      expect(openCapture(root).manifest.sha256).toBe(result.manifest.sha256)
      writeFileSync(join(root, "manifest.json"), JSON.stringify({ ...result.manifest, gaps: ["Changed disclosure"] }))
      expect(openCapture(root).manifest.gaps).toEqual(["Changed disclosure"])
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
      const view = openCapture(directory), [whole, direct, omitted] = resolveCoordinates(view, ["#*", "src/out.ts#1", "src/pure.ts#*"])
      expect(result.manifest.rename_detection).toBe("not-applicable")
      expect(result.manifest.files).toHaveLength(10)
      expect(result.manifest.reviewable_files).toBe(5)
      expect(result.manifest.hunks).toBe(4)
      expect(whole.ok && whole.files.map(file => file.file.path).sort()).toEqual(["src/out.ts", "src/in.ts", "src/pure.ts", "src/copy-out.ts", "src/copy-in.ts"].sort())
      expect(direct.ok).toBe(true)
      expect(omitted).toMatchObject({ ok: false, error: "unavailable", reason: "patch-omitted" })
      for (const path of ["src/out.ts", "src/in.ts", "src/copy-out.ts", "src/copy-in.ts"]) {
        expect(view.get(path)).toMatchObject({ status: "M", kind: "text", hunks: [{ n: 1, old_start: 10, old_count: 2, new_start: 10, new_count: 2 }] })
        expect(view.get(path)!.excluded).toBeUndefined()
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
      expect(manifest.gaps.join(" ")).toContain("3,000")
      expect(manifest.gaps.join(" ")).toContain("optional")
      expect(manifest.gaps.join(" ")).toContain("A→B→A")
      const bytes = readFileSync(join(directory, "patch"))
      items[0].patch = "@@ -1 +1 @@\n-new\n+later\n"
      expect(openCapture(directory).read(view.get("text.txt")!.sections[0]).equals(bytes.subarray(0, view.get("text.txt")!.sections[0].length))).toBe(true)
      expect(api.calls).toHaveLength(3)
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
