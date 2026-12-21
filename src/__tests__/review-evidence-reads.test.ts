import { describe, expect, test } from "bun:test"
import { copyFileSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureApiBracketed } from "../review-evidence-capture"
import { EVIDENCE_RESPONSE_MAX_BYTES } from "../review-evidence-ops"
import { CONTENT_MAX_BYTES, LINEAGE_MAX_COMMITS } from "../review-evidence-reads"
import { createGitRunner } from "../review-git"
import { createPrExecutor, isPrCallerAllowed } from "../review-pr"
import { captureDirectory, locateCapture, newCaptureId, releaseRunArea } from "../review-run-area"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { definedEnvironment } from "./fixtures/review-git-environment"
import { commitFiles, createFixtureRepository, createRecordingGit, diffFingerprints, fingerprintRepository, hostileEnvironment, installHostileConfig, readMarkers, withTemporaryDirectory, type FixtureRepository } from "./fixtures/review-repo-preservation"

type Call = (input: Record<string, unknown>) => Promise<any>
const noApi = async () => ({ code: 1, stdout: "", stderr: "HTTP 404" })

async function withPr(verify: (call: Call, capture: string, repo: FixtureRepository, base: string, prior: string, head: string, directory: string) => Promise<void>) {
  const repo = createFixtureRepository({ files: { "file.txt": "first\ndeleted\nlast\n", "old.txt": "rename me\n", "untouched.txt": "unchanged\n", "directory/file": "nested\n" } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    const prior = commitFiles(repo, { "other.txt": "unrelated\n" }, "Unrelated change")
    const head = commitFiles(repo, { "file.txt": "first\nchanged\n", "old.txt": null, "new.txt": "rename me\n", "binary": Buffer.from([0, 1]), "invalid": Buffer.from([0xff]),
      "oversized": "x".repeat(CONTENT_MAX_BYTES + 1), "large": "escaped \"text\" 😀\n".repeat(9000), "long": "x".repeat(40000) + "\n", ":(glob)*": "literal\n" }, "Change content")
    repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    await withTemporaryDirectory(async directory => {
      await withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", name: "project", owner: "example", pr: 1, runId: "read", head_sha: head, base_sha: base })
        expect(captured).toMatchObject({ ok: true, source: "git-objects" })
        await verify(call, captured.capture, repo, base, prior, head, directory)
      })
    })
  } finally { repo.cleanup() }
}

describe("capture-bound surrounding evidence", () => {
  test("reads frozen sides, literal paths, metadata and line ranges", async () => {
    await withPr(async (call, capture) => {
      expect(await call({ op: "content", capture, path: "file.txt" })).toMatchObject({ ok: true, side: "head", kind: "text", total_lines: 2, text: "first\nchanged\n", complete: true, api_calls: 0 })
      expect(await call({ op: "content", capture, path: "file.txt", side: "base", start_line: 2, end_line: 2 })).toMatchObject({ kind: "text", side: "base", start_line: 2, end_line: 2, text: "deleted\n" })
      expect(await call({ op: "content", capture, path: ":(glob)*" })).toMatchObject({ text: "literal\n" })
      expect(await call({ op: "content", capture, path: "missing" })).toMatchObject({ kind: "absent", complete: true })
      expect(await call({ op: "content", capture, path: "binary" })).toMatchObject({ kind: "binary", unavailable: "binary-content", size: 2 })
      expect(await call({ op: "content", capture, path: "invalid" })).toMatchObject({ kind: "text", unavailable: "non-utf8-content" })
      expect(await call({ op: "content", capture, path: "oversized" })).toMatchObject({ kind: "text", unavailable: "file-too-large", size: CONTENT_MAX_BYTES + 1 })
      expect(await call({ op: "content", capture, path: "long" })).toMatchObject({ kind: "text", unavailable: "line-exceeds-limit", complete: true })
      expect(await call({ op: "content", capture, path: "file.txt", start_line: 9 })).toMatchObject({ unavailable: "range-out-of-bounds" })
      expect(await call({ op: "content", capture, path: "directory" })).toMatchObject({ kind: "directory", mode: "040000", unavailable: "not-a-file", complete: true })
    })
  })

  test("pages text to completion and binds continuation to the capture and range", async () => {
    await withPr(async (call, capture) => {
      let next: string | undefined, text = "", pages = 0
      do {
        const page = await call({ op: "content", capture, path: "large", cursor: next })
        expect(page.ok).toBe(true)
        expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
        text += page.text ?? ""; next = page.next; pages++
        if (next) {
          expect(await call({ op: "content", capture, path: "large", side: "base", cursor: next })).toMatchObject({ reason: "invalid-cursor" })
          expect(await call({ op: "content", capture, path: "large", end_line: 100, cursor: next })).toMatchObject({ reason: "invalid-cursor" })
          expect(await call({ op: "inventory", capture, cursor: next })).toMatchObject({ reason: "invalid-cursor" })
        }
      } while (next && pages < 100)
      expect(next).toBeUndefined(); expect(pages).toBeGreaterThan(2)
      expect(text).toBe("escaped \"text\" 😀\n".repeat(9000))
    })
  })

  test("returns symlink data and gitlink ids without following them", async () => {
    const repo = createFixtureRepository()
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
      symlinkSync("file.txt", join(repo.root, "link"))
      repo.git(["add", "link"]); repo.git(["update-index", "--add", "--cacheinfo", `160000,${base},submodule`]); repo.git(["commit", "-m", "Add references"])
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim()
      repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "refs", head_sha: head, base_sha: base })
        expect(captured.ok).toBe(true)
        expect(await call({ op: "content", capture: captured.capture, path: "link" })).toMatchObject({ kind: "symlink", text: "file.txt", mode: "120000" })
        expect(await call({ op: "content", capture: captured.capture, path: "submodule" })).toMatchObject({ kind: "gitlink", oid: base, mode: "160000" })
      }))
    } finally { repo.cleanup() }
  })

  test("local disk and staged content stay frozen while provenance uses the captured head commit", async () => {
    const repo = createFixtureRepository({ files: { "file.txt": "first\nsecond\n" } })
    try {
      const head = repo.git(["rev-parse", "HEAD"]).toString().trim()
      writeFileSync(join(repo.root, "file.txt"), "first\nstaged\n"); repo.git(["add", "file.txt"])
      writeFileSync(join(repo.root, "file.txt"), "first\nsecond\ndisk\n")
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", mode: "local", name: "project", runId: "local", base: head })
        expect(captured.staged_capture).toBeString()
        const before = fingerprintRepository(repo.root)
        expect(await call({ op: "content", capture: captured.capture, path: "file.txt" })).toMatchObject({ text: "first\nsecond\ndisk\n" })
        expect(await call({ op: "content", capture: captured.staged_capture, path: "file.txt" })).toMatchObject({ text: "first\nstaged\n" })
        expect(await call({ op: "content", capture: captured.capture, path: "file.txt", side: "base", start_line: 2, end_line: 2 })).toMatchObject({ text: "second\n" })
        expect(await call({ op: "blame", capture: captured.capture, path: "file.txt", start_line: 1, end_line: 3 })).toMatchObject({ basis: "head-commit", ranges: [
          { start_line: 1, end_line: 2, commit: head, boundary: true }, { start_line: 3, end_line: 3, commit: null, uncommitted: true },
        ] })
        expect(await call({ op: "blame", capture: captured.staged_capture, path: "file.txt", start_line: 2, end_line: 2 })).toMatchObject({ ranges: [{ commit: null, uncommitted: true }] })
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      }))
    } finally { repo.cleanup() }
  })

  test("bounds path history and attributes deleted-only base lines", async () => {
    await withPr(async (call, capture, _repo, base, _prior, head) => {
      expect(await call({ op: "history", capture, path: "file.txt", limit: 1 })).toMatchObject({ commits: [{ commit: head, author_name: "Fixture", subject: "Change content" }], truncated: true, reason: "limit-reached" })
      const history = await call({ op: "history", capture, path: "file.txt" })
      expect(history.commits.map((entry: any) => entry.commit)).toEqual([head, base]); expect(history.truncated).toBe(false)
      expect(await call({ op: "blame", capture, path: "file.txt", side: "base", start_line: 2, end_line: 3 })).toMatchObject({ basis: "merge-base", ranges: [{ start_line: 2, end_line: 3, commit: base, boundary: true }] })
      expect(await call({ op: "blame", capture, path: "file.txt", start_line: 2, end_line: 2 })).toMatchObject({ basis: "head-commit", ranges: [{ commit: head }], commits: { [head]: { subject: "Change content" } } })
    })
  })

  test("local lineage skips verified state-only tips while content retains the frozen disk tree", async () => {
    const repo = createFixtureRepository()
    try {
      const reviewed = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const observed = commitFiles(repo, { ".corvus/reviews/pr1/review.md": "saved\n" }, "corvus(review-state): save review")
      writeFileSync(join(repo.root, "file.txt"), "disk\n")
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", mode: "local", name: "project", runId: "state-tip", base: reviewed })
        expect(captured.evidence).toMatchObject({ observed_head: observed, code_head: reviewed })
        expect(await call({ op: "lineage", capture: captured.capture, reviewed_head: reviewed })).toMatchObject({ relation: "same", code_head: reviewed })
        expect(await call({ op: "content", capture: captured.capture, path: "file.txt" })).toMatchObject({ text: "disk\n" })
      }))
    } finally { repo.cleanup() }
  })

  test("bounds history after JSON escaping rather than only bounding field bytes", async () => {
    await withPr(async (_call, capture, repo, _base, _prior, head) => {
      const runner = createGitRunner(), executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, gitExec: async (argv, options) => argv.includes("log")
        ? { code: 0, stdout: Buffer.from(`${head}\0${978307200}\0${'"'.repeat(256)}\0${'"'.repeat(512)}\0\0`.repeat(21)), stderr: "" }
        : runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes }) })
      const page = JSON.parse(await executor({ op: "history", capture, path: "file.txt", limit: 20 }))
      expect(page).toMatchObject({ ok: true, unavailable: "read-limit", commits: [], truncated: false, api_calls: 0 })
      expect(page).not.toHaveProperty("reason")
      expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
    })
  })

  test("establishes commit ancestry independently of path history and keeps exact rename pairing", async () => {
    await withPr(async (call, capture, repo, base, prior, head) => {
      expect(await call({ op: "lineage", capture, reviewed_head: head })).toMatchObject({ relation: "same", commits_after: [], changed: [] })
      const ancestor = await call({ op: "lineage", capture, reviewed_head: prior, path: "file.txt" })
      expect(ancestor.notes).toBeUndefined()
      expect(ancestor).toMatchObject({ relation: "ancestor", commits_after: [head], changed: [{ path: "file.txt", status: "M", touched: true, ranges: [{ old_start: 2, old_count: 2, new_start: 2, new_count: 1 }] }] })
      expect(await call({ op: "lineage", capture, reviewed_head: prior, path: "untouched.txt" })).toMatchObject({ changed: [{ path: "untouched.txt", status: "unchanged", touched: false, ranges: [] }] })
      expect(await call({ op: "lineage", capture, reviewed_head: prior, path: "new.txt" })).toMatchObject({ changed: [{ old_path: "old.txt", path: "new.txt", status: "R", touched: true, ranges: [] }] })
      const tree = repo.git(["rev-parse", `${base}^{tree}`]).toString().trim(), divergent = repo.git(["commit-tree", tree, "-p", base], { input: "Divergent change\n" }).toString().trim()
      expect(await call({ op: "lineage", capture, reviewed_head: divergent })).toMatchObject({ relation: "diverged", merge_base: base, changed: [] })
      expect(await call({ op: "lineage", capture, reviewed_head: "f".repeat(40) })).toMatchObject({ ok: true, unavailable: "reviewed-object-unavailable", changed: [] })
    })
  })

  test("keeps code additions and deletions when renames cross the review namespace", async () => {
    const repo = createFixtureRepository({ files: { "moved-out.txt": "code out\nsecond out\n", ".corvus/from-state": "code in\nsecond in\n", "old.txt": "normal rename\n" } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const head = commitFiles(repo, { "moved-out.txt": null, ".corvus/to-state": "code out\nsecond out\n", ".corvus/from-state": null, "moved-in.txt": "code in\nsecond in\n", "old.txt": null, "new.txt": "normal rename\n" })
      repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "boundary", head_sha: head, base_sha: base })
        const before = fingerprintRepository(repo.root), whole = await call({ op: "lineage", capture: captured.capture, reviewed_head: base })
        const added = [{ old_start: 0, old_count: 0, new_start: 1, new_count: 2 }], deleted = [{ old_start: 1, old_count: 2, new_start: 0, new_count: 0 }]
        expect(whole).toMatchObject({ relation: "ancestor", notes: ["rename-detection-disabled:review-state-boundary"], complete: true })
        expect(whole.changed).toEqual([
          { path: "moved-in.txt", status: "A", ranges: added }, { path: "moved-out.txt", status: "D", ranges: deleted },
          { path: "new.txt", status: "A", ranges: [{ old_start: 0, old_count: 0, new_start: 1, new_count: 1 }] },
          { path: "old.txt", status: "D", ranges: [{ old_start: 1, old_count: 1, new_start: 0, new_count: 0 }] },
        ])
        for (const [path, status, ranges] of [["moved-in.txt", "A", added], ["moved-out.txt", "D", deleted]] as const) {
          expect(await call({ op: "lineage", capture: captured.capture, reviewed_head: base, path })).toMatchObject({
            notes: ["rename-detection-disabled:review-state-boundary"], changed: [{ path, status, ranges, touched: true }],
          })
        }
        expect(JSON.stringify(whole.changed)).not.toContain(".corvus")
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      }))
    } finally { repo.cleanup() }
  })

  test("continues bounded blame with a nonempty prefix and only the returned commits", async () => {
    const repo = createFixtureRepository({ files: { "lines.txt": "line\n".repeat(400) } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), head = commitFiles(repo, { "other.txt": "change\n" })
      repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const runner = createGitRunner(), executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, exec: noApi, gitExec: async (argv, options) => {
          if (!argv.includes("blame")) return runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes })
          const [start, end] = argv[argv.indexOf("-L") + 1].split(",").map(Number)
          const porcelain = Array.from({ length: end - start + 1 }, (_, index) => {
            const line = start + index, commit = line.toString(16).padStart(40, "0")
            return `${commit} ${line} ${line} 1\nauthor-time 978307200\nsummary ${'"'.repeat(512)}\n\tline\n`
          }).join("")
          return { code: 0, stdout: Buffer.from(porcelain), stderr: "" }
        } }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "attribution", head_sha: head, base_sha: base })
        let start = 1, pages = 0, count = 0
        do {
          const page = await call({ op: "blame", capture: captured.capture, path: "lines.txt", start_line: start, end_line: 400 })
          expect(page.ok).toBe(true); expect(page.unavailable).toBeUndefined(); expect(page.ranges.length).toBeGreaterThan(0)
          expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
          expect(Object.keys(page.commits).sort()).toEqual([...new Set<string>(page.ranges.map((range: any) => range.commit))].sort())
          expect(page.ranges[0].start_line).toBe(start)
          const end = page.ranges.at(-1).end_line
          count += end - start + 1; pages++
          if (page.complete) { expect(end).toBe(400); expect(page.next_start_line).toBeUndefined(); break }
          expect(page.next_start_line).toBe(end + 1); start = page.next_start_line
        } while (pages < 100)
        expect(count).toBe(400); expect(pages).toBeGreaterThan(1)
      }))
    } finally { repo.cleanup() }
  })

  test("pages both many changed files and a single file's changed ranges", async () => {
    const repo = createFixtureRepository({ files: { "ranges": Array.from({ length: 4000 }, (_, index) => `old-${index}\n`).join("") } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const files = Object.fromEntries(Array.from({ length: 500 }, (_, index) => [`added-${index}`, "new\n"]))
      const head = commitFiles(repo, { ...files, ranges: Array.from({ length: 4000 }, (_, index) => `${index % 2 ? "old" : "new"}-${index}\n`).join("") })
      repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "pages", head_sha: head, base_sha: base })
        for (const path of [undefined, "ranges"]) {
          let next: string | undefined, pages = 0, ranges = 0
          const paths = new Set<string>()
          do {
            const page = await call({ op: "lineage", capture: captured.capture, reviewed_head: base, path, cursor: next })
            expect(page.ok).toBe(true); expect(page.unavailable).toBeUndefined()
            expect(Buffer.byteLength(JSON.stringify(page))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
            for (const changed of page.changed) { paths.add(changed.path); ranges += changed.ranges.length }
            next = page.next; pages++
          } while (next && pages < 100)
          expect(next).toBeUndefined(); expect(pages).toBeGreaterThan(1)
          expect(paths.size).toBe(path ? 1 : 501); expect(ranges).toBe(path ? 2000 : 2500)
        }
      }))
    } finally { repo.cleanup() }
  }, 15_000)

  test("bounds commit membership without truncating changed-path evidence", async () => {
    const repo = createFixtureRepository()
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim(), tree = repo.git(["rev-parse", `${base}^{tree}`]).toString().trim()
      let head = base
      for (let index = 0; index <= LINEAGE_MAX_COMMITS; index++) head = repo.git(["commit-tree", tree, "-p", head], { input: `Change ${index}\n` }).toString().trim()
      repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: directory }, async () => {
        const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "membership", base_sha: base, head_sha: head })
        const result = await call({ op: "lineage", capture: captured.capture, reviewed_head: base })
        expect(result).toMatchObject({ relation: "ancestor", truncated: true, reason: "limit-reached", changed: [], complete: true })
        expect(result.commits_after).toHaveLength(LINEAGE_MAX_COMMITS)
      }))
    } finally { repo.cleanup() }
  }, 15_000)

  test("shallow history is disclosed and cannot establish complete blame or lineage", async () => {
    await withPr(async (call, capture, repo, _base, prior, head) => {
      const located = locateCapture(repo.root, capture)
      expect(located.ok).toBe(true)
      if (!located.ok) return
      writeFileSync(join(located.area.root, "store.git", "shallow"), `${head}\n`, { mode: 0o600 })
      expect(await call({ op: "history", capture, path: "file.txt" })).toMatchObject({ truncated: true, reason: "history-shallow" })
      expect(await call({ op: "blame", capture, path: "file.txt", start_line: 1, end_line: 1 })).toMatchObject({ ok: true, unavailable: "history-incomplete", ranges: [] })
      expect(await call({ op: "lineage", capture, reviewed_head: prior })).toMatchObject({ ok: true, unavailable: "history-incomplete", changed: [] })
    })
  })

  test("degraded, unreadable, unknown, released and invalid captures have explicit outcomes without API reads", async () => {
    await withPr(async (call, capture, repo, base, _prior, head) => {
      const located = locateCapture(repo.root, capture)
      if (!located.ok) throw new Error("Missing capture")
      const id = newCaptureId(located.area)
      expect((await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: [] }) }, expected: { head, base }, directory: captureDirectory(located.area, id), captureId: id, ceilingBytes: 1000, gaps: [] })).ok).toBe(true)
      const runner = createGitRunner(), broken = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, gitExec: async (argv, options) => argv.includes("ls-tree")
        ? { code: 1, stdout: Buffer.alloc(0), stderr: "unreadable" }
        : runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes }) })
      expect(JSON.parse(await broken({ op: "content", capture, path: "file.txt" }))).toMatchObject({ ok: true, unavailable: "objects-unavailable", api_calls: 0 })
      const invalid = newCaptureId(located.area)
      for (const op of ["content", "history", "blame", "lineage"]) {
        const controls = op === "blame" ? { path: "file.txt", start_line: 1, end_line: 1 } : op === "lineage" ? { reviewed_head: base } : { path: "file.txt" }
        expect(await call({ op, capture: id, ...controls })).toMatchObject({ ok: true, unavailable: "api-bracketed", api_calls: 0 })
        expect(await call({ op, capture: "foreign", ...controls })).toMatchObject({ reason: "capture-unknown", api_calls: 0 })
        expect(await call({ op, capture: invalid, ...controls })).toMatchObject({ reason: "capture-unavailable", api_calls: 0 })
      }
      releaseRunArea(repo.root, "read")
      expect(await call({ op: "content", capture, path: "file.txt" })).toMatchObject({ reason: "capture-released", api_calls: 0 })
    })
  })

  test("validates closed controls and preserves the light and writer caller rosters", async () => {
    const executor = createPrExecutor({ exec: async () => { throw new Error("Unexpected API call") } }), call: Call = async input => JSON.parse(await executor(input))
    for (const op of ["content", "history", "blame", "lineage"]) {
      for (const caller of ["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "corvus-review-light", "pr-light-reviewer", "pr-comment-writer", "unknown"]) {
        expect(isPrCallerAllowed(caller, op)).toBe(["corvus-review", "corvus-review-auto", "pr-context-gatherer", "pr-code-reviewer", "security-reviewer"].includes(caller))
      }
      const controls = op === "lineage" ? { reviewed_head: "a".repeat(40) } : op === "blame" ? { path: "file.txt", start_line: 1, end_line: 1 } : { path: "file.txt" }
      expect(await call({ op, capture: "unknown", ...controls, arbitrary: true })).toMatchObject({ reason: "invalid-arguments", api_calls: 0 })
      expect(await call({ op, capture: "unknown", ...controls, path: ".corvus/reviews/saved" })).toMatchObject({ reason: "review-state-excluded", api_calls: 0 })
      expect(await call({ op, capture: "unknown", ...controls, path: "../escape" })).toMatchObject({ reason: "invalid-input:path", api_calls: 0 })
    }
    for (const input of [
      { op: "content", path: "f", start_line: 0 }, { op: "content", path: "f", start_line: 3, end_line: 2 }, { op: "content", path: "f", side: "left" },
      { op: "blame", path: "f", start_line: 1, end_line: 401 }, { op: "blame", path: "f", start_line: 1 }, { op: "blame", path: "f", end_line: 1 },
      { op: "history", path: "f", limit: 21 }, { op: "history", path: "f", limit: 1.5 }, { op: "lineage", reviewed_head: "A".repeat(40) },
    ]) expect(await call({ capture: "unknown", ...input })).toMatchObject({ ok: false, reason: expect.stringMatching(/^invalid-/), api_calls: 0 })
  })

  test("ignores hostile repository and user configuration with observable Git and unchanged fingerprints", async () => {
    await withPr(async (_call, capture, repo, base, _prior, _head, directory) => {
      const hostile = installHostileConfig(repo), home = join(directory, "home"), recorder = createRecordingGit(join(directory, "bin"))
      mkdirSync(home); copyFileSync(hostile.globalConfig, join(home, ".gitconfig"))
      const attributes = join(home, "attributes")
      writeFileSync(attributes, "* diff=preservation\n")
      const program = hostile.programs["external-diff"], marker = hostile.markerFile
      writeFileSync(join(recorder.path, "git-remote-hostile"), `#!/bin/sh\nprintf promisor >> '${marker}'\nexit 1\n`, { mode: 0o755 })
      writeFileSync(join(home, ".gitconfig"), `${readFileSync(join(home, ".gitconfig"), "utf8")}\n[core]\n attributesFile = ${JSON.stringify(attributes)}\n[remote "missing"]\n promisor = true\n url = hostile::missing\n[protocol "hostile"]\n allow = always\n[diff]\n external = ${JSON.stringify(program)}\n`)
      await withLocalEnvironment({ ...hostileEnvironment(repo), ...recorder.env, HOME: home, XDG_CACHE_HOME: directory }, async () => {
        const before = fingerprintRepository(repo.root), executor = createPrExecutor({ stateDirectory: repo.root, cwd: repo.root, exec: noApi }), call: Call = async input => JSON.parse(await executor(input))
        expect(await call({ op: "content", capture, path: "file.txt" })).toMatchObject({ kind: "text" })
        expect(await call({ op: "history", capture, path: "file.txt" })).toMatchObject({ truncated: false })
        expect(await call({ op: "blame", capture, path: "file.txt", start_line: 1, end_line: 2 })).toMatchObject({ ok: true, ranges: expect.any(Array) })
        expect(await call({ op: "lineage", capture, reviewed_head: base })).toMatchObject({ relation: "ancestor" })
        expect(await call({ op: "lineage", capture, reviewed_head: "f".repeat(40) })).toMatchObject({ unavailable: "reviewed-object-unavailable" })
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([]); expect(readMarkers(repo)).toEqual([])
        expect(recorder.readGitCalls().length).toBeGreaterThan(0)
        expect(recorder.readGitCalls().every(call => call.env.GIT_CONFIG_GLOBAL === "/dev/null" && call.env.GIT_CONFIG_NOSYSTEM === "1")).toBe(true)
      })
    })
  })
})
