import { describe, expect, test } from "bun:test"
import { copyFileSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { acquirePrObjects, describeSource, githubFetchUrl, MERGE_BASE_UNAVAILABLE_GAP, MERGE_BASE_UNVERIFIED_GAP, type AcquireResult } from "../review-evidence-acquire"
import { createAcquisitionHarness, createPrRemoteFixture, CREDENTIAL_SENTINEL, FETCH_URL, type RemoteFixture, type RemoteGraph, type TransportMode } from "./fixtures/review-pr-remotes"
import { diffFingerprints, fingerprintRepository, readMarkers, withTemporaryDirectory } from "./fixtures/review-repo-preservation"
import { createBoundaryHistory } from "./fixtures/review-shallow-history"
import { createGitRunner } from "../review-git"
import { openEvidenceStore, withEphemeralRunArea } from "../review-run-area"

type Options = {
  graph?: RemoteGraph; allObjects?: boolean; shallow?: boolean; partial?: boolean
  mode?: TransportMode; noLocal?: boolean; moved?: boolean; deleted?: boolean; noApiReader?: boolean
  noUrl?: boolean; unsafeUrl?: boolean; compareFails?: boolean; storeShallow?: boolean; stateTip?: boolean
}

async function withAcquisition(options: Options, verify: (result: AcquireResult, context: {
  fixture: RemoteFixture; harness: Awaited<ReturnType<typeof createAcquisitionHarness>>; compared: string[][]
}) => void | Promise<void>) {
  return withTemporaryDirectory(async directory => {
    const fixture = createPrRemoteFixture(options.graph, options)
    try {
      if (options.deleted) fixture.deleteHead()
      else if (options.moved) fixture.moveRef()
      const before = fingerprintRepository(fixture.user.root)
      const harness = await createAcquisitionHarness(fixture, directory, options)
      if (options.storeShallow) writeFileSync(join(harness.store.gitDir, "shallow"), `${fixture.head}\n`)
      if (options.noUrl) harness.source.fetchUrl = null
      if (options.unsafeUrl) harness.source.fetchUrl = `https://${CREDENTIAL_SENTINEL}@github.com/example/project.git`
      const compared: string[][] = []
      const result = await acquirePrObjects({ owner: "example", name: "project", pr: 1, observed_head: fixture.head, requested_base: fixture.base,
        store: harness.store, runner: harness.runner, source: harness.source, ...(options.noApiReader ? {} : { apiCommitReader: fixture.reader }) }, {
        async heads() { throw new Error("Live heads cannot replace the admitted revisions") },
        async compare(base, head) {
          compared.push([base, head])
          return options.compareFails ? { ok: false, reason: CREDENTIAL_SENTINEL } : { ok: true, merge_base: fixture.mergeBase }
        },
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.user.root), { objectMtimes: "ignore" })).toEqual([])
      expect(readMarkers(fixture.user)).toEqual([])
      expect(harness.recorder.readGitCalls()).toHaveLength(harness.productionCalls.length)
      expect(harness.secretForwarded()).toBe(false)
      expect(JSON.stringify({ calls: harness.productionCalls, recorded: harness.recorder.readGitCalls(), result })).not.toContain(CREDENTIAL_SENTINEL)
      if ("merge_base_source" in result) {
        expect(result.gaps.includes(MERGE_BASE_UNVERIFIED_GAP)).toBe(result.merge_base_source === "api-compare")
        if ("route" in result) expect(result.gaps.includes(MERGE_BASE_UNAVAILABLE_GAP)).toBe(result.merge_base === null)
      }
      for (const call of harness.productionCalls) {
        expect(call.envNames).not.toContain("GIT_CREDENTIAL_SENTINEL")
        if (call.argv.includes("fetch")) {
          for (const control of ["protocol.allow=never", "protocol.https.allow=always", "protocol.ssh.allow=always", "protocol.file.allow=never", "protocol.ext.allow=never",
            "core.sshCommand=ssh", "fetch.recurseSubmodules=false", "core.alternateRefsCommand=true", "credential.helper=", "credential.https://github.com.helper=!gh auth git-credential",
            "--no-tags", "--refmap=", "--no-write-fetch-head", "--no-write-commit-graph", "--no-auto-maintenance", "--upload-pack=git-upload-pack"]) expect(call.argv).toContain(control)
          expect(call.argv).toContain(FETCH_URL)
        }
      }
      if (result.ok || "code_head" in result) expect(result.code_head).not.toBe(fixture.moved)
      await verify(result, { fixture, harness, compared })
    } finally { fixture.cleanup() }
  })
}

describe("PR object acquisition", () => {
  test("uses readable exact objects without invoking a transport", async () => {
    await withAcquisition({ allObjects: true }, (result, { fixture, harness, compared }) => {
      expect(result).toMatchObject({ ok: true, rung: "local-objects", code_head: fixture.head, merge_base: fixture.mergeBase, merge_base_source: "local", gaps: [] })
      expect(harness.productionCalls.filter(call => call.argv.includes("fetch"))).toEqual([])
      expect(compared).toEqual([])
    })
  })

  test("fetches exact admitted SHAs only into the evidence store", async () => {
    await withAcquisition({}, (result, { fixture, harness }) => {
      expect(result).toMatchObject({ ok: true, rung: "exact-fetch", code_head: fixture.head, merge_base: fixture.mergeBase })
      const fetches = harness.productionCalls.filter(call => call.argv.includes("fetch"))
      expect(fetches).toHaveLength(1)
      expect(fetches[0].argv.slice(-2)).toEqual([fixture.head, fixture.base])
      expect(harness.recorder.readGitCalls().filter(call => call.argv.includes("fetch")).every(call => call.cwd === harness.store.gitDir)).toBe(true)
    })
  })

  test("accepts a PR ref only when its fetched tip equals the admitted head", async () => {
    await withAcquisition({ mode: "refuse-head" }, (result, { fixture, harness }) => {
      expect(result).toMatchObject({ ok: true, rung: "pull-ref", code_head: fixture.head })
      expect(harness.productionCalls.some(call => call.argv.includes("+pull/1/head:refs/corvus-acquire/head"))).toBe(true)
    })
  })

  test("force-updates only its scratch ref when the admitted PR head changes within one run", async () => {
    await withTemporaryDirectory(async directory => {
      const fixture = createPrRemoteFixture()
      try {
        const before = fingerprintRepository(fixture.user.root), harness = await createAcquisitionHarness(fixture, directory, { mode: "refuse-head" })
        const runner = { ...harness.runner, run: async (...args: Parameters<typeof harness.runner.run>) => {
          if (args[1][0] === "fetch" && args[1].includes(fixture.moved)) return { code: 128, stdout: Buffer.alloc(0), stderr: "Exact SHA fetch refused", argv: args[1] }
          return harness.runner.run(...args)
        } }
        const input = { owner: "example", name: "project", pr: 1, requested_base: fixture.base, store: harness.store, runner, source: harness.source, apiCommitReader: fixture.reader }
        const api = { heads: async () => { throw new Error("Unexpected live head read") }, compare: async () => { throw new Error("Unexpected degraded acquisition") } }
        const first = await acquirePrObjects({ ...input, observed_head: fixture.head }, api)
        expect(first).toMatchObject({ ok: true, rung: "pull-ref", code_head: fixture.head })
        fixture.moveRef()
        const second = await acquirePrObjects({ ...input, observed_head: fixture.moved }, api)
        expect(second).toMatchObject({ ok: true, rung: "pull-ref", code_head: fixture.moved })
        expect((await runner.read(harness.store.read, ["rev-parse", "refs/corvus-acquire/head"])).toString().trim()).toBe(fixture.moved)
        expect(harness.productionCalls.filter(call => call.argv.includes("+pull/1/head:refs/corvus-acquire/head"))).toHaveLength(2)
        expect(diffFingerprints(before, fingerprintRepository(fixture.user.root), { objectMtimes: "ignore" })).toEqual([])
        expect(readMarkers(fixture.user)).toEqual([])
      } finally { fixture.cleanup() }
    })
  })

  test("does not substitute a force-pushed PR ref for an unavailable admitted head", async () => {
    await withAcquisition({ mode: "refuse-head", moved: true }, (result, { fixture }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", code_head: fixture.head })
      expect(result.gaps.some(gap => gap.includes("different PR ref tip is never substituted"))).toBe(true)
    })
  })

  test("discloses a head whose remote object has been deleted", async () => {
    await withAcquisition({ deleted: true }, (result, { fixture }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", code_head: fixture.head })
      expect(result.gaps.some(gap => gap.includes("admitted head could not be obtained"))).toBe(true)
    })
  })

  test("disables alternate refs for a shallow source without changing its boundary file", async () => {
    await withAcquisition({ shallow: true }, (result, { harness }) => {
      expect(result).toMatchObject({ ok: true, rung: "exact-fetch" })
      expect(describeSource(harness.source.commonDir).shallow).toBe(true)
    })
  })

  test("discloses unverified merge-base uniqueness for shallow borrowed history", async () => {
    await withAcquisition({ shallow: true, mode: "refuse-full" }, (result, { fixture, harness, compared }) => {
      expect(result).toMatchObject({ ok: true, rung: "api-compare", code_head: fixture.head, merge_base: fixture.mergeBase, merge_base_source: "api-compare" })
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect(compared).toEqual([[fixture.base, fixture.head]])
      const depthFetch = harness.productionCalls.filter(call => call.argv.includes("--depth=1"))
      expect(depthFetch).toHaveLength(1)
      expect(depthFetch[0].argv.slice(-2)).toEqual([fixture.mergeBase, fixture.head])
    })
  })

  test("uses a disclosed compare-selected base for a partial source", async () => {
    await withAcquisition({ allObjects: true, partial: true }, result => {
      expect(result).toMatchObject({ ok: true, rung: "api-compare", merge_base_source: "api-compare" })
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
    })
  })

  test("continues from a shallow store merge-base outcome to a disclosed API selection", async () => {
    await withAcquisition({ allObjects: true, storeShallow: true }, result => {
      expect(result).toMatchObject({ ok: true, rung: "api-compare", merge_base_source: "api-compare" })
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
    })
  })

  test("does not misclassify a state-only commit hidden behind a shallow boundary", async () => {
    await withAcquisition({ allObjects: true, storeShallow: true, stateTip: true, noApiReader: true }, (result, { fixture, compared }) => {
      expect(result).toMatchObject({ ok: true, rung: "api-compare", code_head: fixture.codeHead })
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect(compared).toEqual([[fixture.base, fixture.codeHead]])
    })
  })

  test("acquires compare-selected trees without a matching local repository", async () => {
    await withAcquisition({ noLocal: true, mode: "refuse-full" }, result => {
      expect(result).toMatchObject({ ok: true, rung: "api-compare" })
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
    })
  })

  test("reports multiple merge bases rather than picking one", async () => {
    await withAcquisition({ graph: "multiple-bases", allObjects: true }, (result, { compared }) => {
      expect(result).toMatchObject({ ok: true, merge_base: null, merge_base_source: null, patch_unavailable: "multiple-merge-bases" })
      expect(compared).toEqual([])
    })
  })

  test("shallow boundary-created extra bases continue to the compare API instead of becoming an ambiguity refusal", async () => {
    const fixture = createBoundaryHistory()
    try {
      const before = fingerprintRepository(fixture.repo.root)
      await withEphemeralRunArea(fixture.repo.root, async area => {
        const runner = createGitRunner(), store = await openEvidenceStore(area, runner, { commonDir: join(fixture.repo.root, ".git") })
        copyFileSync(join(fixture.repo.root, ".git", "shallow"), join(store.gitDir, "shallow"))
        let compared = 0
        const result = await acquirePrObjects({ owner: "example", name: "project", pr: 1, observed_head: fixture.head, requested_base: fixture.base, store, runner,
          source: { commonDir: join(fixture.repo.root, ".git"), fetchUrl: FETCH_URL } }, {
          heads: async () => { throw new Error("Unexpected live head read") },
          compare: async () => { compared++; return { ok: false, reason: "offline" } },
        })
        expect(result).toMatchObject({ ok: false, route: "api-bracketed" })
        expect(compared).toBe(1)
        expect(result.gaps).toContain("Local history is shallow, partial or unavailable; the compare API is required.")
      })
      expect(diffFingerprints(before, fingerprintRepository(fixture.repo.root))).toEqual([])
    } finally { fixture.cleanup() }
  })

  test("reports unrelated complete histories rather than using a base tip", async () => {
    await withAcquisition({ graph: "unrelated", allObjects: true }, (result, { compared }) => {
      expect(result).toMatchObject({ ok: true, merge_base: null, merge_base_source: null, patch_unavailable: "unrelated-histories" })
      expect(compared).toEqual([])
    })
  })

  test("degrades on compare API failure without copying its reason", async () => {
    await withAcquisition({ partial: true, allObjects: true, compareFails: true }, result => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", merge_base: null, merge_base_source: null })
      expect(result.gaps).toContain("The compare API merge base is unavailable.")
      expect(result.gaps).toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNVERIFIED_GAP)
    })
  })

  test("discloses an unavailable tool-supplied credential helper", async () => {
    await withAcquisition({ mode: "helper-unavailable" }, (result, { fixture, compared }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", merge_base: fixture.mergeBase, merge_base_source: "api-compare" })
      expect(result.gaps).toContain("The GitHub credential helper is unavailable.")
      expect(result.gaps).toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(compared).toEqual([[fixture.base, fixture.codeHead]])
    })
  })

  test("never forwards URL userinfo or inherited Git credential variables", async () => {
    await withAcquisition({ unsafeUrl: true }, (result, { harness }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed" })
      expect(harness.productionCalls.some(call => call.argv.includes("fetch"))).toBe(false)
    })
  })

  test("summarizes fetch stderr without returning credential-bearing URLs", async () => {
    await withAcquisition({ mode: "secret-stderr" }, result => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed" })
      expect(result.gaps).toContain("Git fetch failed or the admitted objects are unavailable.")
    })
  })

  test("degrades when no usable fetch URL exists", async () => {
    await withAcquisition({ noUrl: true }, (result, { compared }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", merge_base: null, merge_base_source: null })
      expect(result.gaps).toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect(compared).toEqual([])
    })
  })

  test("refuses to invent an identity when code-head verification is impossible", async () => {
    await withAcquisition({ noLocal: true, noUrl: true, noApiReader: true }, result => {
      expect(result).toMatchObject({ ok: false, identity_unavailable: "code-head-unverified" })
    })
  })

  test("uses the degraded route below the supported Git floor", async () => {
    await withAcquisition({ mode: "old-git" }, (result, { harness, compared }) => {
      expect(result).toMatchObject({ ok: false, route: "api-bracketed", merge_base: null, merge_base_source: null })
      expect(result.gaps).toContain("Git is below the supported version floor or unavailable.")
      expect(result.gaps).toContain(MERGE_BASE_UNAVAILABLE_GAP)
      expect(result.gaps).not.toContain(MERGE_BASE_UNVERIFIED_GAP)
      expect(compared).toEqual([])
      expect(harness.productionCalls.some(call => call.argv.includes("fetch"))).toBe(false)
    })
  })
})

describe("source metadata and fetch URLs", () => {
  test("accepts exact GitHub HTTPS and SSH forms and rejects credentials or other hosts", () => {
    for (const url of [FETCH_URL, "https://github.com/EXAMPLE/PROJECT/", "ssh://git@github.com/example/project.git", "git@github.com:example/project.git", "github.com:example/project"]) expect(githubFetchUrl(url, "example", "project")).toBe(url)
    for (const url of [`https://${CREDENTIAL_SENTINEL}@github.com/example/project.git`, "https://github.com/elsewhere/project", "https://github.com.evil.invalid/example/project", "file:///example/project", "ext::anything", `${FETCH_URL}\n`]) expect(githubFetchUrl(url, "example", "project")).toBeNull()
  })

  test("inspects shallow and promisor metadata without executing Git", () => {
    const fixture = createPrRemoteFixture()
    try {
      const common = join(fixture.user.root, ".git")
      expect(describeSource(null)).toEqual({ shallow: false, partial: false })
      expect(describeSource(common)).toEqual({ shallow: false, partial: false })
      writeFileSync(join(common, "shallow"), `${fixture.base}\n`)
      const bytes = readFileSync(join(common, "shallow"))
      fixture.user.git(["config", "extensions.partialClone", "origin"])
      expect(describeSource(common)).toEqual({ shallow: true, partial: true })
      expect(readFileSync(join(common, "shallow"))).toEqual(bytes)
    } finally { fixture.cleanup() }
  })
})
