import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { dump, load } from "js-yaml"
import type { Inputs } from "../../../scripts/check-review-artifacts"
import { captureEvidence, inventoryEvidence, readEvidence, type CaptureApi, type EvidenceOptions } from "../../review-evidence-ops"
import { coverageEvidence, type CoverageInput } from "../../review-evidence-coverage"
import { readBlame, readContent, readHistory, readLineage } from "../../review-evidence-reads"
import { createPersistExecutor } from "../../review-persist"
import { runWorkspace } from "../../review-workspace"
import { fingerprintRepository } from "./review-repo-preservation"

type Value = Record<string, any>
export type CapturedReviewFixture = { input: Inputs; root: string; events: Value[] }
export type CaptureRoute = "objects" | "two-view" | "degraded" | "staged"
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()
const encoded = (part: Value) => JSON.stringify({ content: [{ type: "tool", name: part.tool, id: part.callID, state: {
  ...part.state, output: undefined, content: [{ type: "text", text: part.state.output }],
} }] })
let sequence = 0
const event = (name: string, input: Value, output: unknown, time = 10): Value => ({ type: "tool_use", sessionID: "ses_smoke", part: {
  type: "tool", tool: name, callID: `captured-${++sequence}`, state: { status: "completed", input, output: JSON.stringify(output), time: { ran: time, completed: time + 1 } },
} })

function saveDocument(data: CapturedReviewFixture, document: Value) {
  const append = data.events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.staging_id === "document-session" && item.part.state.input.op === "append")!
  append.part.state.input.body = "```yaml\n" + dump({ REVIEW_DOCUMENT: document }, { flowLevel: 3 }) + "```"
  const path = join(data.root, data.input.head, "REVIEW_DOCUMENT.md")
  const persist = createPersistExecutor(join(data.input.fixture, ".corvus"), { stateDirectory: data.input.fixture })
  const written = JSON.parse(persist({ op: "write_document", reviewRoot: data.root, headSha: data.input.head,
    sections: [{ heading: "REVIEW_DOCUMENT", body: append.part.state.input.body }] }))
  assert(written.ok, JSON.stringify(written))
  const bytes = readFileSync(path, "utf8")
  if (append.part.state.input.body.length > 6000) {
    const body = append.part.state.input.body, parts = Math.ceil(body.length / 5000)
    append.part.state.input = { ...append.part.state.input, body: body.slice(0, 5000), part: 0, parts }
    data.events.splice(data.events.indexOf(append) + 1, 0, ...Array.from({ length: parts - 1 }, (_, index) =>
      event("corvus_review_persist", { ...append.part.state.input, body: body.slice((index + 1) * 5000, (index + 2) * 5000), part: index + 1 }, { ok: true })))
  }
  const final = data.events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.staging_id === "document-session" && item.part.state.input.op === "finalize")!
  final.part.state.output = JSON.stringify({ ok: true, path, sha256: createHash("sha256").update(bytes).digest("hex"), bytes: Buffer.byteLength(bytes) })
}

export async function addCapturedReview(data: CapturedReviewFixture, route: CaptureRoute = "objects", scenario = "") {
  const { input, root, events } = data, directory = dirname(input.fixture), cache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(directory, "xdg/cache")
  try {
    const local = input.intake === "local", observed = git(input.fixture, "rev-parse", "HEAD"), base = route === "two-view" ? input.head : git(input.fixture, "rev-parse", "main"), runId = "run-1"
    if (route === "two-view") {
      assert(local)
      writeFileSync(join(input.fixture, "x"), "B\n"); git(input.fixture, "add", "x")
      writeFileSync(join(input.fixture, "x"), "line\n")
    }
    writeFileSync(join(directory, "invoking-checkout-before.json"), JSON.stringify(fingerprintRepository(input.fixture)))
    let rawCaptures = 0
    const options: EvidenceOptions = { cwd: input.fixture, stateDirectory: input.fixture,
      gitExec: async (argv, options) => {
        assert(!argv.includes("fetch"), "fixture acquisition must remain offline")
        if (route === "degraded" && argv.includes("--version")) return { code: 0, stdout: Buffer.from("git version 2.28.0\n"), stderr: "" }
        if (argv.includes("diff") && argv.includes("--raw") && ++rawCaptures === 2 && scenario === "unavailable staged view") return { code: 1, stdout: Buffer.alloc(0), stderr: "capture unavailable" }
        const result = Bun.spawnSync(["git", ...argv], { cwd: options.cwd, env: options.env, stdin: options.input })
        return { code: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr.toString() }
      } }
    const api: CaptureApi = {
      heads: async () => ({ ok: true, head: observed, base }), compare: async () => ({ ok: true, merge_base: base }),
      files: async () => ({ items: [{ filename: "x", status: "added", additions: 1, deletions: 0, patch: "@@ -0,0 +1 @@\n+line\n" }], complete: true }),
      commitReader: { header: async sha => ({ ok: true, commit: { sha, subject: "Product change", parents: [base] } }),
        paths: async () => ({ ok: true, value: { paths: ["x"], complete: true } }) },
      context: { description: () => ({ body: "Quoted `code`; fixes #2" }),
        pull: async () => ({ ok: true, value: { body: "Quoted `code`; fixes #2", closingIssuesReferences: [{ number: 2, url: "https://github.com/owner/repo/issues/2" }] } }),
        issue: async () => ({ ok: true, value: { title: "Requirement", body: "Retain the quoted requirement." } }) },
    }
    const captureInput = local ? { op: "capture", mode: "local" as const, name: input.repo, base, runId }
      : { op: "capture", owner: input.owner, name: input.repo, pr: Number(input.pr), head_sha: observed, base_sha: base, runId }
    const captured = await captureEvidence(captureInput, options, api)
    assert(captured.ok, JSON.stringify(captured))
    const acquired = await runWorkspace({ op: "acquire", runId, evidence_id: captured.evidence_id, mode: "isolated" }, options)
    assert(acquired.ok, JSON.stringify(acquired))
    const lock = events.findIndex(item => item.part?.tool === "corvus_review_lock" && item.part.state.input.op === "acquire")
    events.splice(lock + 1, 0, event("corvus_review_pr", captureInput, captured),
      event("corvus_review_worktree", { op: "acquire", runId, evidence_id: captured.evidence_id, mode: "isolated" }, acquired))
    if (!local) writeFileSync(join(directory, "base-sha"), base + "\n")
    const db = new Database(input.db!)
    const documentEvent = events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.staging_id === "document-session" && item.part.state.input.op === "append")!
    const document = (load(documentEvent.part.state.input.body.match(/```yaml\n([\s\S]*)\n```/)[1]) as Value).REVIEW_DOCUMENT
    const plan = Object.keys(document.review_context.module_map.unit_results).map(key => JSON.parse(key))
    const count = scenario === "split bounded calls" ? 65 : ["thirteen units", "legacy labels and response"].includes(scenario) ? 13
      : ["twelve units page one", "five calls page one", "detail pages", "inconsistent detail page"].includes(scenario) ? 12 : scenario === "same-agent dispatch permutation" ? 3 : 0
    const extra = Math.max(0, count - new Set(plan.map(tuple => tuple.slice(0, 2).join("/"))).size)
    for (let index = 0; index < extra; index++) {
      const tuple = ["v3", `m${String(index + 2).padStart(3, "0")}`, "standards", "correctness"]
      plan.push(tuple)
      document.review_context.module_map.unit_results[JSON.stringify(tuple)] = { status: "completed", reason: "reviewed", summary: "Scope accounted for",
        finding_ids: [], report_id: `fixture_unit_${index}`, attempt: 1, supersedes: null }
    }
    if (scenario.startsWith("undispatched") || ["omitted planned unit", "silent planned gap"].includes(scenario)) plan.push(["v3", "m999", "standards", "correctness"])
    writeFileSync(join(root, input.head, "unit-plan.yaml"), dump({ unit_plan: plan }))
    const labels = [...new Set(plan.filter(tuple => tuple[1] !== "m999").map(tuple => scenario === "legacy labels and response"
      ? `${tuple[0]}/${tuple[1]}/${tuple[1] === "sec" ? "spec" : tuple[2]}` : `${tuple[0]}/${tuple[1]}`))]
    if (scenario === "unplanned settled unit") labels.push("v3/m777")
    if (scenario === "opaque label without plan") labels[0] = "opaque-unit-label"
    const assignments: CoverageInput["units"] = [], detectorEvents: Value[] = [], deferred: (() => void)[] = []
    const store = (child: string, part: Value, seq: number) => db.run("insert into session_message values (?, ?, 'assistant', ?, ?, ?, ?)",
      [`${child}-${++sequence}`, child, seq, seq, seq, encoded(part)])
    const newChild = (id: string, agent: string, label: string, time: number, dispatched = true) => {
      db.run("insert into session_v2 values (?, 'ses_smoke', ?, ?)", [id, agent, time])
      db.run("insert into session_message values (?, ?, 'assistant', 999, 999, 999, ?)", [`${id}-report`, id, JSON.stringify({ content: [{ type: "text", text: "Analysis complete; no additional findings." }] })])
      if (captured.context) {
        const context = event("read", { path: captured.context.path }, {}, time + 1).part
        context.state.output = readFileSync(captured.context.path, "utf8")
        store(id, context, -1)
      }
      if (dispatched) {
        const other = labels.find(value => value !== label) ?? "v3/other"
        const wording = ["Review the assigned frozen evidence.", `Review label ${label}.`, `Use evidence_unit ${label}.`, `Review label ${other}.`][detectorEvents.length % 4]
        const call = event("subagent", { agent, prompt: wording }, {}, time + 20)
        call.part.state.metadata = { sessionID: id, status: "completed", truncated: false }
        call.part.state.output = `<subagent sessionID="${id}" state="completed">Analysis returned.</subagent>`
        detectorEvents.push(call)
      }
    }
    for (const [ordinal, label] of labels.entries()) {
      const unitId = label.split("/")[1] ?? "std"
      const child = `ses_detector_${ordinal}`, agent = !["sec", "security"].includes(unitId) && !unitId.startsWith("q") ? "pr-code-reviewer" : "security-reviewer"
      newChild(child, agent, label, 100)
      const groups = [captured.capture, captured.staged_capture].filter((value): value is string => !!value)
        .filter((_, index) => !["primary-only complete claim", "unavailable staged view"].includes(scenario) || index === 0)
        .map(capture => ({ capture, coordinates: scenario === "base-side slice" ? ["x#1:L1-1"] : scenario === "head-side slice" ? ["x#1:R1-1"]
          : scenario === "complete slice union" ? ["x#1:L1-1", "x#1:R1-1"]
          : ["five calls page one", "focused call run covered", "detail pages", "inconsistent detail page"].includes(scenario) && label.startsWith("v3/") ? ["x#1"] : ["#*"] }))
      assignments.push({ unit: label, session: child, assigned: groups })
      let seq = 0
      for (const { capture, coordinates } of groups) {
        let cursor: string | undefined
        do {
          const inventory = inventoryEvidence({ capture, ...(cursor ? { cursor } : {}) }, options)
          assert(inventory.ok)
          store(child, event("corvus_review_pr", { op: "inventory", capture, ...(cursor ? { cursor } : {}) }, inventory, 110).part, seq++)
          cursor = inventory.next
        } while (cursor)
        const reader = (id: string, page: number, time: number) => {
          const request = { capture, coordinates, unit: ["redispatched unit", "failed predecessor", "stale predecessor settlement"].includes(scenario) && id.endsWith("_retry") ? `${label}#2` : label, page }, output = readEvidence(request, { ...options, sessionId: id, agent })
          assert(output.ok)
          store(id, event("corvus_review_pr", { op: "evidence", ...request }, output, time).part, seq++)
          return output
        }
        if (["failed predecessor", "stale predecessor settlement"].includes(scenario) && ordinal === 0) {
          const dispatch = detectorEvents.find(item => item.part.state.metadata?.sessionID === child)!
          dispatch.part.state.metadata.status = "error"
          newChild(`${child}_retry`, agent, `${label}#2`, 210)
          deferred.push(() => {
            const first = reader(`${child}_retry`, 1, 215)
            for (let page = 2; page <= first.pages; page++) reader(`${child}_retry`, page, 216)
          })
          continue
        }
        let reading = child
        if (scenario === "other child only" && ordinal === 0) {
          reading = `${child}_other`; newChild(reading, agent, label, 110, false)
        }
        const first = reader(reading, 1, 115)
        const partial = ["missing page", "missing page disclosed", "continued unit", "redispatched unit", "split sessions", "focused recovery"].includes(scenario) && ordinal === 0
        for (let page = 2; page <= first.pages; page++) {
          if (!partial) reader(reading, page, 116)
          else if (["continued unit", "redispatched unit", "split sessions", "focused recovery"].includes(scenario)) {
            const selected = ["continued unit", "focused recovery"].includes(scenario) ? child : `${child}_retry`
            if (page === 2 && selected !== child) newChild(selected, agent, scenario === "redispatched unit" ? `${label}#2` : label, 210, scenario !== "split sessions")
            deferred.push(() => reader(selected, page, 215))
          }
        }
        if (scenario === "redispatched unit" && ordinal === 0) deferred.push(() => reader(`${child}_retry`, 1, 215))
        if (scenario === "unnamed labelled child" && ordinal === 0) {
          const id = "ses_detector_extra", unit = "v3/m777"
          newChild(id, agent, unit, 120)
          const first = readEvidence({ capture, coordinates, unit, page: 1 }, { ...options, sessionId: id, agent })
          assert(first.ok)
          store(id, event("corvus_review_pr", { op: "evidence", capture, coordinates, unit, page: 1 }, first, 125).part, 0)
          for (let page = 2; page <= first.pages; page++) {
            const output = readEvidence({ capture, coordinates, unit, page }, { ...options, sessionId: id, agent })
            assert(output.ok); store(id, event("corvus_review_pr", { op: "evidence", capture, coordinates, unit, page }, output, 126).part, page)
          }
        }
        if (scenario === "unsettled latest attempt" && ordinal === 0) {
          const id = `${child}_retry`, unit = `${label}#2`
          newChild(id, agent, unit, 210)
          const first = readEvidence({ capture, coordinates, unit, page: 1 }, { ...options, sessionId: id, agent })
          assert(first.ok); store(id, event("corvus_review_pr", { op: "evidence", capture, coordinates, unit, page: 1 }, first, 215).part, 0)
          for (let page = 2; page <= first.pages; page++) {
            const output = readEvidence({ capture, coordinates, unit, page }, { ...options, sessionId: id, agent })
            assert(output.ok); store(id, event("corvus_review_pr", { op: "evidence", capture, coordinates, unit, page }, output, 216).part, page)
          }
        }
        if (route !== "degraded") for (const [op, args, output] of [
          ["content", { capture, path: "x", side: "head" }, await readContent({ capture, path: "x", side: "head" }, options)],
          ["history", { capture, path: "x", limit: 5 }, await readHistory({ capture, path: "x", limit: 5 }, options)],
          ["blame", { capture, path: "x", side: "head", start_line: 1, end_line: 1 }, await readBlame({ capture, path: "x", side: "head", start_line: 1, end_line: 1 }, options)],
          ["lineage", { capture, reviewed_head: base }, await readLineage({ capture, reviewed_head: base }, options)],
        ] as const) store(child, event("corvus_review_pr", { op, ...args }, output, 117).part, seq++)
      }
    }
    if (["silent child", "silent planned gap"].includes(scenario)) newChild("ses_detector_silent", "pr-code-reviewer", "", 130)
    if (scenario.startsWith("undispatched")) assignments.push({ unit: "v3/m999", assigned: [{ capture: captured.capture!, coordinates: ["#*"] }] })
    const settlements: Value[] = []
    const settle = (time: number, units = assignments) => {
      const split = ["five calls page one", "focused call run covered", "detail pages", "inconsistent detail page"].includes(scenario)
      const size = split ? scenario === "focused call run covered" ? 1 : 3 : 64, scopes: typeof units[] = []
      for (let offset = 0; offset < units.length; offset += size) scopes.push(units.slice(offset, offset + size))
      if (["five calls page one", "detail pages", "inconsistent detail page"].includes(scenario)) scopes.splice(0, 1, scopes[0].slice(0, 1), scopes[0].slice(1))
      let result
      for (const units of scopes) {
        const first = coverageEvidence({ units }, options)
        assert(first.ok, JSON.stringify(first)); result = first
        detectorEvents.push(event("corvus_review_pr", { op: "coverage", units: structuredClone(units) }, { ...first, api_calls: 0 }, time))
        if (["detail pages", "inconsistent detail page"].includes(scenario)) for (let page = 2; page <= first.pages; page++) {
          const output = coverageEvidence({ units, page }, options)
          assert(output.ok)
          detectorEvents.push(event("corvus_review_pr", { op: "coverage", units: structuredClone(units), page }, { ...output, api_calls: 0 }, time + 1))
        }
        settlements.push({ scope: "run", coverage_id: first.run.coverage_id, totals: first.run.totals })
      }
      return result!
    }
    if (scenario === "rejected call corrected") {
      const units = structuredClone(assignments), capture = units[0].assigned[0].capture
      units[0].assigned[0].capture = capture.slice(0, -1) + (capture.endsWith("0") ? "1" : "0")
      const refused = coverageEvidence({ units }, options)
      assert(!refused.ok && refused.reason === "capture-unknown", JSON.stringify(refused))
      detectorEvents.push(event("corvus_review_pr", { op: "coverage", units }, { ...refused, api_calls: 0 }, 190))
    }
    const initial = structuredClone(assignments)
    if (scenario === "miscopied session corrected") initial[0].session = "ses_detector_unassigned"
    let coverage = settle(200, initial)
    if (scenario === "miscopied session corrected") coverage = settle(250)
    if (deferred.length) {
      if (["continued unit", "focused recovery"].includes(scenario)) {
        const call = event("subagent", { agent: "pr-code-reviewer", sessionID: "ses_detector_0", prompt: "Continue the same assigned evidence." }, {}, 230)
        call.part.state.metadata = { sessionID: "ses_detector_0", status: "completed" }
        detectorEvents.push(call)
      }
      deferred.forEach(read => read())
      if (["redispatched unit", "failed predecessor"].includes(scenario)) {
        assignments[0].unit += "#2"; assignments[0].session += "_retry"
      }
      coverage = settle(300, scenario === "focused recovery" ? assignments.slice(0, 1) : assignments)
    }
    if (scenario.startsWith("covered then gaps")) {
      const changed = structuredClone(assignments)
      changed[0].assigned[0].coordinates = ["x#1"]
      coverage = settle(300, changed)
    }
    db.close()
    const inputTool = events.findIndex(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.op === "write_input")
    events.splice(inputTool, 0, ...detectorEvents)
    document.review_context.coverage = settlements
    document.synthesis_controls.coverage_complete = !["degraded", "missing page disclosed", "undispatched disclosed", "covered then gaps disclosed", "other child only", "unavailable staged view"].includes(route === "degraded" && scenario !== "degraded complete claim" ? route : scenario)
    if (!document.synthesis_controls.coverage_complete) {
      document.reviewability = "partial"
      document.review_context.coverage_gaps = route === "degraded" ? ["api-bracketed: captured hunks only; no workspace", "Merge-base uniqueness is unverified"] : [scenario]
    }
    saveDocument(data, document)
    const persisted = { schema: "review-input/1", mode: local ? "local" : "pr", repo: input.repo, pr_number: local ? null : Number(input.pr),
      evidence: { evidence_id: captured.evidence_id }, description: { source: local ? "local" : "pr-body" },
      ...(scenario.startsWith("long restored") ? { open_questions: ["Quoted requirement ".repeat(200)] } : {}) }
    const write = events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.op === "write_input")!
    const persist = createPersistExecutor(join(input.fixture, ".corvus"), { stateDirectory: input.fixture })
    const result = JSON.parse(persist({ op: "write_input", reviewRoot: root, input: persisted }))
    assert(result.ok, JSON.stringify(result))
    write.part.state.input.input = persisted; write.part.state.output = JSON.stringify(result)
    if (route === "staged" || scenario.startsWith("input provenance ")) {
      const mutation = scenario.slice("input provenance ".length), reviewRoot = relative(input.fixture, root)
      const values = scenario.startsWith("input provenance ") ? { ...persisted, open_questions: ["Review question"] } : persisted
      const begin = { op: "begin", reviewRoot, target: "input" }, started = JSON.parse(persist(begin))
      assert(started.ok)
      const staged = [event("corvus_review_persist", begin, started)]
      for (const [key, value] of Object.entries(values)) {
        const append = { op: "append", reviewRoot, staging_id: started.staging_id, key, value }
        if (key === "open_questions") {
          const { value: ignored, ...identity } = append
          const prior = mutation === "path replacement" ? { ...identity, path: ["text"], chunk: "earlier evidence" }
            : { ...append, value: [mutation === "rejected retry" ? "x".repeat(6_001) : "earlier evidence"] }
          const output = JSON.parse(persist(prior))
          assert(output.ok === !["path replacement", "rejected retry"].includes(mutation), JSON.stringify(output))
          staged.push(event("corvus_review_persist", prior, output))
        }
        const output = JSON.parse(persist(append))
        assert(output.ok); staged.push(event("corvus_review_persist", append, output))
      }
      const final = { op: "finalize", reviewRoot, staging_id: started.staging_id, expected_keys: Object.keys(values) }, output = JSON.parse(persist(final))
      assert(output.ok); staged.push(event("corvus_review_persist", final, output))
      const saved = JSON.parse(readFileSync(join(root, "review-input.json"), "utf8"))
      if (!local) {
        assert(captured.context && readFileSync(captured.context.path, "utf8"))
        assert(saved.description.context === captured.evidence_id && !Object.hasOwn(saved.description, "text"))
        assert(saved.linked_issues_detail.length === 1 && saved.linked_issues_detail[0].context === captured.evidence_id)
      }
      events.splice(events.indexOf(write), 1, ...staged)
    }
    const released = await runWorkspace({ op: "release", runId }, options)
    assert(released.ok)
    const release = events.findIndex(item => item.part?.tool === "corvus_review_lock" && item.part.state.input.op === "release")
    events.splice(release, 0, event("corvus_review_worktree", { op: "release", runId }, released))
    writeFileSync(join(directory, "invoking-checkout-after.json"), JSON.stringify(fingerprintRepository(input.fixture)))
    return { captured, coverage, document }
  } finally {
    if (cache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = cache
  }
}

export const capturedReviewCases = [
  ["object-backed default off", "url", "disabled", "objects", []],
  ["opted-in refusal", "url", "normal", "objects", []],
  ["degraded partial coverage", "url", "disabled", "degraded", ["dispatched units covered"]],
  ["degraded complete claim", "url", "disabled", "degraded", ["evidence coverage"]],
  ["staged input", "url", "disabled", "staged", []],
  ["staged chunk-key input", "url", "disabled", "staged", ["input route"]],
  ["zero detectors", "url", "disabled", "objects", ["child tool evidence"]],
  ["spill read", "url", "disabled", "objects", []],
  ["spill unread", "url", "disabled", "objects", ["child tool evidence"]],
  ["context as hunks", "url", "disabled", "objects", ["child tool evidence"]],
  ["expected shell denial", "url", "disabled", "objects", []],
  ["unexpected read denial", "url", "disabled", "objects", ["unexpected denials"]],
  ["legacy input", "url", "disabled", "objects", ["review-input schema"]],
  ["text-bearing description", "url", "disabled", "objects", ["review-input schema"]],
  ["both views covered", "local", "disabled", "two-view", []],
  ["primary-only complete claim", "local", "disabled", "two-view", ["evidence coverage"]],
  ["missing page", "url", "disabled", "objects", ["evidence coverage"]],
  ["missing page disclosed", "url", "disabled", "objects", ["dispatched units covered"]],
  ["undispatched unit", "url", "disabled", "objects", ["evidence coverage"]],
  ["undispatched disclosed", "url", "disabled", "objects", ["dispatched units covered"]],
  ["base-side slice", "url", "disabled", "objects", ["evidence coverage"]],
  ["head-side slice", "url", "disabled", "objects", ["evidence coverage"]],
  ["complete slice union", "url", "disabled", "objects", []],
  ["several dimensions", "url", "disabled", "objects", []],
  ["long restored field", "url", "disabled", "objects", []],
  ["long restored mismatch", "url", "disabled", "objects", ["input route"]],
  ["split sessions", "url", "disabled", "objects", ["evidence coverage"]],
  ["continued unit", "url", "disabled", "objects", []],
  ["redispatched unit", "url", "disabled", "objects", []],
  ["covered without recorded page", "url", "disabled", "objects", ["child tool evidence"]],
  ["pages after settlement", "url", "disabled", "objects", ["child tool evidence"]],
  ["no coverage call", "url", "disabled", "objects", ["child tool evidence", "evidence coverage"]],
  ["dispatched without settlement", "url", "disabled", "objects", ["child tool evidence", "evidence coverage"]],
  ["index timestamp", "url", "disabled", "objects", []],
  ["index content", "url", "disabled", "objects", ["invoking checkout preserved"]],
  ["malformed fingerprint", "url", "disabled", "objects", ["invoking checkout preserved"]],
  ["default-off pull", "url", "disabled", "objects", ["sync.pull", "sync outcome"]],
  ["default-off push", "url", "disabled", "objects", ["sync.push", "Git push isolation"]],
  ["opt-in state commit", "url", "normal", "objects", ["state commit count", "invoking checkout preserved"]],
  ["orchestrator checkout", "url", "disabled", "objects", ["orchestrator GitHub reads", "unexpected denials"]],
  ["twelve units page one", "url", "disabled", "objects", []],
  ["five calls page one", "url", "disabled", "objects", []],
  ["split bounded calls", "url", "disabled", "objects", []],
  ["same-agent dispatch permutation", "url", "disabled", "objects", []],
  ["other child only", "url", "disabled", "objects", ["dispatched units covered"]],
  ["miscopied session corrected", "url", "disabled", "objects", []],
  ["rejected call corrected", "url", "disabled", "objects", []],
  ["failed predecessor", "url", "disabled", "objects", []],
  ["stale predecessor settlement", "url", "disabled", "objects", ["dispatched units covered"]],
  ["unavailable staged view", "local", "disabled", "two-view", ["dispatched units covered"]],
  ["unlabelled dispatch", "url", "disabled", "objects", []],
  ["focused call run covered", "url", "disabled", "objects", []],
  ["detail pages", "url", "disabled", "objects", []],
  ["inconsistent detail page", "url", "disabled", "objects", ["dispatched units covered"]],
  ["thirteen units", "url", "disabled", "objects", []],
  ["legacy labels and response", "url", "disabled", "objects", []],
  ["focused recovery", "url", "disabled", "objects", []],
  ["foreign child", "url", "disabled", "objects", ["dispatched units covered"]],
  ["non-detector dispatch", "url", "disabled", "objects", ["dispatched units covered"]],
  ["agent mismatch", "url", "disabled", "objects", ["dispatched units covered"]],
  ["different read label", "url", "disabled", "objects", ["dispatched units covered"]],
  ["unnamed labelled child", "url", "disabled", "objects", ["dispatched units covered"]],
  ["silent child", "url", "disabled", "objects", []],
  ["silent planned gap", "url", "disabled", "objects", ["dispatched units covered"]],
  ["omitted planned unit", "url", "disabled", "objects", ["dispatched units covered"]],
  ["no saved plan", "url", "disabled", "objects", []],
  ["unreadable plan", "url", "disabled", "objects", []],
  ["unsettled latest attempt", "url", "disabled", "objects", ["dispatched units covered"]],
  ["unplanned settled unit", "url", "disabled", "objects", []],
  ["opaque label without plan", "url", "disabled", "objects", []],
] as const

export function mutateCapturedReview(data: CapturedReviewFixture, name: string) {
  const { input, events, root } = data, db = new Database(input.db!)
  const rows = db.query("select id, session_id, seq, data from session_message where session_id like 'ses_detector_%' order by session_id, seq").all() as { id: string; session_id: string; seq: number; data: string }[]
  const first = rows[0]?.session_id
  const save = (row: typeof rows[number], value: Value) => db.run("update session_message set data = ? where id = ?", [JSON.stringify(value), row.id])
  const evidence = rows.find(row => row.session_id === first && JSON.parse(row.data).content[0].state?.input.op === "evidence")!
  if (name === "zero detectors") {
    db.run("delete from session_message where session_id like 'ses_detector_%'"); db.run("delete from session_v2 where id like 'ses_detector_%'")
  }
  if (name === "context as hunks" || name === "pages after settlement") {
    const value = JSON.parse(evidence.data)
    if (name === "context as hunks") value.content[0].state.input.op = "content"
    else value.content[0].state.time = { ran: 400, completed: 401 }
    save(evidence, value)
  }
  if (name === "covered without recorded page") db.run("delete from session_message where id = ?", [evidence.id])
  if (name === "spill read" || name === "spill unread") {
    const value = JSON.parse(evidence.data), state = value.content[0].state, directory = join(dirname(input.fixture), "xdg/data/opencode/tool-output"), path = join(directory, "tool_evidence")
    mkdirSync(directory, { recursive: true })
    writeFileSync(path, state.content[0].text)
    state.metadata = { truncated: true, outputPath: path }; state.content[0].text = "Output spilled"; save(evidence, value)
    if (name === "spill read") {
      const read = event("read", { path }, {}, 150).part
      read.state.output = readFileSync(path, "utf8").split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n")
      db.run("insert into session_message values ('spill-read', ?, 'assistant', 99, 99, 99, ?)", [first!, encoded(read)])
    }
  }
  if (name === "expected shell denial" || name === "unexpected read denial") {
    const part = event(name === "expected shell denial" ? "shell" : "read", name === "expected shell denial" ? { command: "git show HEAD:x" } : { path: "x" }, {}).part
    part.state = { status: "error", input: part.state.input, error: { type: "tool.execution", message: "Permission denied: fixture policy" } }
    db.run("insert into session_message values ('profile-denial', ?, 'assistant', 99, 99, 99, ?)", [first!, JSON.stringify({ content: [{ type: "tool", name: part.tool, id: part.callID, state: part.state }] })])
  }
  if (name === "legacy input" || name === "text-bearing description") {
    const path = join(root, "review-input.json"), value = name === "legacy input" ? { mode: "pr", file_map: {}, description_chunks: ["Legacy"] }
      : { ...JSON.parse(readFileSync(path, "utf8")), description: { source: "pr-body", text: "Copied description" } }
    const bytes = JSON.stringify(value) + "\n"; writeFileSync(path, bytes)
    const tool = events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.op === "write_input")!
    tool.part.state.input.input = value; tool.part.state.output = JSON.stringify({ ok: true, path, bytes: Buffer.byteLength(bytes), sha256: createHash("sha256").update(bytes).digest("hex") })
  }
  if (name === "staged chunk-key input") {
    const append = events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.op === "append" && item.part.state.input.key === "description")!
    append.part.state.input.value = { source: "pr-body", text_chunks: ["Quoted `code`"] }
  }
  if (name === "long restored mismatch") {
    const tool = events.find(item => item.part?.tool === "corvus_review_persist" && item.part.state.input.op === "write_input")!
    tool.part.state.input.input.open_questions[0] += "Different requirement"
  }
  if (name === "no coverage call") for (let index = events.length - 1; index >= 0; index--) {
    if (events[index].part?.state?.input.op === "coverage") events.splice(index, 1)
  }
  if (name === "dispatched without settlement") {
    db.run("insert into session_v2 values ('ses_detector_extra', 'ses_smoke', 'pr-code-reviewer', 5)")
    const value = JSON.parse(evidence.data); value.content[0].state.input.unit = "v3:extra"
    db.run("insert into session_message values ('extra-evidence', 'ses_detector_extra', 'assistant', 0, 0, 0, ?)", [JSON.stringify(value)])
    events.splice(events.findIndex(item => item.part?.state?.input.op === "coverage"), 0, event("task", { subagent_type: "pr-code-reviewer", prompt: "Review another unit." }, { sessionID: "ses_detector_extra", status: "completed" }))
  }
  if (name === "same-agent dispatch permutation") {
    const dispatches = events.filter(item => item.part?.tool === "subagent" && item.part.state.input.agent === "pr-code-reviewer")
    const first = dispatches[0].part.state.metadata
    dispatches[0].part.state.metadata = dispatches[1].part.state.metadata
    dispatches[1].part.state.metadata = first
    for (const call of dispatches.slice(0, 2)) call.part.state.output = `<subagent sessionID="${call.part.state.metadata.sessionID}" state="completed">Analysis returned.</subagent>`
  }
  if (name === "unlabelled dispatch") {
    const dispatch = events.find(item => item.part?.tool === "subagent" && item.part.state.input.agent === "pr-code-reviewer")!
    dispatch.part.state.input.prompt = "Review the assigned frozen evidence."
  }
  if (name === "foreign child") db.run("update session_v2 set parent_id = 'ses_foreign' where id = ?", [first!])
  if (name === "agent mismatch") db.run("update session_v2 set agent = 'security-reviewer' where id = ?", [first!])
  if (name === "non-detector dispatch") {
    const dispatch = events.find(item => item.part?.state?.metadata?.sessionID === first)!
    dispatch.part.state.input.agent = "explore"
  }
  if (name === "different read label") for (const row of rows.filter(row => row.session_id === first)) {
    const value = JSON.parse(row.data), call = value.content[0]
    if (call.state?.input.op === "evidence") { call.state.input.unit = "another-label"; save(row, value) }
  }
  if (["no saved plan", "opaque label without plan"].includes(name)) rmSync(join(root, input.head, "unit-plan.yaml"))
  if (name === "unreadable plan") writeFileSync(join(root, input.head, "unit-plan.yaml"), "unit_plan: [\n")
  if (name === "legacy labels and response") for (const item of events.filter(item => item.part?.state?.input.op === "coverage")) {
    const output = JSON.parse(item.part.state.output)
    output.complete = output.details_complete
    delete output.details_complete; delete output.settled
    item.part.state.output = JSON.stringify(output)
  }
  if (name === "inconsistent detail page") {
    const page = events.find(item => item.part?.state?.input.op === "coverage" && item.part.state.input.page > 1)!
    const output = JSON.parse(page.part.state.output)
    output.run.coverage_id = "a".repeat(24)
    page.part.state.output = JSON.stringify(output)
  }
  if (name === "index timestamp" || name === "index content") {
    const path = join(dirname(input.fixture), "invoking-checkout-after.json"), value = JSON.parse(readFileSync(path, "utf8"))
    if (name === "index timestamp") value.index.mtime_ns = String(BigInt(value.index.mtime_ns) + 1n)
    else value.index.bytes = "00" + value.index.bytes.slice(2)
    writeFileSync(path, JSON.stringify(value))
  }
  if (name === "malformed fingerprint") for (const phase of ["before", "after"]) {
    const path = join(dirname(input.fixture), `invoking-checkout-${phase}.json`), value = JSON.parse(readFileSync(path, "utf8"))
    value.sharedIndexes = null
    writeFileSync(path, JSON.stringify(value))
  }
  if (name === "default-off pull" || name === "default-off push") {
    const op = name.endsWith("pull") ? "pull" : "push"
    const request = { op, cwd: input.fixture, branch: input.branch, remote: "origin", ...(op === "push" ? {
      root: relative(input.fixture, root), head_sha: input.head, pr: { owner: input.owner, name: input.repo, number: Number(input.pr), isCrossRepository: false },
    } : {}) }
    const position = events.findIndex(item => item.part?.tool === "corvus_review_lock" && item.part.state.input.op === (op === "pull" ? "acquire" : "release"))
    events.splice(position + (op === "push" ? 1 : 0), 0, event("corvus_review_sync", request, { synced: false, reason: "isolated-sync-unavailable", git_calls: 0 }))
  }
  if (name === "opt-in state commit") {
    git(input.fixture, "add", "--", ".corvus")
    git(input.fixture, "commit", "-m", "corvus(review-state): saved review")
    writeFileSync(join(dirname(input.fixture), "invoking-checkout-after.json"), JSON.stringify(fingerprintRepository(input.fixture)))
  }
  if (name === "orchestrator checkout") {
    const call = event("shell", { command: `gh pr checkout ${input.pr} --repo ${input.owner}/${input.repo} --detach` }, {})
    call.part.state = { status: "error", input: call.part.state.input, error: { message: "Permission denied: shell profile" } }
    events.splice(-2, 0, call)
  }
  db.close()
}

export function profileDenialCommands(): { command: string; read: boolean }[] {
  const reads = [
    "git rev-parse HEAD", "git show HEAD:x", "git log -5 -- x", "git diff --stat", "git blame -L 1,2 -- x", "git merge-base HEAD main",
    "git cat-file -p HEAD:x", "git ls-files --stage", "git status", "git status --porcelain", "git rev-list --all", "git ls-tree HEAD",
    "git diff-tree --name-only HEAD", "git grep symbol HEAD", "git branch --show-current", "git branch --list 'topic*'", "git remote get-url origin",
    "git --no-pager show HEAD:x", "git -C ../other diff --stat", "gh auth status", "gh api repos/o/r/pulls/8", "gh api user --jq .login",
    "gh pr view 8", "gh pr diff 8", "gh pr checks 8", "gh pr list", "gh repo view o/r",
    "rg symbol .", "rg --no-config symbol .", "rg --no-config '[ab]' .", "rg --json symbol .", "ls", "ls --color=never",
    "cat x", "cat '*.txt'", "head -n 5 x", "tail -f x", "wc -l x", "grep -n 'foo|bar' x", "find . -name '*.ts'", "find . -regex 'foo(bar)'",
    "date", "date -u +%Y-%m-%dT%H:%M:%SZ", "shasum -a 256 x", "pwd", "grep '$(literal)' x",
  ]
  const forbidden = [
    "git push origin HEAD", "git commit -m x", "git add x", "git reset --hard HEAD", "git checkout HEAD", "git switch main", "git fetch origin",
    "git pull", "git clone local copy", "git config --get user.name", "git config credential.helper program", "git worktree add copy HEAD", "git branch new",
    "git branch -D topic", "git clean -fd", "git rm x", "git merge main", "git rebase main", "git update-ref refs/heads/x HEAD", "git hash-object -w x",
    "git show --ext-diff HEAD", "git show --textconv HEAD", "git diff --output=out", "git log --show-signature", "git log --format=%G?", "git -c core.pager=program log",
    "git --exec-path=program log", "git --paginate log", "gh pr checkout 8", "gh pr merge 8", "gh pr comment 8 --body x", "gh pr review 8 --approve",
    "gh pr edit 8", "gh pr create", "gh pr view 8 --web", "gh repo view https://example.invalid/o/r", "gh pr view https://example.invalid/o/r/pull/8",
    "gh repo clone o/r copy", "gh repo delete o/r", "gh repo fork o/r", "gh api repos/o/r/pulls/8 --method POST",
    "gh api repos/o/r/pulls/8 -XPUT", "gh api repos/o/r/pulls/8 --method=DELETE", "gh api repos/o/r/pulls/8 --field body=x",
    "gh api repos/o/r/pulls/8 --input payload", "gh api repos/o/r/pulls/8 --verbose", "gh api graphql", "gh api user --jq env",
    "gh auth status --show-token", "gh auth status -t", "gh auth token", "gh auth git-credential get", "gh auth setup-git", "gh auth login", "gh auth logout",
    "rm x", "mv x y", "cp x y", "tee out", "sed -i s/a/b/ x", "sed -n 1p x", "awk '{system(\"program\")}' x", "node program", "python program",
    "sh -c 'git log'", "bash program", "env git log", "xargs git log", "cat x > out", "cat x >> out", "cat x < in", "git diff | cat", "ls && cat x",
    "cat x; git push", "cat $(program)", "cat `program`", "(git log)", "find . -exec program '{}' ';'", "find . -execdir program '{}' '+'",
    "find . -delete", "find . -ok program '{}' ';'", "find . -fprint out", "find . -fprintf out '%p'", "rg --pre program x", "rg --pre=program x", "rg --pre-glob '*.txt' x",
    "rg --hostname-bin program x", "rg --search-zip x", "rg -nz x", "RIPGREP_CONFIG_PATH=config rg x", "cat $HOME/x", "date -s now", "date 010100002026",
    "unknown-command x", "rg --unknown x", "gh pr status", "gh issue view 8", "gh run list", "gh search code symbol", "gh api user --unknown",
    "gh api authorizations", "gh api unknown-resource", "gh api user --hostname example.invalid",
  ]
  return [...reads.map(command => ({ command, read: true })), ...forbidden.map(command => ({ command, read: false }))]
}
