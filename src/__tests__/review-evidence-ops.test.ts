import { describe, expect, test } from "bun:test"
import { spawnSync } from "node:child_process"
import { createHash } from "node:crypto"
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, statSync, writeFileSync } from "node:fs"
import { syncBuiltinESMExports } from "node:module"
import { join } from "node:path"
import { captureEvidence, digest, EVIDENCE_COORDINATE_MAX_LENGTH, EVIDENCE_LAYOUT_DISK_MAX_BYTES, EVIDENCE_LAYOUT_MAX_REQUESTS, EVIDENCE_RESPONSE_MAX_BYTES, inventoryEvidence, readEvidence, type EvidenceOptions, type EvidenceSuccess } from "../review-evidence-ops"
import { coverageEvidence } from "../review-evidence-coverage"
import { captureApiBracketed, captureTrees, openCapture } from "../review-evidence-capture"
import { MERGE_BASE_UNAVAILABLE_GAP, MERGE_BASE_UNVERIFIED_GAP } from "../review-evidence-acquire"
import { COORDINATE_ERRORS } from "../review-evidence-coordinates"
import { isMergeBaseUniquenessUnverified, validateEvidenceIdentity } from "../review-evidence-identity"
import { createGitRunner, type GitExec } from "../review-git"
import { createPrExecutor, type PrExec } from "../review-pr"
import { captureDirectory, createRunArea, locateCapture, newCaptureId, openEvidenceStore, releaseRunArea } from "../review-run-area"
import { createEvidenceTrees } from "./fixtures/review-evidence-trees"
import { definedEnvironment } from "./fixtures/review-git-environment"
import { createLocalState, withLocalEnvironment } from "./fixtures/review-local-states"
import { createAcquisitionHarness, createPrRemoteFixture, FETCH_URL, type RemoteFixture, type TransportMode } from "./fixtures/review-pr-remotes"
import { commitFiles, createFixtureRepository, diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { createBoundaryHistory } from "./fixtures/review-shallow-history"

function apiExec(fixture: RemoteFixture, options: { moved?: boolean; compareFails?: boolean } = {}): PrExec {
  return async argv => {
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

async function withPr(mode: TransportMode | "local", verify: (call: (input: object) => Promise<any>, fixture: RemoteFixture, calls: { argv: string[] }[]) => Promise<void>, options: { compareFails?: boolean } = {}) {
  const fixture = createPrRemoteFixture("linear", { allObjects: mode === "local", shallow: mode === "refuse-full" })
  try {
    fixture.user.git(["remote", "add", "upstream", FETCH_URL])
    await withTemporaryDirectory(async directory => {
      const harness = await createAcquisitionHarness(fixture, directory, { mode: mode === "local" ? "normal" : mode })
      await withLocalEnvironment(harness.env, async () => {
        const before = fingerprintRepository(fixture.user.root)
        const gitExec: GitExec = async (argv, options) => harness.runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes })
        const executor = createPrExecutor({ stateDirectory: fixture.user.root, cwd: fixture.user.root, gitExec, exec: apiExec(fixture, options) })
        await verify(async input => JSON.parse(await executor(input)), fixture, harness.productionCalls)
        expect(diffFingerprints(before, fingerprintRepository(fixture.user.root), { objectMtimes: "ignore" })).toEqual([])
        expect(readMarkers(fixture.user)).toEqual([])
      })
    })
  } finally { fixture.cleanup() }
}

async function withFrozen(verify: (capture: string, stateDirectory: string, manifest: ReturnType<typeof openCapture>["manifest"]) => Promise<void>) {
  const fixture = createEvidenceTrees()
  try {
    await withTemporaryDirectory(async directory => {
      await withLocalEnvironment({ ...process.env, XDG_CACHE_HOME: directory }, async () => {
        const area = createRunArea(fixture.repo.root, "frozen"), runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
        const id = newCaptureId(area)
        const result = await captureTrees({ runner, profile: store.read, base: fixture.oldTree, head: fixture.newTree, directory: captureDirectory(area, id), captureId: id, ceilingBytes: 1024 * 1024 })
        expect(result.ok).toBe(true)
        if (!result.ok) throw new Error(result.reason)
        await verify(id, fixture.repo.root, result.manifest)
      })
    })
  } finally { fixture.repo.cleanup() }
}

describe("revision-bound evidence operations", () => {
  for (const mode of ["local", "normal", "refuse-head", "refuse-full", "helper-unavailable", "old-git"] as const) {
    test(`captures admitted revisions through ${mode} object availability`, async () => {
      await withPr(mode, async (call, fixture, calls) => {
        const before = calls.length
        const captured = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "review", head_sha: fixture.head, base_sha: fixture.base })
        expect(captured.ok).toBe(true)
        expect(validateEvidenceIdentity(captured.evidence)).toMatchObject({ ok: true })
        expect(captured.evidence).toMatchObject({ observed_head: fixture.head, code_head: fixture.head, requested_base: fixture.base })
        expect(captured.gaps.includes(MERGE_BASE_UNVERIFIED_GAP)).toBe(isMergeBaseUniquenessUnverified(captured.evidence))
        expect(calls.slice(before).filter(call => call.argv.includes("--version"))).toHaveLength(1)
        expect(captured.source).toBe(["helper-unavailable", "old-git"].includes(mode) ? "api-bracketed" : "git-objects")
        if (mode === "refuse-full") {
          expect(captured.evidence.merge_base_source).toBe("api-compare")
          expect(captured.gaps.some((gap: string) => gap.includes("uniqueness is unverified"))).toBe(true)
        }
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
  }

  test("reports an unavailable merge base when degraded capture cannot compare revisions", async () => {
    await withPr("helper-unavailable", async (call, fixture) => {
      const result = await call({ op: "capture", owner: "example", name: "project", pr: 1, runId: "unavailable-base", head_sha: fixture.head, base_sha: fixture.base })
      expect(result).toMatchObject({ ok: true, source: "api-bracketed", evidence: { merge_base: null, merge_base_source: null } })
      expect(result.gaps).toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect((await call({ op: "inventory", capture: result.capture })).gaps).toEqual(result.gaps)
    }, { compareFails: true })
  })

  test.each([{ name: "selected", compareFails: false }, { name: "unavailable", compareFails: true }])("reconciles reused manifest disclosures with the $name merge base", async ({ compareFails }) => {
    await withPr("helper-unavailable", async (call, fixture) => {
      const input = { op: "capture", owner: "example", name: "project", pr: 1, runId: "reused-disclosure", head_sha: fixture.head, base_sha: fixture.base }
      const first = await call(input), located = locateCapture(fixture.user.root, first.capture)
      expect(located.ok).toBe(true)
      if (!located.ok) return
      const path = join(located.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
      manifest.gaps = manifest.gaps.filter((gap: string) => ![MERGE_BASE_UNVERIFIED_GAP, MERGE_BASE_UNAVAILABLE_GAP].includes(gap))
      manifest.gaps.push(compareFails ? MERGE_BASE_UNVERIFIED_GAP : MERGE_BASE_UNAVAILABLE_GAP)
      writeFileSync(path, JSON.stringify(manifest))
      const repeated = await call(input)
      expect(repeated.evidence_id).toBe(first.evidence_id)
      expect(repeated.capture).toBe(first.capture)
      expect(repeated.gaps.includes(MERGE_BASE_UNVERIFIED_GAP)).toBe(isMergeBaseUniquenessUnverified(repeated.evidence))
      expect(repeated.gaps.includes(MERGE_BASE_UNAVAILABLE_GAP)).toBe(compareFails)
      expect((await call({ op: "inventory", capture: repeated.capture })).gaps).toEqual(repeated.gaps)
      expect(openCapture(located.directory).manifest.gaps).toEqual(repeated.gaps)
    }, { compareFails })
  }, 15_000)

  test("refuses unverified code identity and discards a moved degraded listing", async () => {
    const fixture = createPrRemoteFixture()
    try {
      await withTemporaryDirectory(async directory => {
        const harness = await createAcquisitionHarness(fixture, directory, { mode: "helper-unavailable", noLocal: true })
        await withLocalEnvironment(harness.env, async () => {
          const gitExec: GitExec = async (argv, options) => harness.runner.run({ cwd: options.cwd, env: definedEnvironment(options.env) }, argv, { input: options.input, maxBytes: options.maxBytes })
          const input = { op: "capture", owner: "example", name: "project", pr: 1, runId: "unavailable", head_sha: fixture.head, base_sha: fixture.base }
          const unavailable = createPrExecutor({ cwd: directory, stateDirectory: directory, gitExec, exec: async () => ({ code: 1, stdout: "", stderr: "HTTP 404" }) })
          expect(JSON.parse(await unavailable(input))).toMatchObject({ ok: false, evidence: { unavailable: "code-head-unverified" } })
          const moved = createPrExecutor({ cwd: directory, stateDirectory: directory, gitExec, exec: apiExec(fixture, { moved: true }) })
          const result = JSON.parse(await moved({ ...input, runId: "moved" }))
          expect(result).toMatchObject({ ok: true, capture: null, evidence: { patch: { unavailable: "capture-failed" } }, workspace_hint: "unavailable" })
          expect(result.gaps.join(" ")).toContain("moved during capture")
        })
      })
    } finally { fixture.cleanup() }
  }, 15_000)

  test("reuses the identity for unchanged inputs and retains frozen evidence after movement", async () => {
    await withPr("local", async (call, fixture) => {
      const input = { op: "capture", owner: "example", name: "project", pr: 1, runId: "review", head_sha: fixture.head, base_sha: fixture.base }
      const first = await call(input), repeated = await call(input)
      expect(repeated.evidence).toEqual(first.evidence)
      fixture.moveRef()
      const moved = await call({ ...input, head_sha: fixture.moved })
      expect(moved.evidence_id).not.toBe(first.evidence_id)
      expect((await call({ op: "evidence", capture: first.capture, coordinates: ["#*"] })).items.some((item: any) => item.text?.includes("changed"))).toBe(true)
    })
  }, 15_000)

  test("reused identities keep current capture gaps alongside prior disclosures", async () => {
    await withPr("helper-unavailable", async (call, fixture) => {
      const input = { op: "capture", owner: "example", name: "project", pr: 1, runId: "review", head_sha: fixture.head, base_sha: fixture.base }
      const first = await call(input)
      expect(first.gaps.length).toBeGreaterThan(0)
      const original = locateCapture(fixture.user.root, first.capture)
      if (!original.ok) throw new Error(original.reason)
      const path = join(original.directory, "manifest.json"), manifest = JSON.parse(readFileSync(path, "utf8"))
      manifest.gaps = ["Prior capture disclosure."]
      writeFileSync(path, JSON.stringify(manifest))
      const repeated = await call(input)
      expect(repeated.capture).toBe(first.capture)
      const located = locateCapture(fixture.user.root, repeated.capture)
      expect(located.ok && openCapture(located.directory).manifest.gaps).toEqual(repeated.gaps)
      expect(repeated.gaps).toContain("Prior capture disclosure.")
      for (const gap of first.gaps) expect(repeated.gaps).toContain(gap)
    })
  }, 15_000)

  test("compares filtered local trees without inventing review-record deletions", async () => {
    const fixture = createLocalState("clean")
    try {
      const review = ".corvus/reviews/pr1/review.md", nested = ".corvus/tasks/topic/reviews/pr2/review.md"
      const base = commitFiles(fixture.repo, { [review]: "saved review\n", [nested]: "saved nested review\n" })
      writeFileSync(join(fixture.repo.root, "file.txt"), "B\n"); fixture.repo.git(["add", "file.txt"])
      writeFileSync(join(fixture.repo.root, "file.txt"), "A\n")
      await withLocalEnvironment(fixture.env, async () => {
        const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }, before = fingerprintRepository(fixture.repo.root)
        const result = await captureEvidence({ mode: "local", name: "project", runId: "filtered", base }, options)
        expect(result.ok).toBe(true)
        if (!result.ok) return
        expect(result.evidence.merge_base).toBe(base)
        expect(result.totals).toMatchObject({ files: 0, reviewable_files: 0, hunks: 0 })
        expect(result.staged_capture).toBeDefined()
        for (const capture of [result.capture!, result.staged_capture!]) {
          const inventory = inventoryEvidence({ capture }, options)
          expect(inventory.ok && inventory.files.every(file => !String(file.path).startsWith(".corvus/"))).toBe(true)
        }
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      })
      commitFiles(fixture.repo, { "file.txt": "B\n", [review]: "new saved review\n" })
      const oid = fixture.repo.git(["rev-parse", "HEAD:file.txt"]).toString().trim()
      fixture.repo.git(["update-index", "--index-info"], { input: `0 ${"0".repeat(40)}\tfile.txt\n100644 ${oid} 1\tfile.txt\n100644 ${oid} 2\tfile.txt\n100644 ${oid} 3\tfile.txt\n` })
      await withLocalEnvironment(fixture.env, async () => {
        const options = { stateDirectory: fixture.repo.root, cwd: fixture.repo.root }
        const result = await captureEvidence({ mode: "local", name: "project", runId: "committed", base, committed_range: true }, options)
        expect(result.ok).toBe(true)
        if (!result.ok) return
        const inventory = inventoryEvidence({ capture: result.capture! }, options)
        expect(inventory.ok && inventory.files).toContainEqual(expect.objectContaining({ path: review, status: "M", excluded: "review-state" }))
        expect(result.totals).toMatchObject({ files: 2, reviewable_files: 1 })
        const evidence = readEvidence({ capture: result.capture!, coordinates: ["#*"] }, options)
        expect(evidence.ok && evidence.items.every(item => item.path === "file.txt")).toBe(true)
      })
    } finally { fixture.cleanup() }
  })

  test.each(["unowned", "creation", "store"])("reports a specific %s storage failure instead of missing objects", async failure => {
    const fixture = createLocalState("clean")
    try {
      const env = { ...fixture.env }
      if (failure === "creation") env.XDG_CACHE_HOME = join(fixture.repo.root, "file.txt")
      else {
        const area = createRunArea(fixture.repo.root, "refused", { env })
        if (failure === "unowned") writeFileSync(join(area.root, "owner.json"), "{}")
        else mkdirSync(join(area.root, "store.git"), { mode: 0o700 })
      }
      await withLocalEnvironment(env, async () => {
        const result = await captureEvidence({ mode: "local", name: "project", runId: "refused" }, { stateDirectory: fixture.repo.root, cwd: fixture.repo.root })
        expect(result).toMatchObject({ ok: false, reason: failure === "store" ? "evidence-store-unavailable" : "run-area-unavailable", evidence: { unavailable: "repository-unavailable" } })
      })
    } finally { fixture.cleanup() }
  })

  for (const state of ["clean", "unstaged", "untracked", "staged-and-disk", "staged-original-disk", "unmerged"] as const) {
    test(`captures the ${state} local view without changing its checkout`, async () => {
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
            expect(committed.ok).toBe(true)
            if (committed.ok) {
              expect(validateEvidenceIdentity(committed.evidence).ok).toBe(true)
              expect(committed.gaps.join(" ")).toContain("Staged, unstaged and untracked changes were not captured")
              expect(committed.evidence.local_snapshot!.index_tree).toBe(committed.evidence.local_snapshot!.worktree_tree)
            }
          } else {
            expect(captured.ok).toBe(true)
            if (captured.ok) {
              expect(validateEvidenceIdentity(captured.evidence).ok).toBe(true)
              expect(!!captured.staged_capture).toBe(["unstaged", "untracked", "staged-original-disk"].includes(state))
              if (state === "staged-original-disk") {
                expect(captured.totals.files).toBe(0)
                const staged = readEvidence({ capture: captured.staged_capture!, coordinates: ["#*"] }, options)
                expect(staged.ok && staged.items.some(item => item.text?.includes("+B"))).toBe(true)
              }
            }
          }
          expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
          expect(readMarkers(fixture.repo)).toEqual([])
        })
      } finally { fixture.cleanup() }
    })
  }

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
    await withFrozen(async (capture, stateDirectory, manifest) => {
      const options = { stateDirectory }
      expect(manifest.rename_detection).toBe("disabled")
      expect(manifest.gaps.join(" ")).toContain("rename crossed the review-state boundary")
      const coordinates = ["modified.txt#1", "file-to-link#1-2", "deleted.txt#1:L1-999", "modified.txt#1:R1-999", "literal#1.txt#*", "binary.dat#*", "mode.txt#*", "new-name.txt#*", "empty-added.txt#*", "gitlink-change#*", "#*"]
      const result = readEvidence({ capture, coordinates }, options)
      expect(result.ok).toBe(true)
      if (result.ok) {
        expect(result.items.some(item => item.kind === "binary" && item.text === undefined)).toBe(true)
        expect(result.items.every(item => item.old_path === undefined)).toBe(true)
        expect(result.items.some(item => item.coordinate === "deleted.txt#1:L1-999" && item.text?.includes("-"))).toBe(true)
      }
      const bad = readEvidence({ capture, coordinates: ["bad", "missing#*", ".corvus/reviews/state.json#*", "modified.txt#99", "modified.txt#2-1", "../bad#*", "with\\slash.txt#*"] }, options)
      expect(bad.ok).toBe(true)
      if (bad.ok) {
        expect(new Set(bad.errors.map(error => error.error))).toEqual(new Set(COORDINATE_ERRORS.filter(error => error !== "unavailable")))
        expect(bad.errors[0]).toEqual({ coordinate: "bad", error: "malformed", expected: "path#n | path#a-b | path#* | path#n:L<a>-<b> | path#n:R<a>-<b> | #*; split at last #; positive safe decimals, no leading zeros" })
        for (const error of ["unknown-path", "out-of-range", "reversed-range"]) expect(bad.errors.find(issue => issue.error === error)?.expected).toBeString()
      }
      const resolved = readEvidence({ capture, coordinates: ["modified.txt#*"], resolve_only: true }, options)
      expect(resolved.ok && resolved.items.every(item => !Object.hasOwn(item, "text"))).toBe(true)
      const inventory = inventoryEvidence({ capture }, options)
      expect(inventory.ok && inventory.files.some(file => file.excluded === "review-state")).toBe(true)
      if (!inventory.ok) throw new Error(inventory.reason)
      expect(inventory.gaps).toEqual(manifest.gaps)
      for (const [path, status] of [["old-name.txt", "D"], ["new-name.txt", "A"], ["state-export.txt", "A"]])
        expect(inventory.files).toContainEqual(expect.objectContaining({ path, status }))
      expect(inventory.files).toContainEqual(expect.objectContaining({ path: ".corvus/moved.txt", status: "D", excluded: "review-state" }))
      expect(inventory.files.every(file => file.old_path === undefined)).toBe(true)
    })
  })

  test("retains the original path for an ordinary rename without a review-state boundary crossing", async () => {
    const repo = createFixtureRepository({ files: { "old-name.txt": "ordinary rename\n" } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const head = commitFiles(repo, { "old-name.txt": null, "new-name.txt": "ordinary rename\n" })
      await withTemporaryDirectory(async directory => {
        await withLocalEnvironment({ ...process.env, XDG_CACHE_HOME: directory }, async () => {
          const area = createRunArea(repo.root, "ordinary"), runner = createGitRunner()
          const store = await openEvidenceStore(area, runner, { commonDir: join(repo.root, ".git") }), id = newCaptureId(area)
          const captured = await captureTrees({ runner, profile: store.read, base, head, directory: captureDirectory(area, id), captureId: id, ceilingBytes: 4096 })
          expect(captured.ok).toBe(true)
          if (!captured.ok) throw new Error(captured.reason)
          expect(captured.manifest.rename_detection).toBe("complete")
          expect(captured.manifest.gaps).toEqual([])
          const options = { stateDirectory: repo.root }
          const result = readEvidence({ capture: id, coordinates: ["new-name.txt#*"] }, options)
          expect(result).toMatchObject({ ok: true, complete: true, errors: [], items: [expect.objectContaining({ path: "new-name.txt", old_path: "old-name.txt", status: "R", kind: "rename-only" })] })
          const inventory = inventoryEvidence({ capture: id }, options)
          expect(inventory).toMatchObject({ ok: true, complete: true, gaps: [], files: [expect.objectContaining({ path: "new-name.txt", old_path: "old-name.txt", status: "R" })] })
        })
      })
    } finally { repo.cleanup() }
  })

  test("side slices retain only their side's changed and context lines in mixed and single-side hunks", async () => {
    const baseLines = Array.from({ length: 45 }, (_, n) => `unchanged ${n + 1}`), nextLines = [...baseLines]
    nextLines.splice(10, 20, ...Array.from({ length: 25 }, (_, n) => `replacement ${n + 1}`))
    const repo = createFixtureRepository({ files: { "mixed.txt": baseLines.join("\n") + "\n", "deleted.txt": "removed 1\nremoved 2\nremoved 3\n" } })
    try {
      const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
      commitFiles(repo, { "mixed.txt": nextLines.join("\n") + "\n", "deleted.txt": null, "added.txt": "new 1\nnew 2\nnew 3\n" })
      await withTemporaryDirectory(async directory => withLocalEnvironment({ ...process.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
        const executor = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root })
        const captured = JSON.parse(await executor({ op: "capture", mode: "local", name: "project", runId: "side-slices", base }))
        expect(captured.ok).toBe(true)
        const expected = { "mixed.txt": [20, 25, 6], "deleted.txt": [3, 0, 0], "added.txt": [0, 3, 0] }
        for (const [path, counts] of Object.entries(expected)) for (const selector of ["1", "1:L1-999", "1:R1-999"]) {
          const result = JSON.parse(await executor({ op: "evidence", capture: captured.capture, coordinates: [`${path}#${selector}`] }))
          expect(result).toMatchObject({ ok: true, complete: true })
          if (path === "deleted.txt" && selector.includes(":R") || path === "added.txt" && selector.includes(":L")) {
            expect(result).toMatchObject({ items: [], errors: [expect.objectContaining({ error: "out-of-range" })] })
            continue
          }
          expect(result.errors).toEqual([])
          const lines: string[] = result.items.flatMap((item: { text: string }) => item.text.split("\n"))
          expect([lines.filter(line => line.startsWith("-")).length, lines.filter(line => line.startsWith("+")).length, lines.filter(line => line.startsWith(" ")).length])
            .toEqual([selector.includes(":R") ? 0 : counts[0], selector.includes(":L") ? 0 : counts[1], counts[2]])
          if (path === "mixed.txt" && selector !== "1") expect(result.items[0].slice).toEqual({ side: selector.includes(":L") ? "L" : "R", start: 8, end: selector.includes(":L") ? 33 : 38 })
        }
        for (const [coordinate, prefix, count] of [["mixed.txt#1:L11-30", "-", 20], ["mixed.txt#1:R11-35", "+", 25], ["mixed.txt#1:L8-10", " ", 3], ["mixed.txt#1:R8-10", " ", 3]] as const) {
          const result = JSON.parse(await executor({ op: "evidence", capture: captured.capture, coordinates: [coordinate] }))
          expect(result).toMatchObject({ ok: true, complete: true, errors: [] })
          const lines: string[] = result.items.flatMap((item: { text: string }) => item.text.trimEnd().split("\n"))
          expect(lines).toHaveLength(count)
          expect(lines.every(line => line.startsWith(prefix))).toBe(true)
        }
      }))
    } finally { repo.cleanup() }
  })

  test("pages whole scope, splits oversized hunks, reports long lines and binds cursors", async () => {
    const fixture = createLocalState("clean")
    try {
      await withLocalEnvironment(fixture.env, async () => {
        const area = createRunArea(fixture.repo.root, "large"), id = newCaptureId(area), head = "a".repeat(40), base = "b".repeat(40)
        const patch = `@@ -0,0 +1,6000 @@\n${"+line with text 😀\n".repeat(6000)}`
        const files = Array.from({ length: 700 }, (_, n) => ({ filename: `file-${n}.txt`, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+text\n" }))
        const longestPath = "x".repeat(1024)
        files.push({ filename: longestPath, status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+text\n" })
        files.push({ filename: "large.txt", status: "added", additions: 6000, deletions: 0, patch }, { filename: "long.txt", status: "added", additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+${"x".repeat(40000)}\n` })
        files.push({ filename: "missing.txt", status: "added", additions: 1, deletions: 0, patch: undefined as unknown as string })
        const result = await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: files }) }, expected: { head, base }, directory: captureDirectory(area, id), captureId: id, ceilingBytes: 1024 * 1024, gaps: [] })
        expect(result.ok).toBe(true)
        const options = { stateDirectory: fixture.repo.root }
        const executor = createPrExecutor(options)
        const longest = JSON.parse(await executor({ op: "evidence", capture: id, coordinates: [`${longestPath}#*`] }))
        expect(longest).toMatchObject({ ok: true, complete: true, errors: [], items: [expect.objectContaining({ path: longestPath })] })
        const mutable = require("node:fs") as typeof import("node:fs"), original = { open: mutable.openSync, close: mutable.closeSync, read: mutable.readSync, file: mutable.readFileSync }
        const descriptors = new Map<number, string>(), patchPath = join(captureDirectory(area, id), "patch")
        let pageReadBytes = 0
        mutable.openSync = ((...args: Parameters<typeof mutable.openSync>) => { const fd = original.open(...args); descriptors.set(fd, String(args[0])); return fd }) as typeof mutable.openSync
        mutable.closeSync = fd => { descriptors.delete(fd); original.close(fd) }
        mutable.readSync = ((...args: Parameters<typeof mutable.readSync>) => { const length = original.read(...args); if (descriptors.get(args[0]) === patchPath) pageReadBytes += length; return length }) as typeof mutable.readSync
        mutable.readFileSync = ((...args: Parameters<typeof mutable.readFileSync>) => {
          const bytes = original.file(...args)
          if (String(args[0]) === patchPath || typeof args[0] === "number" && descriptors.get(args[0]) === patchPath) pageReadBytes += Buffer.byteLength(bytes)
          return bytes
        }) as typeof mutable.readFileSync
        syncBuiltinESMExports()
        let next: string | undefined, pages = 0, text = "", unavailable = false
        try { do {
          const page = readEvidence({ capture: id, coordinates: ["#*"], cursor: next }, options)
          expect(page.ok).toBe(true)
          if (!page.ok) break
          expect(Buffer.byteLength(JSON.stringify({ ...page, api_calls: 0 }))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
          text += page.items.filter(item => item.path === "large.txt").map(item => item.text ?? "").join("")
          unavailable ||= page.items.some(item => item.path === "long.txt" && item.unavailable === "line-exceeds-limit")
          if (page.next) {
            expect(readEvidence({ capture: id, coordinates: ["large.txt#*"], cursor: page.next }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
            expect(readEvidence({ capture: id, coordinates: ["#*"], resolve_only: true, cursor: page.next }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
            expect(inventoryEvidence({ capture: id, cursor: page.next }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
          }
          next = page.next; pages++
        } while (next && pages < 100) } finally {
          mutable.openSync = original.open; mutable.closeSync = original.close; mutable.readSync = original.read; mutable.readFileSync = original.file
          syncBuiltinESMExports()
        }
        expect(pageReadBytes).toBeLessThan(result.ok ? result.manifest.bytes * 4 : 0)
        expect(next).toBeUndefined()
        expect(pages).toBeGreaterThan(3)
        expect(text).toBe(patch)
        expect(unavailable).toBe(true)
        let sliced = "", sliceNext: string | undefined, slicePages = 0
        do {
          const page = readEvidence({ capture: id, coordinates: ["large.txt#1:R1-6000"], cursor: sliceNext }, options)
          expect(page.ok).toBe(true)
          if (!page.ok) break
          sliced += page.items.map(item => item.text ?? "").join("")
          sliceNext = page.next; slicePages++
        } while (sliceNext && slicePages < 100)
        expect(sliceNext).toBeUndefined()
        expect(slicePages).toBeGreaterThan(1)
        expect(sliced).toBe(patch.slice(patch.indexOf("\n") + 1))
        const missing = readEvidence({ capture: id, coordinates: ["missing.txt#*"] }, options)
        expect(missing.ok && missing.errors).toEqual([{ coordinate: "missing.txt#*", error: "unavailable", reason: "patch-omitted" }])
        let inventoryNext: string | undefined, count = 0, inventoryPages = 0
        do {
          const page = inventoryEvidence({ capture: id, cursor: inventoryNext }, options)
          expect(page.ok).toBe(true)
          if (!page.ok) break
          expect(Buffer.byteLength(JSON.stringify({ ...page, api_calls: 0 }))).toBeLessThanOrEqual(EVIDENCE_RESPONSE_MAX_BYTES)
          count += page.files.length; inventoryNext = page.next; inventoryPages++
        } while (inventoryNext)
        expect(count).toBe(files.length)
        expect(inventoryPages).toBeGreaterThan(1)
        expect(readEvidence({ capture: "foreign", coordinates: ["#*"] }, options)).toEqual({ ok: false, reason: "capture-unknown" })
        const badId = newCaptureId(area)
        expect(inventoryEvidence({ capture: badId }, options)).toEqual({ ok: false, reason: "capture-unavailable" })
        const other = newCaptureId(area)
        const otherResult = await captureApiBracketed({ api: { heads: async () => ({ ok: true, head, base }), files: async () => ({ complete: true, items: files.slice(0, 1) }) }, expected: { head, base }, directory: captureDirectory(area, other), captureId: other, ceilingBytes: 1024 * 1024, gaps: [] })
        expect(otherResult.ok).toBe(true)
        const first = readEvidence({ capture: id, coordinates: ["#*"] }, options)
        if (first.ok) expect(readEvidence({ capture: other, coordinates: ["#*"], cursor: first.next }, options)).toEqual({ ok: false, reason: "invalid-cursor" })
        const foreign = createLocalState("clean")
        try { expect(inventoryEvidence({ capture: id }, { stateDirectory: foreign.repo.root })).toEqual({ ok: false, reason: "capture-unknown" }) } finally { foreign.cleanup() }
        releaseRunArea(fixture.repo.root, "large")
        expect(inventoryEvidence({ capture: id }, options)).toEqual({ ok: false, reason: "capture-released" })
      })
    } finally { fixture.cleanup() }
  })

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

async function withLayoutCache(verify: (capture: string, options: EvidenceOptions, root: string) => Promise<void>, large = "entry\n".repeat(20_000)) {
  const repo = createFixtureRepository({ files: Object.fromEntries(Array.from({ length: 140 }, (_, index) => [`file-${index}.txt`, "before\n"])) })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    commitFiles(repo, { ...Object.fromEntries(Array.from({ length: 140 }, (_, index) => [`file-${index}.txt`, "after\n"])), "large.txt": large })
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache") }, async () => {
      const options = { stateDirectory: repo.root, cwd: repo.root }, captured = await captureEvidence({ mode: "local", name: "project", runId: "cache", base }, options)
      if (!captured.ok || !captured.capture) throw new Error("Capture unavailable")
      const located = locateCapture(repo.root, captured.capture)
      if (!located.ok) throw new Error(located.reason)
      await verify(captured.capture, options, located.area.root)
    }))
  } finally { repo.cleanup() }
}

function pageHash(page: EvidenceSuccess): string {
  const { receipt, ...body } = page
  return createHash("sha256").update(JSON.stringify(body)).digest("hex")
}

test("single-file resolves do not occupy layouts or prevent complete detector delivery", () => withLayoutCache(async (capture, options, root) => {
  for (let index = 0; index < 64; index++) {
    const coordinates = [`file-${index}.txt#*`]
    expect(readEvidence({ capture, coordinates, resolve_only: true }, options).ok).toBe(true)
  }
  expect(existsSync(join(root, "layouts"))).toBe(false)
  for (let index = 0; index < 64; index++) expect(readEvidence({ capture, coordinates: [`file-${index}.txt#*`] }, { ...options, agent: "pr-context-gatherer", sessionId: "gatherer" }).ok).toBe(true)
  const input = { capture, coordinates: ["#*"], unit: "plain/std/standards" }, detector = { ...options, agent: "pr-code-reviewer", sessionId: "child" }
  const first = readEvidence(input, detector)
  if (!first.ok) throw new Error(first.reason)
  const remaining = await Promise.all(Array.from({ length: first.pages - 1 }, (_, index) => Promise.resolve(readEvidence({ ...input, page: index + 2 }, detector))))
  expect(remaining.every(page => page.ok)).toBe(true)
  const result = coverageEvidence({ units: [{ unit: input.unit, session: "child", assigned: [{ capture, coordinates: input.coordinates }] }] }, options)
  expect(result.ok && result.summary.units[0].status).toBe("covered")
}))

test("evicted layouts rebuild identical pages and preserve a paused session's delivery", () => withLayoutCache(async (capture, options, root) => {
  const coordinates = ["#*"], reference: string[] = []
  const referenceOptions = { ...options, agent: "pr-code-reviewer", sessionId: "reference" }
  let pages = 1
  for (let page = 1; page <= pages; page++) {
    const result = readEvidence({ capture, coordinates, unit: "reference", page }, referenceOptions)
    if (!result.ok) throw new Error(result.reason)
    pages = result.pages; reference.push(pageHash(result))
  }
  expect(pages).toBeGreaterThan(1)
  const detector = { ...options, agent: "pr-code-reviewer", sessionId: "paused" }, input = { capture, coordinates, unit: "paused" }
  const first = readEvidence({ ...input, page: 1 }, detector)
  if (!first.ok) throw new Error(first.reason)
  const artifact = join(root, "layouts", `${digest({ capture, request: digest({ coordinates, resolve_only: false }) })}.bin`)
  for (let index = 0; index < 130; index++) expect(readEvidence({ capture, coordinates: [`file-${index}.txt#*`] }, options).ok).toBe(true)
  expect(existsSync(artifact)).toBe(false)
  expect(readdirSync(join(root, "layouts")).filter(name => name.endsWith(".bin")).length).toBeLessThanOrEqual(EVIDENCE_LAYOUT_MAX_REQUESTS)
  expect(readdirSync(join(root, "layouts")).reduce((bytes, name) => bytes + statSync(join(root, "layouts", name)).size, 0)).toBeLessThanOrEqual(EVIDENCE_LAYOUT_DISK_MAX_BYTES)
  const remaining = await Promise.all(Array.from({ length: pages - 1 }, (_, index) => Promise.resolve(readEvidence({ ...input, page: index + 2 }, detector))))
  expect([first, ...remaining].map(result => result.ok ? pageHash(result) : result.reason)).toEqual(reference)
  expect(remaining.at(-1)!.ok && "receipt" in remaining.at(-1)!).toBe(true)
  const covered = coverageEvidence({ units: [{ unit: "paused", session: "paused", assigned: [{ capture, coordinates }] }] }, options)
  expect(covered.ok && covered.summary.units[0].status).toBe("covered")
}))

test("an open immutable layout remains readable while another request evicts it", () => withLayoutCache(async (capture, options, root) => {
  const input = { capture, coordinates: ["#*"] }, first = readEvidence(input, options)
  if (!first.ok) throw new Error(first.reason)
  const artifact = join(root, "layouts", `${digest({ capture, request: digest({ coordinates: input.coordinates, resolve_only: false }) })}.bin`)
  const fd = openSync(artifact, "r"), bytes = Buffer.from(JSON.stringify(first))
  try {
    for (let index = 0; index < 130; index++) expect(readEvidence({ capture, coordinates: [`file-${index}.txt#*`] }, options).ok).toBe(true)
    expect(existsSync(artifact)).toBe(false)
    const pinned = Buffer.alloc(bytes.length)
    expect(readSync(fd, pinned, 0, pinned.length, 0)).toBe(bytes.length)
    expect(pinned.equals(bytes)).toBe(true)
    const second = readEvidence(input, options)
    expect(second.ok && pageHash(second)).toBe(pageHash(first))
  } finally { closeSync(fd) }
}))

test("a single oversized layout is explicit without disabling other requests", () => withLayoutCache(async (capture, options) => {
  const oversized = readEvidence({ capture, coordinates: Array(50).fill("large.txt#*") }, options)
  expect(oversized).toEqual({ ok: false, reason: "evidence-layout-limit" })
  expect(readEvidence({ capture, coordinates: ["file-0.txt#*"] }, options).ok).toBe(true)
}, `${"x".repeat(2000)}\n`.repeat(1400)), 60_000)
