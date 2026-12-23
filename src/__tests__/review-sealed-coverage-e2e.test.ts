import { describe, expect, mock, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { readRunCoverage } from "../review-detection"
import { locateCapture } from "../review-run-area"
import * as prModule from "../review-pr"
import * as verdictModule from "../review-verdict"
import { registerHooks } from "../v2/register-hooks"
import { registerTools } from "../v2/register-tools"
import type { UnitTuple } from "../review-document-shape"
import type { GitExec } from "../review-git"
import { createFakeContext } from "./fake-context"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { createReviewer, done, finding, presented, unfinished } from "./fixtures/review-reviewer"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

const realPr = { ...prModule }, realVerdict = { ...verdictModule }
const makePr = prModule.createPrExecutor, makeVerdict = verdictModule.createVerdictExecutor
type Value = Record<string, any>
const SCENARIOS = ["complete", "missing-unit", "released", "staged", "staged-failed", "staged-document", "large", "delta-chain", "planned", "narrowed"] as const
type Scenario = typeof SCENARIOS[number]

async function scenario(kind: Scenario) {
  const repo = createFixtureRepository({ files: { "file.txt": "before\n", "mode.txt": "unchanged\n", ...(kind === "planned" ? { "code.ts": "line\n".repeat(40) } : {}) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    fs.chmodSync(join(repo.root, "mode.txt"), 0o755)
    const extra = kind === "large" ? Object.fromEntries(Array.from({ length: 119 }, (_, n) => [`extra-${n}.txt`, `extra ${n}\n`]))
      : kind === "planned" ? { "code.ts": `first\n${"line\n".repeat(40)}last\n`, "code.test.ts": "test\n", "docs/guide.md": "guide\n" } : ["delta-chain", "staged-document"].includes(kind) ? { "code.ts": "code\n" } : {}
    let head = commitFiles(repo, { "file.txt": "after\n", "mode.txt": "unchanged\n", "large.txt": "evidence line\n".repeat(3500), ...extra })
    repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    const local = kind.startsWith("staged")
    if (local) { fs.writeFileSync(join(repo.root, "file.txt"), "staged\n"); repo.git(["add", "file.txt"]); fs.writeFileSync(join(repo.root, "file.txt"), "disk\n") }
    await withTemporaryDirectory(directory => withLocalEnvironment({ ...repo.env, XDG_CACHE_HOME: join(directory, "cache"),
      CORVUS_REVIEW_RECEIPT_DIR: join(directory, "receipts") }, async () => {
      const gitCalls: string[][] = []
      const gitExec: GitExec = async (argv, options) => {
        if (argv.some(arg => ["fetch", "push", "ls-remote"].includes(arg))) throw new Error("Network transport is not permitted")
        gitCalls.push(argv)
        const result = spawnSync("git", argv, { cwd: options.cwd, env: options.env, input: options.input,
          timeout: options.timeoutMs, maxBuffer: options.maxBytes + 1024 * 1024 })
        if (result.error) throw result.error
        return { code: result.status ?? -1, stdout: result.stdout, stderr: result.stderr.toString() }
      }
      const api: prModule.PrExec = async argv => {
        if (argv.includes("user")) return { code: 0, stdout: "reviewer\n", stderr: "" }
        const endpoint = argv.find(arg => arg.startsWith("repos/")) ?? ""
        const result = endpoint.endsWith("/reviews") || endpoint.endsWith("/comments") ? []
          : endpoint.includes("/compare/") ? { merge_base_commit: { sha: base } }
            : { number: 1, html_url: "https://github.com/example/project/pull/1", head: { sha: head }, base: { sha: base },
              body: "Review the fixture changes.", title: "Fixture changes", state: "open", draft: false }
        return { code: 0, stdout: JSON.stringify(result), stderr: "" }
      }
      await mock.module("../review-pr", () => ({ ...realPr, createPrExecutor: (options: prModule.PrOptions) => makePr({ ...options, exec: api, gitExec }) }))
      await mock.module("../review-verdict", () => ({ ...realVerdict,
        createVerdictExecutor: (root: string, options: verdictModule.VerdictExecutorOptions = {}, pr: prModule.PrOptions = {}) => makeVerdict(root, options, { ...pr, exec: api }) }))
      const fake = createFakeContext(repo.root), cleanup = await registerTools(fake.ctx)
      await registerHooks(fake.ctx)
      const run = async (toolName: string, args: object, agent = "corvus-review", sessionID = "orchestrator", id = "call") => {
        const tool = fake.tools.get(toolName)!
        return (await tool.execute(args, { agent, sessionID, id } as Parameters<typeof tool.execute>[1])).content as string
      }
      const call = async (toolName: string, args: object): Promise<Value> => JSON.parse(await run(toolName, args))
      try {
        const runId = `review-${kind}`, captured = await call("corvus_review_pr", { op: "capture", runId, name: "project",
          ...(local ? { mode: "local", base } : { owner: "example", pr: 1, head_sha: head, base_sha: base }) })
        expect(captured).toMatchObject({ ok: true, source: "git-objects" })
        const reviewRoot = local ? "reviews/local-main" : "reviews/pr1", identity = local ? { name: "project", pr: null, branch: "main" }
          : { owner: "example", name: "project", pr: 1 }
        expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId })).toMatchObject({ ok: true })
        const ids = ["m002", "q001", ...(kind === "large" ? Array.from({ length: 16 }, (_, n) => `q${String(n + 2).padStart(3, "0")}`) : [])]
        const planned = kind === "planned", files = ["file.txt", "mode.txt", ...(planned ? [] : ["large.txt", ...Object.keys(extra)])].map(path => `${path}#*`)
        const groups = Object.fromEntries(ids.map(id => [id, id.startsWith("m") ? planned ? [...files, "code.ts#1"] : files : ["file.txt#*"]]))
        const focus = Object.fromEntries(ids.filter(id => id.startsWith("q")).map(id => [id, "Keep the requirement."]))
        const writePlan = (meta: object) => call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha: head, name: "unit-plan.yaml", meta })
        const notes = (evidence_id: string) => call("corvus_review_pr", { op: "notes", evidence_id, notes: [] })
        expect(await notes(captured.evidence_id)).toMatchObject({ ok: true })
        const checked = { evidence_id: captured.evidence_id, groups, focus, final: true, ...(kind === "narrowed" ? { delta_base: base } : {}) }
        if (kind === "narrowed") expect(await call("corvus_review_pr", { op: "lineage", capture: captured.capture, reviewed_head: base })).toMatchObject({ relation: "ancestor" })
        if (planned) expect(await writePlan({ ...checked, final: false })).toMatchObject({ reason: "plan-incomplete", items: ["code.test.ts#*", "code.ts#2", "docs/guide.md#*", "large.txt#*"].map(coordinate => ({ kind: "missing", coordinate })) })
        const filled = await writePlan(checked)
        const labels: string[] = filled.dispatch.map((line: Value) => line.unit)
        if (kind === "staged-failed") {
          const located = locateCapture(repo.root, captured.staged_capture)
          if (!located.ok) throw new Error(located.reason)
          fs.unlinkSync(join(located.directory, "manifest.json"))
        }
        let pageCount = 0
        const shown: string[] = []
        const reviewer = createReviewer(fake, run, captured.evidence_id)
        for (const unit of labels) if (kind !== "missing-unit" || unit !== "plain/sec") {
          const { read, report, turn } = reviewer(unit), assignment = await read(), security = ["plain/sec", "v3/security"].includes(unit)
          pageCount += assignment.read.length
          // Only the secret search still reaches a staged view that differs in a document.
          const views = assignment.secret_search?.map((row: Value) => row.view), staged = assignment.secret_search?.[1]
          if (kind === "staged-document" && security)
            expect([assignment.captures.length, views]).toEqual([1, unit === "v3/security" ? ["primary", "staged"] : undefined])
          const search = { op: "evidence", unit: undefined, capture: staged?.capture, coordinates: ["file.txt#*"] }
          if (staged) expect(await turn(search)).toMatchObject([{ ok: true, complete: true }])
          const findings = kind === "delta-chain" ? [] : unit === "plain/sec" ? [{ ...finding, dimension: "security", title: "Bound the value" }]
            : unit === "plain/std" ? Array.from({ length: kind === "large" ? 9 : 1 }, (_, index) => ({ ...finding, line_start: index + 1 })) : []
          // The code-only units of a large change have no guide, but the secret search covers every file.
          if (planned && security) expect((await report(unfinished("security", "docs/guide.md"))).ok).toBe(unit === "v3/security")
          const reported = await report({ findings, done })
          expect(reported.ok).toBe(true); shown.push(...reported.ids)
        }
        const runRecord = readRunCoverage(repo.root, captured.evidence_id)
        if (!runRecord.ok) throw new Error(runRecord.reason)
        if (planned) expect(runRecord.record.units.slice(0, 3).map(unit => unit.assigned[0].coordinates)).toEqual([["code.ts#*"], ["code.ts#*"], ["code.ts#*"]])
        if (local) { expect(captured.staged_capture).toBeString(); expect(runRecord.record.captures).toHaveLength(2) }
        const history = await call("corvus_review_verdict", { op: "compute", reviewRoot, ...identity, config: {}, intent: "history", runId })
        expect(history).toMatchObject({ ok: true, round: 1 })
        if (shown.length)
          expect(await call("corvus_review_pr", { op: "decide", evidence_id: captured.evidence_id, present: shown })).toMatchObject({ ok: true, undecided: 0 })
        const body = `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${head} round=${history.round} -->\n\n`
          + ["Review complete.", ...shown.map(presented)].join("\n")
        expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: head, event: "COMMENT", body, comments: [] } }))
          .toMatchObject({ ok: true })
        if (kind === "released") expect(await call("corvus_review_worktree", { op: "release", runId })).toMatchObject({ ok: true })
        const args = { op: "compute", reviewRoot, ...identity, config: {}, intent: "fresh", runId, code_head: head,
          evidence: { evidence_id: captured.evidence_id }, scope: "full" }
        const sealed = await call("corvus_review_verdict", args)
        expect(sealed).toMatchObject({ ok: true, state: "published", round: 1, counts: { total: { major: shown.length } } })
        const full = ["complete", "staged", "staged-document", "large", "delta-chain", "planned"].includes(kind)
        expect(sealed.full).toBe(full)
        expect(sealed.complete).toBe(full)
        if (kind === "narrowed") expect(sealed.coverage).toContain("plan-differs-from-check")
        if (kind === "missing-unit") expect(sealed.coverage).toContain("unit-not-covered:plain/sec:no-delivery")
        if (kind === "released") expect(sealed.coverage).toContain("evidence-released")
        if (kind === "staged-failed") expect(sealed.coverage).toContain("coverage-incomplete:view-uncovered:staged")
        const index = await call("corvus_review_persist", { op: "read_generation", reviewRoot, ...identity, code_head: head })
        expect(index.ok).toBe(true)
        let controls = ""
        for (let part = 0; part < index.strings.find((row: Value) => row.id === "controls").parts; part++) {
          const read = await call("corvus_review_persist", { op: "read_generation", reviewRoot, ...identity, code_head: head,
            generation_id: sealed.generation_id, field: "controls", part })
          expect(read.ok).toBe(true); controls += read.text
        }
        const saved = JSON.parse(controls), analysis = saved.analysis, projection = analysis.coverage_record
        expect(saved.schema).toBe("controls/5")
        if (kind !== "released") {
          const specialist = analysis.unit_results.filter((row: { tuple: UnitTuple }) => row.tuple[0] === "plain" && row.tuple[1] === "sec")
          expect(specialist).toHaveLength(5)
          const completed = !["missing-unit", "staged-failed"].includes(kind)
          expect(specialist.every((row: { status: string }) => row.status === (completed ? "completed" : "error"))).toBe(true)
          expect(projection.units.filter((row: Value) => row.label === "plain/sec")).toHaveLength(1)
          if (full) expect(projection.units.find((row: Value) => row.label === "plain/sec").settled_label).toBe("plain/sec")
        }
        if (projection) {
          for (const forbidden of ["session", "capture-", "evidence_id", "coordinates"]) expect(JSON.stringify(projection)).not.toContain(forbidden)
          if (local && full) expect(projection.views.every((view: Value) => /^[a-f0-9]{64}$/.test(view.patch_sha256))).toBe(true)
        }
        if (kind === "large") {
          expect(analysis.unit_results).toHaveLength(80); expect(projection.views[0].reviewable_files).toBe(122)
          console.log(`122-file-projection-bytes=${Buffer.byteLength(JSON.stringify(projection))}, controls-bytes=${Buffer.byteLength(controls)}`)
          expect(Buffer.byteLength(JSON.stringify(projection))).toBeLessThan(8192)
        }
        console.log(`real-coverage ${kind}: state=${sealed.state}, full=${sealed.full}, pages=${pageCount}, compute-characters=${JSON.stringify(args).length}, result-characters=${JSON.stringify(sealed).length}`)
        expect(gitCalls.some(argv => argv.includes("fetch"))).toBe(false)
        if (kind !== "released") expect(await call("corvus_review_worktree", { op: "release", runId })).toMatchObject({ ok: true })
        await call("corvus_review_lock", { op: "release", reviewRoot, runId, mode: "delete" })
        if (kind === "delta-chain") for (const round of [2, 3]) {
          const delta_base = head, runId = `delta-round-${round}`
          // Round 3 rewrites what round 2 renamed: the capture then shows a deletion that the lineage does not name.
          head = commitFiles(repo, { "file.txt": `round ${round}\n`, ...(round === 2 ? { "mode.txt": null, "moved.txt": "unchanged\n" } : { "moved.txt": "rewritten\n" }) })
          expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId })).toMatchObject({ ok: true })
          const next = await call("corvus_review_verdict", { op: "compute", reviewRoot, ...identity, config: {}, intent: "history", runId })
          expect(next).toMatchObject({ round, delta_base, refuse_delta: false, converged: round === 3 })
          const capture = await call("corvus_review_pr", { op: "capture", runId, owner: "example", name: "project", pr: 1, head_sha: head, base_sha: base })
          expect(capture).toMatchObject({ ok: true, source: "git-objects" })
          expect(await call("corvus_review_pr", { op: "lineage", capture: capture.capture, reviewed_head: delta_base })).toMatchObject({ relation: "ancestor" })
          expect(await notes(capture.evidence_id)).toMatchObject({ ok: true })
          const narrow = (...names: string[]) => writePlan({ evidence_id: capture.evidence_id, groups: { ...groups, m002: ["file.txt#*", "moved.txt#*", ...names] }, focus, delta_base, final: names.length > 1 })
          expect(await narrow("large.txt#*")).toMatchObject({ whole_scope: "code", items: [{ kind: "oversized" }, ...(round === 3 ? [{ kind: "missing", coordinate: "mode.txt#*" }] : [])] })
          expect(await narrow("large.txt#*", round === 3 ? "mode.txt#*" : "file.txt#*")).toMatchObject({ ok: true, delta_base, items: [{ kind: "oversized", unit: "m002" }] })
          for (const unit of labels) { const { read, report } = createReviewer(fake, run, capture.evidence_id)(unit, `child-${round}-${unit}`); await read()
            // A renamed file counts by its new path.
            if (round === 2 && unit === "v3/m002")
              for (const file of ["mode.txt", "moved.txt"]) expect((await report(unfinished("correctness", file))).ok).toBe(file === "moved.txt")
            expect(await report({ done })).toMatchObject({ ok: true }) }
          expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: head, event: "COMMENT", comments: [],
            body: `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${head} round=${round} -->\n\nConverged — Review complete.` } })).toMatchObject({ ok: true })
          const args = { op: "compute", reviewRoot, ...identity, config: {}, intent: "fresh", runId, code_head: head,
            scope: "delta", delta_base, evidence: { evidence_id: capture.evidence_id } }
          const result = await call("corvus_review_verdict", args)
          expect(result).toMatchObject({ ok: true, state: "published", round, full: false, complete: true, converged: true,
            coverage: ["delta-scope"], delivery_summary: "Delta coverage complete; details in saved coverage." })
          expect(await call("corvus_review_persist", { op: "read_generation", reviewRoot, ...identity, code_head: head })).toMatchObject({ full: false, complete: true })
          console.log(`real delta chain round=${round}: full=${result.full}, complete=${result.complete}, converged=${result.converged}, compute-characters=${JSON.stringify(args).length}, delta_base=${next.delta_base}`)
          expect(await call("corvus_review_worktree", { op: "release", runId })).toMatchObject({ ok: true })
          expect(await call("corvus_review_lock", { op: "release", reviewRoot, runId, mode: "delete" })).toMatchObject({ ok: true })
        }
      } finally {
        await cleanup?.(); await mock.module("../review-pr", () => realPr); await mock.module("../review-verdict", () => realVerdict)
      }
    }))
  } finally { repo.cleanup() }
}

describe("real coverage sealing", () => {
  test.each([...SCENARIOS])("%s uses real captures, briefs, reports and saved generations", kind => scenario(kind), 60_000)
})
