import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { captureEvidence, EVIDENCE_COORDINATE_MAX_LENGTH, EVIDENCE_RESPONSE_MAX_BYTES, inventoryEvidence, readEvidence } from "../review-evidence-ops"
import { coverageEvidence } from "../review-evidence-coverage"
import { captureApiBracketed, openCapture, type RawPrFileRecord } from "../review-evidence-capture"
import { MERGE_BASE_UNAVAILABLE_GAP, MERGE_BASE_UNVERIFIED_GAP } from "../review-evidence-acquire"
import { COORDINATE_ERRORS } from "../review-evidence-coordinates"
import { isMergeBaseUniquenessUnverified, validateEvidenceIdentity } from "../review-evidence-identity"
import { type GitExec } from "../review-git"
import { createPrExecutor, type PrExec } from "../review-pr"
import { captureDirectory, createRunArea, locateCapture, newCaptureId, releaseRunArea } from "../review-run-area"
import { createEvidenceTrees, withCapturedRepository } from "./fixtures/review-evidence-trees"
import { definedEnvironment } from "./fixtures/review-git-environment"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { createAcquisitionHarness, createPrRemoteFixture, FETCH_URL, type RemoteFixture, type TransportMode } from "./fixtures/review-pr-remotes"
import { commitFiles, createFixtureRepository, diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { createBoundaryHistory } from "./fixtures/review-shallow-history"

type ApiFailures = { unavailable?: boolean; moved?: boolean; compareFails?: boolean }

function apiExec(fixture: RemoteFixture, options: ApiFailures): PrExec {
  return async argv => {
    if (options.unavailable) return { code: 1, stdout: "", stderr: "HTTP 404" }
    const endpoint = argv.find(value => value.startsWith("repos/")) ?? ""
    let response: unknown
    if (endpoint.includes("/commits/")) {
      const oid = endpoint.split("/").at(-1)!, header = await fixture.reader.header(oid), paths = await fixture.reader.paths(oid)
      if (!header.ok || !paths.ok) return { code: 1, stdout: "", stderr: "HTTP 404" }
      response = [{ sha: oid, parents: header.commit.parents.map(sha => ({ sha })), commit: { message: header.commit.subject }, files: paths.value.paths.map(filename => ({ filename })) }]
    } else if (endpoint.includes("/compare/")) {
      if (options.compareFails) return { code: 1, stdout: "", stderr: "HTTP 503" }
      response = { merge_base_commit: { sha: fixture.mergeBase } }
    }
    else if (endpoint.endsWith("/files")) response = [{ filename: "file.txt", status: "modified", additions: 1, deletions: 1, patch: "@@ -1 +1 @@\n-A\n+changed" },
      { filename: "new.txt", previous_filename: "old.txt", status: "renamed", additions: 0, deletions: 0 }]
    else response = { number: 1, html_url: "https://github.com/example/project/pull/1", head: { sha: options.moved ? fixture.moved : fixture.head }, base: { sha: fixture.base } }
    return { code: 0, stdout: JSON.stringify(response), stderr: "" }
  }
}

async function withPr(mode: TransportMode | "local", verify: (call: (input?: object) => Promise<any>, fixture: RemoteFixture, calls: { argv: string[] }[]) => Promise<void>, options: ApiFailures = {}) {
  const fixture = createPrRemoteFixture("linear", { allObjects: mode === "local", shallow: mode === "refuse-full" })
  try {
    fixture.user.git(["remote", "add", "upstream", FETCH_URL])
    await withTemporaryDirectory(async directory => {
      const harness = await createAcquisitionHarness(fixture, directory, { mode: mode === "local" ? "normal" : mode })
      await withLocalEnvironment(harness.env, async () => {
        const before = fingerprintRepository(fixture.user.root)
        const gitExec: GitExec = async (argv, options) => harness.runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes })
        const executor = createPrExecutor({ stateDirectory: fixture.user.root, cwd: fixture.user.root, gitExec, exec: apiExec(fixture, options) })
        const capture = { op: "capture", owner: "example", name: "project", pr: 1, runId: "review", head_sha: fixture.head, base_sha: fixture.base }
        await verify(async (input = capture) => JSON.parse(await executor(input)), fixture, harness.productionCalls)
        expect(diffFingerprints(before, fingerprintRepository(fixture.user.root), { objectMtimes: "ignore" })).toEqual([])
        expect(readMarkers(fixture.user)).toEqual([])
      })
    })
  } finally { fixture.cleanup() }
}

describe("revision-bound evidence operations", () => {
  test.each(["local", "normal", "refuse-head", "refuse-full", "helper-unavailable", "old-git"] as const)("captures admitted revisions through %s object availability", async mode => {
    await withPr(mode, async (call, fixture, calls) => {
      const before = calls.length, captured = await call()
      expect(captured.ok).toBe(true)
      expect(validateEvidenceIdentity(captured.evidence)).toMatchObject({ ok: true })
      expect(captured.evidence).toMatchObject({ observed_head: fixture.head, code_head: fixture.head, requested_base: fixture.base })
      expect(captured.gaps.includes(MERGE_BASE_UNVERIFIED_GAP)).toBe(isMergeBaseUniquenessUnverified(captured.evidence))
      expect(calls.slice(before).filter(call => call.argv.includes("--version"))).toHaveLength(1)
      expect(captured.source).toBe(["helper-unavailable", "old-git"].includes(mode) ? "api-bracketed" : "git-objects")
      if (mode === "refuse-full") expect(captured.evidence.merge_base_source).toBe("api-compare")
      if (captured.source === "api-bracketed") {
        expect(captured.store).toBeNull()
        expect(captured.evidence.merge_base).toBe(mode === "helper-unavailable" ? fixture.mergeBase : null)
        expect(captured.evidence.merge_base_source).toBe(mode === "helper-unavailable" ? "api-compare" : null)
        expect(captured.gaps.includes(MERGE_BASE_UNAVAILABLE_GAP)).toBe(mode === "old-git")
        const inventory = await call({ op: "inventory", capture: captured.capture })
        expect(inventory.files).toContainEqual(expect.objectContaining({ path: "new.txt", old_path: "old.txt" }))
        expect(inventory.gaps).toEqual(captured.gaps)
      }
    })
  }, 15_000)

  test("reports an unavailable merge base when degraded capture cannot compare revisions", async () => {
    await withPr("helper-unavailable", async call => {
      const result = await call()
      expect(result).toMatchObject({ ok: true, source: "api-bracketed", evidence: { merge_base: null, merge_base_source: null } })
      expect(result.gaps).toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNVERIFIED_GAP)
    }, { compareFails: true })
  })

  test("refuses unverified code identity and discards a moved degraded listing", async () => {
    const api: ApiFailures = { unavailable: true }
    await withPr("helper-unavailable", async call => {
      expect(await call()).toMatchObject({ ok: false, evidence: { unavailable: "code-head-unverified" } })
      Object.assign(api, { unavailable: false, moved: true })
      const result = await call()
      expect(result).toMatchObject({ ok: true, capture: null, evidence: { patch: { unavailable: "capture-failed" } }, workspace_hint: "unavailable" })
      expect(result.gaps.join(" ")).toContain("moved during capture")
    }, api)
  }, 15_000)

  test("retains frozen evidence under its own identity after the pull request moves", async () => {
    await withPr("local", async (call, fixture) => {
      const first = await call()
      expect((await call()).evidence).toEqual(first.evidence)
      fixture.moveRef()
      const moved = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "review", head_sha: fixture.moved, base_sha: fixture.base })
      expect(moved.evidence_id).not.toBe(first.evidence_id)
      expect((await call({ op: "evidence", capture: first.capture, coordinates: ["#*"] })).items.some((item: any) => item.text?.includes("changed"))).toBe(true)
    })
  }, 15_000)

  test("reused identities keep prior and current gaps and one merge-base disclosure", async () => {
    await withPr("helper-unavailable", async (call, fixture) => {
      const first = await call(), original = locateCapture(fixture.user.root, first.capture)
      if (!original.ok) throw new Error(original.reason)
      const path = join(original.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
      writeFileSync(path, JSON.stringify({ ...manifest, gaps: ["Prior capture disclosure.", MERGE_BASE_UNAVAILABLE_GAP] }))
      const repeated = await call()
      expect(repeated.capture).toBe(first.capture)
      expect([...repeated.gaps].sort()).toEqual([...first.gaps, "Prior capture disclosure."].sort())
      expect(openCapture(original.directory).manifest.gaps).toEqual(repeated.gaps)
    })
  }, 15_000)

  test("compares filtered local trees without inventing review-record deletions", async () => {
    const fixture = createLocalState("clean"), options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }
    try {
      const review = ".corvus/reviews/pr1/review.md", nested = ".corvus/tasks/topic/reviews/pr2/review.md"
      const base = commitFiles(fixture.repo, { [review]: "saved review\n", [nested]: "saved nested review\n" })
      writeFileSync(join(fixture.repo.root, "file.txt"), "B\n")
      fixture.repo.git(["add", "file.txt"])
      writeFileSync(join(fixture.repo.root, "file.txt"), "A\n")
      await withLocalEnvironment(fixture.env, async () => {
        const result = await captureEvidence({ mode: "local", name: "project", runId: "filtered", base }, options)
        if (!result.ok) throw new Error(result.reason)
        expect(result.evidence.merge_base).toBe(base)
        expect(result.totals).toMatchObject({ files: 0, reviewable_files: 0, hunks: 0 })
        const staged = inventoryEvidence({ capture: result.staged_capture! }, options)
        expect(staged.ok && staged.files.map(file => file.path)).toEqual(["file.txt"])
      })
      commitFiles(fixture.repo, { "file.txt": "B\n", [review]: "new saved review\n" })
      const oid = fixture.repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
      fixture.repo.git(["update-index", "--index-info"], { input: `100644 ${oid} 1\tconflict.txt\n` })
      await withLocalEnvironment(fixture.env, async () => {
        const result = await captureEvidence({ mode: "local", name: "project", runId: "committed", base, committed_range: true }, options)
        if (!result.ok) throw new Error(result.reason)
        const inventory = inventoryEvidence({ capture: result.capture! }, options)
        expect(inventory.ok && inventory.files).toContainEqual(expect.objectContaining({ path: review, status: "M", excluded: "review-state" }))
        expect(result.totals).toMatchObject({ files: 2, reviewable_files: 1 })
        const evidence = readEvidence({ capture: result.capture!, coordinates: ["#*"] }, options)
        expect(evidence.ok && evidence.items.every(item => item.path === "file.txt")).toBe(true)
      })
    } finally { fixture.cleanup() }
  })

  test.each(["run-area", "evidence-store"])("reports an unusable %s instead of missing objects", async failure => {
    const fixture = createLocalState("clean")
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const area = createRunArea(fixture.repo.root, "refused")
        if (failure === "run-area") writeFileSync(join(area.root, "owner.json"), "{}")
        else mkdirSync(join(area.root, "store.git"), { mode: 0o700 })
        const result = await captureEvidence({ mode: "local", name: "project", runId: "refused" }, { stateDirectory: fixture.repo.root, cwd: fixture.repo.root })
        expect(result).toMatchObject({ ok: false, reason: `${failure}-unavailable`, evidence: { unavailable: "repository-unavailable" } })
      })
    } finally { fixture.cleanup() }
  })

  test.each(["unstaged", "staged-original-disk", "unmerged"] as const)("captures the %s local view without changing its checkout", async state => {
    const fixture = createLocalState(state)
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const before = fingerprintRepository(fixture.repo.root)
        const input = { mode: "local" as const, name: "project", runId: "local", base: "HEAD" }
        const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }
        const captured = await captureEvidence(input, options)
        if (state === "unmerged") {
          expect(captured).toMatchObject({ ok: false, reason: "unmerged-index", evidence: { unavailable: "local-state-unsupported" }, paths: ["file.txt"] })
          const committed = await captureEvidence({ ...input, committed_range: true as const }, options)
          expect(committed.ok && validateEvidenceIdentity(committed.evidence).ok).toBe(true)
          expect(committed.gaps.join(" ")).toContain("Staged, unstaged and untracked changes were not captured")
        } else {
          if (!captured.ok) throw new Error(captured.reason)
          expect(validateEvidenceIdentity(captured.evidence).ok).toBe(true)
          const [disk, staged] = [captured.capture!, captured.staged_capture!].map(capture => {
            const result = readEvidence({ capture, coordinates: ["#*"] }, options)
            return result.ok && result.items.some(item => item.text?.includes("+B"))
          })
          expect({ disk, staged }).toEqual({ disk: state === "unstaged", staged: state === "staged-original-disk" })
        }
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
        expect(readMarkers(fixture.repo)).toEqual([])
      })
    } finally { fixture.cleanup() }
  })

  test("discloses distinct local and shared Git floors and permits an explicit committed range", async () => {
    const fixture = createLocalState("unstaged")
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const gitExec: GitExec = async (argv, options) => {
          if (argv.includes("--version")) return { code: 0, stdout: Buffer.from("git version 2.35.1\n"), stderr: "" }
          const result = spawnSync("git", argv, { ...options, timeout: options.timeoutMs, maxBuffer: options.maxBytes + 1024 * 1024 })
          return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
        }
        const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root, gitExec }, input = { mode: "local" as const, name: "project", runId: "old", base: "HEAD" }
        expect(await captureEvidence(input, options)).toMatchObject({ ok: false, reason: "git-unsupported", git_version: "2.35.1", git_floor: "2.29.0", local_git_floor: "2.36.0" })
        expect(await captureEvidence({ ...input, committed_range: true as const }, options)).toMatchObject({ ok: true, git_version: "2.35.1" })
      })
    } finally { fixture.cleanup() }
  })

  test("LOCAL snapshot gaps retain bounded disclosure paths in the capture and inventory", async () => {
    const fixture = createLocalState("filter")
    try { await withLocalEnvironment(fixture.env, async () => {
      commitFiles(fixture.repo, { ".gitattributes": "file.txt filter=preservation\n" })
      const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }
      const result = await captureEvidence({ mode: "local", name: "project", runId: "disclosed" }, options)
      if (!result.ok || !result.capture) throw new Error("Expected capture")
      expect(result.disclosures).toContainEqual({ kind: "filter-unverified", paths: ["file.txt"] })
      expect(result.gaps).toContain('LOCAL snapshot disclosure: filter-unverified; paths: ["file.txt"].')
      const inventory = inventoryEvidence({ capture: result.capture }, options)
      expect(inventory.ok && inventory.gaps).toEqual(result.gaps)
    }) } finally { fixture.cleanup() }
  })

  test.each([false, true])("shallow boundary-created extra bases are disclosed in a committed-range=%s capture", async committed => {
    const fixture = createBoundaryHistory()
    try {
      if (committed) {
        const oid = fixture.repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
        fixture.repo.git(["update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\tfile.txt\n100644 ${oid} 1\tfile.txt\n100644 ${oid} 2\tfile.txt\n100644 ${oid} 3\tfile.txt\n` })
      }
      const before = fingerprintRepository(fixture.repo.root)
      const result = await captureEvidence({ mode: "local", name: "project", runId: "shallow", base: fixture.base, ...(committed ? { committed_range: true as const } : {}) },
        { stateDirectory: fixture.repo.root, cwd: fixture.repo.root })
      expect(result).toMatchObject({ ok: true, evidence: { merge_base: null, patch: { unavailable: "history-shallow" } } })
      if (result.ok) expect(result.gaps).toContain("Canonical patch unavailable: history-shallow.")
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    } finally { fixture.cleanup() }
  })

  test("prunes stale unregistered run areas and reports the removed area", async () => {
    const fixture = createLocalState("clean")
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const stale = createRunArea(fixture.repo.root, "stale", { now: () => new Date(Date.now() - 8 * 24 * 60 * 60 * 1000) })
        const result = await captureEvidence({ mode: "local", name: "project", runId: "current", base: "HEAD" }, { stateDirectory: fixture.repo.root, cwd: fixture.repo.root })
        expect(result.ok && result.pruned).toContain(stale.root)
      })
    } finally { fixture.cleanup() }
  })

  test("resolves selectors, literal paths, metadata records, deletions and every coordinate error", async () => {
    const { repo, base, newTree } = createEvidenceTrees()
    repo.git(["update-ref", "refs/heads/main", repo.git(["commit-tree", newTree, "-p", base, "-m", "All kinds"]).toString().trim()])
    await withCapturedRepository(repo, base, async ({ capture }) => {
      const options = { stateDirectory: repo.root }
      const coordinates = ["modified.txt#1", "file-to-link#1-2", "deleted.txt#1:L1-999", "literal#1.txt#*", "binary.dat#*", "mode.txt#*", "empty-added.txt#*", "gitlink-change#*", "#*"]
      const result = readEvidence({ capture, coordinates }, options)
      if (!result.ok) throw new Error(result.reason)
      expect(result.errors).toEqual([])
      expect(result.items.some(item => item.kind === "binary" && item.text === undefined)).toBe(true)
      expect(result.items.some(item => item.coordinate === "deleted.txt#1:L1-999" && item.text?.includes("-deleted"))).toBe(true)
      const bad = readEvidence({ capture, coordinates: ["bad", "missing#*", ".corvus/reviews/state.json#*", "modified.txt#99", "modified.txt#2-1", "../bad#*", "with\\slash.txt#*"] }, options)
      if (!bad.ok) throw new Error(bad.reason)
      expect(new Set(bad.errors.map(error => error.error))).toEqual(new Set(COORDINATE_ERRORS.filter(error => error !== "unavailable")))
      for (const error of ["malformed", "unknown-path", "out-of-range", "reversed-range"]) expect(bad.errors.find(issue => issue.error === error)?.expected).toBeString()
      const resolved = readEvidence({ capture, coordinates: ["modified.txt#*"], resolve_only: true }, options)
      expect(resolved.ok && resolved.items.every(item => !Object.hasOwn(item, "text"))).toBe(true)
      const inventory = inventoryEvidence({ capture }, options)
      if (!inventory.ok) throw new Error(inventory.reason)
      expect(inventory.gaps.join(" ")).toContain("rename crossed the review-state boundary")
      for (const [path, status] of [["old-name.txt", "D"], ["new-name.txt", "A"], ["state-export.txt", "A"]])
        expect(inventory.files).toContainEqual(expect.objectContaining({ path, status }))
      expect(inventory.files).toContainEqual(expect.objectContaining({ path: ".corvus/moved.txt", status: "D", excluded: "review-state" }))
    })
  })

  test("retains the original path for an ordinary rename without a review-state boundary crossing", async () => {
    const repo = createFixtureRepository({ files: { "old-name.txt": "ordinary rename\n" } }), base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "old-name.txt": null, "new-name.txt": "ordinary rename\n" })
    await withCapturedRepository(repo, base, async ({ capture, call }) => {
      const renamed = { path: "new-name.txt", old_path: "old-name.txt", status: "R", kind: "rename-only" }
      expect(await call({ op: "evidence", capture, coordinates: ["new-name.txt#*"] })).toMatchObject({ ok: true, complete: true, errors: [], items: [renamed] })
      expect(await call({ op: "inventory", capture })).toMatchObject({ ok: true, complete: true, files: [renamed] })
    })
  })

  test("side slices retain only their side's changed and context lines", async () => {
    const repo = createFixtureRepository({ files: { "mixed.txt": "a\nb\nold 1\nold 2\nc\n", "deleted.txt": "removed\n" } }), base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "mixed.txt": "a\nb\nnew 1\nc\n", "deleted.txt": null, "added.txt": "new\n" })
    await withCapturedRepository(repo, base, async ({ capture, call }) => {
      for (const [coordinate, text] of [
        ["mixed.txt#1:L1-999", " a\n b\n-old 1\n-old 2\n c\n"], ["mixed.txt#1:R1-999", " a\n b\n+new 1\n c\n"],
        ["mixed.txt#1:L4-4", "-old 2\n"], ["mixed.txt#1:R3-3", "+new 1\n"], ["deleted.txt#1:L1-1", "-removed\n"], ["added.txt#1:R1-1", "+new\n"],
      ]) expect(await call({ op: "evidence", capture, coordinates: [coordinate] })).toMatchObject({ ok: true, complete: true, errors: [], items: [{ text }] })
      for (const coordinate of ["deleted.txt#1:R1-1", "added.txt#1:L1-1"]) {
        expect(await call({ op: "evidence", capture, coordinates: [coordinate] })).toMatchObject({ ok: true, items: [], errors: [{ error: "out-of-range" }] })
      }
    })
  })

  test("pages whole scope byte for byte, reports long lines and binds cursors", async () => {
    const fixture = createLocalState("clean")
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const area = createRunArea(fixture.repo.root, "large"), options = { stateDirectory: fixture.repo.root }
        const head = "a".repeat(40), base = "b".repeat(40), longestPath = "x".repeat(1024)
        const save = async (items: RawPrFileRecord[]) => {
          const captureId = newCaptureId(area), api = { heads: async () => ({ ok: true as const, head, base }), files: async () => ({ complete: true, items }) }
          const result = await captureApiBracketed({ api, expected: { head, base }, directory: captureDirectory(area, captureId), captureId, ceilingBytes: 1024 * 1024, gaps: [] })
          expect(result.ok).toBe(true)
          return captureId
        }
        const added = (filename: string, patch?: string): RawPrFileRecord => ({ filename, status: "added", additions: 1, deletions: 0, patch })
        const patch = `@@ -0,0 +1,6000 @@\n${"+line with text 😀\n".repeat(6000)}`
        const files = Array.from({ length: 700 }, (_, n) => added(`file-${n}.txt`, "@@ -0,0 +1 @@\n+text\n"))
        files.push(added(longestPath, "@@ -0,0 +1 @@\n+text\n"), added("large.txt", patch), added("long.txt", `@@ -0,0 +1 @@\n+${"x".repeat(40000)}\n`), added("missing.txt"))
        const id = await save(files), other = await save(files.slice(0, 1))
        const longest = JSON.parse(await createPrExecutor(options)({ op: "evidence", capture: id, coordinates: [`${longestPath}#*`] }))
        expect(longest).toMatchObject({ ok: true, complete: true, errors: [], items: [{ path: longestPath }] })
        let next: string | undefined, pages = 0, text = "", unavailable = false
        do {
          const page = readEvidence({ capture: id, coordinates: ["#*"], cursor: next }, options)
          if (!page.ok) throw new Error(page.reason)
          expect(Buffer.byteLength(JSON.stringify({ ...page, api_calls: 0 }))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
          text += page.items.filter(item => item.path === "large.txt").map(item => item.text ?? "").join("")
          unavailable ||= page.items.some(item => item.path === "long.txt" && item.unavailable === "line-exceeds-limit")
          next = page.next; pages++
          if (pages === 1) {
            for (const mismatch of [{ capture: other }, { coordinates: ["large.txt#*"] }, { resolve_only: true }]) {
              expect(readEvidence({ capture: id, coordinates: ["#*"], cursor: next, ...mismatch }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
            }
            expect(inventoryEvidence({ capture: id, cursor: next }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
          }
        } while (next)
        expect(pages).toBeGreaterThan(3)
        expect(text).toBe(patch)
        expect(unavailable).toBe(true)
        const missing = readEvidence({ capture: id, coordinates: ["missing.txt#*"] }, options)
        expect(missing.ok && missing.errors).toEqual([{ coordinate: "missing.txt#*", error: "unavailable", reason: "patch-omitted" }])
        const listed: unknown[] = []
        do {
          const page = inventoryEvidence({ capture: id, cursor: next }, options)
          if (!page.ok) throw new Error(page.reason)
          expect(Buffer.byteLength(JSON.stringify({ ...page, api_calls: 0 }))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
          listed.push(...page.files.map(file => file.path)); next = page.next
        } while (next)
        expect(listed.sort()).toEqual(files.map(file => file.filename).sort())
        expect(readEvidence({ capture: "foreign", coordinates: ["#*"] }, options)).toEqual({ ok: false, reason: "capture-unknown" })
        expect(inventoryEvidence({ capture: newCaptureId(area) }, options)).toEqual({ ok: false, reason: "capture-unavailable" })
        releaseRunArea(fixture.repo.root, "large")
        expect(inventoryEvidence({ capture: id }, options)).toEqual({ ok: false, reason: "capture-released" })
      })
    } finally { fixture.cleanup() }
  })

  test("a paused reader finishes with unchanged pages after its cached layout is evicted", async () => {
    const files = (text: string) => Object.fromEntries(Array.from({ length: 140 }, (_, index) => [`file-${index}.txt`, text]))
    const repo = createFixtureRepository({ files: files("before\n") }), base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { ...files("after\n"), "large.txt": "entry\n".repeat(20_000) })
    await withCapturedRepository(repo, base, async ({ capture }) => {
      const options = { stateDirectory: repo.root, agent: "pr-code-reviewer" }, coordinates = ["#*"], located = locateCapture(repo.root, capture)
      if (!located.ok) throw new Error(located.reason)
      const read = (sessionId: string, page: number) => readEvidence({ capture, coordinates, unit: sessionId, page }, { ...options, sessionId })
      const first = read("paused", 1), layouts = join(located.area.root, "layouts"), [paused] = readdirSync(layouts)
      if (!first.ok) throw new Error(first.reason)
      expect(first.pages).toBeGreaterThan(1)
      const rest = Array.from({ length: first.pages - 1 }, (_, index) => index + 2), reference = rest.map(page => read("reference", page))
      for (let index = 0; index < 130; index++) expect(readEvidence({ capture, coordinates: [`file-${index}.txt#*`] }, options).ok).toBe(true)
      expect(readdirSync(layouts)).not.toContain(paused)
      expect(rest.map(page => read("paused", page))).toEqual(reference)
      const covered = coverageEvidence({ units: [{ unit: "paused", session: "paused", assigned: [{ capture, coordinates }] }] }, options)
      expect(covered.ok && covered.summary.units[0].status).toBe("covered")
    })
  })

  test("a single oversized request is explicit without disabling others", async () => {
    const repo = createFixtureRepository(), base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { "file.txt": "changed\n", "large.txt": `${"x".repeat(2000)}\n`.repeat(1400) })
    await withCapturedRepository(repo, base, async ({ capture }) => {
      const read = (coordinates: string[]) => readEvidence({ capture, coordinates }, { stateDirectory: repo.root })
      expect(read(Array(50).fill("large.txt#*"))).toEqual({ ok: false, reason: "evidence-layout-limit" })
      expect(read(["file.txt#*"]).ok).toBe(true)
    })
  }, 60_000)

  test("rejects malformed controls before I/O and requires host state ownership", async () => {
    const executor = createPrExecutor({ exec: async () => { throw new Error("Unexpected API call") } })
    for (const extra of [{ coordinates: [] }, { coordinates: ["#*", ""] }, { coordinates: ["#*", "x".repeat(EVIDENCE_COORDINATE_MAX_LENGTH + 1)] }, { coordinates: ["#*"], resolve_only: "yes" }, { coordinates: Array(51).fill("#*") }]) {
      const result = JSON.parse(await executor({ op: "evidence", capture: "capture", ...extra }))
      expect(result).toMatchObject({ ok: false, api_calls: 0 })
      if (!Object.hasOwn(extra, "resolve_only")) expect(result.reason).toBe("invalid-input:coordinates")
    }
    expect(await captureEvidence({ mode: "local", name: "project", runId: "run" }, {})).toMatchObject({ ok: false, reason: "state-directory-unavailable" })
    for (const extra of [{ head_sha: "A".repeat(40) }, { base_sha: "x" }, { runId: " " }, { arbitrary: true }]) {
      const result = JSON.parse(await executor({ op: "capture", owner: "example", name: "project", pr: 1, runId: "run", head_sha: "a".repeat(40), base_sha: "b".repeat(40), ...extra }))
      expect(result).toMatchObject({ ok: false, api_calls: 0 })
    }
  })
})
