import { describe, expect, mock, test } from "bun:test"
import { spawnSync } from "node:child_process"
import * as fs from "node:fs"
import { join } from "node:path"
import { readRunCoverage } from "../review-evidence-coverage"
import { locateCapture } from "../review-run-area"
import * as prModule from "../review-pr"
import * as verdictModule from "../review-verdict"
import { registerTools } from "../v2/register-tools"
import type { UnitTuple } from "../review-document-shape"
import type { GitExec } from "../review-git"
import { createFakeContext } from "./fake-context"
import { withLocalEnvironment } from "./fixtures/review-local-states"
import { commitFiles, createFixtureRepository, withTemporaryDirectory } from "./fixtures/review-repo-preservation"

const realPr = { ...prModule }, realVerdict = { ...verdictModule }
const makePr = prModule.createPrExecutor, makeVerdict = verdictModule.createVerdictExecutor
type Value = Record<string, any>
type Scenario = "complete" | "missing-unit" | "no-delivery" | "wrong-identity" | "retry" | "no-settlement" | "released" | "staged"
  | "staged-unassigned" | "staged-failed" | "metadata-omitted" | "large" | "delta-chain" | "planned" | "narrowed" | "unchecked" | "replanned"
const dimensions = ["architecture", "correctness", "conventions", "security"] as const

async function scenario(kind: Scenario) {
  const repo = createFixtureRepository({ files: { "file.txt": "before\n", "mode.txt": "unchanged\n", ...(kind === "planned" ? { "code.ts": "line\n".repeat(40) } : {}) } })
  try {
    const base = repo.git(["rev-parse", "HEAD"]).toString().trim()
    fs.chmodSync(join(repo.root, "mode.txt"), 0o755)
    const extra = kind === "large" ? Object.fromEntries(Array.from({ length: 119 }, (_, n) => [`extra-${n}.txt`, `extra ${n}\n`]))
      : kind === "planned" ? { "code.ts": `first\n${"line\n".repeat(40)}last\n`, "code.test.ts": "test\n", "docs/guide.md": "guide\n" } : kind === "delta-chain" ? { "code.ts": "code\n" } : {}
    let head = commitFiles(repo, { "file.txt": "after\n", "mode.txt": "unchanged\n", "large.txt": "evidence line\n".repeat(3500), ...extra })
    repo.git(["remote", "add", "origin", "https://github.com/example/project.git"])
    const local = ["staged", "staged-unassigned", "staged-failed"].includes(kind)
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
      const call = async (toolName: string, args: object, agent = "corvus-review", sessionID = "orchestrator"): Promise<Value> => {
        const tool = fake.tools.get(toolName)!
        return JSON.parse((await tool.execute(args, { agent, sessionID } as Parameters<typeof tool.execute>[1])).content as string)
      }
      try {
        const runId = `review-${kind}`, captured = await call("corvus_review_pr", { op: "capture", runId, name: "project",
          ...(local ? { mode: "local", base } : { owner: "example", pr: 1, head_sha: head, base_sha: base }) })
        expect(captured).toMatchObject({ ok: true, source: "git-objects" })
        const reviewRoot = local ? "reviews/local-main" : "reviews/pr1", identity = local ? { name: "project", pr: null, branch: "main" }
          : { owner: "example", name: "project", pr: 1 }
        expect(await call("corvus_review_lock", { op: "acquire", reviewRoot, runId })).toMatchObject({ ok: true })
        const plan: UnitTuple[] = [["plain", "std", "standards", "architecture"], ["plain", "std", "standards", "correctness"],
          ["plain", "std", "standards", "conventions"], ["plain", "sec", "spec", "security"]]
        plan.push(["plain", "sec", "standards", "security"], ["v3", "security", "standards", "security"])
        for (const dimension of dimensions.slice(0, 3)) plan.push(["plain", "sec", "spec", dimension], ["v3", "m002", "standards", dimension])
        for (const dimension of dimensions) plan.push(["v3", "q001", "spec", dimension])
        if (kind === "large") for (let n = 2; n <= 17; n++) for (const dimension of dimensions) plan.push(["v3", `q${String(n).padStart(3, "0")}`, "spec", dimension])
        const planned = kind === "planned", files = ["file.txt", "mode.txt", ...(planned ? [] : ["large.txt", ...Object.keys(extra)])].map(path => `${path}#*`)
        const groups = Object.fromEntries(plan.map(([, id]) => [id, id.startsWith("m") ? planned ? [...files, "code.ts#1"] : files : ["file.txt#*"]]))
        const explicit = ["staged-unassigned", "staged-failed", "metadata-omitted", "unchecked"].includes(kind)
        const writePlan = (meta: object) => call("corvus_review_persist", { op: "write_meta", reviewRoot, headSha: head, name: "unit-plan.yaml", meta: { unit_plan: plan, ...meta } })
        const checked = { evidence_id: captured.evidence_id, groups, final: true, ...(kind === "narrowed" ? { delta_base: base } : {}) }
        if (kind === "narrowed") expect(await call("corvus_review_pr", { op: "lineage", capture: captured.capture, reviewed_head: base })).toMatchObject({ relation: "ancestor" })
        if (planned) expect(await writePlan({ ...checked, final: false })).toMatchObject({ reason: "plan-incomplete", items: ["code.test.ts#*", "code.ts#2", "docs/guide.md#*", "large.txt#*"].map(coordinate => ({ kind: "missing", coordinate })) })
        const filled = explicit ? undefined : await writePlan(checked)
        if (planned) for (const { row: [pass, unit, axis, ...checks] } of filled!.items) for (const check of checks) plan.push([pass, unit, axis, check])
        const labels = [...new Set(plan.map(row => row.slice(0, 2).join("/")))]
        const captureIds = [captured.capture, ...(captured.staged_capture ? [captured.staged_capture] : [])]
        const coordinates = kind === "metadata-omitted" ? ["file.txt#*", "large.txt#*"] : ["#*"]
        const assigned = captureIds.filter(id => !["staged-unassigned", "staged-failed"].includes(kind) || id === captured.capture).map(capture => ({ capture, coordinates }))
        let pageCount = 0
        const deliver = async (unit: string) => {
          const agent = kind === "wrong-identity" && unit === "plain/sec" ? "pr-code-reviewer"
            : unit === "v3/security" || unit === "plain/sec" || unit.startsWith("v3/q") ? "security-reviewer" : "pr-code-reviewer"
          for (const group of assigned) {
            const request = { op: "evidence", capture: group.capture, unit, ...(explicit ? { coordinates } : {}) }, first = await call("corvus_review_pr", { ...request, page: 1 }, agent, `detector-${unit}`)
            expect(first.ok).toBe(true); pageCount += first.pages
            for (let page = 2; page <= first.pages; page++) expect((await call("corvus_review_pr", { ...request, page }, agent, `detector-${unit}`)).ok).toBe(true)
          }
        }
        const latest = labels.filter(label => kind !== "missing-unit" || label !== "plain/sec")
          .flatMap(label => ["retry", "planned"].includes(kind) && label === labels[0] ? [...(planned ? [label] : []), `${label}#2`] : [label])
        const units = latest.map(unit => ({ unit, ...(explicit ? { assigned } : {}), ...(kind === "no-delivery" && unit === "plain/sec" ? {} : { session: `detector-${unit}` }) }))
        let settlement: Value | undefined
        if (kind !== "no-settlement") {
          if (kind === "retry") await deliver(labels[0])
          for (const unit of latest) if (kind !== "no-delivery" || unit !== "plain/sec") await deliver(unit)
          if (kind === "staged-failed") {
            const located = locateCapture(repo.root, captured.staged_capture)
            if (!located.ok) throw new Error(located.reason)
            fs.unlinkSync(join(located.directory, "manifest.json"))
          }
          settlement = await call("corvus_review_pr", { op: "coverage", evidence_id: captured.evidence_id, units })
          expect(settlement).toMatchObject({ ok: true, settled: true, page: 1 })
          expect(settlement.details_complete).toBe(settlement.pages === 1)
          for (let page = 2; page <= settlement.pages; page++) {
            const detail = await call("corvus_review_pr", { op: "coverage", evidence_id: captured.evidence_id, units, page })
            expect(detail).toMatchObject({ ok: true, run: settlement.run, coverage_id: settlement.coverage_id })
          }
          const located = locateCapture(repo.root, captured.capture)
          if (!located.ok) throw new Error(located.reason)
          expect(fs.readdirSync(join(located.area.root, "coverage-order"))).toHaveLength(1)
        }
        const runRecord = readRunCoverage(repo.root, captured.evidence_id)
        expect(runRecord.ok).toBe(true)
        if (!runRecord.ok) throw new Error(runRecord.reason)
        if (settlement) {
          expect(settlement.run.coverage_id).toBe(runRecord.record.coverage_id)
          expect(settlement.run.totals).toEqual(runRecord.record.totals)
          expect(settlement.run.captures.map(({ uncovered_by_reason, limitation, ...capture }: Value) => capture))
            .toEqual(runRecord.record.captures.map(({ evidence_id, uncovered, excluded, ...capture }) => capture))
        } else {
          expect(runRecord.record.units).toEqual([])
          expect(runRecord.record.captures.every(capture => capture.covered_hunks === 0 && capture.uncovered_hunks === capture.hunks)).toBe(true)
        }
        if (planned) expect(runRecord.record.units.slice(0, 3).map(unit => unit.assigned[0].coordinates)).toEqual([["code.ts#*"], ["code.ts#*"], ["code.ts#*"]])
        if (kind === "wrong-identity") expect(runRecord.record.units.find(unit => unit.unit === "plain/sec"))
          .toMatchObject({ status: "covered", settled_session: "detector-plain/sec", sessions: [{ agent: "pr-code-reviewer", status: "covered" }] })
        if (local) { expect(captured.staged_capture).toBeString(); if (runRecord.ok) expect(runRecord.record.captures).toHaveLength(2) }
        const history = await call("corvus_review_verdict", { op: "compute", reviewRoot, ...identity, config: {}, intent: "history", runId })
        expect(history).toMatchObject({ ok: true, round: 1 })
        if (explicit || kind === "replanned") {
          await call("corvus_review_lock", { op: "release", reviewRoot, runId, mode: "delete" })
          if (kind === "replanned") { await writePlan({ ...checked, groups: { ...groups, m002: ["file.txt#*"] } }); await call("corvus_review_pr", { op: "coverage", evidence_id: captured.evidence_id, units: [{ unit: "v3/m002#2" }] }) }
          expect(await writePlan(kind === "unchecked" ? { evidence_id: null } : checked)).toMatchObject({ ok: true })
          await call("corvus_review_lock", { op: "acquire", reviewRoot, runId })
        }
        const count = kind === "delta-chain" ? 0 : kind === "large" ? 10 : 2
        const body = `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${head} round=${history.round} -->\n\n`
          + (kind === "delta-chain" ? "Review complete." : Array.from({ length: count - 1 }, (_, n) => `**major** (standards/correctness, logic-standards-plain-std-${String(n + 1).padStart(3, "0")}): Fixture finding`).join("\n")
            + "\n**major** (standards/security, sec-standards-plain-sec-001): Independent security finding")
        expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: head, event: "COMMENT", body, comments: [] } }))
          .toMatchObject({ ok: true })
        if (kind === "released") expect(await call("corvus_review_worktree", { op: "release", runId })).toMatchObject({ ok: true })
        const args = { op: "compute", reviewRoot, ...identity, config: {}, intent: "fresh", runId, code_head: head,
          evidence: { evidence_id: captured.evidence_id }, scope: "full", sampled: false, reduced_scope: false,
          aliases: [], aliases_omitted: 0, incomplete_units: [], incomplete_units_omitted: 0,
          coverage_gaps: [], ledger_limitation: null }
        const sealed = await call("corvus_review_verdict", args)
        expect(sealed).toMatchObject({ ok: true, state: "published", round: 1, counts: { total: { major: count } } })
        const full = ["complete", "retry", "staged", "large", "delta-chain", "planned"].includes(kind)
        expect(sealed.full).toBe(full)
        expect(sealed.complete).toBe(full)
        if (["narrowed", "unchecked"].includes(kind)) expect(sealed.coverage).toContain("plan-differs-from-check")
        if (kind === "replanned") expect(sealed.coverage).toContain("unit-not-covered:v3/m002:not-in-record")
        if (kind === "missing-unit") expect(sealed.coverage).toContain("unit-not-covered:plain/sec:not-in-record")
        if (kind === "no-delivery") expect(sealed.coverage).toContain("unit-not-covered:plain/sec:no-delivery")
        if (kind === "wrong-identity") expect(sealed.coverage).toContain("unit-not-covered:plain/sec:identity-mismatch")
        if (kind === "no-settlement") expect(sealed.coverage).toContain(`unit-not-covered:${labels[0]}:not-in-record`)
        if (kind === "released") expect(sealed.coverage).toContain("evidence-released")
        if (["staged-unassigned", "staged-failed"].includes(kind)) expect(sealed.coverage).toContain("coverage-incomplete:view-uncovered:staged")
        if (kind === "metadata-omitted") expect(sealed.coverage).toContain("coverage-incomplete:records-uncovered:1")
        if (kind !== "no-settlement") expect(pageCount).toBeGreaterThan(1)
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
          const completed = !["missing-unit", "no-delivery", "wrong-identity", "no-settlement", "staged-unassigned", "metadata-omitted"].includes(kind)
          expect(specialist.every((row: { status: string }) => row.status === (completed ? "completed" : "error"))).toBe(true)
          expect(projection.units.filter((row: Value) => row.label === "plain/sec")).toHaveLength(1)
          if (full) expect(projection.units.find((row: Value) => row.label === "plain/sec").settled_label).toBe("plain/sec")
        }
        if (projection) {
          for (const forbidden of ["session", "capture-", "evidence_id", "coordinates"]) expect(JSON.stringify(projection)).not.toContain(forbidden)
          if (kind === "retry") expect(projection.units[0].settled_label).toBe(`${labels[0]}#2`)
          if (local && full) expect(projection.views.every((view: Value) => /^[a-f0-9]{64}$/.test(view.patch_sha256))).toBe(true)
        }
        if (kind === "large") {
          expect(plan).toHaveLength(80); expect(projection.views[0].reviewable_files).toBe(122)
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
          const narrow = (...names: string[]) => writePlan({ evidence_id: capture.evidence_id, groups: { ...groups, m002: ["file.txt#*", "moved.txt#*", ...names] }, delta_base, final: names.length > 1 })
          expect(await narrow("large.txt#*")).toMatchObject({ whole_scope: "code", items: [{ kind: "oversized" }, ...(round === 3 ? [{ kind: "missing", coordinate: "mode.txt#*" }] : [])] })
          expect(await narrow("large.txt#*", round === 3 ? "mode.txt#*" : "file.txt#*")).toMatchObject({ ok: true, delta_base, items: [{ kind: "oversized", unit: "m002" }] })
          const units = labels.map(unit => ({ unit, session: `child-${round}-${unit}` }))
          for (const unit of units) {
            const agent = unit.unit === "plain/sec" || unit.unit === "v3/security" || unit.unit.startsWith("v3/q") ? "security-reviewer" : "pr-code-reviewer"
            const request = { op: "evidence", capture: capture.capture, unit: unit.unit }
            const first = await call("corvus_review_pr", { ...request, page: 1 }, agent, unit.session)
            expect(first.ok).toBe(true)
            for (let page = 2; page <= first.pages; page++) expect((await call("corvus_review_pr", { ...request, page }, agent, unit.session)).ok).toBe(true)
          }
          expect(await call("corvus_review_pr", { op: "coverage", evidence_id: capture.evidence_id, units })).toMatchObject({ ok: true, settled: true })
          expect(await call("corvus_review_persist", { op: "write_candidate", reviewRoot, candidate: { commit_id: head, event: "COMMENT", comments: [],
            body: `<!-- corvus-review v2 path=.corvus/${reviewRoot} head=${head} round=${round} -->\n\nConverged — Review complete.` } })).toMatchObject({ ok: true })
          const args = { op: "compute", reviewRoot, ...identity, config: {}, intent: "fresh", runId, code_head: head,
            scope: "delta", delta_base, evidence: { evidence_id: capture.evidence_id }, sampled: false, reduced_scope: false,
            aliases: [], aliases_omitted: 0, incomplete_units: [], incomplete_units_omitted: 0, coverage_gaps: [], ledger_limitation: null }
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
  test.each(["complete", "missing-unit", "no-delivery", "wrong-identity", "retry", "no-settlement", "released", "staged", "staged-unassigned", "staged-failed",
    "metadata-omitted", "large", "delta-chain", "planned", "narrowed", "unchecked", "replanned"] as Scenario[])(
    "%s uses real captures, detector deliveries, settlements and saved generations", kind => scenario(kind), 60_000)
})
