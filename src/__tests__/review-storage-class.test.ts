import { describe, expect, test } from "bun:test"
import * as fs from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import {
  classifyReviewPath, completedStagingName, generationDirectoryName, generationTemporaryName,
  GENERATION_MANIFEST_FILE, GENERATION_MEMBER_NAMES, GENERATION_POINTER_FILE, ROUND_DELIVERY_FILE,
  hostRelativePath, isLightClassPath, LIGHT_REVIEW_DIRECTORY, namespaceRelative, reviewNamespaceOf, reviewStagingPath, roundEntryName,
  parseGenerationDirectoryName, parseRoundEntryName,
  type ReviewStorageKind,
} from "../review-storage-class"

const HEAD = "a".repeat(40)
const ALLOCATION = "11111111-1111-4111-8111-111111111111"
const GENERATION = "22222222-2222-4222-8222-222222222222"
const TEMPORARY = "33333333-3333-4333-8333-333333333333"
const ENTRY = `${HEAD}/${roundEntryName(2, ALLOCATION)}`
const SEALED = `${ENTRY}/${generationDirectoryName(GENERATION)}`

describe("host-relative review storage class", () => {
  test.each(["reviews/pr42", "reviews/local-feature", "tasks/feature/reviews/pr42",
    "tasks/.light/reviews/pr42", "tasks/.staging/reviews/local-a"])("classifies only the direct class of %s", namespace => {
    expect(reviewNamespaceOf(namespace)).toBe(namespace)
    for (const suffix of ["", "/", "/candidate.json", "/.staging/candidate/manifest.json"]) {
      expect(reviewNamespaceOf(`${namespace}/${LIGHT_REVIEW_DIRECTORY}${suffix}`)).toBe(namespace)
      expect(isLightClassPath(`${namespace}/${LIGHT_REVIEW_DIRECTORY}${suffix}`)).toBe(true)
    }
    for (const suffix of ["", "/candidate.json", "/head/.light/x", "/.lightish/x", "/.lightish/.light/x"])
      expect(isLightClassPath(`${namespace}${suffix}`)).toBe(false)
  })

  test.each(["reviews/pr0/.light", "reviews/pr01/.light/x", "reviews/o__r__pr1/.light/x",
    "tasks/./reviews/pr1/.light/x", "tasks/../reviews/pr1/.light/x", "x/reviews/pr1/.light/x",
    "/fixture/reviews/pr1/.light/x", ".corvus/reviews/pr1/.light/x", "reviews/pr1x/.light/x",
    "reviews/local-/.light/x", ".light/candidate.json"])("rejects non-host or invalid namespace %s", path => {
    expect(reviewNamespaceOf(path)).toBeNull()
    expect(isLightClassPath(path)).toBe(false)
  })

  test("namespace children are lexical, strict and traversal-free", () => {
    const root = ".corvus/tasks/.light/reviews/pr42"
    expect(namespaceRelative(root, `${root}/.light/x`)).toEqual([".light", "x"])
    expect(namespaceRelative(root, `${root}/head/.light/x`)).toEqual(["head", ".light", "x"])
    for (const path of [root, `${root}/`, `${root}ish/x`, `${root}/../x`, `${root}/x/../../x`, "outside/x"])
      expect(namespaceRelative(root, path)).toBeNull()
  })

  test("host coordinates ignore ancestors and admit configured/real spellings only inside a host root", () => {
    const host = "/fixture/reviews/pr7/.light/ws/.corvus", real = "/real/ws/.corvus"
    expect(hostRelativePath(host, `${host}/tasks/.light/reviews/pr42`)).toBe("tasks/.light/reviews/pr42")
    expect(hostRelativePath(host, `${real}/reviews/pr1/.light/x`)).toBeNull()
    expect(hostRelativePath(host, `${real}/reviews/pr1/.light/x`, real)).toBe("reviews/pr1/.light/x")
    expect(hostRelativePath(host, "/outside/reviews/pr1/.light/x", real)).toBeNull()
    expect(hostRelativePath(host, `${host}ish/reviews/pr1/.light/x`)).toBeNull()
    expect(hostRelativePath("/fixture/reviews", "/fixture/reviews/pr1/.light/x")).toBeNull()
    expect(hostRelativePath(".corvus", ".corvus/reviews/pr1/.light/x")).toBeNull()
  })
})

describe("review path classification", () => {
  test.each(["11111111-1111-1111-1111-111111111111", "11111111-1111-4111-1111-111111111111"])("non-v4 identifier %s cannot name round entries or generations", id => {
    expect(parseRoundEntryName(`round-2-${id}`)).toBeNull()
    expect(parseGenerationDirectoryName(`generation-${id}`)).toBeNull()
    expect(classifyReviewPath(`reviews/pr42/${HEAD}/round-2-${id}`).kind).toBe("other")
    expect(classifyReviewPath(`reviews/pr42/${ENTRY}/generation-${id}`).kind).toBe("other")
  })

  test.each(["reviews/pr42", "reviews/local-feature", "tasks/feature/reviews/pr42", "tasks/.light/reviews/local-feature",
    "tasks/.staging/reviews/pr42"])("labels every saved and delivery position in %s", namespace => {
    const cases: Array<[string, ReviewStorageKind]> = [
      ["", "namespace-root"], [HEAD, "head-directory"], [ENTRY, "round-entry"], [SEALED, "generation-directory"],
      [`${ENTRY}/${GENERATION_POINTER_FILE}`, "pointer"], [`${ENTRY}/${ROUND_DELIVERY_FILE}`, "delivery-record"],
      [`${SEALED}/${GENERATION_MANIFEST_FILE}`, "manifest"],
      ...Object.values(GENERATION_MEMBER_NAMES).map(name => [`${SEALED}/${name}`, "generation-member"] as [string, ReviewStorageKind]),
      ...["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"]
        .map(name => [`${HEAD}/${name}`, "legacy-head-record"] as [string, ReviewStorageKind]),
      [`${HEAD}/unit-plan.yaml`, "staged-plan-input"],
      ...["decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]
        .map(name => [`${HEAD}/${name}`, "auxiliary-head-record"] as [string, ReviewStorageKind]),
      ["candidate.json", "root-candidate"], ["post-request.json", "root-delivery-artifact"], ["review-input.json", "reference-input"],
      ["attempts.json", "attempt-state"], ["unit-plan-rejection.json", "staged-plan-input"],
      ["verified_facts.yaml", "facts"], ["lock.yaml", "lock"], [".lock", "lock"],
      ...["", "/candidate.json", "/post-request.json", "/nested/x", "/.staging/candidate/manifest.json"]
        .map(suffix => [`.light${suffix}`, "light"] as [string, ReviewStorageKind]),
    ]
    for (const [suffix, kind] of cases) {
      const path = namespace + (suffix ? `/${suffix}` : "")
      expect(classifyReviewPath(path)).toMatchObject({ kind, path, namespace, reviewPath: true, legacyReviewPath: false })
    }
  })

  test("staging builders and temporary grammar cannot be confused with published members", () => {
    const namespace = "reviews/pr42"
    const staged = [reviewStagingPath("input"), reviewStagingPath("candidate")]
    expect(staged).toEqual([".staging/input", ".staging/candidate"])
    for (const suffix of [".staging", ...staged, ...staged.map(path => `${path}/manifest.json`),
      `.staging/${completedStagingName(TEMPORARY)}`, `${HEAD}/.staging/${completedStagingName(TEMPORARY)}/candidate.json`,
      `${HEAD}/${generationTemporaryName(roundEntryName(2, ALLOCATION), TEMPORARY)}`,
      `${ENTRY}/${generationTemporaryName(generationDirectoryName(GENERATION), TEMPORARY)}`,
      `${ENTRY}/${generationTemporaryName(GENERATION_POINTER_FILE, TEMPORARY)}`,
      `.candidate.json.${TEMPORARY}.tmp`, `.candidate.json.${TEMPORARY}.ready`, `.candidate.json.${TEMPORARY}.previous`,
      `${SEALED}/.candidate.json.${TEMPORARY}.tmp`, `${HEAD}/${completedStagingName(TEMPORARY)}/verdict.json`]) {
      expect(classifyReviewPath(`${namespace}/${suffix}`).kind).toBe("staging")
    }
    expect(completedStagingName(TEMPORARY)).toBe(`.completed-${TEMPORARY}`)
  })

  test.each(["reviews/owner__repo__pr42", "tasks/feature/reviews/owner__repo__pr42", "reviews/local__repo__branch"])(
    "legacy root %s remains visible without parsing its records", namespace => {
      for (const suffix of ["", `/${HEAD}/REVIEW_DOCUMENT.md`, "/.light/candidate.json"]) {
        expect(classifyReviewPath(namespace + suffix)).toMatchObject({ kind: "legacy-root", namespace: null, reviewPath: true, legacyReviewPath: true })
      }
    })

  test("unknown leaves and malformed round layouts remain unclassified", () => {
    for (const suffix of ["constructor", "toString", "candidate.json/nested", "current.json", "manifest.json", "delivery.json",
      `round-2-${ALLOCATION}`, `${HEAD}/round-0-${ALLOCATION}`, `${HEAD}/round-02-${ALLOCATION}`, `${HEAD}/round-2-invalid`,
      `${ENTRY}/generation-invalid`, `${ENTRY}/candidate.json`, `${SEALED}/unknown.json`, `${SEALED}/candidate.json/child`,
      `${HEAD}/.light/post-request.json`, ".lightish/candidate.json"]) {
      expect(classifyReviewPath(`reviews/pr42/${suffix}`).kind).toBe("other")
    }
    for (const path of ["unrelated/file", "reviews/pr0", "tasks/./reviews/pr42", ".corvus/reviews/pr42"])
      expect(classifyReviewPath(path).kind).toBe("other")
    for (const path of ["../reviews/pr42", "/outside/reviews/pr42"])
      expect(classifyReviewPath(path).kind).toBe("outside")
  })

  test("relative, absolute and supplied real-root spellings agree without following symlinks", () => {
    const directory = fs.realpathSync(fs.mkdtempSync(join(tmpdir(), "corvus-review-class-")))
    try {
      const realRoot = join(directory, "real/.corvus"), hostRoot = join(directory, "alias/.corvus")
      const namespace = "tasks/feature/reviews/pr42", rel = `${namespace}/.light/post-request.json`
      fs.mkdirSync(join(realRoot, namespace, ".light"), { recursive: true })
      fs.symlinkSync(join(directory, "real"), join(directory, "alias"))
      const coordinates = { hostRoot, realRoot }
      for (const suffix of [namespace, rel, `${namespace}/${SEALED}/candidate.json`, `${namespace}/${ENTRY}/current.json`,
        ...["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml", "unit-plan.yaml", "decision.yaml", "completion.yaml", "authorization.yaml", "review-action.yaml"]
          .map(name => `${namespace}/${HEAD}/${name}`)]) {
        const expected = classifyReviewPath(suffix)
        for (const path of [join(hostRoot, suffix), join(realRoot, suffix), resolve(hostRoot, ".", suffix)])
          expect(classifyReviewPath(path, coordinates)).toEqual(expected)
      }
      expect(classifyReviewPath(join(realRoot, rel), { hostRoot }).kind).toBe("outside")
      const target = join(realRoot, rel), alias = join(realRoot, namespace, "alias.json")
      fs.writeFileSync(target, "artifact")
      fs.symlinkSync(target, alias)
      expect(classifyReviewPath(alias, coordinates).kind).toBe("other")
      expect(classifyReviewPath(fs.realpathSync(alias), coordinates).kind).toBe("light")
      expect(classifyReviewPath(join(directory, "outside/reviews/pr42"), coordinates).kind).toBe("outside")
    } finally { fs.rmSync(directory, { recursive: true, force: true }) }
  })
})
