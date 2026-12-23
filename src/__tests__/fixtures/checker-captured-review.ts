import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import { dump, load } from "js-yaml"
import type { Inputs } from "../../../scripts/check-review-artifacts"
import { captureEvidence, type CaptureApi, type EvidenceOptions } from "../../review-evidence-ops"
import { createPersistExecutor } from "../../review-persist"
import { runWorkspace } from "../../review-workspace"
import { fingerprintRepository } from "./review-repo-preservation"
import { acquire as acquireLock, release as releaseLock } from "../../review-lock"
import { savedRoundOptions } from "../../../scripts/review-round-audit"
import { installSavedRound, releaseEvidence, reviewUnits } from "./checker-saved-round"

type Value = Record<string, any>
export type CapturedReviewFixture = { input: Inputs; root: string; events: Value[] }
export type CaptureRoute = "objects" | "two-view" | "degraded" | "staged" | "staged-rejected" | "staged-path"
/** `resealed` leaves the evidence live for `resealPresentedRound`, which releases it. */
export type SavedStateOptions = { planned?: string[][]; oldFormat?: boolean; resealed?: true }
let sequence = 0
const event = (name: string, input: Value, output: unknown, time = 10): Value => ({ type: "tool_use", sessionID: "ses_smoke", part: {
  type: "tool", tool: name, callID: `captured-${++sequence}`, state: { status: "completed", input, output: JSON.stringify(output), time: { ran: time, completed: time + 1 } },
} })
const position = (events: Value[], name: string, op: string) => events.findIndex(item => item.part?.tool === name && item.part.state.input.op === op)

function store(db: Database, child: string, { part }: Value, seq = ++sequence) {
  const { output, ...state } = part.state, content = [{ type: "text", text: output }]
  db.run("insert into session_message values (?, ?, 'assistant', ?, ?, ?, ?)", [`stored-${++sequence}`, child, seq, seq, seq,
    JSON.stringify({ content: [{ type: "tool", name: part.tool, id: part.callID, state: state.status === "error" ? state : { ...state, content } }] })])
}

function dispatchChild(db: Database, id: string, agent: string): Value {
  db.run("insert into session_v2 values (?, 'ses_smoke', ?, ?)", [id, agent, ++sequence])
  const call = event("subagent", { agent, prompt: "Review the assigned frozen evidence." }, {}, 120)
  Object.assign(call.part.state, { metadata: { sessionID: id, status: "completed", truncated: false }, output: `<subagent sessionID="${id}" state="completed">Analysis returned.</subagent>` })
  return call
}

/** Runs the real capture, workspace, plan and reviewer operations offline and records their calls in the trace. */
export async function addCapturedReview({ input, root, events }: CapturedReviewFixture, route: CaptureRoute, saved: SavedStateOptions = {}) {
  const directory = dirname(input.fixture), cache = process.env.XDG_CACHE_HOME, db = new Database(input.db!)
  process.env.XDG_CACHE_HOME = join(directory, "xdg/cache")
  try {
    const git = (...args: string[]) => Bun.spawnSync(["git", "-C", input.fixture, ...args]).stdout.toString().trim()
    const local = input.intake === "local", twoViews = route === "two-view"
    const observed = git("rev-parse", "HEAD"), base = twoViews ? input.head : git("rev-parse", "main"), runId = "run-1"
    if (twoViews) {
      writeFileSync(join(input.fixture, "x"), "staged\n"); git("add", "x")
      writeFileSync(join(input.fixture, "x"), "line\n")
    }
    const fingerprint = (phase: string) => writeFileSync(join(directory, `invoking-checkout-${phase}.json`), JSON.stringify(fingerprintRepository(input.fixture)))
    fingerprint("before")
    const options: EvidenceOptions = { cwd: input.fixture, stateDirectory: input.fixture, gitExec: async (argv, options) => {
      assert(!argv.includes("fetch"), "fixture acquisition must remain offline")
      if (route === "degraded" && argv.includes("--version")) return { code: 0, stdout: Buffer.from("git version 2.28.0\n"), stderr: "" }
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
    const acquire = { op: "acquire" as const, runId, evidence_id: captured.evidence_id, mode: "isolated" as const }
    events.splice(position(events, "corvus_review_lock", "acquire") + 1, 0, event("corvus_review_pr", captureInput, captured),
      event("corvus_review_worktree", acquire, await runWorkspace(acquire, options)))
    if (!local) writeFileSync(join(directory, "base-sha"), base + "\n")
    const persist = createPersistExecutor(join(input.fixture, ".corvus"), { stateDirectory: input.fixture }), reviewRoot = relative(input.fixture, root)
    const call = (request: Value) => { const output = JSON.parse(persist(request)); return { output, event: event("corvus_review_persist", request, output) } }
    const value = { schema: "review-input/1", mode: local ? "local" : "pr", repo: input.repo, pr_number: local ? null : Number(input.pr),
      evidence: { evidence_id: captured.evidence_id }, description: { source: local ? "local" : "pr-body" }, open_questions: ["Review question"] }
    const writes = [call({ op: "write_input", reviewRoot, input: value })]
    if (route.startsWith("staged")) {
      const earlier = route === "staged-path" ? { path: ["text"], chunk: "earlier evidence" } : { value: [route === "staged" ? "earlier evidence" : "x".repeat(6_001)] }
      writes[0] = call({ op: "begin", reviewRoot, target: "input" })
      const staging_id = writes[0].output.staging_id
      writes.push(call({ op: "append", reviewRoot, staging_id, key: "open_questions", ...earlier }))
      for (const [key, item] of Object.entries(value)) writes.push(call({ op: "append", reviewRoot, staging_id, key, value: item }))
      writes.push(call({ op: "finalize", reviewRoot, staging_id, expected_keys: Object.keys(value) }))
    }
    assert(writes.every((write, index) => write.output.ok === !(index === 1 && ["staged-rejected", "staged-path"].includes(route))), JSON.stringify(writes.map(write => write.output)))
    // A plan needs its run's lock; the seal below takes the lock itself.
    assert(acquireLock({ reviewRoot: root, runId }, savedRoundOptions(input)).ok)
    const planned = call({ op: "write_meta", reviewRoot, headSha: input.head, name: "unit-plan.yaml", meta: { evidence_id: captured.evidence_id, groups: {}, final: true } })
    assert(releaseLock({ reviewRoot: root, runId, mode: "delete" }, savedRoundOptions(input)).ok)
    assert(planned.output.ok, JSON.stringify(planned.output))
    if (saved.planned) writeFileSync(planned.output.path, dump({ unit_plan: [...(load(readFileSync(planned.output.path, "utf8")) as { unit_plan: string[][] }).unit_plan, ...saved.planned] }))
    const detectorEvents = await reviewUnits(db, options, captured, planned.output.dispatch)
    events.splice(position(events, "corvus_review_persist", "write_input"), 1, ...writes.map(write => write.event), planned.event, ...detectorEvents)
    if (!saved.oldFormat) await installSavedRound({ input, root, events }, { keepLock: true })
    if (!saved.resealed) await releaseEvidence({ input, root, events }, runId)
    fingerprint("after")
  } finally {
    db.close()
    if (cache === undefined) delete process.env.XDG_CACHE_HOME
    else process.env.XDG_CACHE_HOME = cache
  }
}

function withDb<T>(data: CapturedReviewFixture, use: (db: Database) => T): T {
  const db = new Database(data.input.db!)
  try { return use(db) } finally { db.close() }
}
const sql = (statement: string) => (data: CapturedReviewFixture) => { withDb(data, db => db.run(statement)) }

/** Edits the first detector's last stored call of one operation and its decoded output. */
export function editDetector(data: CapturedReviewFixture, op: string, change: (state: Value, output: Value) => void, session = "ses_detector_0") {
  withDb(data, db => {
    const row = db.query("select id, data from session_message where session_id = ? and json_extract(data, '$.content[0].state.input.op') = ? order by seq desc").get(session, op) as { id: string; data: string }
    const value = JSON.parse(row.data), state = value.content[0].state, output = JSON.parse(state.content[0].text)
    state.content[0].text = ""; change(state, output); state.content[0].text ||= JSON.stringify(output)
    db.run("update session_message set data = ? where id = ?", [JSON.stringify(value), row.id])
  })
}
const evidence = (change: (state: Value, output: Value) => void) => (data: CapturedReviewFixture) => editDetector(data, "evidence", change)
const parent = (name: string, op: string, change: (input: Value, output: Value) => void) => ({ events }: CapturedReviewFixture) => {
  const { state } = events[position(events, name, op)].part, output = JSON.parse(state.output)
  change(state.input, output); state.output = JSON.stringify(output)
}
const plan = (change: (output: Value) => void) => parent("corvus_review_persist", "write_meta", (_, output) => change(output))
const compute = (change: (state: Value, output: Value) => void) => ({ events }: CapturedReviewFixture) => {
  const { state } = events.findLast(item => item.part?.tool === "corvus_review_verdict" && item.part.state.input.intent === "fresh")!.part, output = JSON.parse(state.output)
  change(state, output); state.output = JSON.stringify(output)
}
const report = (change: (state: Value, output: Value) => void) => (data: CapturedReviewFixture) => editDetector(data, "report", change)
/** A second session of the first unit, with the calls of the first that `ops` names. */
const retried = (ops: string[]) => (data: CapturedReviewFixture) => withDb(data, db => {
  const dispatched = dispatchChild(db, "ses_detector_retry", "pr-code-reviewer"), first = data.events.findIndex(item => item.part?.state?.input?.prompt?.startsWith("Review unit"))
  data.events.splice(first, 0, dispatched)
  for (const op of ops) db.run("insert into session_message select 'retry_' || id, 'ses_detector_retry', type, seq, time_created, time_updated, data from session_message where session_id = 'ses_detector_0' and json_extract(data, '$.content[0].state.input.op') = ?", [op])
})
const fingerprints = (change: (value: Value) => void, phases = ["after"]) => ({ input }: CapturedReviewFixture) => {
  for (const phase of phases) {
    const path = join(dirname(input.fixture), `invoking-checkout-${phase}.json`), value = JSON.parse(readFileSync(path, "utf8"))
    change(value); writeFileSync(path, JSON.stringify(value))
  }
}
const spill = (read: boolean, bytes?: string) => (data: CapturedReviewFixture) => {
  const directory = join(dirname(data.input.fixture), "xdg/data/opencode/tool-output"), path = join(directory, "tool_evidence")
  mkdirSync(directory, { recursive: true })
  evidence((state, output) => {
    writeFileSync(path, bytes ?? JSON.stringify(output))
    state.metadata = { truncated: true, outputPath: path }; state.content[0].text = "Output spilled"
  })(data)
  const call = event("read", { path }, {}, 150)
  call.part.state.output = readFileSync(path, "utf8").split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n")
  if (read) withDb(data, db => store(db, "ses_detector_0", call, (db.query("select max(seq) as seq from session_message where session_id = 'ses_detector_0' and data like '%Output spilled%'").get() as { seq: number }).seq))
}
const denied = (name: string, input: Value) => (data: CapturedReviewFixture) => {
  const call = event(name, input, {})
  call.part.state = { status: "error", input, error: { type: "tool.execution", message: "Permission denied: fixture policy" } }
  withDb(data, db => store(db, "ses_detector_0", call))
}
const runArea = ({ events }: CapturedReviewFixture) => dirname(JSON.parse(events[position(events, "corvus_review_worktree", "acquire")].part.state.output).store)

type CapturedReviewCase = { name: string; route?: CaptureRoute; fail?: string; detail?: string; change?: (data: CapturedReviewFixture) => void }
const delivery = "child tool evidence", covered = "dispatched units covered", checkout = "invoking checkout preserved", lifecycle = "workspace lifecycle"
export const capturedReviewCases: CapturedReviewCase[] = [
  { name: "object-backed PR" },
  { name: "both LOCAL views", route: "two-view" },
  { name: "LOCAL view never read", route: "two-view", fail: delivery, detail: "child's own", change: sql("delete from session_message where session_id = 'ses_detector_0' and data like '%staged%' and data like '%\"op\":\"evidence\"%'") },
  { name: "disclosed degraded capture", route: "degraded", fail: covered, detail: "degraded capture" },
  { name: "spilled page read by its child", change: spill(true) },
  { name: "spilled page never read", fail: delivery, detail: "child's own", change: spill(false) },
  { name: "oversized spill", fail: delivery, detail: "evidence file exceeds", change: spill(false, "x".repeat(16_777_217)) },
  { name: "missing page", fail: delivery, detail: "child's own", change: evidence((_, output) => { output.pages = 2; output.complete = false }) },
  { name: "page without one assigned file", fail: delivery, detail: "child's own", change: evidence((_, output) => { output.items = [] }) },
  { name: "page and accepted done in one turn", fail: delivery, detail: "earlier turn", change: data => withDb(data, db => {
    const [page, last] = ["evidence", "report"].map(op => db.query("select id, data from session_message where session_id = 'ses_detector_0' and json_extract(data, '$.content[0].state.input.op') = ?").get(op) as { id: string; data: string })
    db.run("update session_message set data = ? where id = ?", [JSON.stringify({ content: [page, last].flatMap(({ data }) => JSON.parse(data).content) }), page.id])
    db.run("delete from session_message where id = ?", [last.id])
  }) },
  { name: "unit without done", fail: delivery, detail: "open in the reviewer sessions, but not in the seal", change: report(state => { delete state.input.done }) },
  { name: "done after the seal", fail: covered, detail: "no accepted done", change: data => { compute(state => { state.time = { ran: 300 } })(data); report(state => { state.time = { ran: 400, completed: 401 } })(data) } },
  { name: "unfinished row hidden by the seal", fail: "evidence coverage", detail: "unfinished standards/correctness", change: report(state => { state.input.done.unfinished = [{ axis: "standards", dimension: "correctness", reason: "No time." }] }) },
  { name: "seal calls a read unit unread", fail: delivery, detail: "sealed as unread", change: compute((_, output) => { output.full = false; output.coverage = ["unit-not-covered:plain/std:no-delivery"] }) },
  { name: "removed compute argument", fail: delivery, detail: "removed arguments: sampled", change: compute(state => { state.input.sampled = false }) },
  { name: "context read as evidence", fail: delivery, detail: "child's own", change: evidence(state => { state.input.op = "content" }) },
  { name: "page read by another child", fail: delivery, detail: "child's own", change: sql("update session_message set session_id = 'ses_gatherer' where session_id = 'ses_detector_0' and data like '%\"op\":\"evidence\"%'") },
  { name: "foreign child", fail: covered, detail: "not a child of the orchestrator", change: sql("update session_v2 set parent_id = 'ses_foreign' where id = 'ses_detector_0'") },
  { name: "agent mismatch", fail: covered, detail: "with that agent", change: sql("update session_v2 set agent = 'security-reviewer' where id = 'ses_detector_0'") },
  { name: "agent differs from the dispatch line", fail: covered, detail: "another agent than its dispatch line", change: plan(output => { output.dispatch[0].agent = "security-reviewer" }) },
  { name: "non-detector dispatch", fail: covered, detail: "none briefed", change: ({ events }) => { events.find(item => item.part?.state?.input?.prompt?.startsWith("Review unit plain/std"))!.part.state.input.agent = "explore" } },
  { name: "session read for another unit", fail: covered, detail: "worked for another unit", change: evidence(state => { state.input.unit = "plain/sec" }) },
  { name: "newest finished session counts, also with an unfinished row", fail: "evidence coverage", detail: "unfinished standards/correctness", change: data => { retried(["brief", "evidence", "report"])(data); report(state => { state.input.done.unfinished = [{ axis: "standards", dimension: "correctness", reason: "No time." }] })(data) } },
  { name: "retried unit counts by its completed session", change: retried(["brief", "evidence"]) },
  { name: "misleading dispatch prompt", change: ({ events }) => { for (const item of events) if (item.part?.state?.input.prompt) item.part.state.input.prompt = "Use evidence_unit v3/other." } },
  { name: "no accepted plan write", fail: covered, detail: "no dispatch line", change: plan(output => { delete output.dispatch }) },
  { name: "omitted planned unit", fail: covered, detail: "v3/m999: planned unit has no completed reviewer", change: ({ input, root }) =>
    writeFileSync(join(root, input.head, "unit-plan.yaml"), "unit_plan: [[plain, std, standards, correctness], [v3, m999, standards, correctness]]\n") },
  { name: "expected shell denial", change: denied("shell", { command: "git show HEAD:x" }) },
  { name: "unexpected read denial", fail: "unexpected denials", change: denied("read", { path: "x" }) },
  { name: "input content mismatch", fail: "input route", change: parent("corvus_review_persist", "write_input", input => { input.input.open_questions = ["Different requirement"] }) },
  { name: "index timestamp only", change: fingerprints(value => { value.index.mtime_ns += "1" }) },
  { name: "changed index", fail: checkout, detail: "changed", change: fingerprints(value => { value.index.bytes = "00" + value.index.bytes.slice(2) }) },
  { name: "changed working file", fail: checkout, detail: "changed", change: fingerprints(value => { value.workingTree.x.sha256 = "f".repeat(64) }) },
  { name: "equally malformed fingerprints", fail: checkout, detail: "invalid", change: fingerprints(value => { value.sharedIndexes = null }, ["before", "after"]) },
  { name: "missing fingerprint", fail: checkout, change: ({ input }) => rmSync(join(dirname(input.fixture), "invoking-checkout-after.json")) },
  { name: "foreign snapshot", fail: lifecycle, detail: "acquisition", change: data => parent("corvus_review_worktree", "acquire", (_, output) => { output.path = data.input.fixture })(data) },
  { name: "missing release", fail: lifecycle, detail: "release", change: ({ events }) => { events.splice(position(events, "corvus_review_worktree", "release"), 1) } },
  { name: "leftover run area", fail: lifecycle, detail: "leftover run area", change: data => { mkdirSync(runArea(data), { recursive: true }) } },
]
