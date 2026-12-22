import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { spawnSync } from "node:child_process"
import { dirname, join } from "node:path"
import { createPrExecutor, local } from "../review-pr"
import { createGitRunner } from "../review-git"
import { localLiveProfile } from "../review-local-snapshot"
import { withEphemeralRunArea } from "../review-run-area"
import { createLocalState, withLocalEnvironment, type LocalStateFixture } from "./fixtures/review-local-states"
import { commitFiles, diffFingerprints, fingerprintRepository, readMarkers } from "./fixtures/review-repo-preservation"

async function withVersion<T>(fixture: LocalStateFixture, version: string, operation: () => Promise<T>): Promise<T> {
  const bin = join(dirname(fixture.repo.root), "version-bin"), realGit = Bun.which("git")!
  fs.mkdirSync(bin, { recursive: true })
  fs.writeFileSync(join(bin, "git"), `#!/bin/sh\nfor arg in "$@"; do\n if [ "$arg" = --version ]; then printf 'git version ${version}\\n'; exit 0; fi\n case "$arg" in --sparse|--path-format=absolute) printf 'unsupported option\\n' >&2; exit 129;; esac\ndone\nexec '${realGit.replaceAll("'", "'\"'\"'")}' "$@"\n`, { mode: 0o700 })
  return withLocalEnvironment({ ...fixture.env, PATH: `${bin}:${fixture.env.PATH}` }, operation)
}

describe("live LOCAL compatibility", () => {
  test.each(["2.29.9", "2.35.7"])("Git %s retains the legacy tracked diff without enabling full capture", async version => {
    const fixture = createLocalState("unstaged")
    try {
      const repo = fixture.repo, head = repo.git(["rev-parse", "HEAD"]).toString().trim()
      const flags = ["--no-ext-diff", "--no-textconv", "--no-color"]
      const diff = repo.git(["diff", ...flags, "-p", head, "--", ".", ":(top,exclude).corvus/**"]).toString()
      const stat = repo.git(["diff", ...flags, "--stat", head, "--", ".", ":(top,exclude).corvus/**"]).toString()
      await withVersion(fixture, version, async () => {
        const before = fingerprintRepository(repo.root), execute = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, agent: "corvus-review-light" })
        const value = JSON.parse(await execute({ op: "local" }))
        expect(value).toMatchObject({ ok: true, branch: "main", head_sha: head, code_head: head, default_branch: "main", merge_base: head,
          ahead: 0, changed_files: ["file.txt"], excluded_corvus: 0, dirty: true, oversized: false, diff, stat, api_calls: 0 })
        expect(value.disclosures).toEqual([{ kind: "local-snapshot-unavailable", detail: expect.stringContaining(`Git ${version}`) }])
        const full = createPrExecutor({ cwd: repo.root, stateDirectory: repo.root, agent: "corvus-review" })
        expect(JSON.parse(await full({ op: "capture", mode: "local", name: "project", runId: "full", base: head })))
          .toMatchObject({ ok: false, reason: "git-unsupported", local_git_floor: "2.36.0" })
        expect(diffFingerprints(before, fingerprintRepository(repo.root))).toEqual([])
      })
    } finally { fixture.cleanup() }
  })

  test.each(["clean", "staged-original-disk", "untracked", "assume-unchanged", "split", "global-ignore", "filter"] as const)("the live %s view preserves its index and discloses uncertainty", async state => {
    const fixture = createLocalState(state)
    try { await withVersion(fixture, "2.29.9", async () => {
      const before = fingerprintRepository(fixture.repo.root), value = await local({ cwd: fixture.repo.root })
      expect(value).toMatchObject({ ok: true, dirty: !["clean", "global-ignore"].includes(state) })
      if (!value.ok) throw new Error("Expected live LOCAL view")
      expect(value.disclosures[0].kind).toBe("local-snapshot-unavailable")
      if (["clean", "staged-original-disk", "untracked", "assume-unchanged", "global-ignore"].includes(state)) {
        expect(value.diff).toBe("")
        expect(value.changed_files).toEqual([])
      }
      if (state === "split" || state === "filter") expect(value.diff).toContain("+B")
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      expect(readMarkers(fixture.repo)).toEqual([])
    }) } finally { fixture.cleanup() }
  })

  test.each(["2.28.9", "2.29.9"])("Git %s never substitutes the live route for an unmerged index", async version => {
    const fixture = createLocalState("unmerged")
    try { await withVersion(fixture, version, async () => {
      expect(await local({ cwd: fixture.repo.root })).toEqual({ ok: false, reason: "unmerged-index", api_calls: 0 })
    }) } finally { fixture.cleanup() }
  })

  test("Git below the shared floor remains unsupported", async () => {
    const fixture = createLocalState("clean")
    try { await withVersion(fixture, "2.28.9", async () => {
      expect(await local({ cwd: fixture.repo.root })).toEqual({ ok: false, reason: "git-unsupported", api_calls: 0 })
    }) } finally { fixture.cleanup() }
  })

  test("the live diff keeps the same inclusive patch byte ceiling", async () => {
    const fixture = createLocalState("clean")
    try { await withVersion(fixture, "2.35.7", async () => {
      fs.writeFileSync(join(fixture.repo.root, "file.txt"), "x\n")
      const small = await local({ cwd: fixture.repo.root })
      if (!small.ok) throw new Error("Expected live diff")
      const overhead = Buffer.byteLength(small.diff) - 2
      for (const bytes of [512_000, 512_001]) {
        fs.writeFileSync(join(fixture.repo.root, "file.txt"), "x".repeat(bytes - overhead - 1) + "\n")
        const before = fingerprintRepository(fixture.repo.root), value = await local({ cwd: fixture.repo.root })
        expect(value).toMatchObject({ ok: true, changed_files: ["file.txt"], oversized: bytes > 512_000, dirty: true })
        if (!value.ok) throw new Error("Expected bounded live diff")
        expect(Buffer.byteLength(value.diff)).toBe(bytes > 512_000 ? 0 : bytes)
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      }
    }) } finally { fixture.cleanup() }
  })

  test.each(["local", "global"] as const)("the live view preserves %s diff preferences and unfiltered rename names", async scope => {
    const fixture = createLocalState("clean")
    try {
      fixture.repo.git(["mv", "file.txt", "renamed.txt"])
      if (scope === "local") {
        fixture.repo.git(["config", "diff.renames", "false"]); fixture.repo.git(["config", "core.abbrev", "12"])
      } else fs.writeFileSync(join(fixture.env.HOME!, ".gitconfig"), "[diff]\n renames = false\n[core]\n abbrev = 12\n")
      const expected = (format: string[]) => {
        const result = spawnSync("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=", "diff", "--no-ext-diff", "--no-textconv", "--no-color", ...format, "HEAD", "--"], { cwd: fixture.repo.root, env: fixture.env })
        if (result.status !== 0) throw new Error(result.stderr.toString())
        return result.stdout.toString()
      }
      const diff = expected(["-p"]), stat = expected(["--stat"])
      await withVersion(fixture, "2.29.9", async () => {
        const before = fingerprintRepository(fixture.repo.root), value = await local({ cwd: fixture.repo.root })
        expect(value).toMatchObject({ ok: true, changed_files: ["file.txt", "renamed.txt"], diff, stat, dirty: true })
        if (!value.ok) throw new Error("Expected live LOCAL view")
        expect(value.diff).toMatch(/^index [a-f0-9]{12}\.\.[a-f0-9]{12}/m)
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      })
    } finally { fixture.cleanup() }
  })

  test("global filters cannot make the live view look verified or execute their program", async () => {
    const fixture = createLocalState("clean"), marker = join(dirname(fixture.repo.root), "global-filter-marker")
    try {
      commitFiles(fixture.repo, { ".gitattributes": "file.txt filter=global\n" })
      fs.writeFileSync(join(fixture.env.HOME!, ".gitconfig"), `[filter "global"]\n clean = ${JSON.stringify(`touch '${marker}'; cat`)}\n`)
      await withVersion(fixture, "2.29.9", async () => {
        const before = fingerprintRepository(fixture.repo.root), value = await local({ cwd: fixture.repo.root })
        expect(value).toMatchObject({ ok: true, dirty: true })
        if (!value.ok) throw new Error("Expected live LOCAL view")
        expect(value.disclosures[0].kind).toBe("local-snapshot-unavailable")
        expect(fs.existsSync(marker)).toBe(false)
        expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
      })
    } finally { fixture.cleanup() }
  })

  test.each(["unstaged", "staged-original-disk"] as const)("private %s index stat verification has a positive old timestamp", async state => {
    const fixture = createLocalState(state)
    try { await withLocalEnvironment(fixture.env, async () => {
      const before = fingerprintRepository(fixture.repo.root), head = fixture.repo.git(["rev-parse", "HEAD"]).toString().trim()
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), { profile } = await localLiveProfile({ repoRoot: fixture.repo.root, head, area, runner })
        expect(profile.gitDir).not.toBe(join(fixture.repo.root, ".git"))
        expect(fs.statSync(profile.indexFile!).mtimeMs).toBe(1000)
        await runner.read(profile, ["diff", "--stat", head, "--"])
        const names = (await runner.read(profile, ["diff", "--name-only", "-z", head, "--"])).toString()
        expect(names).toBe(state === "unstaged" ? "file.txt\0" : "")
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    }) } finally { fixture.cleanup() }
  })
})
