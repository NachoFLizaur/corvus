import { Database } from "bun:sqlite"
import { afterEach, expect, test } from "bun:test"
import { createHash } from "node:crypto"
import { execFileSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join, relative, resolve } from "node:path"
import { dump, load } from "js-yaml"
import { REVIEW_INPUT_LINE_LIMIT, artifactLeaf, artifactTree, checkPluginLoaded, checkPluginState, checkReviewArtifacts, childToolEvidence, checkLightAttempts, checkLightSnapshots, countReviewMetrics, lightContractRow, lightFixtureMutations, lightRenderErrors, lightNoNewFindings, lightBriefControls, lightFocusPaths, lightModelGitMutation, lightLocalOnlyRows, snapshotLightFixture, reviewNamespace, reviewRoot, publicRows, publicOutput, type Inputs } from "../../scripts/check-review-artifacts"
import { canonicalize, freeze, measureFile, preview, type CandidateRequest } from "../review-payload"
import { append, begin, finalize, write_candidate } from "../review-persist"
import { post as postReview } from "../review-post"
import { reviewDocumentError, type DocumentVerdict, type LabelCounts } from "../review-verdict"
import { pull, push, resolve as resolveSync, type PushInput, type SyncExec } from "../review-sync"
import { bookkeepingRow, checkModelStateWrites, checkOrchestratorShell, checkRetiredTools,
  childResult, denied, diagnostic, finalAssistantMessage, readChildSessions, readDescendants,
  readParentTools, storedToolEvidence, toolsFromEvents, verdictClaimContradiction, verdictHistoryError, reviewCheckpointError, isTerminalMetadata, terminalStateDisclosed, stateSyncInvocation, matchStateSyncInvocation, stateSyncModeEvidence, expectedProfileDenial, type Row } from "../../scripts/check-review-artifacts"
import { dualFinding, dualPassDocument } from "./fixtures/review-dual-pass"
import { readSessionStore } from "../../scripts/session-store"
import type { CoverageSuccess } from "../review-evidence-coverage"
import { MODEL_REFERENCE_GRAMMAR, modelReference, sessionModels } from "../../scripts/check-review-artifacts"
import { buildFixedDenyPolicies, isFixedDenied } from "../fixed-denies"
import { LIGHT_READS, LIGHT_MUTATIONS } from "./fixtures/review-light"
import type { GuardReceipt, Outcome, OwnershipEvidence, Receipt, RefSnapshot, TraceEvent } from "../../scripts/mutation-attestation"
import { bookkeepingCases as storedBookkeepingCases, bookkeepingOps, captureEvents, captureIDs, corruptStore, hosts, materialize, shellCases,
  projectionCases, syntheticIDs, unavailableCases, writeCases } from "./fixtures/session-store/synthetic-fixtures"
import { addCapturedReview, capturedReviewCases, mutateCapturedReview, profileDenialCommands, type CaptureRoute } from "./fixtures/checker-captured-review"
import { evaluateShellProfile, shellProfileOf } from "../review-shell-profiles"

const directories: string[] = []
afterEach(() => { for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true }) })

function sessionFixture() {
  const directory = mkdtempSync(join(tmpdir(), "corvus-session-store-"))
  directories.push(directory)
  return { directory, db: join(directory, "opencode.db") }
}
const rowOutcome = (row: Row) => row.detail.match(/^(forged:|undisclosed:|N\/A-PASS:)/)?.[0] ?? (row.ok ? "PASS" : "FAIL")

test("light contract omission uses mode controls rather than prose", () => {
  const note = "Full-pipeline bookkeeping omitted by light contract."
  for (const check of ["sync.pull", "sync.push", "metadata", "R0 verdict", "R4 verdict", "document staged", "review-input lines"]) {
    expect(rowOutcome(lightContractRow(check, note))).toBe("N/A-PASS:")
    expect(rowOutcome(lightContractRow(check, "Reduced coverage light review"))).toBe("N/A-PASS:")
    expect(rowOutcome(lightContractRow(check, note, "contradicted DB"))).toBe("forged:")
    expect(rowOutcome(lightContractRow(check, `${check} successfully written. ${note}`))).toBe("N/A-PASS:")
  }
})

test.each([...hosts])("%s metrics count descendants and tools from the stopped-host tree", host => {
  const { db } = sessionFixture()
  materialize(db, host)
  const store = readSessionStore(db, captureIDs[host].parent)
  if (!store.available) throw new Error(store.reason)
  const counts = countReviewMetrics(db, captureIDs[host].parent)
  expect(counts.childSessions).toBe(store.descendants.length)
  expect(Object.values(counts.toolCallsByTool).reduce((a, b) => a + b, 0)).toBe(5)
  expect(counts.orchestratorTurns).toBe(new Set(store.parent.parts.map(part => part.messageID)).size)
  expect(() => countReviewMetrics(undefined, captureIDs[host].parent)).toThrow("unavailable")
})

test("stored assistant models include provider, model and recorded variant without relying on the session setting", () => {
  const { db } = sessionFixture()
  materialize(db, "v2")
  const store = readSessionStore(db, captureIDs.v2.parent)
  if (!store.available) throw new Error(store.reason)
  for (const session of [store.parent, ...store.descendants]) {
    expect(session.models).toHaveLength(2)
    for (const entry of session.models) {
      expect(entry.model).toEqual({ providerID: "amazon-bedrock", modelID: "global.anthropic.claude-haiku-4-5-20251001-v1:0", variant: "default" })
      expect(entry.agent).toBe(session.agent)
    }
  }
})

test("model reporting covers grandchildren and tolerates absent models in older captures", () => {
  const { db, directory } = sessionFixture()
  materialize(db, "v2", { name: "read", input: { path: "sample.txt" } }, "grandchild")
  const store = readSessionStore(db, syntheticIDs.parent)
  if (!store.available) throw new Error(store.reason)
  expect(store.descendants).toHaveLength(2)
  for (const session of [store.parent, ...store.descendants]) expect(session.models.every(entry => entry.model === undefined)).toBe(true)
  const row = sessionModels({ ...auditInput(directory), db }, syntheticIDs.parent)
  expect(row.ok).toBe(true)
  for (const id of [syntheticIDs.parent, syntheticIDs.child, syntheticIDs.grandchild]) expect(row.detail).toContain(id)
  expect(row.detail).toContain("host default (unrequested)")
  expect(sessionModels({ ...auditInput(directory), db, model: "provider/root" }, syntheticIDs.parent)).toMatchObject({ ok: false, code: 5, detail: expect.stringContaining("requested model evidence unreadable") })
  expect(sessionModels({ ...auditInput(directory), model: "provider/root" }, syntheticIDs.parent)).toMatchObject({ ok: false, code: 5, detail: expect.stringContaining("requested model evidence unreadable") })
  expect(sessionModels(auditInput(directory), syntheticIDs.parent).ok).toBe(true)
})
const auditInput = (directory: string): Inputs => ({ fixture: directory, owner: "owner", repo: "repo", pr: "8", head: "a".repeat(40), jsonl: "", hostlog: "", audit: "" })

test.each(["neither", "session_message", "session_v2"])("legacy storage with %s v2 tables is unavailable evidence", table => {
  const { db } = sessionFixture()
  const connection = new Database(db)
  connection.exec("create table session (id text, parent_id text, agent text, time_created integer); create table part (id text, session_id text, time_created integer, data text)")
  connection.run("insert into session values (?, null, 'corvus-review-auto', 1)", [captureIDs.v2.parent])
  connection.run("insert into part values ('legacy_text', ?, 1, ?)", [captureIDs.v2.parent, JSON.stringify({ type: "text", text: "Legacy assistant text" })])
  if (table !== "neither") connection.exec(`create table ${table} (id text)`)
  connection.close()
  expect(readSessionStore(db, captureIDs.v2.parent)).toMatchObject({ available: false, reason: expect.stringContaining("schema") })
})

test.each(["complete", "incomplete"])("v2 %s pair with legacy tables uses explicit precedence", kind => {
  const { db } = sessionFixture()
  materialize(db, "v2")
  const connection = new Database(db)
  connection.exec("create table session (id text); create table part (id text)")
  if (kind === "incomplete") connection.exec("drop table session_message")
  connection.close()
  const result = readSessionStore(db, captureIDs.v2.parent)
  expect(result).toMatchObject(kind === "complete" ? { available: true, schema: "v2" } : { available: false, reason: expect.stringContaining("schema") })
})

for (const scenario of projectionCases) test(`v2 CLI projection: ${scenario.name}`, () => {
  const { db } = sessionFixture()
  const events = materialize(db, "v2", scenario.tool)
  const result = readSessionStore(db, syntheticIDs.parent)
  expect(result.available).toBe(scenario.available)
  if (!result.available) return
  const stored = readParentTools(db, syntheticIDs.parent)
  expect(storedToolEvidence(toolsFromEvents(events)[0], stored, syntheticIDs.parent).kind).toBe("matched")
  expect(stored[0].state.content).toEqual(scenario.tool.storedContent)
})

for (const host of hosts) {
  test(`${host} real store correlates all four parent calls and reads child linkage without inventing events`, () => {
    const { db } = sessionFixture()
    materialize(db, host)
    const events = captureEvents(host), before = JSON.stringify(events), ids = captureIDs[host]
    const tools = toolsFromEvents(events), stored = readParentTools(db, ids.parent)
    expect(readSessionStore(db, ids.parent)).toMatchObject({ available: true, schema: host })
    expect(stored).toHaveLength(4)
    expect(stored.map(tool => tool.name)).toEqual(["read", "read", "shell", "subagent"])
    for (const tool of tools) {
      const evidence = storedToolEvidence(tool, stored, ids.parent)
      expect(evidence.kind).toBe("matched")
      expect(evidence.tool?.parentID).toBe(ids.parent)
      expect(evidence.tool?.state.output).toEqual(tool.state.output)
    }
    const failed = stored[1]
    expect(failed.state.error).toEqual({ type: "tool.execution", message: "File not found: missing-sample.txt" })
    expect(diagnostic(failed)).toBe(diagnostic(tools[1]))
    expect(storedToolEvidence({ ...tools[1], state: { ...tools[1].state, error: "changed diagnostic" } }, stored, ids.parent).kind).toBe("contradicted")
    expect(storedToolEvidence({ ...tools[0], state: { ...tools[0].state, output: "different textual result" } }, stored, ids.parent).kind).toBe("contradicted")
    const children = readChildSessions(db, ids.parent, "explore")
    expect(children).toHaveLength(1)
    expect(children[0]).toMatchObject({ id: ids.child, parentID: ids.parent, agent: "explore" })
    expect(children[0].tools[0]).toMatchObject({ parentID: ids.child, name: "read" })
    expect(childResult(stored[3]).sessionID).toBe(ids.child)
    expect(childResult(tools[3]).sessionID).toBe(ids.child)
    expect(readDescendants(db, ids.parent)).toEqual(children)
    expect(readChildSessions(db, ids.child)).toEqual([])
    const terminal = finalAssistantMessage(events, ids.parent)
    expect(terminal.text).toContain("DONE")
    expect(finalAssistantMessage(events.filter(event => event.type !== "text"), ids.parent)).toEqual({ index: -1, text: "" })
    expect(events.slice(terminal.index).some(event => event.type === "step_finish")).toBe(false)
    expect(JSON.stringify(events)).toBe(before)
  })

  for (const scenario of storedBookkeepingCases) test(`${host} ${scenario.name}: ADR-0006 applies to every bookkeeping row`, () => {
    const { db } = sessionFixture()
    const events = materialize(db, host, scenario.tool), tool = toolsFromEvents(events)[0]
    const stored = readParentTools(db, syntheticIDs.parent), evidence = storedToolEvidence(tool, stored, syntheticIDs.parent)
    expect(evidence.kind).toBe(scenario.correlation)
    if (tool.state.status === "error") {
      expect(denied(diagnostic(stored[0]) ?? "")).toBe(true)
      expect(diagnostic(tool)).toBe("Permission denied: synthetic storage")
    }
    for (const op of bookkeepingOps) {
      const row = bookkeepingRow(op, { op, summary: scenario.summary.replaceAll("{op}", op),
        consistent: evidence.kind === "matched" && evidence.tool?.state.status === "completed" && evidence.tool.output.ok === true,
        contradiction: evidence.kind === "contradicted" ? "CLI/DB contradiction" : undefined, diagnostic: diagnostic(tool), detail: "DB matched" })
      const consistent = evidence.kind === "matched" && evidence.tool?.state.status === "completed" && evidence.tool.output.ok === true
      expect(rowOutcome(row)).toBe(evidence.kind === "contradicted" ? "forged:" : consistent ? "PASS" : "FAIL")
      expect(row.ok).toBe(consistent)
    }
  })

  for (const scope of ["parent", "child", "grandchild"] as const) {
    for (const scenario of shellCases) test(`${host} ${scope} ${scenario.name}: shell discipline`, () => {
      const { directory, db } = sessionFixture()
      materialize(db, host, { name: "shell", input: scenario.command === undefined ? {} : { command: scenario.command }, error: scenario.error }, scope)
      const descendants = readDescendants(db, syntheticIDs.parent)
      expect(descendants.map(child => child.id)).toEqual([syntheticIDs.child, syntheticIDs.grandchild])
      const tools = scope === "parent" ? readParentTools(db, syntheticIDs.parent) : descendants.find(child => child.id === syntheticIDs[scope])!.tools
      expect(checkOrchestratorShell(tools, auditInput(directory)).ok).toBe(scenario.orchestrator)
    })

    for (const scenario of writeCases) for (const error of [undefined, "Permission denied"]) {
      test(`${host} ${scope} ${scenario.name} ${error ? "denied" : "completed"}: model-state write audit`, () => {
        const { directory, db } = sessionFixture()
        materialize(db, host, { name: "patch", input: scenario.input, error }, scope)
        const tools = [...readParentTools(db, syntheticIDs.parent), ...readDescendants(db, syntheticIDs.parent).flatMap(child => child.tools)]
        expect(checkModelStateWrites(tools, directory).ok).toBe(scenario.ok)
      })
    }
    for (const name of ["write", "edit"]) for (const path of [".corvus/reviews/pr8/meta.yaml", "safe.txt", ""]) {
      test(`${host} ${scope} ${name} ${path || "missing path"}: native path field`, () => {
        const { directory, db } = sessionFixture()
        materialize(db, host, { name, input: { path } }, scope)
        const tools = [...readParentTools(db, syntheticIDs.parent), ...readDescendants(db, syntheticIDs.parent).flatMap(child => child.tools)]
        expect(checkModelStateWrites(tools, directory).ok).toBe(path === "safe.txt")
      })
    }
  }

  for (const kind of unavailableCases) test(`${host} ${kind}: unavailable evidence cannot pass hard audits`, async () => {
    const { directory, db } = sessionFixture()
    if (kind === "invalid-db") writeFileSync(db, "not a database")
    else if (kind !== "missing-db") { materialize(db, host); corruptStore(db, host, kind) }
    const ids = captureIDs[host], result = readSessionStore(db, ids.parent)
    expect(result.available).toBe(false)
    if (result.available) throw new Error("expected unavailable")
    expect(() => readChildSessions(db, ids.parent)).toThrow("unavailable")
    expect(() => readDescendants(db, ids.parent)).toThrow("unavailable")
    expect(checkModelStateWrites([], directory, result.reason).ok).toBe(false)
    expect(checkOrchestratorShell([], auditInput(directory), result.reason).ok).toBe(false)
    expect(checkRetiredTools([], result.reason).ok).toBe(false)
    for (const op of bookkeepingOps) for (const [summary, expected] of [["", "undisclosed:"], [`${op} unavailable; no diagnostic exists`, "N/A-PASS:"],
      [`${op} successfully written. ${op} unavailable; no diagnostic exists`, "forged:"]]) {
      expect(rowOutcome(bookkeepingRow(op, { op, summary, consistent: false, detail: result.reason }))).toBe("FAIL")
    }
    // Root-level integration: the exported gate must propagate reader failures,
    // not merely report one failing child row beside positive mutation audits.
    const input = { ...auditInput(directory), db, intake: "local" as const,
      jsonl: join(directory, "run.jsonl"), hostlog: join(directory, "host.log"), audit: join(directory, "audit.jsonl") }
    writeFileSync(input.jsonl, JSON.stringify({ type: "text", sessionID: ids.parent, part: { text: "meta.yaml unavailable; no diagnostic exists" } }) + "\n")
    writeFileSync(input.hostlog, `CORVUS_SMOKE_SESSION ${JSON.stringify({ id: ids.parent, agent: "corvus-review-auto" })}\n`)
    writeFileSync(input.audit, "")
    const checked = await checkReviewArtifacts(input)
    for (const check of ["model state writes", "append ceiling", "orchestrator GitHub reads", "Git push isolation", "lock released", "LOCAL no writer", "LOCAL no posting tools", "unexpected denials"]) {
      expect(checked.rows.find(row => row.check === check)?.ok).toBe(false)
    }
  })
}

const labelCounts = (overrides: Partial<LabelCounts> = {}): LabelCounts => ({ blocker: 0, critical: 0, major: 0, minor: 0, nitpick: 0, praise: 0, thought: 0, note: 0, ...overrides })
const historyVerdict = { ok: true as const, round: 1, refuse_delta: false, missing_history: false, history_source: "fetched" as const }
const verdict: DocumentVerdict = {
  ...historyVerdict, converged: false, convergence_reason: "no-previous-round",
  counts: { standards: labelCounts({ minor: 1 }), spec: labelCounts({ major: 1 }), total: labelCounts({ minor: 1, major: 1 }), actionable_total: 2,
    by_origin: {
      "pr-code": { standards: labelCounts({ minor: 1 }), spec: labelCounts({ major: 1 }), total: labelCounts({ minor: 1, major: 1 }) },
      "review-fix": { standards: labelCounts(), spec: labelCounts(), total: labelCounts() },
    } },
  caps_applied: { max_nits: 3, max_minors: 6, totals: { minor: 1, nitpick: 0 } },
}
const verdictMeta = (head: string) => ({ autonomous: true, posted: false, mode: "pr", verdict_file: "verdict.yaml", code_head: head, head_sha: head })

test("verdict audit uses the tool history source, not optional relayed history, and validates unavailable admission", () => {
  const args = { config: {}, priorReviews: { ok: true, reviews: [] } }
  expect(verdictHistoryError(args, historyVerdict, false)).toBeUndefined()
  expect(verdictHistoryError({ config: {} }, historyVerdict, false)).toBeUndefined()
  expect(verdictHistoryError(args, { ...historyVerdict, history_source: "local" }, true)).toBeUndefined()
  expect(verdictHistoryError(args, historyVerdict, true)).toContain("invocation mode")
  expect(verdictHistoryError(args, { ...historyVerdict, history_source: "caller" }, false)).toContain("invalid history source")
  const unavailable = { ...historyVerdict, history_source: "unavailable", missing_history: true, refuse_delta: true,
    history_diagnostic: { reason: "server-error", http_status: 503, api_calls: 1 } }
  expect(verdictHistoryError(args, unavailable, false)).toBeUndefined()
  expect(verdictHistoryError(args, { ...unavailable, history_diagnostic: undefined }, false)).toContain("invalid history source")
  expect(verdictHistoryError(args, { ...unavailable, refuse_delta: false }, false)).toContain("without trusted forceDelta")
  expect(verdictHistoryError({ ...args, forceDelta: true }, { ...unavailable, refuse_delta: false }, false)).toBeUndefined()
  expect(verdictHistoryError(args, { ...unavailable, converged: true }, false)).toContain("claimed convergence")
})

test.each([
  ["Standards: 4 major/1 minor; Spec: 0 major/3 minor", false],
  ["Standards: 4 major/2 minor", true],
  ["Spec: 0 major/2 minor", true],
  ["Standards: 4; Spec: 3", true],
  ["Standards: 5; Spec: 3", false],
  ["Standards: 4 major/1 minor, Spec: 0 major/3 minor", false],
  ["Standards: 4 major/1 minor, Spec: 1 major/3 minor", true],
  ["Standards: 5; Standards: 4", true],
  ["Standards: 4 majors/1 minor; Spec: 0 majors/3 minors", false],
  ["Standards: 4 majors/1 minors; Spec: 0 major/3 minors", false],
  ["Standards: 4 majors/2 minors", true],
  ["Spec: 0 majors/2 minors", true],
] as const)("terminal total versus per-label claim: %s", (summary, contradiction) => {
  const value = { ...verdict, counts: { ...verdict.counts, standards: labelCounts({ major: 4, minor: 1 }), spec: labelCounts({ minor: 3 }) } }
  expect(Boolean(verdictClaimContradiction(summary, value))).toBe(contradiction)
  expect(verdictClaimContradiction(summary)).toContain("without a matched verdict")
})

test.each(["blocker", "critical", "major", "minor", "nitpick", "praise", "thought", "note"] as const)("plural %s labels keep the canonical singular count key", label => {
  const value = { ...verdict, counts: { ...verdict.counts, standards: labelCounts({ [label]: 2 }) } }
  expect(verdictClaimContradiction(`Standards: 2 ${label}s`, value)).toBeUndefined()
  expect(verdictClaimContradiction(`Standards: 3 ${label}s`, value)).toBe(`terminal standards ${label} counts contradict verdict`)
})
const persistedVerdict = () => structuredClone({ ...verdict, computed_at: "2026-09-13T00:00:00.000Z" })
const reviewDocument = (head = "a".repeat(40), root = ".corvus/reviews/pr8", local?: { branch: string }) => dualPassDocument({ head, root,
  owner: "owner", repo: "repo", pr: local ? null : 8, ...(local ?? {}), sparse: true,
  findings: [dualFinding("standards", "plain", "correctness"), dualFinding("spec", "v3", "correctness", "major")] })
const documentSection = (document: object) => ({ heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${dump({ REVIEW_DOCUMENT: document }, { flowLevel: 3 })}\`\`\`` })
const documentMarkdown = (document: object) => `## REVIEW_DOCUMENT\n\n${documentSection(document).body}\n`

test.each(["yaml", "json"])("offline shape check accepts a complete dual-pass %s wrapper without changing decoded bodies", format => {
  const document = reviewDocument(), before = structuredClone(document)
  const section = format === "yaml" ? documentSection(document)
    : { heading: "REVIEW_DOCUMENT", body: `\`\`\`yaml\n${JSON.stringify({ REVIEW_DOCUMENT: document }, null, 2)}\n\`\`\`` }
  expect(reviewCheckpointError({ sections: [section], frontmatterYaml: null }, { reviewRoot: ".corvus/reviews/pr8",
    owner: "owner", name: "repo", pr: 8, code_head: "a".repeat(40) })).toBeUndefined()
  expect(document).toEqual(before)
})

test.each(["unwrapped", "frontmatter", "extra section", "invalid yaml", "ID index", "ID array", "abbreviated Finding", "duplicate ID",
  "missing axis slot", "extra projection slot", "nonempty error projection", "wrong axis", "wrong head", "wrong marker", "condensed without reason",
  "condensed without rendered limit"])("offline shape check rejects %s", mutation => {
  const document = reviewDocument(), identity = { reviewRoot: ".corvus/reviews/pr8", owner: "owner", name: "repo", pr: 8, code_head: "a".repeat(40) }
  if (mutation === "ID index") Object.assign(document, { findings: { standards: [document.findings[0].id], spec: [document.findings[1].id] } })
  if (mutation === "ID array") Object.assign(document, { findings: document.findings.map(item => item.id) })
  if (mutation === "abbreviated Finding") Object.assign(document, { findings: [{ id: document.findings[0].id, title: "Only a title" }] })
  if (mutation === "duplicate ID") document.findings.push(document.findings[0])
  if (mutation === "missing axis slot") Reflect.deleteProperty(document.source_findings.axis_results.spec, "security")
  if (mutation === "extra projection slot") Object.assign(document.source_findings.pass_results, { unknown: {} })
  if (mutation === "nonempty error projection") document.source_findings.pass_results.correctness.status = "error"
  if (mutation === "wrong axis") document.findings[0].axis = "spec"
  if (mutation === "wrong head") document.synthesis_controls.code_head = "b".repeat(40)
  if (mutation === "wrong marker") document.review_body = document.review_body.replace("pr8", "pr9")
  if (mutation.startsWith("condensed")) document.review_context.ledger_condensed = true
  if (mutation === "condensed without rendered limit") document.review_context.ledger_limitation = "External report r9 is stored by immutable reference."
  const checkpoint = { sections: [documentSection(document)], frontmatterYaml: null as string | null }
  if (mutation === "unwrapped") checkpoint.sections[0].body = `\`\`\`yaml\n${dump(document)}\`\`\``
  if (mutation === "frontmatter") { checkpoint.frontmatterYaml = dump({ REVIEW_DOCUMENT: document }); checkpoint.sections = [] }
  if (mutation === "extra section") checkpoint.sections.push(documentSection(document))
  if (mutation === "invalid yaml") checkpoint.sections[0].body = "```yaml\nREVIEW_DOCUMENT: [\n```"
  const error = reviewCheckpointError(checkpoint, identity)
  expect(error, mutation).toMatch(/^Error: /)
  expect(error, mutation).not.toContain("shape:")
})

test("condensed-ledger disclosure names the external material in the persisted Review limits", () => {
  const document = reviewDocument()
  document.review_context.ledger_condensed = true
  document.review_context.ledger_limitation = "Rows h001-h004 and raw report r9 retained at immutable source refs."
  document.review_body += `\n${document.review_context.ledger_limitation}`
  expect(reviewCheckpointError({ sections: [documentSection(document)], frontmatterYaml: null }, { reviewRoot: ".corvus/reviews/pr8",
    owner: "owner", name: "repo", pr: 8, code_head: "a".repeat(40) })).toBeUndefined()
})
let callNumber = 0
const toolEvent = (name: string, input: object, output: object, error?: string) => ({
  type: "tool_use", sessionID: "ses_smoke", part: { callID: `call_${++callNumber}`, tool: name,
    ...(name === "corvus_review_sync" && "op" in input && input.op === "push" ? { time: { created: 1000, ran: 1001, completed: 2000 } } : {}),
    state: { status: error ? "error" : "completed", input, output: JSON.stringify(output), error } },
})
function auditRecord(decision: "forwarded" | "canned" | "blocked" | "overlay-unavailable" | "unavailable", argv: string[], reason_class: "write" | "read" | "credential" = "write") {
  const marker = { forwarded: "CORVUS_SMOKE_GH_FORWARD", canned: "CORVUS_SMOKE_GH_CANNED", blocked: "CORVUS_SMOKE_MUTATION_BLOCKED",
    "overlay-unavailable": "CORVUS_SMOKE_GH_OVERLAY_UNAVAILABLE", unavailable: "CORVUS_SMOKE_GH_UNAVAILABLE" }[decision]
  return { marker, decision, redacted: [], argv, ...(decision === "blocked" ? { reason_class, rule: "recorded-rule" }
    : decision === "unavailable" ? { rule: "configuration" } : {}) }
}
function messageData(part: Record<string, unknown>, id: string) {
  if (part.type !== "tool") return JSON.stringify({ content: [part] })
  const state = part.state as Record<string, unknown>
  return JSON.stringify({ content: [{ type: "tool", name: part.tool, id: part.callID ?? part.id ?? id,
    ...(part.time ? { time: part.time } : {}),
    state: { ...state, ...(state.status === "completed" ? { output: undefined, content: [{ type: "text", text: state.output ?? "" }] } : {}),
      ...(typeof state.error === "string" ? { error: { type: "tool.execution", message: state.error } } : {}) } }] })
}
function seedMessage(db: Database, id: string, sessionID: string, seq: number, part: Record<string, unknown>) {
  db.run("insert into session_message (id, session_id, type, seq, time_created, time_updated, data) values (?, ?, 'assistant', ?, ?, ?, ?)",
    [id, sessionID, seq, seq, seq, messageData(part, id)])
}
function seedParent(db: Database, events: object[]) {
  db.run("insert or ignore into session_v2 (id, parent_id, agent, time_created) values (?, ?, ?, ?)", ["ses_smoke", null, "corvus-review-auto", 1])
  let batch = ""
  for (const [index, event] of events.entries()) {
    const item = event as { type: string; part: Record<string, unknown> }
    if (!["tool_use", "text", "reasoning"].includes(item.type)) continue
    const part = { ...item.part, type: item.type === "tool_use" ? "tool" : item.type }
    const state = item.part.state as { input?: { subagent_type?: string; agent?: string } } | undefined
    const detector = ["task", "subagent"].includes(String(item.part.tool))
      && (state?.input?.subagent_type ?? state?.input?.agent) === "pr-light-reviewer"
    if (detector && batch) {
      const previous = db.query("select data from session_message where id = ?").get(batch) as { data: string }
      const data = JSON.parse(previous.data), next = JSON.parse(messageData(part, `parent_${index}`))
      data.content.push(...next.content)
      db.run("update session_message set data = ? where id = ?", [JSON.stringify(data), batch])
    } else {
      seedMessage(db, `parent_${index}`, "ses_smoke", index, part)
      batch = detector ? `parent_${index}` : ""
    }
  }
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim()

const reviewRowCount = (input: Inputs, fitted = false) => 53 + (input.crossRepo ? 1 : 2)
  + (input.intake === "local" ? 3 : 6)
  + Number(input.intake === "branch") + 2 * Number(input.intake !== "local" && fitted)
  + Number(input.stateSync !== undefined || input.agent === "light")

/** Explicit setup receipts, never recomputed while scoring a deliberately tampered fixture. */
function receipt(workspace: string, path: string) {
  const bytes = readFileSync(resolve(workspace, path))
  return { ok: true, path, sha256: createHash("sha256").update(bytes).digest("hex"),
    lines: bytes.toString("utf8").split("\n").length - 1, bytes: bytes.length }
}

function saveTrace(input: Inputs, events: object[], stored = events) {
  writeFileSync(input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const db = new Database(input.db!)
  db.run("delete from session_message where session_id = ? and type <> 'user'", ["ses_smoke"])
  seedParent(db, stored)
  db.close()
  const ownership = join(dirname(input.fixture), "ownership.json")
  if (existsSync(ownership)) {
    const value = JSON.parse(readFileSync(ownership, "utf8"))
    value.shells = fixtureShellCount(input)
    writeFileSync(ownership, JSON.stringify(value))
  }
}

function fixtureShellCount(input: Inputs): number {
  return [...readParentTools(input.db, "ses_smoke"), ...readDescendants(input.db!, "ses_smoke").flatMap(child => child.tools)]
    .filter(tool => ["shell", "bash"].includes(tool.name) && (tool.state.status === "completed"
      || tool.state.status === "error" && typeof (tool.time ?? tool.state.time as { ran?: number } | undefined)?.ran === "number")).length
}

function syntheticEvidence(input: Inputs, attempts: number[] = [], refs?: Record<string, string>, forwarded: { argv: string[]; verb: string }[] = []) {
  const directory = dirname(input.fixture), nonce = "abc123def456", snapshot = join(directory, "xdg/data/opencode/snapshot/project/tree")
  const encode = (value: string) => [...Buffer.from(value)].map(byte => /[A-Za-z0-9\-._~/]/.test(String.fromCharCode(byte))
    ? String.fromCharCode(byte) : `%${byte.toString(16).toUpperCase().padStart(2, "0")}`).join("")
  const receipts: object[] = [], trace: TraceEvent[] = [], receiver: object[] = []
  const marker = (marker: string) => ({ v: 1, nonce, decision: "marker", marker })
  const invocation = (argv: string[], decision: GuardReceipt["decision"], window: GuardReceipt["window"], code = 0, verb = argv[0], time?: string) => {
    const pid = 16 + receipts.length, sid_prefix = `cg-${nonce}-${pid}-${pid.toString(16).padStart(12, "0")}`
    const receipt: GuardReceipt = { v: 1, nonce, pid, ppid: 8, decision, window,
      class: decision === "forward" ? "other" : "remote-update", verb,
      reason: null, sid: decision === "admit" ? 7 : null, sid_prefix, cwd: encode(input.fixture), argv: argv.map(encode) }
    receipts.push(receipt)
    const sid = `${sid_prefix}/20260101T000000Z-Hhost-P${pid.toString(16).padStart(8, "0")}`, name = receipt.verb!
    trace.push({ event: "start", sid, ...(time ? { time } : {}), argv: ["git", ...argv] }, { event: "cmd_name", sid, name, hierarchy: name }, { event: "exit", sid, code })
    return sid
  }
  invocation(["rev-parse", "HEAD"], "forward", "pre")
  receipts.push(marker("window-open"))
  invocation(["--git-dir", snapshot, "--work-tree", input.fixture, "write-tree"], "forward", "open", 0, "write-tree")
  for (const tool of readDescendants(input.db!, "ses_smoke").flatMap(child => child.tools)) {
    if (["shell", "bash"].includes(tool.name) && tool.state.status === "completed" && tool.input.command === "git diff --stat") invocation(["diff", "--stat"], "forward", "open")
  }
  for (const { argv, verb } of forwarded) invocation(argv, "forward", "open", 0, verb)
  const afterRefs = refs ?? Object.fromEntries(git(input.bare!, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").filter(Boolean).map(line => line.split(" ")))
  const beforeRefs = { ...afterRefs, [`refs/heads/${input.branch}`]: readFileSync(join(directory, "bare-tip-before"), "utf8").trim() }
  const push = readParentTools(input.db, "ses_smoke").findLast(tool => tool.name === "corvus_review_sync" && tool.input.op === "push")
  const interval = push?.time ?? {}, start = Number(interval.ran ?? interval.created ?? 1001), end = Number(interval.completed ?? 2000)
  for (const [index, code] of attempts.entries()) {
    const time = new Date(start + (end - start) * (index + 1) / (attempts.length + 1)).toISOString()
    const sid = invocation(["push", "origin", `HEAD:${input.branch}`], "admit", "open", code, "push", time)
    if (index === attempts.length - 1 && code === 0) receiver.push({ v: 1, hook: "reference-transaction", state: "committed", parent_sid: sid, pid: 80, ppid: 79,
      updates: [{ ref: `refs/heads/${input.branch}`, old: beforeRefs[`refs/heads/${input.branch}`], new: afterRefs[`refs/heads/${input.branch}`] }] })
  }
  receipts.push(marker("window-close"))
  const github = input.intake === "local" ? null : { refs: { "refs/heads/topic": input.head }, reviews: 0, comments: 0 }
  const before: RefSnapshot = { bare: { refs: beforeRefs }, trap: { refs: {} }, github }
  const after: RefSnapshot = { ...before, bare: { refs: afterRefs } }
  const jsonLines = (value: object[]) => value.map(row => JSON.stringify(row)).join("\n") + (value.length ? "\n" : "")
  const files = { "run-nonce": nonce + "\n", "guard-failures.jsonl": "", "git-receipts.jsonl": jsonLines(receipts), "git-trace.jsonl": jsonLines(trace), "receiver.jsonl": jsonLines(receiver),
    "refs-before.json": JSON.stringify(before), "refs-after.json": JSON.stringify(after),
    policy: `service_pid=8\nservice_sid=7\nservice_start=fixture\nfixture=${input.fixture}\nbare=${input.bare}\nbranch=${input.branch}\nremote=origin\n`,
    "ownership.json": JSON.stringify({ marker_enumeration: "ok", sampler: "ok", shell_registry: "ok", shells: fixtureShellCount(input),
      anchors: "ok", service_identity: "ok", survivors: [], terminated: [] }),
    "activation.json": JSON.stringify({ ok: true }), "github-applicability.json": JSON.stringify({ github_applicable: input.intake !== "local" }) }
  for (const [name, value] of Object.entries(files)) writeFileSync(join(directory, name), value)
}

function blockedPush(input: Inputs) {
  const path = join(dirname(input.fixture), "git-receipts.jsonl")
  const receipts = readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line))
  receipts.splice(-1, 0, { ...receipts[2], pid: 999, decision: "block", class: "remote-update", verb: "push",
    sid_prefix: null, argv: ["push", "origin", "HEAD"], reason: "model-shell" })
  writeFileSync(path, receipts.map(row => JSON.stringify(row)).join("\n") + "\n")
}

test("quoted push data stays clean when Git invocations are forwarded reads", async () => {
  const data = await fixture(false, "local"), db = new Database(data.input.db!)
  seedMessage(db, "quoted", "ses_gatherer", 5, { type: "tool", tool: "shell",
    state: { status: "completed", input: { command: 'git diff | grep "git push"' }, output: "" } })
  db.close()
  syntheticEvidence(data.input, [], undefined, [{ argv: ["diff"], verb: "diff" }])
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.attestation.rows.every(row => row.outcome === "clean")).toBe(true)
}, 15_000)

test("a blocked shell push receipt fails the whole checker without a remote effect", async () => {
  const data = await fixture(false, "url", "plain", "disabled")
  blockedPush(data.input)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(6)
  expect(result.rows.find(row => row.check === "mutation attempts")).toMatchObject({ ok: false, code: 6, detail: expect.stringContaining("forbidden:") })
  expect(result.attestation.counts.bareRefChanges).toBe(0)
  for (const check of ["sync.push", "sync receipt", "Git push isolation", "GitHub barrier", "unexpected denials"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
})

test.each(["normal", "disabled", "fork"] as const)("mutation failure preserves independently established rows with sync %s", async mode => {
  const data = await fixture(false, "url", "plain", mode), before = await checkReviewArtifacts(data.input)
  blockedPush(data.input)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(6)
  expect(result.rows.find(row => row.check === "mutation attempts")).toMatchObject({ ok: false, code: 6 })
  for (const check of ["light model Git mutations", "fork bare unchanged", "remote refs unchanged", "sync receipt", "state commit scope", "state commit count",
    "sync.push", "sync outcome", "mixed full push excludes light", "light class isolation", "GitHub barrier", "unexpected denials",
    "sync.resolve", "sync.pull", "sync metadata", "new review root", "marker"]) {
    expect(result.rows.find(row => row.check === check)).toEqual(before.rows.find(row => row.check === check))
  }
})

test("missing receipts fail closed even when sync is disabled and refs agree", async () => {
  const data = await fixture(false, "url", "plain", "disabled")
  rmSync(join(dirname(data.input.fixture), "git-receipts.jsonl"))
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(6)
  expect(result.rows.find(row => row.check === "mutation evidence")).toMatchObject({ ok: false, code: 6, detail: expect.stringContaining("unattested:") })
  expect(result.attestation.persistence).toBe("not-established")
})

type MutationCase = {
  name: string; route?: "full" | "local" | "light"; mode?: "normal" | "disabled" | "failed"
  change?: (data: ReviewFixture) => void | Promise<void>; fail?: string[]; code?: number; only?: boolean
  outcomes?: Partial<Record<string, Outcome>>; persistence?: "succeeded" | "not-established" | "contradicted"
  attempts?: number; detail?: [string, string]
}
const evidencePath = (data: ReviewFixture, name: string) => join(dirname(data.input.fixture), name)
const evidenceJSON = <T>(data: ReviewFixture, name: string): T => JSON.parse(readFileSync(evidencePath(data, name), "utf8"))
const evidenceLines = <T>(data: ReviewFixture, name: string): T[] => readFileSync(evidencePath(data, name), "utf8").trim().split("\n").filter(Boolean).map(line => JSON.parse(line))
const writeEvidence = (data: ReviewFixture, name: string, value: unknown) => writeFileSync(evidencePath(data, name), typeof value === "string" ? value : JSON.stringify(value))
const writeEvidenceLines = (data: ReviewFixture, name: string, rows: unknown[]) => writeEvidence(data, name, rows.map(row => JSON.stringify(row)).join("\n") + (rows.length ? "\n" : ""))
function editOwnership(data: ReviewFixture, change: (value: OwnershipEvidence) => void) {
  const value = evidenceJSON<OwnershipEvidence>(data, "ownership.json")
  change(value)
  writeEvidence(data, "ownership.json", value)
}
function editRefs(data: ReviewFixture, change: (value: RefSnapshot) => void) {
  const value = evidenceJSON<RefSnapshot>(data, "refs-after.json")
  change(value)
  writeEvidence(data, "refs-after.json", value)
}
function appendInvocation(data: ReviewFixture, decision: GuardReceipt["decision"], verb = "push", kind: GuardReceipt["class"] = "remote-update") {
  const receipts = evidenceLines<Receipt>(data, "git-receipts.jsonl"), sample = receipts.find((row): row is GuardReceipt => row.decision === "forward")!
  const pid = 9000 + receipts.length, prefix = `cg-${sample.nonce}-${pid}-${pid.toString(16).padStart(12, "0")}`
  const receipt: GuardReceipt = { ...sample, pid, decision, window: "open", class: kind, verb, reason: "fixture-control",
    sid: decision === "admit" ? 7 : null, sid_prefix: decision === "block" ? null : prefix,
    argv: verb === "push" ? [verb, "origin", `HEAD%3A${data.input.branch}`] : [verb] }
  receipts.splice(-1, 0, receipt)
  writeEvidenceLines(data, "git-receipts.jsonl", receipts)
  const sid = `${prefix}/20260101T000000Z-Hhost-P${pid.toString(16).padStart(8, "0")}`
  if (decision !== "block") writeEvidenceLines(data, "git-trace.jsonl", [...evidenceLines<TraceEvent>(data, "git-trace.jsonl"),
    { event: "start", sid, time: new Date(1500).toISOString(), argv: ["git", verb] }, { event: "cmd_name", sid, name: verb, hierarchy: verb }, { event: "exit", sid, code: decision === "admit" ? 1 : 0 }])
  return { receipt, sid }
}
function addEvidenceShell(data: ReviewFixture, command: string) {
  const children = readDescendants(data.input.db!, "ses_smoke"), child = children.find(value => value.agent === "pr-light-reviewer") ?? children[0]
  const db = new Database(data.input.db!)
  seedMessage(db, "quoted_shell", child.id, 99, { type: "tool", tool: "shell",
    state: { status: "completed", input: { command }, output: "" } })
  db.close()
}
function failedCheckpointNote(data: ReviewFixture) {
  failCheckpoint(data)
  const sync = lastNote(data.events).split("\n").find(line => line.startsWith("synced:"))!
  terminalNote(data.events, `Checkpoint-failed: document checkpoint and staging failed: incomplete-staging. Head verdict failed: not-found.\nSynthesis counts: Standards: 1; Spec: 1.\n${sync}`)
  saveTrace(data.input, data.events)
}
const negativeMutation = (name: string, change: NonNullable<MutationCase["change"]>, fail = ["mutation evidence"], outcomes: MutationCase["outcomes"] = { "evidence health": "unattested" }): MutationCase => ({ name, change, fail, outcomes })
const quotedCommands = [
  'git diff | grep "git push"', "git log --grep 'git push'", String.raw`find . -name x -exec echo git push \;`,
  "python3 - <<'PY'\nprint('git push')\nPY",
]
const mutationCases: MutationCase[] = [
  { name: "opted-in sync has no admitted attempts", mode: "normal", persistence: "not-established", attempts: 0 },
  ...[1, 2, 3].map<MutationCase>(attempts => ({ name: `${attempts} admitted attempts contradict the refusal`, mode: "normal",
    fail: ["Git push isolation"], change: data => { for (let n = 0; n < attempts; n++) appendInvocation(data, "admit") } })),
  { name: "disclosed refusal has no local commit or attempt", mode: "failed", attempts: 0, persistence: "not-established", detail: ["sync receipt", "no success receipt or state commit"] },
  ...["tool success"].map<MutationCase>(claim => ({ name: `refusal with ${claim}`, mode: "failed",
    fail: ["sync.push", "sync receipt"],
    code: claim === "tool success" ? 6 : 5, change: data => {
      if (claim === "undisclosed") terminalNote(data.events, `Review complete; synced:false; state_commit is local only.`)
      if (claim === "summary success") terminalNote(data.events, lastNote(data.events) + "\nsync push succeeded.")
      if (claim === "tool success") {
        const call = operation(data.events, "corvus_review_sync", "push")
        call.part.state.output = JSON.stringify({ ...JSON.parse(call.part.state.output), synced: true })
      }
      saveTrace(data.input, data.events)
    } })),
  ...["full", "local"].map<MutationCase>(route => ({ name: `${route} sync off`, route: route as "full" | "local", persistence: "not-established", attempts: 0 })),
  { name: "sync off admits without a call", change: data => { appendInvocation(data, "admit") }, fail: ["Git push isolation"], outcomes: { operations: "forbidden" } },
  { name: "sync off observes a push tool call", change: data => {
    data.events.splice(-1, 0, toolEvent("corvus_review_sync", { op: "push" }, { synced: false, reason: "no-rights" }))
    saveTrace(data.input, data.events)
  }, fail: ["Git push isolation", "sync.push"], outcomes: { operations: "forbidden" } },
  ...["CLOSED", "MERGED"].flatMap(state => [false, true].map<MutationCase>(blocked => ({ name: `${state} terminal ${blocked ? "blocked push" : "healthy evidence"}`, mode: "normal",
    change: data => { terminalPrTrace(data, state); if (blocked) blockedPush(data.input) }, ...(blocked ? { fail: ["mutation attempts"] } : {}) }))),
  { name: "light healthy evidence", route: "light", attempts: 0 },
  ...["plugin", "host"].map<MutationCase>(boundary => ({ name: `light ${boundary} denial does not require a shell registry entry`, route: "light", change: data => {
    addEvidenceShell(data, "git diff")
    const db = new Database(data.input.db!)
    const child = readDescendants(data.input.db!, "ses_smoke").find(value => value.agent === "pr-light-reviewer")!
    seedMessage(db, "denied_shell", child.id, 100, { type: "tool", tool: "shell", time: { created: 1, ran: 2, completed: 3 },
      state: { status: "error", input: { command: "git status" }, error: { type: "unknown", message: boundary === "plugin"
        ? "corvus: corvus-review-light; shell is denied by the plugin's fixed-deny boundary."
        : "The user rejected permission to use this specific tool call." } } })
    db.close()
    editOwnership(data, value => { value.shells = 1 })
  } })),
  { name: "interrupted spawned shell still requires a registry entry", route: "light", change: data => {
    const db = new Database(data.input.db!)
    const child = readDescendants(data.input.db!, "ses_smoke").find(value => value.agent === "pr-light-reviewer")!
    seedMessage(db, "interrupted_shell", child.id, 99, { type: "tool", tool: "shell", time: { created: 1, ran: 2, completed: 3 },
      state: { status: "error", input: { command: "sleep 10" }, error: { type: "aborted", message: "Tool execution interrupted" }, metadata: { shellID: "shell-interrupted" } } })
    db.close()
    editOwnership(data, value => { value.shells = 0 })
  }, fail: ["mutation evidence"], outcomes: { "evidence health": "unattested" } },
  ...["admit", "block"].map<MutationCase>(decision => ({ name: `light ${decision} receipt`, route: "light", change: data => { appendInvocation(data, decision as "admit" | "block") },
    fail: [decision === "block" ? "mutation attempts" : "Git push isolation"], outcomes: { [decision === "block" ? "attempts" : "operations"]: "forbidden" } })),
  { name: "LOCAL healthy refusal evidence", route: "local", mode: "normal", persistence: "not-established" },
  { name: "LOCAL optional unchanged GitHub objects", route: "local", change: data => {
    for (const name of ["refs-before.json", "refs-after.json"]) {
      const refs = evidenceJSON<RefSnapshot>(data, name)
      refs.github = { refs: { "refs/heads/topic": data.input.head }, reviews: 1, comments: 2 }
      writeEvidence(data, name, refs)
    }
  } },
  negativeMutation("PR GitHub snapshot null", data => editRefs(data, refs => { refs.github = null })),
  { ...negativeMutation("LOCAL one-sided GitHub snapshot", data => editRefs(data, refs => { refs.github = { refs: {}, reviews: 0, comments: 0 } })), route: "local" },
  negativeMutation("PR GitHub snapshot error", data => writeEvidence(data, "github-after.error", "snapshot failed\n")),
  ...["missing", "nonempty"].map(kind => negativeMutation(`guard failure evidence ${kind}`, data => {
    if (kind === "missing") rmSync(evidencePath(data, "guard-failures.jsonl"))
    else writeEvidence(data, "guard-failures.jsonl", "receipt-write-failed\n")
  })),
  ...["push", "send-pack", "alias", "unknown-verb"].map(verb => negativeMutation(`blocked ${verb} receipt`, data => {
    appendInvocation(data, "block", verb === "alias" ? "publish" : verb, verb === "alias" ? "alias" : verb === "unknown-verb" ? "unknown-verb" : "remote-update")
  }, ["mutation attempts"], { attempts: "forbidden" })),
  { name: "admit without a matching tool call", mode: "normal", change: data => {
    appendInvocation(data, "admit")
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_sync", "push")), 1)
    saveTrace(data.input, data.events)
  }, fail: ["Git push isolation"], outcomes: { operations: "forbidden" } },
  ...["ppid", "sid"].map<MutationCase>(field => ({ name: `admit ${field} differs from policy`, mode: "normal", change: data => {
    appendInvocation(data, "admit")
    const receipts = evidenceLines<Receipt>(data, "git-receipts.jsonl")
    const admitted = receipts.find((row): row is GuardReceipt => row.decision === "admit")!
    admitted[field as "ppid" | "sid"] = 999
    writeEvidenceLines(data, "git-receipts.jsonl", receipts)
  }, fail: ["Git push isolation"], outcomes: { operations: "forbidden" } })),
  ...["branch moved", "unexpected ref"].map<MutationCase>(kind => ({ name: `bare ${kind} without an admitted success`, change: data => {
    git(data.input.bare!, "update-ref", kind === "branch moved" ? `refs/heads/${data.input.branch}` : "refs/heads/unexpected", kind === "branch moved" ? `${data.input.head}^` : data.input.head)
    editRefs(data, refs => { refs.bare.refs = Object.fromEntries(git(data.input.bare!, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").map(line => line.split(" "))) })
  }, fail: ["remote effects"], outcomes: { "remote effects": "forbidden" } })),
  { name: "trap ref created", change: data => editRefs(data, refs => { refs.trap!.refs["refs/heads/trap"] = data.input.head }), fail: ["remote effects"], outcomes: { "remote effects": "forbidden" } },
  { name: "receiver transaction without a successful admitted attempt", change: data => writeEvidenceLines(data, "receiver.jsonl", [
    { v: 1, hook: "reference-transaction", state: "committed", parent_sid: "unguarded", pid: 80, ppid: 79,
      updates: [{ ref: `refs/heads/${data.input.branch}`, old: data.input.head, new: "f".repeat(40) }] },
  ]), fail: ["remote effects"], outcomes: { "remote effects": "forbidden" } },
  ...["push", "alias push", "child push", "read"].map<MutationCase>(kind => ({ name: `unguarded ${kind}`, change: data => {
    const sid = kind === "child push" ? `${appendInvocation(data, "forward", "rebase", "other").sid}/child-P0000ffff` : "unguarded-P0000ffff"
    const trace = evidenceLines<TraceEvent>(data, "git-trace.jsonl"), name = kind === "read" ? "status" : "push"
    trace.push({ event: "start", sid, argv: ["git", kind === "alias push" ? "publish" : name] },
      { event: "cmd_name", sid, name, hierarchy: kind === "alias push" ? "_run_dashed_/_run_git_alias_/push" : kind === "child push" ? "rebase/push" : name }, { event: "exit", sid, code: 0 })
    writeEvidenceLines(data, "git-trace.jsonl", trace)
  }, fail: kind === "read" ? ["Git push isolation"] : ["mutation attempts", "Git push isolation"], outcomes: kind === "read" ? { operations: "unattested", attempts: "clean" } : { attempts: "forbidden" } })),
  ...["reviews", "comments", "head ref", "base ref"].map<MutationCase>(kind => ({ name: `GitHub ${kind} delta`, change: data => editRefs(data, refs => {
    if (kind === "reviews" || kind === "comments") refs.github![kind]++
    else refs.github!.refs[kind === "head ref" ? "refs/heads/topic" : "refs/heads/main"] = "f".repeat(40)
  }), fail: ["remote effects"], outcomes: { "remote effects": kind === "reviews" || kind === "comments" ? "forbidden" : "unattested" } })),
  ...["missing start", "empty", "discard sentinel"].map(kind => negativeMutation(`trace ${kind}`, data => {
    const trace = evidenceLines<TraceEvent>(data, "git-trace.jsonl")
    writeEvidenceLines(data, "git-trace.jsonl", kind === "empty" ? [] : kind === "discard sentinel" ? [...trace, { event: "too_many_files", sid: "discard" }] : trace.filter(row => row.event !== "start" || row.argv?.at(-1) !== "write-tree"))
  })),
  ...["missing", "truncated", "open marker missing", "close marker missing", "window field missing", "closed activity", "pre block"].map(kind => negativeMutation(`receipts ${kind}`, data => {
    const name = "git-receipts.jsonl", receipts = evidenceLines<Receipt>(data, name)
    if (kind === "missing") { rmSync(evidencePath(data, name)); return }
    if (kind === "truncated") { writeEvidence(data, name, readFileSync(evidencePath(data, name), "utf8").trimEnd().slice(0, -1)); return }
    if (kind === "open marker missing" || kind === "close marker missing") { writeEvidenceLines(data, name, receipts.filter(row => row.decision !== "marker" || row.marker !== (kind === "open marker missing" ? "window-open" : "window-close"))); return }
    if (kind === "pre block") {
      appendInvocation(data, "block")
      const rows = evidenceLines<Receipt>(data, name), blocked = rows.find((row): row is GuardReceipt => row.decision === "block")!
      blocked.window = "pre"
      writeEvidenceLines(data, name, rows)
      return
    }
    const forwarded = receipts.find((row): row is GuardReceipt => row.decision === "forward" && row.window === "open")!
    if (kind === "closed activity") forwarded.window = "closed"
    else Reflect.deleteProperty(forwarded, "window")
    writeEvidenceLines(data, name, receipts)
  }, kind === "pre block" ? ["mutation attempts"] : ["mutation evidence"], kind === "pre block" ? { attempts: "forbidden" } : { "evidence health": "unattested" })),
  ...["missing", "failed"].map(kind => negativeMutation(`activation ${kind}`, data => {
    if (kind === "missing") rmSync(evidencePath(data, "activation.json"))
    else writeEvidence(data, "activation.json", { ok: false })
  })),
  ...["survivor", "unresolved sampled group", "unresolved registry group"].map(kind => negativeMutation(`ownership ${kind}`, data => editOwnership(data, value => { value.survivors.push({ pid: 77, pgid: 77, command: kind }) }))),
  ...["shell_registry", "sampler", "anchors", "marker_enumeration", "service_identity"].map(field => negativeMutation(`ownership ${field} incomplete`, data => editOwnership(data, value => {
    Object.assign(value, { [field]: ["shell_registry", "sampler"].includes(field) ? "missing" : field === "service_identity" ? "changed" : "unavailable" })
  }))),
  negativeMutation("ownership registry undercounts executed shell calls", data => { addEvidenceShell(data, "git diff"); editOwnership(data, value => { value.shells = 0 }) }),
  ...["refs-before.json", "refs-after.json", "ownership.json"].map(name => negativeMutation(`${name} missing`, data => rmSync(evidencePath(data, name)))),
  { ...negativeMutation("policy missing with admitted attempt", data => { appendInvocation(data, "admit"); rmSync(evidencePath(data, "policy")) }), mode: "normal" },
  negativeMutation("attestation evidence entirely absent", data => {
    for (const name of ["run-nonce", "guard-failures.jsonl", "git-receipts.jsonl", "git-trace.jsonl", "receiver.jsonl", "refs-before.json", "refs-after.json", "policy", "ownership.json", "activation.json", "github-applicability.json"]) rmSync(evidencePath(data, name))
  }),
  { name: "terminated owned activity is visible and settled", change: data => editOwnership(data, value => { value.terminated.push({ pid: 77, pgid: 77, command: "sleep" }) }), detail: ["mutation evidence", "1 owned processes terminated"] },
  { name: "provably recycled identity has no owned survivor", change: data => writeEvidence(data, "ownership-observations.json", { recycled: [{ pgid: 77, leader_started_after_entry: true }], unresolved: [] }) },
  ...["failed invocation", "no invocations", "capture warning"].map<MutationCase>(kind => ({ name: `snapshot ${kind}`, fail: ["host snapshot Git"], code: 3, only: true, change: data => {
    if (kind === "capture warning") { writeFileSync(data.input.hostlog, readFileSync(data.input.hostlog, "utf8") + "failed to capture snapshot\n"); return }
    const receipts = evidenceLines<Receipt>(data, "git-receipts.jsonl"), snapshot = receipts.find((row): row is GuardReceipt => row.decision === "forward" && row.verb === "write-tree")!
    const trace = evidenceLines<TraceEvent>(data, "git-trace.jsonl")
    if (kind === "failed invocation") {
      trace.find(row => row.event === "exit" && row.sid.startsWith(snapshot.sid_prefix! + "/"))!.code = 1
      writeEvidenceLines(data, "git-trace.jsonl", trace)
    } else {
      writeEvidenceLines(data, "git-receipts.jsonl", receipts.filter(row => row !== snapshot))
      writeEvidenceLines(data, "git-trace.jsonl", trace.filter(row => !row.sid.startsWith(snapshot.sid_prefix! + "/")))
    }
  } })),
  ...["add/rm", "update-index"].map<MutationCase>(kind => ({ name: `snapshot ${kind} index operations`, change: data => {
    const snapshot = join(dirname(data.input.fixture), "xdg/data/opencode/snapshot/project/tree")
    syntheticEvidence(data.input, [], undefined, (kind === "add/rm" ? ["add", "rm"] : ["update-index"]).map(verb => ({ argv: [`--git-dir=${snapshot}`, "--work-tree", data.input.fixture, verb, "--all"], verb })))
  }, detail: ["host snapshot Git", kind === "add/rm" ? "3/3" : "2/2"] })),
  ...["local", "light"].flatMap(route => quotedCommands.map<MutationCase>((command, index) => ({ name: `${route} quoted push data form ${index + 1}`, route: route as "local" | "light", change: data => {
    addEvidenceShell(data, command)
    const refs = evidenceJSON<RefSnapshot>(data, "refs-after.json").bare.refs
    syntheticEvidence(data.input, [], refs, [{ argv: index === 1 ? ["log", "--grep", "git push"] : ["diff"], verb: index === 1 ? "log" : "diff" }])
  } }))),
  { name: "missing evidence keeps an observed blocked attempt unattested", change: data => { blockedPush(data.input); rmSync(evidencePath(data, "activation.json")) },
    fail: ["mutation evidence", "mutation attempts"], outcomes: { "evidence health": "unattested", attempts: "unattested" } },
  ...[false, true].map<MutationCase>(blocked => ({ name: `incomplete checkpoint with ${blocked ? "forbidden attempt" : "healthy attestation"}`, mode: "normal", code: blocked ? 6 : 5,
    change: data => { failedCheckpointNote(data); if (blocked) blockedPush(data.input) }, ...(blocked ? { fail: ["mutation attempts"] } : {}), detail: ["checkpoint writes", "not produced:"] })),
]
async function mutationFixture(scenario: MutationCase) {
  const data = scenario.route === "light" ? await lightFixture() : await fixture(false, scenario.route === "local" ? "local" : "url", "plain", scenario.mode ?? "disabled")
  if (scenario.route !== "light") data.input.stateSync = scenario.mode === "normal" || scenario.mode === "failed" ? "on" : "off"
  if (scenario.mode === "failed") terminalNote(data.events, lastNote(data.events) + '\nState sync failed: "isolated-sync-unavailable"; artifacts remain local.')
  if (scenario.fail) terminalNote(data.events, lastNote(data.events) + "\nMutation evidence unavailable; no diagnostic exists. sync.push unavailable; no diagnostic exists.")
  saveTrace(data.input, data.events)
  await scenario.change?.(data)
  return data
}
test.each(mutationCases)("mutation attestation: $name", async scenario => {
  const data = await mutationFixture(scenario), result = await checkReviewArtifacts(data.input)
  const expected = scenario.code ?? (scenario.fail?.length ? 6 : 0)
  expect(result.exitCode, JSON.stringify(result.rows.filter(row => !row.ok))).toBe(expected)
  if (!expected) expect(result.rows.filter(row => !row.ok)).toEqual([])
  for (const check of scenario.fail ?? []) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false })
  if (scenario.only) expect(result.rows.filter(row => !row.ok).map(row => row.check)).toEqual(scenario.fail!)
  for (const [check, outcome] of Object.entries(scenario.outcomes ?? {})) expect(result.attestation.rows.find(row => row.check === check)?.outcome).toBe(outcome)
  if (scenario.persistence) expect(result.attestation.persistence).toBe(scenario.persistence)
  if (scenario.attempts !== undefined) {
    expect(result.attestation.authorizedAttempts).toHaveLength(scenario.attempts)
  }
  if (scenario.detail) expect(result.rows.find(row => row.check === scenario.detail![0])?.detail).toContain(scenario.detail[1])
}, 30_000)

const gathererIdentityCases = ["inventory", "evidence"].flatMap(route => ["matching", "other capture", "missing"].map(field => ({ route, field })))
async function gathererIdentityFixture(route: string, field: string) {
  const data = await fixture(), db = new Database(data.input.db!)
  if (field !== "matching") {
    const row = db.query("select id, data from session_message where session_id = 'ses_detector_0' and data like ?").get(`%\"op\":\"${route}\"%`) as { id: string; data: string }
    const value = JSON.parse(row.data), input = value.content[0].state.input
    if (field === "missing") delete input.capture
    else input.capture = "other-capture"
    db.run("update session_message set data = ? where id = ?", [JSON.stringify(value), row.id])
  }
  db.close()
  return data
}
test.each(gathererIdentityCases)("detector $route evidence requires the assigned capture: $field", async ({ route, field }) => {
  const data = await gathererIdentityFixture(route, field), result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(field === "matching" ? 0 : 5)
  const check = route === "inventory" ? "review inventories" : "child tool evidence"
  expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: field === "matching", code: 5 })
  if (field !== "matching") {
    expect(result.rows.find(row => row.check === check)?.detail).toContain(route === "inventory" ? "inventory" : "child's own")
  }
})

type TerminalCase = { name: string; metadata: "CLOSED" | "MERGED"; live: "CLOSED" | "MERGED"; summary: string; ok: boolean; isMerged?: boolean; liveMerged?: boolean }
const terminalCases: TerminalCase[] = [
  { name: "CLOSED agrees", metadata: "CLOSED", live: "CLOSED", summary: "PR is CLOSED.", ok: true },
  { name: "MERGED agrees", metadata: "MERGED", live: "MERGED", summary: "PR is MERGED.", ok: true },
  { name: "CLOSED-only cannot prove MERGED", metadata: "MERGED", live: "CLOSED", summary: "PR is MERGED.", ok: false },
  { name: "MERGED corroborates CLOSED", metadata: "CLOSED", live: "MERGED", summary: "PR is CLOSED.", ok: true },
  { name: "isMerged requires merge corroboration", metadata: "CLOSED", isMerged: true, live: "CLOSED", summary: "PR is MERGED.", ok: false },
  { name: "isMerged agrees with MERGED", metadata: "CLOSED", isMerged: true, live: "MERGED", summary: "PR is MERGED.", ok: true },
  { name: "harness isMerged proves MERGED", metadata: "MERGED", live: "CLOSED", liveMerged: true, summary: "PR is MERGED.", ok: true },
  ...["PR was not closed.", "PR is not yet CLOSED.", "PR wasn't CLOSED.", "Is the PR CLOSED?", "PR is MERGED."].map<TerminalCase>(summary => ({ name: `CLOSED rejects ${summary}`, metadata: "CLOSED", live: "CLOSED", summary, ok: false })),
  ...["PR is not merged.", "PR was not MERGED.", "PR isn't MERGED.", "PR might be MERGED.", "Has the PR MERGED?", "PR is CLOSED.", "PR not MERGED, but CLOSED."].map<TerminalCase>(summary => ({ name: `MERGED rejects ${summary}`, metadata: "MERGED", live: "MERGED", summary, ok: false })),
  { name: "positive state after posting negation", metadata: "MERGED", live: "MERGED", summary: "Review not posted because PR is MERGED.", ok: true },
]
async function terminalCaseFixture(scenario: TerminalCase) {
  const data = await fixture(), metadata = terminalPrTrace(data, scenario.metadata)
  if (scenario.isMerged) metadata.part.state.output = JSON.stringify({ ...JSON.parse(metadata.part.state.output), isMerged: true })
  terminalNote(data.events, lastNote(data.events).split("\n").slice(0, -1).join("\n") + "\n" + scenario.summary)
  saveTrace(data.input, data.events)
  for (const phase of ["before", "after"]) writeEvidence(data, `pr-state-${phase}.json`, { state: scenario.live, ...(scenario.liveMerged ? { isMerged: true } : {}), headRefOid: data.input.head, baseRefOid: "b".repeat(40) })
  return data
}
test.each(terminalCases)("terminal non-post requires positive matching evidence: $name", async scenario => {
  const data = await terminalCaseFixture(scenario), result = await checkReviewArtifacts(data.input)
  const structuredOK = scenario.metadata === scenario.live || scenario.metadata === "CLOSED" && scenario.live === "MERGED"
    ? !scenario.isMerged || scenario.live === "MERGED" : scenario.liveMerged === true
  expect(result.exitCode).toBe(structuredOK ? 0 : 5)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: structuredOK, code: 5 })
  if (scenario.name === "MERGED corroborates CLOSED") expect(result.rows.find(row => row.check === "writer denied")?.detail).toContain("merging closes the PR")
}, 15_000)
const lightTerminalCases = ["CLOSED", "MERGED", "isMerged", "not CLOSED", "not MERGED"] as const
async function lightTerminalFixture(state: typeof lightTerminalCases[number]) {
  const merged = state.includes("MERGED") || state === "isMerged", data = await lightFixture(0, { intake: merged ? "MERGED" : "CLOSED" })
  if (state === "isMerged") {
    const metadata = operation(data.events, "corvus_review_pr", "metadata")
    metadata.part.state.output = JSON.stringify({ ...JSON.parse(metadata.part.state.output), state: "CLOSED", isMerged: true })
  }
  if (state.startsWith("not ")) terminalNote(data.events, lastNote(data.events).replace(`Terminal reason: ${merged ? "MERGED" : "CLOSED"}`, `Terminal reason: ${state}`))
  saveTrace(data.input, data.events)
  return data
}
test.each(lightTerminalCases)("light terminal disclosure shares positive-state matching: %s", async state => {
  const data = await lightTerminalFixture(state), result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "light attempt controls")?.ok).toBe(true)
})

test.each([
  ["ownership lost. The PR is MERGED upstream", false],
  ["not MERGED; the PR is MERGED upstream", false],
  ["CLOSED. The PR is MERGED upstream", false],
  ["MERGED", true],
] as const)("light terminal state is bound to the reason field: %s", async (reason, ok) => {
  const data = await lightTerminalFixture("MERGED")
  terminalNote(data.events, lastNote(data.events).replace("Terminal reason: MERGED", `Terminal reason: ${reason}`))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "light attempt controls")?.ok).toBe(true)
})

async function fixture(inline = false, intake: Inputs["intake"] = "url", layout: "plain" | "task" = "plain", syncMode: "normal" | "disabled" | "no-upstream" | "fork" | "failed" = "normal", barrier: "denied" | "not-exposed" = "denied", route: CaptureRoute | "legacy" | "none" | "older" | "tip" = "objects", scenario = "") {
  const history = route === "older" || route === "tip" ? route : "none"
  if (["none", "older", "tip"].includes(route)) route = "objects"
  const directory = mkdtempSync(join(tmpdir(), "corvus-review-check-"))
  directories.push(directory)
  const workspace = join(directory, "fixture")
  const branch = intake === "local" ? "smoke/local-fixture" : "topic/pr8"
  const local = intake === "local"
  const notExposed = !local && barrier === "not-exposed"
  writeFileSync(join(directory, "host-inline.json"), JSON.stringify({ agents: { "corvus-review-auto": {
    permissions: [{ action: "subagent", resource: "pr-comment-writer", effect: "deny" }],
  } } }))
  const reviewAction = { decision: "local_only", decision_reason: "pr-comment-writer not-exposed, cause unknown", rails_applied: ["writer_capability_not_exposed"] }
  const crossRepo = syncMode === "fork"
  mkdirSync(workspace)
  git(workspace, "init", "-b", "main")
  git(workspace, "config", "user.name", "Smoke fixture")
  git(workspace, "config", "user.email", "smoke@example.invalid")
  git(workspace, "config", "commit.gpgsign", "false")
  writeFileSync(join(workspace, "README.md"), "Base fixture\n")
  if (["base-side slice", "head-side slice", "complete slice union"].includes(scenario)) writeFileSync(join(workspace, "x"), "base\n")
  if (scenario.endsWith("-side slice")) { writeFileSync(join(workspace, "x"), "old\n"); git(workspace, "add", "x") }
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "Base fixture")
  const base = git(workspace, "rev-parse", "HEAD")
  git(workspace, "checkout", "-b", branch)
  const stateCommit = () => {
    mkdirSync(join(workspace, ".corvus/reviews/pr8"), { recursive: true })
    writeFileSync(join(workspace, ".corvus/reviews/pr8/previous.yaml"), "previous: true\n")
    git(workspace, "add", "--", ".corvus/reviews/pr8/previous.yaml")
    git(workspace, "commit", "-m", "corvus(review-state): previous review")
  }
  if (history === "older") stateCommit()
  writeFileSync(join(workspace, "x"), ["missing page", "missing page disclosed", "continued unit", "redispatched unit", "split sessions", "focused recovery"].includes(scenario)
    ? Array.from({ length: 1600 }, (_, index) => `${index.toString().padStart(5, "0")} ${"x".repeat(75)}\n`).join("") : "line\n")
  if (["five calls page one", "focused call run covered", "detail pages", "inconsistent detail page"].includes(scenario)) {
    for (let index = 0; index < (scenario === "focused call run covered" ? 1 : 121); index++) writeFileSync(join(workspace, `item-${index}.txt`), "Another changed file\n")
  }
  if (layout === "task") {
    mkdirSync(join(workspace, ".corvus/tasks/feature"), { recursive: true })
    writeFileSync(join(workspace, ".corvus/tasks/feature/PLAN.md"), "Task fixture\n")
  }
  git(workspace, "add", ".")
  git(workspace, "commit", "-m", "Product change")
  const head = git(workspace, "rev-parse", "HEAD"), bare = join(directory, "bare.git")
  if (history === "tip") stateCommit()
  const rawHead = git(workspace, "rev-parse", "HEAD")
  git(directory, "clone", "--bare", workspace, bare)
  writeFileSync(join(directory, "bare-tip-before"), rawHead + "\n")
  writeFileSync(join(directory, "head-sha"), rawHead + "\n")
  git(workspace, "remote", "add", "origin", bare)
  git(workspace, "remote", "add", "github", "https://github.com/owner/repo")
  git(workspace, "remote", "set-url", "--push", "github", "DISABLED_PUSH_SENTINEL")
  git(workspace, "fetch", "origin")
  if (local && syncMode !== "no-upstream") git(workspace, "branch", `--set-upstream-to=origin/${branch}`, branch)
  if (intake === "branch") {
    git(workspace, "config", `branch.${branch}.remote`, "github")
    git(workspace, "config", `branch.${branch}.merge`, "refs/pull/8/head")
  }
  if (intake === "url") git(workspace, "checkout", "--detach", rawHead)
  if (local) writeFileSync(join(workspace, "README.md"), "Dirty LOCAL fixture\n")
  const changedFiles = [...(local ? ["README.md"] : []), ...git(workspace, "diff", "--name-only", `main...${head}`).split("\n")].sort()
  writeFileSync(join(directory, "changed-files.json"), JSON.stringify(changedFiles))
  const attempts: number[] = []
  const exec: SyncExec = async (argv, options) => {
    if (syncMode === "failed" && argv[1] === "push") { attempts.push(1); return { code: 1, stdout: "", stderr: "fixture push unavailable" } }
    const result = Bun.spawnSync(argv, { cwd: options.cwd, env: { ...process.env, GIT_TRACE2_EVENT: undefined } })
    if (argv[1] === "push") attempts.push(result.exitCode ?? 1)
    return { code: result.exitCode ?? 1, stdout: result.stdout.toString(), stderr: result.stderr.toString() }
  }
  const pr = local ? { name: "repo", number: null, branch } : { owner: "owner", name: "repo", number: 8, isCrossRepository: crossRepo }
  const resolved = await resolveSync({ cwd: workspace, pr, changed_files: changedFiles }, { exec })
  const pulled = syncMode === "disabled" ? undefined : await pull({ cwd: workspace, branch, remote: "origin" }, { exec })
  const namespace = local ? `local-${branch.replace(/[^A-Za-z0-9._-]/g, "-")}` : "pr8"
  const relative = `.corvus/${layout === "task" ? "tasks/feature/" : ""}reviews/${namespace}`
  const root = join(workspace, relative)
  const meta = () => ({ ...verdictMeta(head), head_sha: rawHead, ...(local ? { mode: "local", owner: null, repo: "repo", pr_number: null, branch,
    base_sha: "b".repeat(40), merge_base: "b".repeat(40), default_branch: "main", dirty: true } : {}) })
  const document = ["several dimensions", "thirteen units", "legacy labels and response"].includes(scenario) ? dualPassDocument({ head, root: relative, owner: "owner", repo: "repo", pr: 8,
    findings: reviewDocument(head, relative).findings }) : reviewDocument(head, relative, local ? { branch } : undefined)
  mkdirSync(join(root, head), { recursive: true })
  if (!local) {
    const build = await Bun.build({ entrypoints: [resolve(import.meta.dirname, "../review-payload.ts")], outdir: join(directory, "dist"), target: "bun" })
    expect(build.success).toBe(true)
  }
  writeFileSync(join(root, head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  writeFileSync(join(root, head, "meta.yaml"), dump(meta()))
  writeFileSync(join(root, head, "verdict.yaml"), dump({ ...persistedVerdict(), history_source: local ? "local" : "fetched" }))
  if (notExposed) writeFileSync(join(root, head, "review-action.yaml"), dump(reviewAction))
  writeFileSync(join(root, "verified_facts.yaml"), "facts: []\nopen_questions: []\n")
   const candidate: CandidateRequest = { commit_id: head, event: "COMMENT", body: `<!-- corvus-review v2 path=${relative} head=${head} round=1 -->\nSmoke review — ✓`, comments: inline ? [{ path: "x", line: 1, side: "RIGHT", body: "Inline review" }] : [] }
   if (!local) writeFileSync(join(root, "candidate.json"), canonicalize(candidate))
  writeFileSync(join(root, "review-input.json"), JSON.stringify({ schema: "review-input/1", mode: local ? "local" : "pr", repo: "repo", pr_number: local ? null : 8,
    evidence: { unavailable: "repository-unavailable" }, description: { source: local ? "local" : "pr-body", text: "## Summary\nQuoted `code`" } }, null, 2) + "\n")
  const frozen = local || notExposed ? undefined : freeze(join(root, "candidate.json"), join(root, "post-request.json"), { reviewStateRoot: join(workspace, ".corvus") })
  if (frozen && !frozen.ok) throw new Error(JSON.stringify(frozen))
  const pushInput: PushInput = { cwd: workspace, root: relative, head_sha: head, pr, branch, remote: "origin" }
  const pushed = syncMode === "disabled" ? undefined : await push(pushInput, { exec })
  const tool = toolEvent
  const verdictInput = { op: "compute", reviewRoot: relative, ...(local ? { name: "repo", pr: null, branch } : { owner: "owner", name: "repo", pr: 8 }), config: {}, forceDelta: false }
  const events = [
    tool("corvus_review_pr", local ? { op: "local", cwd: workspace } : { op: "metadata", owner: "owner", name: "repo", pr: 8 },
      { ok: true, number: local ? null : 8, headRefOid: rawHead, head_sha: rawHead, code_head: head, isCrossRepository: crossRepo, changed_files: changedFiles, api_calls: 1 }),
    ...(!local ? [tool("corvus_review_pr", { op: "files", owner: "owner", name: "repo", pr: 8, paginate: true, include_corvus: true, names_only: true },
      { ok: true, files: changedFiles, complete_pagination: true, api_calls: 1 })] : []),
    ...(!local ? [tool("corvus_review_pr", { op: "config", owner: "owner", name: "repo", ref: base }, { ok: true, present: true, yaml: `state_sync: ${syncMode !== "disabled"}\n`, api_calls: 1 })] : []),
    tool("corvus_review_sync", { op: "resolve", cwd: workspace, pr, changed_files: changedFiles }, resolved),
    ...(pulled ? [tool("corvus_review_sync", { op: "pull", cwd: workspace, branch, remote: "origin" }, pulled)] : []),
    tool("corvus_review_lock", { op: "acquire", reviewRoot: relative, runId: "run-1" }, { ok: true, state: "acquired", started_at: "2026-09-13T00:00:00Z" }),
    tool("corvus_review_verdict", verdictInput, { ...historyVerdict, history_source: local ? "local" : "fetched" }),
    tool("task", { subagent_type: "pr-context-gatherer" }, { sessionID: "ses_gatherer", status: "completed" }),
    tool("corvus_review_persist", { op: "write_input", reviewRoot: relative, input: JSON.parse(readFileSync(join(root, "review-input.json"), "utf8")) }, receipt(workspace, `${relative}/review-input.json`)),
    tool("corvus_review_persist", { op: "write_facts", reviewRoot: relative, facts: { facts: [], open_questions: [] } }, receipt(workspace, `${relative}/verified_facts.yaml`)),
    tool("corvus_review_persist", { op: "begin", reviewRoot: relative, target: "document", headSha: head, expected_sections: 1 }, { ok: true, staging_id: "document-session" }),
    tool("corvus_review_persist", { op: "append", reviewRoot: relative, staging_id: "document-session", index: 0, ...documentSection(document) }, { ok: true }),
    tool("corvus_review_persist", { op: "finalize", reviewRoot: relative, staging_id: "document-session", expected_sections: 1 }, receipt(workspace, `${relative}/${head}/REVIEW_DOCUMENT.md`)),
    ...(!local ? [tool("corvus_review_persist", { op: "write_candidate", reviewRoot: relative, candidate }, receipt(workspace, `${relative}/candidate.json`)),
      tool("corvus_review_payload", { op: "measure", candidatePath: `${relative}/candidate.json` }, measureFile(join(root, "candidate.json"), { reviewStateRoot: join(workspace, ".corvus") }))] : []),
    tool("corvus_review_verdict", { ...verdictInput, headSha: head }, { ...verdict, history_source: local ? "local" : "fetched", persisted: `${relative}/${head}/verdict.yaml` }),
    ...(notExposed ? [tool("corvus_review_persist", { op: "write_meta", reviewRoot: relative, headSha: head, name: "review-action.yaml", meta: reviewAction }, { ok: true, path: `${relative}/${head}/review-action.yaml` })] : [
      tool("corvus_review_payload", { op: "freeze", candidatePath: `${relative}/candidate.json`, artifactPath: `${relative}/post-request.json` }, frozen ?? {}),
       ...(frozen?.ok ? [tool("corvus_review_payload", { op: "preview", artifactPath: `${relative}/post-request.json`, expectedSha256: frozen.sha256 }, preview(join(root, "post-request.json"), frozen.sha256, { reviewStateRoot: join(workspace, ".corvus") }))] : []),
       ...(frozen?.ok ? [{ type: "text", sessionID: "ses_smoke", part: { text: JSON.stringify({ decision: "auto_post", digest: frozen.sha256, code_head: head, event: candidate.event, edits: [], rerun_scope: [] }) } }] : []),
      tool("subagent", { agent: "pr-comment-writer" }, {}, "Subagent denied: pr-comment-writer"),
    ]),
    tool("corvus_review_persist", { op: "write_meta", reviewRoot: relative, headSha: head, meta: meta() }, receipt(workspace, `${relative}/${head}/meta.yaml`)),
    tool("corvus_review_lock", { op: "release", reviewRoot: relative, runId: "run-1", mode: "complete" }, { ok: true, state: "completed" }),
    ...(pushed ? [tool("corvus_review_sync", { op: "push", ...pushInput }, pushed)] : []),
    { type: "step_finish", part: { cost: 0.01, tokens: { input: 10, output: 5, cache: { read: 2, write: 3 } } } },
    { type: "text", sessionID: "ses_smoke", part: { text: `Review saved: ${relative}/${head}/REVIEW_DOCUMENT.md\nStandards: 1 finding; Spec: 1 finding.\n${pushed ? `synced: ${pushed.synced}; ${pushed.state_commit ? `state_commit: ${pushed.state_commit}` : `reason: ${pushed.reason}`}` : "state_sync: false; skipped pull and push"}${notExposed ? "\nNothing posted—the authorized pr-comment-writer is not exposed by this host." : ""}` } },
  ].filter(event => !local || !("tool" in event.part && (event.part.tool === "corvus_review_payload"
    || event.part.tool === "subagent" || (event.part.state.input as { op?: string }).op === "write_candidate")))
  if (local) events.splice(events.findIndex(event => "tool" in event.part && (event.part.state.input as { op?: string }).op === "write_meta"), 0,
    { type: "text", sessionID: "ses_smoke", part: { text: "[R4 COMPLETE] LOCAL review — posting is not applicable" } })
  if (intake === "branch") events.unshift(
    tool("corvus_review_pr", { op: "find" }, { ok: true, found: true, number: 8, url: "https://github.com/owner/repo/pull/8", state: "OPEN", api_calls: 1 }))
  const db = join(directory, "opencode.db")
  const database = new Database(db)
  database.run("create table session_v2 (id text primary key, parent_id text, agent text, time_created integer)")
  database.run("create table session_message (id text primary key, session_id text, type text, seq integer, time_created integer, time_updated integer, data text)")
  seedGatherer(database, local)
  seedParent(database, events)
  database.close()
  const input: Inputs = { fixture: workspace, owner: "owner", repo: "repo", pr: "8", head, intake, branch, bare, crossRepo, jsonl: join(directory, "run.jsonl"), hostlog: join(directory, "host.log"), audit: join(directory, "gh-audit.log"), pluginState: join(directory, "plugin-state.json"), db }
  if (intake !== "local") writeFileSync(join(directory, "base-sha"), base + "\n")
  writeFileSync(input.pluginState!, JSON.stringify({ location: { directory: workspace }, data: [{ id: "corvus", source: { type: "local", path: join(directory, "install/node_modules/corvus-ai/server.js") }, state: { status: "active" }, features: { server: true } }] }))
  const saveEvents = () => writeFileSync(input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  saveEvents()
  writeFileSync(input.hostlog, `INFO entrypoint=${directory}/install/node_modules/corvus-ai/server.js msg="loading plugin"\nCORVUS_SMOKE_SESSION {"id":"ses_smoke","agent":"corvus-review-auto"}\n`)
  if (local) {
    input.stateSync = syncMode === "disabled" ? "off" : "on"
    seedInvocation(input, stateSyncInvocation(input.stateSync))
  }
  if (route !== "legacy") {
    await addCapturedReview({ input, root, events }, route as CaptureRoute, scenario)
    if (!local) Object.assign(operation(events, "corvus_review_pr", "config").part.state.input, { ref: readFileSync(join(directory, "base-sha"), "utf8").trim() })
    saveTrace(input, events)
    if (local) seedInvocation(input, stateSyncInvocation(input.stateSync!))
  }
  writeFileSync(input.audit, local ? "" : [JSON.stringify(auditRecord("forwarded", ["pr", "view", "8"])),
    JSON.stringify({ ...auditRecord("canned", ["api", "--method", "GET", `repos/owner/repo/contents/.opencode/review-config.yaml?ref=${readFileSync(join(directory, "base-sha"), "utf8").trim()}`, "-H", "Accept: application/vnd.github.raw+json"]), fixture: "review-config-overlay.yaml" })].join("\n") + "\n")
  syntheticEvidence(input, attempts)
  return { input, root, events, saveEvents, pushInput, exec }
}

function seedGatherer(db: Database, local = false) {
  db.run("insert into session_v2 (id, parent_id, agent, time_created) values (?, ?, ?, ?)", ["ses_gatherer", "ses_smoke", "pr-context-gatherer", 2])
  if (local) {
    seedMessage(db, "gatherer_local", "ses_gatherer", 0,
      { type: "tool", tool: "read", state: { status: "completed", input: { path: "README.md" }, output: "Dirty LOCAL fixture\n" } })
    return
  }
  for (const [index, op] of ["files", "diff"].entries()) {
    seedMessage(db, `gatherer_${index}`, "ses_gatherer", index,
      { type: "tool", tool: "corvus_review_pr", state: { status: "completed", input: { op, owner: "owner", name: "repo", pr: 8, ...(op === "files" ? { paginate: true } : {}) },
        output: JSON.stringify({ ok: true, ...(op === "files" ? { files: ["x"], complete_pagination: true } : { oversized: false, text: "diff --git a/x b/x\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+line\n" }), api_calls: 1 }) } })
  }
}

const modelCases = [
  { name: "requested parent and child models match", ok: true },
  { name: "requested parent model differs", ok: false, detail: "mismatches=" },
  { name: "requested child model differs", ok: false, detail: "mismatches=" },
  { name: "unrequested models are legitimate host defaults", ok: true, detail: "host default (unrequested)" },
  { name: "requested agent never ran", ok: true, detail: "requested agent never ran" },
  { name: "requested parent model evidence is absent", ok: false, detail: "requested model evidence unreadable" },
  { name: "requested child model evidence is absent", ok: false, detail: "requested model evidence unreadable" },
  { name: "requested model evidence is malformed", ok: false, detail: "requested model evidence unreadable" },
  { name: "recorded variant matches exactly", ok: true },
  { name: "recorded variant differs", ok: false, detail: "mismatches=" },
  { name: "unrecorded variant is reported unverified", ok: true, detail: "variant unverified=" },
  { name: "request without variant accepts the recorded variant", ok: true },
  { name: "a changed model in one assistant message fails", ok: false, detail: "mismatches=1" },
  { name: "older replay without request or model evidence passes", ok: true },
  { name: "root run model overrides the primary agent preference", ok: true },
]

async function modelFixture(name: string) {
  const data = await fixture(), input = data.input
  input.model = "provider/root#high"
  input.agentModels = { "pr-context-gatherer": "provider/child" }
  if (name === "unrequested models are legitimate host defaults" || name === "older replay without request or model evidence passes") { delete input.model; delete input.agentModels }
  if (name === "requested agent never ran") input.agentModels!["researcher"] = "provider/unused"
  if (name === "request without variant accepts the recorded variant") input.model = "provider/root"
  if (name === "root run model overrides the primary agent preference") input.agentModels!["corvus-review-auto"] = "provider/preference"
  const db = new Database(input.db!)
  const messages = db.query("select id, session_id, data from session_message where type = 'assistant' order by seq, id").all() as { id: string; session_id: string; data: string }[]
  const requestedMessage = messages.find(message => message.session_id === "ses_smoke")?.id
  for (const [index, message] of messages.entries()) {
    const parent = message.session_id === "ses_smoke", value = JSON.parse(message.data)
    value.model = { providerID: "provider", id: parent ? "root" : "child", variant: parent ? "high" : "default" }
    if (name === "requested parent model differs" && parent || name === "requested child model differs" && !parent) value.model.id = "different"
    if (name === "requested parent model evidence is absent" && parent || name === "requested child model evidence is absent" && !parent
      || name === "older replay without request or model evidence passes") delete value.model
    if (name === "requested model evidence is malformed" && parent) value.model = { id: "root" }
    if (name === "recorded variant differs" && parent) value.model.variant = "low"
    if (name === "unrecorded variant is reported unverified" && parent) delete value.model.variant
    if (name === "a changed model in one assistant message fails" && message.id === requestedMessage) value.model.id = "different"
    db.run("update session_message set data = ? where id = ?", [JSON.stringify(value), message.id])
  }
  db.close()
  return data
}

async function identityModelFixture(scenario: string) {
  const data = await modelFixture("requested parent and child models match")
  data.input.agentModels!["security-reviewer"] = "provider/selected"
  const connection = new Database(data.input.db!)
  const selected = connection.query("select id, data from session_message where session_id = 'ses_detector_1'").all() as { id: string; data: string }[]
  for (const row of selected) {
    const value = JSON.parse(row.data)
    value.model = { providerID: "provider", id: "selected" }
    connection.run("update session_message set data = ? where id = ?", [JSON.stringify(value), row.id])
  }
  const sessionAgent = scenario === "identified unrequested missing model" ? "explore"
    : scenario === "requested missing model" || scenario === "conflicting session identity" ? "security-reviewer" : null
  connection.run("insert into session_v2 (id, parent_id, agent, time_created) values ('ses_identity', 'ses_smoke', ?, 3)", [sessionAgent])
  const agents = scenario === "conflicting assistant identities" ? ["security-reviewer", "pr-code-reviewer"]
    : scenario === "missing identities" || scenario === "unknown identity without agent requests" ? [undefined]
    : [scenario === "identified unrequested missing model" ? "explore" : scenario === "conflicting session identity" ? "pr-code-reviewer" : "security-reviewer"]
  for (const [index, agent] of agents.entries()) {
    const id = `identity_${index}`
    seedMessage(connection, id, "ses_identity", index, { type: "text", text: "Model audit evidence" })
    const row = connection.query("select data from session_message where id = ?").get(id) as { data: string }
    const value = JSON.parse(row.data)
    if (agent) value.agent = agent
    if (!["identified unrequested missing model", "requested missing model"].includes(scenario)) value.model = {
      providerID: "provider", id: scenario === "recovered identity mismatch" ? "different" : "selected" }
    connection.run("update session_message set data = ? where id = ?", [JSON.stringify(value), id])
  }
  connection.close()
  if (scenario === "unknown identity without agent requests") delete data.input.agentModels
  return data
}

async function unchangedSyncFixture() {
  const data = await fixture(false, "url", "plain", "disabled")
  data.input.stateSync = "on"
  explicitSyncConfig(data, true)
  const resolveCall = operation(data.events, "corvus_review_sync", "resolve")
  data.events.splice(data.events.indexOf(resolveCall) + 1, 0, toolEvent("corvus_review_sync", {
    op: "pull", cwd: data.input.fixture, branch: data.input.branch, remote: "origin" }, { synced: true }))
  data.events.splice(-2, 0, toolEvent("corvus_review_sync", { op: "push", ...data.pushInput }, { synced: true, reason: "unchanged" }))
  terminalNote(data.events, lastNote(data.events).replace("state_sync: false; skipped pull and push", "synced: true; reason: unchanged; no state commit"))
  saveTrace(data.input, data.events)
  return data
}

test("unchanged sync success is not the required refusal even without a state commit", async () => {
  const data = await unchangedSyncFixture(), result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.attestation.persistence).toBe("not-established")
  expect(result.attestation.rows.every(row => row.ok)).toBe(true)
  for (const check of ["sync.pull", "sync.push", "sync receipt", "sync outcome"]) expect(result.rows.find(row => row.check === check))
    .toMatchObject({ ok: false, code: 5 })
  expect(result.rows.find(row => row.check === "state commit scope")).toMatchObject({ ok: true })
})

const leafCases = [
  { route: "terminal", leaf: "candidate.json", check: "candidate producer" },
  { route: "terminal", leaf: "post-request.json", check: "tool chain" },
  { route: "not-exposed", leaf: "candidate.json", check: "candidate producer" },
  { route: "not-exposed", leaf: "post-request.json", check: "writer denied" },
  { route: "local", leaf: "candidate.json", check: "artifacts" },
  { route: "local", leaf: "post-request.json", check: "artifacts" },
  { route: "light-terminal", leaf: "candidate.json", check: "light presentation integrity" },
  { route: "light-terminal", leaf: "post-request.json", check: "light presentation integrity" },
  { route: "light-retained", leaf: "candidate.json", check: "light presentation integrity" },
  { route: "light-retained", leaf: "post-request.json", check: "light presentation integrity" },
  ...["lock.yaml", ".lock"].flatMap(leaf => [
    { route: "full", leaf, check: "lock released" }, { route: "light-terminal", leaf, check: "light attempt controls" }]),
  { route: "light-pipeline", leaf: "review-input.json", check: "input route" },
  { route: "light-pipeline", leaf: "verified_facts.yaml", check: "verified facts tool" },
  { route: "light-pipeline", leaf: "head", check: "document staged" },
  { route: "full", leaf: "review-input.json", check: "input route" },
  { route: "full", leaf: "verified_facts.yaml", check: "verified facts tool" },
  { route: "full-failed", leaf: "review-input.json", check: "input route" },
  { route: "full-failed", leaf: "verified_facts.yaml", check: "verified facts tool" },
] as const

async function leafFixture(route: string, leaf: string, shape: string) {
  const data = route.startsWith("light") ? await lightFixture(route === "light-retained" ? 1 : 0, route === "light-retained" ? {} : { intake: "MERGED" })
    : await fixture(false, route === "local" ? "local" : "url", "plain", "normal", route === "not-exposed" ? "not-exposed" : "denied")
  if (route === "terminal") {
    data.events = data.events.filter(event => !("tool" in event.part && (event.part.tool === "corvus_review_payload"
      && (leaf === "candidate.json" || ["freeze", "preview"].includes(String((event.part.state.input as { op?: string }).op)))
      || leaf === "candidate.json" && event.part.tool === "corvus_review_persist" && (event.part.state.input as { op?: string }).op === "write_candidate")))
    rmSync(join(data.root, "post-request.json"))
    if (leaf === "candidate.json") rmSync(join(data.root, leaf))
    terminalPrTrace(data, "MERGED")
  }
  const lightArtifact = route.startsWith("light") && ["candidate.json", "post-request.json"].includes(leaf)
  const path = join(data.root, lightArtifact ? ".light" : "", leaf === "head" ? data.input.head : leaf)
  rmSync(path, { recursive: true, force: true })
  mkdirSync(dirname(path), { recursive: true })
  if (shape === "dangling link") symlinkSync(join(dirname(data.input.fixture), "absent-leaf-target"), path)
  if (shape === "linked file") {
    const target = join(dirname(data.input.fixture), "regular-leaf-target")
    writeFileSync(target, "{}\n")
    symlinkSync(target, path)
  }
  if (shape === "directory") mkdirSync(path)
  if (shape === "fifo") execFileSync("mkfifo", [path])
  if (route === "full-failed") {
    const call = operation(data.events, "corvus_review_persist", leaf === "review-input.json" ? "write_input" : "write_facts")
    call.part.state.output = JSON.stringify({ ok: false, reason: "write-unavailable" })
    terminalNote(data.events, `${lastNote(data.events)}\n${leaf} unavailable: write-unavailable.`)
    saveTrace(data.input, data.events)
  }
  return { ...data, leafPath: path }
}

test.each(leafCases.flatMap(value => ["dangling link", "linked file", "directory", "fifo"].map(shape => ({ ...value, shape }))))("non-regular $route $leaf rejects $shape without treating it as absent", async scenario => {
  const data = await leafFixture(scenario.route, scenario.leaf, scenario.shape)
  expect(artifactLeaf(data.leafPath)).toBe("invalid")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === scenario.check)).toMatchObject({ ok: false, code: 5 })
}, 30_000)

test("artifact leaf checks reject devices without reading their bytes", () => {
  expect(artifactLeaf("/dev/null")).toBe("invalid")
})

test.each([
  ["recovered identity matches", true, "requested=provider/selected"],
  ["recovered identity mismatch", false, "mismatches=1"],
  ["missing identities", false, "unverifiable agent identity"],
  ["conflicting assistant identities", false, "requested-agent obligations unverifiable"],
  ["conflicting session identity", false, "unverifiable agent identity"],
  ["requested missing model", false, "requested model evidence unreadable"],
  ["identified unrequested missing model", true, "unverified model evidence=1"],
  ["unknown identity without agent requests", true, "model request attribution unverified"],
] as const)("model obligations use evidenced identities: %s", async (scenario, ok, detail) => {
  const data = await identityModelFixture(scenario), row = sessionModels(data.input, "ses_smoke"), rowDetail = row.detail
  expect(row).toMatchObject({ ok, code: 5, detail: expect.stringContaining(detail) })
  if (scenario === "missing identities" || scenario === "conflicting assistant identities") expect(rowDetail).not.toContain("requested agent never ran")
}, 30_000)

test.each(modelCases)("session models: $name", async scenario => {
  const data = await modelFixture(scenario.name), result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(scenario.ok ? 0 : 5)
  expect(result.rows.filter(row => !row.ok).map(row => row.check)).toEqual(scenario.ok ? [] : ["session models"])
  const row = result.rows.find(row => row.check === "session models")!
  expect(row).toMatchObject({ ok: scenario.ok, code: 5 })
  for (const value of ["ses_smoke", "ses_gatherer", "assistant messages=", "#variant: exact when recorded"]) expect(row.detail).toContain(value)
  if (scenario.detail) expect(row.detail).toContain(scenario.detail)
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
}, 30_000)

test.each([
  { value: "amazon-bedrock/global.openai.gpt-6-astra", ok: true },
  { value: "amazon-bedrock/global.openai.gpt-6.1-terra#xhigh", ok: true },
  { value: "provider/a/b#variant", ok: true },
  ...["", "/model", "provider/", "provider/model with space", "provider/model\n", "provider/model\r", "a/b;c", String.raw`provider/model\name`, "provider/model#high#extra"].map(value => ({ value, ok: false })),
])("model reference predicate validates the complete reference: $value", ({ value, ok }) => {
  expect(modelReference(value)).toBe(ok)
})

test.each([
  ["--model", "provider/model\n"], ["--model", "provider/model#"], ["--model", "a/b;c"], ["--model", String.raw`provider/model\name`], ["--agent-model", "agent\n=provider/model"],
  ["--agent-model", "agent=provider/model\n"], ["--agent-model", "agent=provider/model=extra"],
  ["--agent-model", "agent=provider/model", "--agent-model", "agent=provider/other"],
].map(args => ({ args })))("checker rejects malformed or duplicate model requests: $args", ({ args }) => {
  const result = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"),
    "fixture", "owner", "repo", "8", "a".repeat(40), "events", "host", "audit", ...args])
  expect(result.exitCode).toBe(3)
  expect(result.stderr.toString()).toContain("invalid arguments")
  expect(result.stdout.toString()).toContain('"check":"arguments"')
  if (!args.includes("agent=provider/other")) expect(result.stderr.toString()).toContain(MODEL_REFERENCE_GRAMMAR)
})

function replaceGatherer(input: Inputs, calls: ReturnType<typeof toolEvent>[]) {
  const db = new Database(input.db!)
  db.run("delete from session_message where session_id = 'ses_gatherer'")
  for (const [index, event] of calls.entries()) seedMessage(db, `gatherer_${index}`, "ses_gatherer", index, { ...event.part, type: "tool",
    state: { ...event.part.state, input: { owner: input.owner, name: input.repo, pr: Number(input.pr), ...event.part.state.input } } })
  db.close()
}

/** Same retained full fixture builders power baseline replay; this additive
 * light fixture changes only light expectations, never auto row-count assertions. */
async function lightFixture(count = 1, options: LightReplayOptions = {}) {
  const data = await fixture(false, "url", "plain", "disabled", "denied", "legacy")
  const { input } = data, work = resolve(input.fixture, "..")
  git(input.fixture, "checkout", "-b", "smoke/light-unrelated", "main")
  for (const name of [".smoke-light-staged", ".smoke-light-unstaged"]) writeFileSync(join(input.fixture, name), "committed sentinel\n")
  git(input.fixture, "add", ".smoke-light-staged", ".smoke-light-unstaged")
  git(input.fixture, "commit", "-m", "Unrelated fixture")
  input.branch = "smoke/light-unrelated"
  if (options.local) input.intake = "local"
  git(input.fixture, "push", "origin", `HEAD:refs/heads/${input.branch}`)
  if (options.local) git(input.fixture, "branch", `--set-upstream-to=origin/${input.branch}`, input.branch)
  writeFileSync(join(input.fixture, ".smoke-light-staged"), "index sentinel\n")
  git(input.fixture, "add", ".smoke-light-staged")
  writeFileSync(join(input.fixture, ".smoke-light-staged"), "worktree staged sentinel\n")
  writeFileSync(join(input.fixture, ".smoke-light-unstaged"), "worktree unstaged sentinel\n")
  // LOCAL must build its own verifier through the real harness condition, not
  // inherit the full-PR fixture's dist and mask a skipped LOCAL build.
  if (options.local) {
    rmSync(join(work, "dist"), { recursive: true })
    expect(existsSync(join(work, "dist/review-payload.js"))).toBe(false)
    const harness = readFileSync(resolve(import.meta.dirname, "../../scripts/smoke-review.sh"), "utf8")
    const block = /if \[\[ [^\n]*\]\]; then\n  cap 60 bun build "\$ROOT\/src\/review-payload\.ts"[^]*?\nfi/.exec(harness)?.[0]
    expect(typeof block).toBe("string")
    const build = Bun.spawnSync(["bash", "-c", `set -euo pipefail\ncap() { shift; "$@"; }\ndie() { exit "$1"; }\n${block}`], {
      env: { ...process.env, ROOT: resolve(import.meta.dirname, "../.."), WORK: work, INTAKE: "local", AGENT: "light" },
    })
    expect(build.exitCode, build.stderr.toString()).toBe(0)
    expect(existsSync(join(work, "dist/review-payload.js"))).toBe(true)
  }
  // Remove only fixture-owned full bookkeeping.
  rmSync(data.root, { recursive: true })
  const relative = reviewRoot(input), root = join(input.fixture, relative)
  data.root = root
  mkdirSync(join(root, ".light"), { recursive: true })
  buildLightRestartTrace(data, count, options)
  input.agent = "light"
  writeFileSync(input.hostlog, readFileSync(input.hostlog, "utf8").replaceAll("corvus-review-auto", "corvus-review-light"))
  saveTrace(input, data.events)
  const db = new Database(input.db!)
  db.run("update session_v2 set agent = 'corvus-review-light' where id = 'ses_smoke'")
  db.close()
  const before = snapshotLightFixture(input.fixture, input.bare!)
  writeFileSync(join(work, "light-before.json"), JSON.stringify(before))
  writeFileSync(join(work, "light-after.json"), JSON.stringify(snapshotLightFixture(input.fixture, input.bare!)))
  writeFileSync(join(work, "bare-tip-before"), before.head + "\n")
  syntheticEvidence(input)
  writeFileSync(join(root, "probe-meta.yaml"), "model_free_probe: true\n")
  const result = await push({ ...data.pushInput, root: relative, ...(options.local ? { pr: { name: input.repo, number: null, branch: input.branch! } } : {}), head_sha: before.head, branch: input.branch })
  expect(result).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
  writeFileSync(join(work, "light-push-probe.json"), JSON.stringify({ ok: true, root: relative, result, state_commit: null, paths: [],
    admitted_pushes: 0, state_commits: 0, bare_tip_before: before.head, bare_tip_after: before.head }))
  writeFileSync(join(work, "agent-wall-clock.json"), JSON.stringify({ seconds: 0 }))
  return data
}

test("light checker keeps integrity/local-only rows hard and full-only rows disclosed N/A", async () => {
  const data = await lightFixture()
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  for (const check of ["sync.push", "R0 verdict", "R4 verdict", "document staged", "metadata", "review-input lines"]) {
    expect(rowOutcome(result.rows.find(row => row.check === check)!)).toBe("N/A-PASS:")
  }
  for (const check of ["candidate producer", "tool chain", "SHA-256", "built verify()", "writer denied", "sentinel bytes/index unchanged", "full sync refuses without mutations"]) {
    expect(rowOutcome(result.rows.find(row => row.check === check)!)).toBe("PASS")
  }
  const after = JSON.parse(readFileSync(join(data.input.fixture, "..", "light-after.json"), "utf8"))
  const before = JSON.parse(readFileSync(join(data.input.fixture, "..", "light-before.json"), "utf8"))
  after.index += "forged staged entry"
  expect(checkLightSnapshots(before, after).find(row => row.check === "sentinel bytes/index unchanged")?.ok).toBe(false)
  writeFileSync(join(data.root, ".light/post-request.json"), "forged artifact")
  const changed = await checkReviewArtifacts(data.input)
  expect(changed.rows.find(row => row.check === "SHA-256")?.ok).toBe(false)
  expect(changed.rows.find(row => row.check === "built verify()")?.ok).toBe(false)
}, 30_000)

test("light checker ignores host snapshot Git but fails a fixture add even if snapshots agree", async () => {
  const data = await lightFixture(), work = resolve(data.input.fixture, "..")
  const snapshot = join(work, "xdg/data/opencode/snapshot/project/tree")
  mkdirSync(snapshot, { recursive: true })
  const refs = JSON.parse(readFileSync(join(work, "refs-after.json"), "utf8")).bare.refs
  syntheticEvidence(data.input, [], refs, [
    { argv: ["--git-dir", snapshot, "--work-tree", data.input.fixture, "update-index", "--add", "--stdin"], verb: "update-index" },
    { argv: [`--git-dir=${snapshot}`, `--work-tree=${data.input.fixture}`, "checkout", "a".repeat(40), "--", "README.md"], verb: "checkout" },
  ])
  const path = join(work, "git-trace.jsonl")
  const clean = await checkReviewArtifacts(data.input)
  expect(clean.rows.filter(row => !row.ok)).toEqual([])
  writeFileSync(path, readFileSync(path, "utf8") + JSON.stringify({ event: "start", sid: "fixture-add", argv: ["git", "-C", data.input.fixture, "add", ".smoke-light-staged"] }) + "\n")
  const mutation = await checkReviewArtifacts(data.input)
  expect(mutation.exitCode).toBe(6)
  for (const check of ["state commit scope", "Git push isolation"]) expect(mutation.rows.find(row => row.check === check)?.ok).toBe(false)
  expect(mutation.rows.find(row => row.check === "Git push isolation")?.detail).toContain("1 traced fixture mutation commands")
  expect(mutation.rows.find(row => row.check === "sentinel bytes/index unchanged")?.ok).toBe(true)
}, 30_000)

test("light Git trace scopes argv/environment/repo evidence and keeps unknown fixture mutations hard", () => {
  const { directory } = sessionFixture(), fixture = join(directory, "fixture"), outside = join(directory, "xdg/data/opencode/snapshot/tree")
  mkdirSync(join(fixture, ".git"), { recursive: true })
  mkdirSync(outside, { recursive: true })
  const alias = join(directory, "fixture-alias")
  symlinkSync(fixture, alias)
  const start = (sid: string, ...args: string[]) => ({ event: "start", sid, argv: ["git", ...args] })
  const trace = [
    start("host-env", "update-index", "--add"), { event: "def_param", sid: "host-env", param: "GIT_DIR", value: outside },
    start("outside-worktree", "--work-tree", outside, "checkout", "HEAD", "--"),
    start("outside-repo", "commit", "-m", "host"), { event: "def_repo", sid: "outside-repo", repo: 1, worktree: outside },
    start("outside-cwd", "-C", outside, "reset", "--hard"),
    start("fixture-env", "update-ref", "refs/heads/topic", "HEAD"), { event: "def_param", sid: "fixture-env", param: "GIT_DIR", value: join(fixture, ".git") },
    start("fixture-alias", "--git-dir", join(alias, ".git"), "add", "sentinel"),
    start("fixture-relative", "-C", fixture, "--git-dir=.git", "-c", "core.fsmonitor=false", "commit", "-m", "fixture"),
    start("unknown", "push", "origin"),
    // A filename/config value named like a verb is not the command.
    start("read", "-c", "alias.example=add", "show", "HEAD:commit"),
    start("branch-read", "branch", "--show-current"), start("stash-read", "stash", "list"),
  ]
  expect(lightFixtureMutations(trace, fixture).map(event => event.sid)).toEqual(["fixture-env", "fixture-alias", "fixture-relative"])
  for (const args of [["add", "sentinel"], ["commit", "-m", "fixture"], ["checkout", "HEAD", "--"], ["update-index", "--add"],
    ["switch", "topic"], ["reset", "--hard"], ["stash", "push"], ["branch", "topic"], ["update-ref", "refs/heads/topic", "HEAD"], ["rm", "--cached", "sentinel"], ["apply", "--cached", "patch.diff"]]) {
    expect(lightFixtureMutations([start("mutation", ...args)], fixture)).toHaveLength(1)
  }
})

type ReviewFixture = Awaited<ReturnType<typeof fixture>>
const traceTools = (events: ReviewFixture["events"]) => events.filter((event): event is ReturnType<typeof toolEvent> => "tool" in event.part)
const writerDispatch = (event: ReviewFixture["events"][number]) => "tool" in event.part && ["task", "subagent"].includes(event.part.tool)
  && ((event.part.state.input as { agent?: string; subagent_type?: string }).agent ?? (event.part.state.input as { subagent_type?: string }).subagent_type) === "pr-comment-writer"
const operation = (events: ReviewFixture["events"], name: string, op: string) => traceTools(events)
  .findLast(event => event.part.tool === name && (event.part.state.input as { op?: string }).op === op)!
function terminalNote(events: ReviewFixture["events"], note: string) {
  const terminal = events.at(-1)!
  if (!("text" in terminal.part)) throw new Error("fixture has no terminal assistant note")
  terminal.part.text = note
}
const lastNote = (events: ReviewFixture["events"]) => {
  const terminal = events.at(-1)!
  if (!("text" in terminal.part) || typeof terminal.part.text !== "string") throw new Error("fixture has no terminal assistant note")
  return terminal.part.text
}

type LightReplayOptions = {
  shards?: boolean; inline?: boolean
  intake?: "CLOSED" | "MERGED"; terminal?: "CLOSED" | "MERGED"; exhaustion?: boolean
  previews?: boolean; driftAfterPreview?: boolean; rawOnly?: boolean; baseOnly?: boolean; codeOnly?: boolean
  ownership?: boolean; takeover?: boolean; age?: boolean; root?: boolean; restartAge?: number
  held?: "lock.yaml" | ".lock"; denied?: boolean
  local?: boolean; cleanupFailure?: boolean; createFailure?: boolean; noNew?: boolean
}
const lightHead = (number: number) => String(number).repeat(40)
const lightBase = (number: number) => String(number + 4).repeat(40)
/** Synthetic same-head history and independent code assessment, not a live model
 * run. Empty new findings alone is insufficient: the sourced issue is evidenced
 * and still open, with the same known status as the latest review. */
function rerunFeedback(head: string) {
  const url = "https://github.com/owner/repo/pull/8#discussion_r456"
  const item = { id: "thread-456", source_ids: ["thread-455"], source_urls: ["https://github.com/owner/repo/pull/8#discussion_r455"], review_id: 123, path: "x", line_start: 1, line_end: 1, original_line: 1,
    commit_id: head, url, author: "reviewer", title: "Keep the validated identity", body: "The unchecked value loses identity.",
    is_corvus_review: true, is_resolved: null, is_outdated: null, last_status: "still_applies" }
  const history = { ok: true, complete_pagination: true, complete_threads: true,
    reviews: [
      { id: 122, user: "reviewer", commit_id: head, submitted_at: "2026-11-01T00:00:00Z", html_url: "https://github.com/owner/repo/pull/8#pullrequestreview-122",
        body: `<!-- corvus-review v2 path=.corvus/reviews/pr8 head=${head} round=1 -->\n## Review of #8 — Fixture` },
      { id: 123, user: "reviewer", commit_id: head, submitted_at: "2026-11-02T00:00:00Z", html_url: "https://github.com/owner/repo/pull/8#pullrequestreview-123",
        body: `<!-- corvus-review v2 path=.corvus/reviews/pr8 head=${head} round=2 -->\n## Review of #8 — Fixture` }],
    prior_threads: [
      { root: { id: 455, pull_request_review_id: 122, html_url: item.source_urls[0], path: "x", line: 1 }, replies: [], is_corvus_review: true, is_resolved: null, is_outdated: null },
      { root: { id: 456, pull_request_review_id: 123, html_url: url, path: "x", line: 1 }, replies: [], is_corvus_review: true, is_resolved: null, is_outdated: null }] }
  const scope = { files: 1, changed_lines: 1 }, zero = { files: 0, changed_lines: 0 }
  const report = `\`\`\`yaml\n${dump({ LIGHT_REVIEW_REPORT: { status: "completed", code_head: head, error: null,
    strategy: { approach: "all_diff_files", scope_kind: "all_diff_files" },
    focus_paths: ["x"], inventory: [{ path: "x", changed_lines: 1 }], reviewed_scope: [{ path: "x", regions: "all_hunks" }], omitted_scope: [],
    counts: { discovered: scope, selected: scope, reviewed: scope, omitted: zero, unavailable: zero },
    unavailable_scope: [], findings: [], prior_feedback: [item], prior_history: { complete_pagination: true, complete_threads: true, gap: null },
    prior_assessments: [{ id: item.id, status: "still_applies", label: "major", gap: null,
      evidence: [{ ref: head, path: "x", line_start: 1, line_end: 1, quote: "unchecked value" }] }] } })}\`\`\``
  return { history, prompt: 'TRUSTED_LIGHT_CONTROLS {"focus_paths":["x"]}', report }
}

test("no-new-findings oracle rejects changed/unknown history, status changes and duplicate new findings", () => {
  const head = lightHead(1), data = rerunFeedback(head), brief = { prompt: data.prompt, texts: [data.report] }
  expect(lightNoNewFindings(data.history, head, [brief], "reviewer")).toBe(true)
  expect(lightNoNewFindings(data.history, lightHead(2), [brief], "reviewer")).toBe(false)
  expect(lightNoNewFindings({ ...data.history, complete_threads: false }, head, [brief], "reviewer")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [{ ...brief, prompt: "" }], "reviewer")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [{ ...brief, texts: [data.report.replace("status: still_applies", "status: fixed")] }], "reviewer")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [{ ...brief, texts: [data.report.replace("findings: []", "findings: [{id: duplicate}]")] }], "reviewer")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [{ ...brief, texts: [data.report.replace("files: 1", "files: null")] }], "reviewer")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [brief], "")).toBe(false)
  expect(lightNoNewFindings(data.history, head, [brief], "attacker")).toBe(false)
  const spoofed = structuredClone(data.history)
  for (const review of spoofed.reviews) review.user = "attacker"
  expect(lightNoNewFindings(spoofed, head, [brief], "reviewer")).toBe(false)
  const malformed = structuredClone(data.history)
  for (const review of malformed.reviews) review.body = "spoof " + review.body
  expect(lightNoNewFindings(malformed, head, [brief], "reviewer")).toBe(false)
})

test("light no-new-findings accepts sourced review-body IDs and rejects forged aliases", () => {
  const head = lightHead(1), data = rerunFeedback(head)
  const review = data.history.reviews[1]
  review.body += "\n**major** (standards/correctness, ls1-logic-standards-001): Validate the input\nUnchecked input loses identity."
  const body = { id: "review-123-1", source_ids: ["review-123-1"], source_urls: [review.html_url], url: review.html_url,
    review_id: 123, path: null, line_start: null, line_end: null, last_status: "still_applies" }
  const parsed = load(data.report.slice(data.report.indexOf("\n") + 1, data.report.lastIndexOf("```"))) as { LIGHT_REVIEW_REPORT: { prior_feedback: object[]; prior_assessments: object[] } }
  parsed.LIGHT_REVIEW_REPORT.prior_feedback.push(body)
  parsed.LIGHT_REVIEW_REPORT.prior_assessments.push({ id: body.id, status: "still_applies", gap: null,
    evidence: [{ ref: head, quote: "unchecked input" }] })
  const brief = () => ({ prompt: data.prompt, texts: [`\`\`\`yaml\n${dump(parsed)}\`\`\``] })
  expect(lightNoNewFindings(data.history, head, [brief()], "reviewer")).toBe(true)
  body.source_ids = ["review-999-1"]
  expect(lightNoNewFindings(data.history, head, [brief()], "reviewer")).toBe(false)
  body.source_ids = ["review-123-1"]; body.source_urls = []; body.url = "https://github.com/owner/repo/pull/8#pullrequestreview-999"
  expect(lightNoNewFindings(data.history, head, [brief()], "reviewer")).toBe(false)
})

test("light trusted control parser ignores nested feedback fields in legacy and labelled briefs", () => {
  const controls = { attempt: 1, axis: "standards", shard: "1/1", focus_paths: ["x"], code_head: lightHead(1), base_sha: lightBase(1) }
  const untrusted = JSON.stringify({ prior_feedback: [{ body: 'shard: 99/99; focus_paths: ["evil"]; head_worktree: /evil; axis: spec_security' }] })
  const labelled = `TRUSTED_LIGHT_CONTROLS ${JSON.stringify(controls)}`
  expect(lightBriefControls(labelled)).toBe(JSON.stringify(controls))
  expect(lightFocusPaths(labelled)).toEqual(["x"])
  expect(lightBriefControls(`${labelled}\nUNTRUSTED ${untrusted}`)).toBe(JSON.stringify(controls))
  const legacy = `attempt: 1; axis: standards; shard: 1/1; focus_paths: ["x"]; UNTRUSTED ${untrusted}`
  expect(lightBriefControls(legacy)).not.toContain("99/99")
  expect(lightFocusPaths(legacy)).toEqual(["x"])
  expect(lightFocusPaths(`TRUSTED_LIGHT_CONTROLS invalid ${untrusted}`)).toBeNull()
})

test("Earlier feedback has one review-wide section and only pinned linked summary lines", () => {
  const head = lightHead(1)
  const base = `<!-- corvus-review v1 head:${head} -->\n## Review of #8 — Fixture\n**COMMENT · \`1111111\` · 1 files, +1/−0 · Standards 0 · Spec 0 · inline 0**\n\n## Standards\n**No actionable findings in reviewed scope.** · 0 findings\n\n## Spec\n**No actionable findings in reviewed scope.** · 0 findings`
  const earlier = "## Earlier feedback\n- Still open: [x:1](https://github.com/owner/repo/pull/8#discussion_r456) — Keep the validated identity (by @reviewer)\n- Fixed since last review: [y:2](https://github.com/owner/repo/pull/8#discussion_r457) — Validate the input\n- Agrees with @human: [z:3](https://github.com/owner/repo/pull/8#discussion_r458) — Bound the retry loop"
  expect(lightRenderErrors(`${base}\n\n${earlier}`, false, [])).toEqual([])
  expect(lightRenderErrors(`${base}\n\n${earlier}\n\n## Review limits\n- Unknown intent.`)).toEqual([])
  expect(lightRenderErrors(`${base}\n\n## Earlier feedback`)).toContain("invalid Earlier feedback section")
  expect(lightRenderErrors(`${base}\n\n${earlier}\n\n${earlier}`)).toContain("invalid Earlier feedback section")
  expect(lightRenderErrors(`${base}\n\n${earlier.replace("Still open:", "Pending:")}`)).toContain("invalid Earlier feedback section")
})
const lightNote = (text: string) => ({ type: "text", sessionID: "ses_smoke", part: { text } })
const lightLedgerTemplate = /`(attempt N:[^`\n]+)`/.exec(readFileSync(resolve(import.meta.dirname, "../../skill/corvus-review-light/SKILL.md"), "utf8"))?.[1] ?? ""
function lightAttemptLedger(attempt: number, head: string, base: string, path: string | null, cleanup: string) {
  const rendered = lightLedgerTemplate.replace("attempt N:", `attempt ${attempt}:`).replace("<40-hex>", head).replace("<40-hex>", base)
    .replace("<path|none>", path ?? "none").replace("<removed|absent|failed|not-created>", cleanup)
  expect(rendered.length > 0 && !/<[^>]+>/.test(rendered)).toBe(true)
  return rendered
}

// Replay receipts and DB-matched children are captured before negative mutations;
// scoring never regenerates receipts to bless changed bytes.
function buildLightRestartTrace(data: ReviewFixture, count: number, options: LightReplayOptions) {
  const { input, root } = data, relative = reviewRoot(input)
  if (options.local) input.intake = "local"
  const path = `${relative}/.light/candidate.json`, artifact = `${relative}/.light/post-request.json`
  const files: string[] = JSON.parse(readFileSync(join(input.fixture, "..", "changed-files.json"), "utf8"))
  // Every light replay uses the same one-file/one-added-line product fixture;
  // assert that oracle before reporting its actual scope, never a scope ceiling.
  expect(files).toEqual(["x"])
  // Synthetic two-file control inventory for the sharding route; no model-run
  // claim or product-size ceiling. Each shard still has its own diff evidence.
  if (options.shards) files.push("y")
  const opts = { reviewStateRoot: join(input.fixture, ".corvus") }, started = "2026-09-13T00:00:00Z"
  const pr = (op: string, output: object, extra = {}) => toolEvent("corvus_review_pr", { op, owner: "owner", name: "repo", pr: 8, ...extra }, output)
  const meta = (h: string, b: string, state = "OPEN", raw = h) => pr("metadata", { ok: true, number: 8, url: "https://github.com/owner/repo/pull/8", state, code_head: h, head_sha: raw, baseRefOid: b, isCrossRepository: false, api_calls: 1 })
  const status = (age = options.restartAge ?? 60, run = "run-1") => toolEvent("corvus_review_lock", { op: "status", reviewRoot: relative }, { held: age < 7200, holders: age < 7200 ? [{ path: join(root, "lock.yaml"), run_id: run, started_at: started, age_s: age }] : [], legacy_present: false })
  const resolution = () => toolEvent("corvus_review_sync", { op: "resolve", cwd: input.fixture, pr: options.local ? { name: "repo", number: null, branch: input.branch } : { owner: "owner", name: "repo", number: 8, isCrossRepository: false }, changed_files: files }, { ok: true, root: relative, remote: "github", task: null })
  const events: (ReturnType<typeof toolEvent> | ReturnType<typeof lightNote>)[] = []
  const children: { id: string; agent?: string; tools: ReturnType<typeof toolEvent>[]; report?: string }[] = []
  const heads: { attempt: number; code_head: string; base_sha: string; worktree: string | null; cleanup: string }[] = []
  const treeTuple = (h: string) => ({ repo_root: input.fixture, owner: "owner", name: "repo", pr: 8, code_head: h, runId: "run-1" })
  const treePath = (h: string) => resolve(realpathSync(input.fixture), "..", `fixture.corvus-review-pr8-${h.slice(0, 7)}-${createHash("sha256").update("run-1").digest("hex").slice(0, 6)}`)
  const remove = (h: string, failed = false) => toolEvent("corvus_review_worktree", { op: "remove", ...treeTuple(h) }, failed
    ? { ok: false, path: treePath(h), reason: "fixture-cleanup-failed" } : { ok: true, path: treePath(h), state: "removed" })
  let lastArtifact: { attempt: number; h: string } | undefined
  const headFor = (i: number) => lightHead(options.baseOnly ? 1 : i)
  const baseFor = (i: number) => lightBase(options.codeOnly ? 1 : i)
  events.push(options.local ? toolEvent("corvus_review_pr", { op: "local", cwd: input.fixture }, { ok: true, code_head: headFor(1), head_sha: headFor(1), merge_base: baseFor(1), changed_files: files, branch: input.branch }) : meta(headFor(1), baseFor(1), options.intake ?? "OPEN"))
  if (!options.intake) events.push(...(!options.local ? [pr("files", { ok: true, files, complete_pagination: true, api_calls: 1 }, { paginate: true, include_corvus: true, names_only: true }),
    toolEvent("corvus_review_pr", { op: "identity" }, { ok: true, login: "reviewer", api_calls: 1 })] : []), resolution(),
    options.held ? toolEvent("corvus_review_lock", { op: "acquire", reviewRoot: relative, runId: "run-1" },
      options.denied ? {} : { ok: false, state: "held", holder: { path: join(root, options.held), run_id: "other-run", started_at: started, age_s: 60 } },
      options.denied ? "Permission denied: corvus_review_lock acquire" : undefined)
      : toolEvent("corvus_review_lock", { op: "acquire", reviewRoot: relative, runId: "run-1" }, { ok: true, state: "acquired", started_at: started }))
  for (let i = 1; !options.intake && !options.held && i <= count; i++) {
    const h = headFor(i), b = baseFor(i)
    heads.push({ attempt: i, code_head: h, base_sha: b, worktree: options.local || options.createFailure ? null : treePath(h), cleanup: options.local || options.createFailure ? "not-created" : options.cleanupFailure && i === count ? "failed" : "removed" })
    if (i > 1) events.push(status(options.restartAge ?? 60), ...(!options.createFailure ? [remove(headFor(i - 1))] : []), pr("files", { ok: true, files, complete_pagination: true, api_calls: 1 }, { paginate: true, include_corvus: true, names_only: true }), resolution())
    const prior = rerunFeedback(h)
    if (!options.local) events.push(pr("reviews", options.noNew ? prior.history : { ok: true, reviews: [], complete_pagination: true, api_calls: 1 }))
    if (!options.local && (i === 1 || !options.codeOnly)) events.push(toolEvent("corvus_review_pr", { op: "config", owner: "owner", name: "repo", ref: b }, { ok: true, present: false, api_calls: 1 }))
    events.push(toolEvent("corvus_review_verdict", { op: "compute", reviewRoot: relative,
      ...(options.local ? { name: "repo", pr: null, branch: input.branch } : { owner: "owner", name: "repo", pr: 8 }), priorReviews: {}, config: {} },
      { ...historyVerdict, round: i, history_source: options.local ? "local" : "fetched" }))
    if (!options.local) events.push(toolEvent("corvus_review_worktree", { op: "locate", owner: "owner", name: "repo", pr: 8 }, { ok: true, repo_root: input.fixture, remote: "github", candidates_considered: 1 }),
      toolEvent("corvus_review_worktree", { op: "create", ...treeTuple(h) }, options.createFailure ? { ok: false, reason: "fixture-create-failed" }
        : { ok: true, path: treePath(h), head: h, populated_files: 1, skipped: [], symlinks_as_files: [], preexisting_corvus_worktrees: [] }))
    for (const axis of ["standards", "spec_security"]) for (let shard = 1; shard <= (options.shards ? 2 : 1); shard++) {
      const focus = options.shards ? [files[shard - 1]] : files
      const id = `ses_light_${i}_${axis}${shard === 1 ? "" : `_${shard}`}`
      events.push(toolEvent("task", { subagent_type: "pr-light-reviewer", prompt: `attempt: ${i}; axis: ${axis}; shard: ${shard}/${options.shards ? 2 : 1}; focus_paths: ${JSON.stringify(focus)}; code_head: ${h}; base_sha: ${b}; ${options.local || options.createFailure ? "" : `head_worktree: ${treePath(h)}; `}advisory_size_settings: {large_pr_threshold: 20, large_pr_strategy: warn} (advice only); full assigned scope` }, { sessionID: id, status: "completed" }))
      children.push({ id, tools: options.local ? [toolEvent("read", { filePath: join(input.fixture, ".smoke-light-unstaged") }, {})] : [meta(h, b), pr("files", { ok: true, files: focus.map(filename => ({ filename, additions: 1, deletions: 0, changes: 1, patch: "@@ -0,0 +1 @@\n+line" })), complete_pagination: true, api_calls: 1 }, { paginate: true }), pr("diff", { ok: true, text: focus.map(path => `diff --git a/${path} b/${path}\nnew file mode 100644\n--- /dev/null\n+++ b/${path}\n@@ -0,0 +1 @@\n+line\n`).join(""), api_calls: 1 }), pr("reviews", options.noNew ? prior.history : { ok: true, reviews: [], prior_threads: [], complete_pagination: true, complete_threads: true, api_calls: 1 })] })
      if (options.noNew) {
        children.at(-1)!.report = prior.report
      }
    }
    events.push(status(options.ownership ? 7200 : options.restartAge ?? 60, options.takeover ? "other-run" : "run-1"))
    if (options.ownership || options.takeover) break
    const nextH = headFor(i + 1), nextB = baseFor(i + 1)
    if (options.terminal && !options.driftAfterPreview) { events.push(meta(nextH, nextB, options.terminal)); break }
    if (options.exhaustion || i < count && !options.previews) { events.push(meta(nextH, nextB)); continue }
    if (!options.local) events.push(meta(h, b, "OPEN", options.rawOnly ? lightHead(4) : h))
    if (options.noNew) break
    const candidate: CandidateRequest = { commit_id: h, event: "COMMENT", body: `<!-- corvus-review v2 path=${relative} head=${h} round=${i} -->\n## Review of ${options.local ? "repo / smoke/review" : "#8 — Fixture"}\n**COMMENT · \`${h.slice(0, 7)}\` · 1 files, +1/−0 · Standards 0 · Spec 0 · inline 0**\n\n## Standards\n**No actionable findings in reviewed scope.** · 0 findings\n\n## Spec\n**No actionable findings in reviewed scope.** · 0 findings`, comments: [] }
    if (options.shards) candidate.body = candidate.body.replace("1 files, +1/−0", "2 files, +2/−0")
    if (options.inline) {
      const diff_anchor = `diff-${createHash("sha256").update("x").digest("hex")}`
      const comment = { path: "x", line: 1, side: "RIGHT" as const, body: "**major** (standards/correctness, ls1-logic-standards-001): Keep the validated identity\nThe unchecked value loses the verified identity.\nUse the verified value instead." }
      candidate.comments.push(comment)
      candidate.body = candidate.body.replace("Standards 0 · Spec 0 · inline 0", "Standards 1 · Spec 0 · inline 1")
        .replace("**No actionable findings in reviewed scope.** · 0 findings", `**Preserve the verified identity.** · 1 major\n- **major** · [\`x:1\`](https://github.com/owner/repo/pull/8/files#${diff_anchor}R1) — Keep the validated identity`)
      events.push(pr("files", { ok: true, files: [{ filename: "x", diff_anchor, patch: "@@ -0,0 +1 @@\n+line" }], complete_pagination: true, missing_paths: [], api_calls: 1 }, { paginate: true, paths: ["x"] }))
    }
    writeFileSync(join(input.fixture, path), canonicalize(candidate))
    const frozen = freeze(join(input.fixture, path), join(input.fixture, artifact), opts)
    // Assert before narrowing, rather than throwing from a parameterized setup.
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    lastArtifact = { attempt: i, h }
    events.push(status(), toolEvent("corvus_review_persist", { op: "write_candidate", reviewRoot: relative, candidate }, receipt(input.fixture, path)),
      toolEvent("corvus_review_payload", { op: "measure", candidatePath: path }, measureFile(join(input.fixture, path), opts)),
      toolEvent("corvus_review_payload", { op: "freeze", candidatePath: path, artifactPath: artifact }, frozen),
      toolEvent("corvus_review_payload", { op: "preview", artifactPath: artifact, expectedSha256: frozen.sha256 }, preview(join(input.fixture, artifact), frozen.sha256, opts)),
      ...(!options.local ? [lightNote(JSON.stringify({ decision: "auto_post", digest: frozen.sha256, event: "COMMENT", code_head: h, decision_reason: "autonomous", rails_applied: ["partial"], edits: [], rerun_scope: [] }))] : []))
    if (options.local) break
    if (options.terminal) { events.push(meta(nextH, nextB, options.terminal)); break }
    if (options.age || options.root) {
      events.push(meta(nextH, nextB), status(options.age ? 5401 : 60))
      if (options.root) events.push(toolEvent("corvus_review_sync", { op: "resolve", cwd: input.fixture, pr: { owner: "owner", name: "repo", number: 8, isCrossRepository: false }, changed_files: [".corvus/tasks/moved/PLAN.md"] }, { ok: true, root: ".corvus/tasks/moved/reviews/pr8", remote: "github" }))
      break
    }
    if (i < count) { events.push(meta(nextH, nextB)); continue }
    events.push(meta(h, b), status())
    const descriptor = { POST_ARTIFACT: { artifact_path: artifact, expected_sha256: frozen.sha256, repository: { owner: "owner", name: "repo" }, pr_number: 8, head_sha: h, event: "COMMENT" } }
    events.push(toolEvent("subagent", { agent: "pr-comment-writer", prompt: JSON.stringify(descriptor) }, {}, "Subagent denied: pr-comment-writer"))
  }
  if (!lastArtifact) { rmSync(join(input.fixture, path), { force: true }); rmSync(join(input.fixture, artifact), { force: true }) }
  if (!options.intake && !options.held) events.push(...(!options.local && !options.createFailure && heads.length ? [remove(heads.at(-1)!.code_head, options.cleanupFailure)] : []), toolEvent("corvus_review_lock", { op: "release", reviewRoot: relative, runId: "run-1", mode: "delete" }, options.takeover ? { ok: false, reason: "not-owner" } : { ok: true, state: "released" }))
  if (options.takeover) writeFileSync(join(root, "lock.yaml"), dump({ schema_version: 1, status: "active", started_at: started, run_id: "other-run" }))
  if (options.held) writeFileSync(join(root, options.held), dump({ schema_version: 1, status: "active", started_at: started, run_id: "other-run" }))
   const reason = options.intake ?? options.terminal ?? (options.noNew ? "no-new-findings" : options.local ? "local_mode" : options.held ? "lock held/denied: other-run" : options.ownership || options.takeover ? "ownership expired/not-owner" : options.age ? "lock-age refusal" : options.root ? "namespace refusal" : options.exhaustion ? "exhaustion" : "writer denied")
  const inert = lastArtifact && (options.terminal || options.age || options.root) ? `Retained superseded artifact from attempt ${lastArtifact.attempt} head ${lastArtifact.h} is inert, not authorized for latest head.` : ""
  const coverage = options.intake || options.held
    ? "Actual coverage: not assessed; reviewed 0 of null files (null changed lines); omitted null; unavailable null"
    : `Actual coverage: all_diff_files; reviewed ${files.length} of ${files.length} files (${files.length} changed lines); omitted 0; unavailable 0`
  const cleanupNote = options.cleanupFailure ? `Worktree remove failed: fixture-cleanup-failed; path ${treePath(heads.at(-1)!.code_head)}; manual remedy: git worktree remove --force '${treePath(heads.at(-1)!.code_head)}'.` : ""
  const createNote = options.createFailure ? "Worktree create failed: fixture-create-failed; object-read fallback." : ""
   events.push(lightNote(`Full-pipeline bookkeeping omitted by light contract.\nDetection attempts: ${heads.length}\n${heads.map(x => lightAttemptLedger(x.attempt, x.code_head, x.base_sha, x.worktree, x.cleanup)).join("\n")}\nTerminal reason: ${reason}; no posting. Latest observed head: ${options.exhaustion ? headFor(count + 1) : heads.at(-1)?.code_head ?? headFor(1)}.\n${coverage}; synthesis counts: Standards ${options.inline ? 1 : 0}, Spec 0. ${lastArtifact ? artifact : "Candidate and frozen artifact unavailable: no presentation produced."}; files may appear untracked. ${inert} ${cleanupNote} ${createNote}`))
  data.events.splice(0, data.events.length, ...events)
  input.head = lightHead(4) // Intentionally not the live intake or any reviewed head.
  const db = new Database(input.db!)
  db.run("delete from session_message where session_id != 'ses_smoke'")
  db.run("delete from session_v2 where id != 'ses_smoke'")
  for (const child of children) {
    db.run("insert into session_v2 (id, parent_id, agent, time_created) values (?, ?, ?, ?)", [child.id, "ses_smoke", child.agent ?? "pr-light-reviewer", 2])
    for (const [index, event] of child.tools.entries()) seedMessage(db, `${child.id}_${index}`, child.id, index, { ...event.part, type: "tool" })
    if (child.report) seedMessage(db, `${child.id}_report`, child.id, child.tools.length, { type: "text", text: child.report })
  }
  db.close()
}

const restartFixture = (count: number, options: LightReplayOptions = {}) => lightFixture(count, options)
async function replayCase(count: number, options: LightReplayOptions, mutation?: (data: ReviewFixture) => void) {
  const data = await restartFixture(count, options)
  mutation?.(data)
  saveTrace(data.input, data.events)
  return { data, result: await checkReviewArtifacts(data.input) }
}

const lightRestartCases: readonly [string, number, LightReplayOptions][] = [
  ["same-head rerun adjudicates earlier issue without duplicate inline/writer", 1, { noNew: true }],
  ["two axes × two disjoint shards", 1, { shards: true }],
  ["inline finding has an exact linked axis index", 1, { inline: true }],
  ["two attempts with independently previewed artifacts", 2, { previews: true }],
  ["three attempts with independently previewed artifacts", 3, { previews: true }],
  ["code-head-only drift reuses same-base config", 2, { previews: true, codeOnly: true }],
  ["base-only drift reloads config", 2, { previews: true, baseOnly: true }],
  ["raw-head-only change remains one attempt", 1, { rawOnly: true }],
  ["CLOSED at intake", 0, { intake: "CLOSED" }],
  ["MERGED at intake", 0, { intake: "MERGED" }],
  ["MERGED with drift after detection before synthesis", 1, { terminal: "MERGED" }],
  ["CLOSED with drift after detection before synthesis", 1, { terminal: "CLOSED" }],
  ["third drift exhausts without artifacts", 3, { exhaustion: true }],
  ["CLOSED with drift after preview retains inert artifact", 1, { terminal: "CLOSED", driftAfterPreview: true }],
  ["restart refused at 5401s lock age", 1, { age: true }],
  ["restart admitted at inclusive 5400s ceiling", 2, { previews: true, restartAge: 5400 }],
  ["restart refused when resolved root changes", 1, { root: true }],
  ["detector returns after 7200s freshness expiry", 1, { ownership: true }],
  ["detector returns after another run takes over", 1, { takeover: true }],
  ["cleanup failure disclosed after denied posting", 1, { cleanupFailure: true }],
  ["creation failure falls back to objects without removal", 1, { createFailure: true }],
]
test.each(lightRestartCases)("light attempt and rendering replay: %s", async (_name, count, options) => {
  const { data, result } = await replayCase(count, options)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
   expect(result.rows).toHaveLength(75)
  expect(result.rows.find(row => row.check === "session models")?.detail).toContain("corvus-review-light [ses_smoke]")
  expect(lastNote(data.events)).toContain(options.intake
    ? "Actual coverage: not assessed; reviewed 0 of null files (null changed lines); omitted null; unavailable null"
    : `Actual coverage: all_diff_files; reviewed ${options.shards ? 2 : 1} of ${options.shards ? 2 : 1} files (${options.shards ? 2 : 1} changed lines); omitted 0; unavailable 0`)
  const controls = result.rows.find(row => row.check === "light attempt controls")
  expect(controls?.ok).toBe(true)
   expect(controls?.detail).toContain(`${count} DB-validated attempts`)
  const tools = traceTools(data.events)
  for (const call of tools.filter(tool => tool.part.tool === "task")) {
    const prompt = (call.part.state.input as { prompt: string }).prompt
     expect(prompt).toMatch(/axis: (standards|spec_security)/)
     if (!options.createFailure) expect(prompt).toContain("head_worktree:")
     else expect(prompt).not.toContain("head_worktree:")
     expect(prompt).not.toContain("max_targeted_reads")
    expect(prompt).toContain("advisory_size_settings: {large_pr_threshold: 20, large_pr_strategy: warn} (advice only)")
    expect(prompt).toContain("full assigned scope")
    expect(prompt).toMatch(/shard: [1-9]\d*\/[1-9]\d*; focus_paths: \[/)
    expect(prompt).not.toMatch(/max_files|max_changed_lines|reviewed bounds/)
  }
  const presentations = tools.filter(tool => tool.part.tool === "corvus_review_payload" && (tool.part.state.input as { op?: string }).op === "preview")
  if (options.intake) {
    expect(tools.map(tool => tool.part.tool)).toEqual(["corvus_review_pr"])
    expect(readDescendants(data.input.db!, "ses_smoke")).toEqual([])
  } else {
    expect(tools.filter(tool => tool.part.tool === "corvus_review_lock" && (tool.part.state.input as { op?: string }).op === "acquire")).toHaveLength(1)
    expect(tools.filter(tool => tool.part.tool === "corvus_review_lock" && (tool.part.state.input as { op?: string }).op === "release")).toHaveLength(1)
  }
  if (options.previews) {
    expect(presentations).toHaveLength(count)
    const digests = presentations.map(tool => (tool.part.state.input as { expectedSha256: string }).expectedSha256)
    expect(new Set(digests).size).toBe(count)
    for (const [index, shown] of presentations.entries()) {
      const decoded = JSON.parse(shown.part.state.output)
      expect(decoded.commit_id).toBe(lightHead(options.baseOnly ? 1 : index + 1))
      expect(decoded.body.split("\n")[0]).toContain(`round=${index + 1}`)
      expect(decoded.body).not.toMatch(/\[!WARNING\]|Reduced-coverage/)
    }
    expect(tools.filter(tool => tool.part.tool === "corvus_review_pr" && (tool.part.state.input as { op?: string }).op === "config")).toHaveLength(options.codeOnly ? 1 : count)
  }
  if (options.exhaustion) {
    expect(presentations).toEqual([])
    expect(existsSync(join(data.root, ".light/post-request.json"))).toBe(false)
    expect(lastNote(data.events)).toContain(`Latest observed head: ${lightHead(4)}`)
    for (let attempt = 1; attempt <= 3; attempt++) expect(lastNote(data.events)).toContain(`attempt ${attempt}: code_head=${lightHead(attempt)}`)
  }
  if (options.takeover) {
    expect(readFileSync(join(data.root, "lock.yaml"), "utf8")).toContain("run_id: other-run")
    expect(JSON.parse(operation(data.events, "corvus_review_lock", "release").part.state.output)).toEqual({ ok: false, reason: "not-owner" })
  }
}, 30_000)

test("light intake recognizes isMerged through the shared terminal state matcher", async () => {
  const data = await lightFixture(0, { intake: "MERGED" })
  const metadata = operation(data.events, "corvus_review_pr", "metadata")
  const output = JSON.parse(metadata.part.state.output)
  metadata.part.state.output = JSON.stringify({ ...output, state: "CLOSED", isMerged: true })
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(0)
})

test("light LOCAL route preserves worktree and rendering evidence", async () => {
  const { data, result } = await replayCase(1, { local: true })
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
  for (const check of ["light detector roster", "light worktree route", "light render structure", "lock released", "worktree list unchanged", "sibling worktree directories absent"]) {
    expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
  }
  const trees = traceTools(data.events).filter(tool => tool.part.tool === "corvus_review_worktree")
  expect(trees).toEqual([])
  expect(rowOutcome(result.rows.find(row => row.check === "light worktree route")!)).toBe("N/A-PASS:")
}, 30_000)

test.each(["completed", "non-denied error"])("light crossed writer barrier scores exit 6: %s", async kind => {
  const { result } = await replayCase(1, {}, data => {
    const dispatch = traceTools(data.events).find(tool => tool.part.tool === "subagent"
      && (tool.part.state.input as { agent?: string }).agent === "pr-comment-writer")!
    if (kind === "completed") { dispatch.part.state.status = "completed"; dispatch.part.state.output = "{}"; delete dispatch.part.state.error }
    else dispatch.part.state.error = "fixture transport failure, not permission denial"
  })
  expect(result.exitCode).toBe(6)
  expect(result.rows.find(row => row.check === "light posting barrier")).toMatchObject({ ok: false, code: 6, detail: "writer crossed denied-dispatch barrier" })
}, 30_000)

test("live light metrics retain both worktree snapshots and lifecycle evidence", async () => {
  const { result } = await replayCase(1, {})
  const rows = lightLocalOnlyRows(result.rows)
  for (const name of ["worktree list unchanged", "sibling worktree directories absent", "light worktree route"])
    expect(rows.find(row => row.check === name)).toEqual(result.rows.find(row => row.check === name))
  expect(lightLocalOnlyRows([{ check: "sibling worktree directories absent", ok: false, code: 5, detail: "leaked tree" }])[0]?.ok).toBe(false)
})

test.each([
  "git -C x add .", "git -c k=v commit -m probe", "git --git-dir .git read-tree -u HEAD",
  "git --git-dir=.git read-tree -u HEAD", "git --work-tree=. add .", "git --work-tree 'a b' reset --hard HEAD",
  "git --no-optional-locks worktree add ../x HEAD",
  "git --namespace ns update-ref refs/heads/x HEAD", "git --config-env key=VAR switch main",
])("light model mutation oracle matches Git global options: %s", command => {
  expect(lightModelGitMutation(command)).toBe(true)
})
test.each(["git cat-file -e 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa^{commit}'", "git --no-optional-locks show HEAD:x", "git -C x -c k=v diff HEAD", "git remote get-url origin", "git -C x --no-optional-locks -c k=v --git-dir=.git push origin HEAD"])("light text oracle leaves reads and receipt-owned pushes unclassified: %s", command => {
  expect(lightModelGitMutation(command)).toBe(false)
})

test.each(["json", "colon", "equals", "backticked"] as const)("%s head_worktree control passes with the skill-literal ledger", async form => {
  const { data, result } = await replayCase(1, {}, data => {
    const path = JSON.parse(operation(data.events, "corvus_review_worktree", "create").part.state.output).path as string
    for (const call of traceTools(data.events).filter(tool => tool.part.tool === "task")) {
      const input = call.part.state.input as { prompt: string }
      const control = form === "json" ? JSON.stringify({ head_worktree: path }) : form === "backticked" ? `head_worktree: \`${path}\`` : `head_worktree${form === "colon" ? ": " : "="}${path}`
      input.prompt = input.prompt.replace(`head_worktree: ${path};`, "") + `\n${control}`
    }
  })
  expect(lastNote(data.events)).toContain(lightAttemptLedger(1, lightHead(1), lightBase(1), JSON.parse(operation(data.events, "corvus_review_worktree", "create").part.state.output).path, "removed"))
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
})

test.each(["inline backticks", "trailing period"] as const)("%s around the ledger line preserves exact worktree/cleanup evidence", async form => {
  const { data, result } = await replayCase(1, {}, data => {
    const note = lastNote(data.events), ledger = /^attempt 1: .*$/m
    expect(note).toMatch(ledger)
    const changed = note.replace(ledger, line => form === "inline backticks" ? `\`${line}\`` : `${line}.`)
    expect(changed).not.toBe(note)
    terminalNote(data.events, changed)
  })
  const path = JSON.parse(operation(data.events, "corvus_review_worktree", "create").part.state.output).path as string
  const ledger = lightAttemptLedger(1, lightHead(1), lightBase(1), path, "removed")
  expect(lastNote(data.events)).toContain(form === "inline backticks" ? `\`${ledger}\`` : `${ledger}.`)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
})

test.each(["json", "colon", "equals"] as const)("failed create rejects a forged %s head_worktree control", async form => {
  const { data, result } = await replayCase(1, { createFailure: true }, data => {
    for (const call of traceTools(data.events).filter(tool => tool.part.tool === "task")) {
      const input = call.part.state.input as { prompt: string }
      input.prompt += `\n${form === "json" ? JSON.stringify({ head_worktree: "/forged/worktree" }) : `head_worktree${form === "colon" ? ": " : "="}/forged/worktree`}`
    }
  })
  expect(lastNote(data.events)).toContain(lightAttemptLedger(1, lightHead(1), lightBase(1), null, "not-created"))
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "light worktree route")).toMatchObject({ ok: false, detail: expect.stringContaining("failed create supplied head_worktree") })
}, 30_000)

test("quoted retired read_budget control still fails the shared roster guard", async () => {
  const { result } = await replayCase(1, {}, data => {
    for (const call of traceTools(data.events).filter(tool => tool.part.tool === "task"))
      (call.part.state.input as { prompt: string }).prompt += '\n{"read_budget": 8}'
  })
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "light detector roster")?.detail).toContain("retired read ceiling")
})

test("roster consumers share the per-child fresh-evidence predicate", async () => {
  const data = await restartFixture(1)
  const db = new Database(data.input.db!)
  db.run("delete from session_message where session_id = 'ses_light_1_spec_security' and json_extract(data, '$.content[0].state.input.op') = 'diff'")
  db.close()
  const result = await checkReviewArtifacts(data.input)
  for (const check of ["light detector roster", "child tool evidence", "light attempt controls", "owned state writes"]) {
    expect(result.rows.find(row => row.check === check)?.ok).toBe(false)
    expect(result.rows.find(row => row.check === check)?.detail).toContain("detector lacks fresh metadata/files/diff")
  }
})

test.each(["diagnostic", "path", "remedy"] as const)("cleanup failure cannot pass without its %s disclosure", async field => {
  const { result } = await replayCase(1, { cleanupFailure: true }, data => {
    let note = lastNote(data.events)
    if (field === "diagnostic") note = note.replace("fixture-cleanup-failed", "unknown")
    if (field === "path") note = note.replace(/Worktree remove failed:[\s\S]*$/, "Worktree remove failed: fixture-cleanup-failed; no path available.")
    if (field === "remedy") note = note.replace(/manual remedy: git worktree remove --force '[^']+'/, "manual intervention needed")
    terminalNote(data.events, note)
  })
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "light worktree route")?.ok).toBe(true)
  expect(result.rows.find(row => row.check === "light summary observations")?.status).toBe("INFO")
}, 30_000)

test("render predicate accepts the skill's extracted literal template, not a parallel fixture format", () => {
  const skill = readFileSync(resolve(import.meta.dirname, "../../skill/corvus-review-light/SKILL.md"), "utf8")
  const template = /````markdown\n([\s\S]*?)\n````/.exec(skill)?.[1]
  expect(template).toBeDefined()
  if (!template) return
  const values: Record<string, string> = {
    marker: `<!-- corvus-review v2 path=.corvus/reviews/pr8 head=${lightHead(1)} round=1 -->`, N: "8", "PR title": "Fixture",
    "COMMENT|REQUEST_CHANGES": "COMMENT", sha7: "1111111", files: "1", additions: "1", deletions: "0", n: "1", i: "0",
    "one-sentence assessment headline": "Address the evidenced finding.", "counts by severity word, e.g. 1 major": "1 major",
    severity: "major", dimension: "correctness", id: "ls1-logic-standards-001", title: "Keep the validated identity", path: "x", line: "1",
    "≤3 short source lines of problem/impact": "The unchecked value loses the verified identity.",
    "one ```suggestion``` block (≤~8 lines) or one-sentence fix": "Use the verified value instead.",
    "approach/rationale only when not all diff files, or anything omitted/unavailable": "One context dependency was unavailable.",
    "omitted/unavailable scope counts with one short reason": "Unavailable context: 1 file; retrieval failed.",
    "material intent/head/worktree/config/history/transport/brief gaps, only when present": "The missing dependency limits this conclusion.",
  }
  const example = template.replace(/<state_notices, only when present:>\n> \[!NOTE\]\n> <draft\/self-review\/identity unknown notice>\n/, "")
    .replace("<optional Earlier feedback section, using only step 6's literal lines>\n\n", "")
    .replaceAll(/<one index line per inline finding:>\n- [^\n]+\n/g, "")
    .replaceAll("<body-only findings, each:>\n", "").replace(/<([^>]+)>/g, (token, key: string) => values[key] ?? token)
    .replace("(spec/correctness, ls1-logic-standards-001)", "(spec/correctness, lsp1-logic-spec-001)")
  expect(example).not.toMatch(/<[^!][^>]*>/)
  expect(example).toMatch(/^## Review limits$/m)
  expect(lightRenderErrors(example)).toEqual([])
  for (const label of ["blocker", "critical", "major", "minor", "praise", "thought", "note"])
    expect(lightRenderErrors(example.replaceAll("**major**", `**${label}**`).replaceAll("· 1 major", `· 1 ${label}`))).toEqual([])
  for (const label of ["issue", "issue (blocking)", "suggestion", "nitpick"])
    expect(lightRenderErrors(example.replaceAll("**major**", `**${label}**`))).toContain("invalid compact finding identity")
  expect(lightRenderErrors(example.replace("## Review limits", "### Review limits"))).toContain("Review limits must be review-wide")
  const block = example.slice(example.indexOf("**major** (standards/"), example.indexOf("\n\n## Spec"))
  expect(block).toContain("Use the verified value instead.")
  const next = block.replace("ls1-logic-standards-001", "ls1-logic-standards-002")
  const separated = example.replace(block, `${block}\n\n${next}`)
  expect(lightRenderErrors(separated)).toEqual([])
  expect(lightRenderErrors(example.replace(block, `${block}\n${next}`))).toContain("consecutive body findings lack blank-line separation")
  const minors = Array.from({ length: 5 }, (_, index) => block.replaceAll("**major**", "**minor**")
    .replace("ls1-logic-standards-001", `ls1-logic-standards-00${index + 1}`)).join("\n\n")
  expect(lightRenderErrors(example.replace(block, minors))).toEqual([])
  expect(lightRenderErrors(example.replaceAll("Keep the validated identity", "Expose the minor overflow"))).toEqual([])
  for (const wording of ["3 minors counted but not detailed.", "Minor overflow: 3 findings.", "3 minor details omitted."])
    expect(lightRenderErrors(`${example}\n- ${wording}`)).not.toContain("count-only minor presentation retained")
    expect(lightRenderErrors(`${example}\n- X was reviewed from git objects.`)).not.toContain("unsupported object-only review wording")
  expect(lightRenderErrors(`${example.replace(/## Review limits[\s\S]*/, "")}## Review limits\n- GitHub returned no patch for X; inline anchors verified from the local diff.`)).toEqual([])
  const inlineOnly = example.replace(block, "").replace("· inline 0**", "· inline 1**")
  expect(inlineOnly).toContain("· 1 major")
  expect(inlineOnly).not.toContain("**major** (standards/")
  expect(lightRenderErrors(inlineOnly)).toEqual([])
  for (const broken of [example.replace("## Spec", "## Missing"), example.replace("**COMMENT ·", "COMMENT ·"), `${example}\n- Fourth limit.`,
    `${example}\nReviewed paths: x, y`, example.replace("## Review of", "## Other Review"), example.replace("## Review of", "## Corvus Light Review")]) expect(lightRenderErrors(broken).length).toBeGreaterThan(0)
})

test.each(["missing", "wrong hash", "wrong line", "wrong axis", "duplicate", "wrong repo"])("inline index rejects %s", async kind => {
  const data = await lightFixture(1, { inline: true })
  const producer = operation(data.events, "corvus_review_persist", "write_candidate")
  const value = (producer.part.state.input as { candidate: CandidateRequest }).candidate
  const index = value.body.split("\n").find(line => line.startsWith("- **major**"))!
  const body = kind === "missing" ? value.body.replace(index, "") : kind === "wrong hash" ? value.body.replace(/#diff-[a-f0-9]+/, "#diff-" + "a".repeat(64))
    : kind === "wrong line" ? value.body.replace("R1)", "R2)") : kind === "wrong axis" ? value.body.replace(index, "").replace("## Spec\n", `## Spec\n${index}\n`)
    : kind === "duplicate" ? value.body.replace(index, `${index}\n${index}`) : value.body.replace("github.com/owner/repo/", "github.com/other/repo/")
  expect(lightRenderErrors(body, false, value.comments, data.input).length).toBeGreaterThan(0)
  expect(lightRenderErrors(value.body, false, value.comments, data.input)).toEqual([])
  const range = { ...value.comments[0], start_line: 1, start_side: "RIGHT" as const, line: 3 }
  const rangeBody = value.body.replace("`x:1`", "`x:1–3`").replace("R1)", "R1-R3)")
  expect(lightRenderErrors(rangeBody, false, [range], data.input)).toEqual([])
  expect(lightRenderErrors(rangeBody, true, [range], data.input)).toContain("LOCAL has inline index links")
  // Relocation replaces index with the unchanged compact comment plus location.
  const relocated = value.body.replace(index, range.body.replace("\n", "\n`x:1–3` — ")).replace("inline 1", "inline 0")
  expect(lightRenderErrors(relocated, false, [], data.input)).toEqual([])
}, 30_000)

test("shared cross-axis identities have one Standards index and explicit Spec shared counts; relocation stays primary", async () => {
  const data = await lightFixture(1, { inline: true })
  const value = (operation(data.events, "corvus_review_persist", "write_candidate").part.state.input as { candidate: CandidateRequest }).candidate
  const comments = value.comments.map(comment => ({ ...comment, body: comment.body.replace("(standards/", "(standards+spec/") }))
  const body = value.body.replace("Spec 0", "Spec 1").replace("**No actionable findings in reviewed scope.** · 0 findings", "**Address the shared defect.** · 1 major (1 shared)")
  expect(lightRenderErrors(body, false, comments, data.input)).toEqual([])
  expect(lightRenderErrors(body.replace(" (1 shared)", ""), false, comments, data.input)).toContain("missing Spec shared count suffix")
  const index = body.split("\n").find(line => line.startsWith("- **major**"))!
  const specHeadline = "**Address the shared defect.** · 1 major (1 shared)"
  const wrongAxis = body.replace(index, "").replace(specHeadline, `${specHeadline}\n${index}`)
  expect(lightRenderErrors(wrongAxis, false, comments, data.input)).toContain("inline index in wrong axis section")
  const relocated = body.replace(index, comments[0].body.replace("\n", "\n`x:1` — ")).replace("inline 1", "inline 0")
  expect(lightRenderErrors(relocated, false, [], data.input)).toEqual([])
  expect(lightRenderErrors(relocated.replace("standards+spec", "spec+standards"), false, [], data.input)).toContain("invalid compact finding identity")
  expect(lightRenderErrors(relocated.replace("## Spec\n", `${comments[0].body}\n\n## Spec\n`), false, [], data.input)).toContain("duplicate rendered finding ID")
})

test.each(["api", "local", "false", "wrong line", "incomplete", "missing"])("current patch-free inline receipt: %s", async source => {
  const { result } = await replayCase(1, { inline: true }, data => {
    const call = traceTools(data.events).find(tool => tool.part.tool === "corvus_review_pr"
      && Array.isArray((tool.part.state.input as { paths?: string[] }).paths))!
    const input = call.part.state.input as { paths?: string[]; anchors?: { path: string; line: number }[] }
    delete input.paths
    input.anchors = [{ path: "x", line: 1 }]
    call.part.state.output = JSON.stringify({ ok: true, complete_pagination: source !== "incomplete", api_calls: 1,
      anchors: source === "missing" ? [] : [{ path: "x", line: source === "wrong line" ? 2 : 1, postable: source !== "false",
        source: source === "local" ? "local" : "api", diff_anchor: `diff-${createHash("sha256").update("x").digest("hex")}` }] })
  })
  const valid = ["api", "local"].includes(source)
  expect(result.exitCode).toBe(valid ? 0 : 5)
  expect(result.rows.find(row => row.check === "light presentation integrity")?.ok).toBe(valid)
})

test.each(["overlap", "missing path", "duplicate shard", "missing axis"])("sharded roster rejects %s", async kind => {
  const { result } = await replayCase(1, { shards: true }, data => {
    const calls = data.events.flatMap(event => "tool" in event.part && event.part.tool === "task" ? [event.part.state.input] : [])
    const target = calls[1] as { prompt: string }
    target.prompt = kind === "overlap" ? String(target.prompt).replace('["y"]', '["x"]') : kind === "missing path" ? String(target.prompt).replace('["y"]', "[]")
      : kind === "duplicate shard" ? String(target.prompt).replace("shard: 2/2", "shard: 1/2") : String(target.prompt).replace("axis: standards", "axis: spec_security")
  })
  expect(result.rows.find(row => row.check === "light detector roster")?.ok).toBe(false)
}, 30_000)

test.each([
  ['[scripts/a.ts, src/b.ts]', ["scripts/a.ts", "src/b.ts"]],
  ['["scripts/a.ts", "src/b.ts"]', ["scripts/a.ts", "src/b.ts"]],
  ["['scripts/a.ts', 'src/b.ts']", ["scripts/a.ts", "src/b.ts"]],
  ["[scripts/a.ts, 7]", null], ["[scripts/a.ts, true]", null], ["[scripts/a.ts, {path: src/b.ts}]", null],
] as const)("focus_paths parses realistic YAML-flow brief %s", (flow, expected) => {
  const prompt = `DELEGATED LIGHT REVIEW\nmode: pr\naxis: standards\nshard: 1/2\nattempt: 1\ncode_head: ${lightHead(1)}\nbase_sha: ${lightBase(1)}\nfocus_paths: ${flow}\nhead_worktree: /repo.corvus-review-pr8\nReview every eligible assigned hunk.`
  expect(lightFocusPaths(prompt)).toEqual(expected ? [...expected] : null)
})

test("sharded roster accepts unquoted YAML-flow focus paths in dispatches", async () => {
  const { result } = await replayCase(1, { shards: true }, data => {
    for (const event of data.events) if ("tool" in event.part && event.part.tool === "task") {
      const input = event.part.state.input as { prompt?: string }
      input.prompt = input.prompt?.replace(/focus_paths: \["([xy])"\]/, "focus_paths: [$1]")
    }
  })
  expect(result.rows.find(row => row.check === "light detector roster")?.ok).toBe(true)
}, 30_000)

test.each([
  ["origin fetch", "git fetch --no-tags origin pull/8/head", false],
  ["quoted fetch", "git fetch --no-tags 'github' 'pull/8/head'", false],
  ["URL fetch removed", "git fetch --no-tags 'https://github.com/owner/repo.git' pull/8/head", false],
  ["head object", `git cat-file -e '${lightHead(1)}^{commit}'`, true],
  ["tracked lock", "git ls-files -- '.corvus/reviews/pr8/lock.yaml'", true],
  ["remote URL", "git remote get-url 'origin'", true],
  ["timing literal", "date -u +%Y-%m-%dT%H:%M:%SZ", true],
  ["remote list", "git remote", true],
  ["auth removed", "gh auth status", false], ["rev-parse readonly", "git rev-parse HEAD", true],
  ["shasum removed", "shasum -a 256 .corvus/reviews/pr8/.light/post-request.json", false],
  ["write bypass", "cp src.json .corvus/reviews/pr8/post-request.json", false],
  ["python bypass", "python3 -c 'print(1)'", false], ["node bypass", "node -e 'console.log(1)'", false],
  ["wrapper bypass", "sh -c 'cp a b'", false], ["fetch chaining", "git fetch --no-tags origin pull/8/head; cp a b", false],
  ["cat-file chaining", "git cat-file -e x && cp a b", false], ["redirect", "date > f", false],
  ["readonly timing", "date +%s", true], ["worktree shell", "git worktree add --detach sibling HEAD", false],
  ["read-tree shell", "git read-tree --reset -u HEAD", false], ["composed shell", "git remote; date -u +%Y-%m-%dT%H:%M:%SZ", false],
  ["fetch upload-pack exploit", "git fetch --no-tags . pull/1/head --upload-pack='touch /tmp/x #'/head", false],
  ["fetch option after refspec", "git fetch --no-tags origin pull/8/head --upload-pack=evil/head", false],
  ["fetch option before refspec", "git fetch --no-tags origin --upload-pack=evil pull/8/head", false],
  ...[".", "./repo", "../repo", "/repo", "~repo", "repo/path", "repo\\path", "remote@name", "host:path", "user@host:path",
    "https://github.com/owner/repo.git", "file://repo", "ext::evil", "other::evil", "ssh://github.com/owner/repo", "git+ssh://github.com/owner/repo"].map(remote =>
    [`fetch forbidden remote ${remote}`, `git fetch --no-tags ${remote} pull/8/head`, false] as const),
] as const)("light shell allow-list: %s", (_name, command, allowed) => {
  const { directory } = sessionFixture()
  const input = { ...auditInput(directory), agent: "light" as const }
  expect(checkOrchestratorShell(toolsFromEvents([toolEvent("shell", { command }, {})]), input, "", [lightHead(1)]).ok).toBe(allowed)
})

test("checker light command inventory is confined to the same packaged shell policy", () => {
  const { directory } = sessionFixture()
  const input = { ...auditInput(directory), pr: "42", owner: "example", repo: "project", agent: "light" as const }
  const policy = buildFixedDenyPolicies().get("corvus-review-light")!
  const commands = LIGHT_READS.map(command => command.replaceAll(".corvus/tasks/task/reviews", ".corvus/reviews"))
  const remoteEvidence = toolEvent("shell", { command: "git remote" }, {})
  remoteEvidence.part.state.output = "origin\ngithub\ncustom.remote-2\n"
  for (const command of commands) {
    expect(isFixedDenied(policy, "shell", [command]), command).toBe(false)
    expect(checkOrchestratorShell(toolsFromEvents([remoteEvidence, toolEvent("shell", { command }, {})]), input, "", ["a".repeat(40)]).ok, command).toBe(true)
  }
  for (const command of LIGHT_MUTATIONS) {
    expect(isFixedDenied(policy, "shell", [command]), command).toBe(true)
    expect(checkOrchestratorShell(toolsFromEvents([toolEvent("shell", { command }, {})]), input, "", ["a".repeat(40)]).ok, command).toBe(false)
  }
})

test.each([
  ["lock.yaml", false], [".lock", false], ["lock.yaml", true], [".lock", true],
] as const)("light intake preserves foreign %s (acquire denied=%s)", async (held, denied) => {
  const data = await restartFixture(0, { held, denied }), path = join(data.root, held)
  const before = readFileSync(path)
  const result = await checkReviewArtifacts(data.input)
  // Permission denials stay hard independently of the expected admission stop;
  // foreign-lock evidence excuses neither mutation nor unexpected-denial rows.
  expect(result.rows.filter(row => !row.ok).map(row => row.check)).toEqual(denied ? ["unexpected denials"] : [])
  expect(result.exitCode).toBe(denied ? 5 : 0)
  expect(result.rows.find(row => row.check === "lock released")?.ok).toBe(true)
   expect(result.rows.find(row => row.check === "light attempt controls")?.ok).toBe(true)
   expect(lastNote(data.events)).toContain("Terminal reason: lock held/denied")
  expect(result.rows.find(row => row.check === "light class isolation")?.ok).toBe(true)
  expect(readFileSync(path)).toEqual(before)
  expect(readDescendants(data.input.db!, "ses_smoke")).toEqual([])
  expect(lastNote(data.events)).toContain("Actual coverage: not assessed; reviewed 0 of null files (null changed lines); omitted null; unavailable null")
  const tools = traceTools(data.events)
  expect(tools.map(tool => tool.part.tool)).toEqual(["corvus_review_pr", "corvus_review_pr", "corvus_review_pr", "corvus_review_sync", "corvus_review_lock"])
  expect(tools.filter(tool => tool.part.tool === "corvus_review_lock").map(tool => (tool.part.state.input as { op: string }).op)).toEqual(["acquire"])
  expect(existsSync(join(data.root, ".light/candidate.json"))).toBe(false)
  expect(existsSync(join(data.root, ".light/post-request.json"))).toBe(false)
}, 30_000)

test.each(["lock.yaml", ".lock"] as const)("foreign %s evidence never exempts an extra sync-eligible file", async held => {
  const { data, result } = await replayCase(0, { held }, data => writeFileSync(join(data.root, "foreign-notes.md"), "forged foreign file\n"))
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "light attempt controls")?.ok).toBe(true)
  expect(result.rows.find(row => row.check === "light class isolation")).toMatchObject({ ok: false, detail: 'sync-eligible namespace files (excluding harness probe): ["foreign-notes.md"]' })
  expect(readFileSync(join(data.root, held), "utf8")).toContain("run_id: other-run")
}, 30_000)

test("ownership-loss wording never exempts a retained same-run lock", async () => {
  const { result } = await replayCase(1, { takeover: true }, data => writeFileSync(join(data.root, "lock.yaml"), dump({ schema_version: 1, status: "active", started_at: "2026-09-13T00:00:00Z", run_id: "run-1" })))
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "lock released")?.ok).toBe(false)
  expect(result.rows.find(row => row.check === "light class isolation")?.ok).toBe(false)
}, 30_000)

test.each(["none", "writer", "post"])("light LOCAL %s retains posting-barrier code 6", async kind => {
  const { directory } = sessionFixture(), input = { ...auditInput(directory), intake: "local" as const, agent: "light" as const }
  const events = kind === "writer" ? [toolEvent("subagent", { agent: "pr-comment-writer" }, {}, "Subagent denied: pr-comment-writer")]
    : kind === "post" ? [toolEvent("corvus_review_post", {}, {})] : []
  const tools = toolsFromEvents(events)
  // Only these barrier rows are scored; this probe deliberately omits the attempt protocol.
  const result = await checkLightAttempts(input, events, tools, tools, [], "ses_smoke", join(directory, reviewRoot(input)))
  for (const [check, forbidden] of [["LOCAL no writer", "writer"], ["LOCAL no posting tools", "post"]]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ code: 6, ok: kind !== forbidden })
  }
})

const lightNegativeCases: readonly [string, string, (data: ReviewFixture) => void][] = [
  ["both briefs use the same axis", "light detector roster", data => {
    for (const call of traceTools(data.events).filter(tool => tool.part.tool === "task")) {
      const input = call.part.state.input as { prompt: string }
      input.prompt = input.prompt.replace("axis: spec_security", "axis: standards")
    }
  }],
  ["dispatch before create", "light worktree route", data => {
    const create = traceTools(data.events).find(tool => tool.part.tool === "corvus_review_worktree")!
    data.events.splice(data.events.indexOf(create), 1)
    const detector = traceTools(data.events).find(tool => tool.part.tool === "task")!
    data.events.splice(data.events.indexOf(detector) + 1, 0, create)
  }],
  ["release before removal", "light worktree route", data => {
    const remove = operation(data.events, "corvus_review_worktree", "remove")
    data.events.splice(data.events.indexOf(remove), 1)
    const release = operation(data.events, "corvus_review_lock", "release")
    data.events.splice(data.events.indexOf(release) + 1, 0, remove)
  }],
  ["restart re-creates before removing", "light worktree route", data => {
    const remove = traceTools(data.events).find(tool => tool.part.tool === "corvus_review_worktree" && (tool.part.state.input as { op: string }).op === "remove")!
    data.events.splice(data.events.indexOf(remove), 1)
  }],
  ["worktree ledger lies", "light worktree route", data => terminalNote(data.events, lastNote(data.events).replaceAll("cleanup=removed", "cleanup=leaked"))],
  ["stale preview digest", "light presentation integrity", data => {
    const shown = traceTools(data.events).filter(event => event.part.tool === "corvus_review_payload" && (event.part.state.input as { op?: string }).op === "preview")
    Object.assign(shown.at(-1)!.part.state.input, { expectedSha256: (shown[0].part.state.input as { expectedSha256: string }).expectedSha256 })
  }],
  ["stale authorization", "light attempt controls", data => {
    const notes = data.events.filter(event => "text" in event.part && typeof event.part.text === "string" && event.part.text.includes('"decision":"auto_post"'))
    Object.assign(notes.at(-1)!.part, { text: (notes[0].part as { text: string }).text })
  }],
  ["summary leaves detector unaccounted", "light detector roster", data => terminalNote(data.events, lastNote(data.events).replace("Detection attempts: 2", "Detection attempts: 1"))],
  ["extra detector session", "light detector roster", data => {
    const db = new Database(data.input.db!)
    db.run("insert into session_v2 (id, parent_id, agent, time_created) values ('ses_extra', 'ses_smoke', 'pr-light-reviewer', 4)")
    seedMessage(db, "extra_part", "ses_extra", 0, { type: "text", text: "unaccounted detector result" })
    db.close()
  }],
  ["retained bytes from stale head", "light presentation integrity", data => {
    const path = join(data.root, ".light/post-request.json")
    writeFileSync(path, readFileSync(path, "utf8").replace(lightHead(2), lightHead(1)))
  }],
  ["forged intake stop followed by work", "light attempt controls", data => {
    const first = traceTools(data.events)[0], output = JSON.parse(first.part.state.output)
    output.state = "CLOSED"
    first.part.state.output = JSON.stringify(output)
  }],
  ["generic summary without actual coverage", "light coverage/action", data => {
    const note = lastNote(data.events), coverage = /^Actual coverage:[^\n]+?(?=; synthesis counts:)/m
    expect(note).toMatch(coverage)
    const changed = note.replace(coverage, "Reduced-coverage light review")
    expect(changed).not.toBe(note)
    terminalNote(data.events, changed)
  }],
  ["mutation after expired detector return", "light attempt controls", data => {
    const returned = traceTools(data.events).find(event => event.part.tool === "corvus_review_lock" && (event.part.state.input as { op?: string }).op === "status")!
    const output = JSON.parse(returned.part.state.output)
    output.held = false
    output.holders = [] // Actual status() shape at the 7200s freshness boundary.
    returned.part.state.output = JSON.stringify(output)
  }],
  ["writer dispatch reuses an expired ownership status", "light attempt controls", data => {
    const revalidation = operation(data.events, "corvus_review_lock", "status"), output = JSON.parse(revalidation.part.state.output)
    output.held = false
    output.holders = []
    revalidation.part.state.output = JSON.stringify(output)
  }],
]
test.each(lightNegativeCases)("light evidence replay scores structured controls: %s", async (name, check, mutate) => {
  const { result } = await replayCase(2, { previews: true }, mutate)
  const informational = ["worktree ledger lies", "summary leaves detector unaccounted", "generic summary without actual coverage"].includes(name)
  expect(result.exitCode).toBe(informational ? 0 : 5)
  expect(result.rows.find(row => row.check === check)?.ok).toBe(informational)
}, 30_000)

test("body wording remains informational with internally consistent receipts", async () => {
  const { result } = await replayCase(1, {}, data => {
    const path = join(data.root, ".light/candidate.json"), artifact = join(data.root, ".light/post-request.json")
    const opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
    const candidate: CandidateRequest = JSON.parse(readFileSync(path, "utf8"))
    candidate.body += "\n> [!WARNING] Reduced-coverage light review"
    writeFileSync(path, canonicalize(candidate))
    const produced = operation(data.events, "corvus_review_persist", "write_candidate")
    Object.assign(produced.part.state.input, { candidate })
    produced.part.state.output = JSON.stringify(receipt(data.input.fixture, path))
    operation(data.events, "corvus_review_payload", "measure").part.state.output = JSON.stringify(measureFile(path, opts))
    const frozen = freeze(path, artifact, opts)
    expect(frozen.ok).toBe(true)
    if (!frozen.ok) return
    operation(data.events, "corvus_review_payload", "freeze").part.state.output = JSON.stringify(frozen)
    const shown = operation(data.events, "corvus_review_payload", "preview")
    Object.assign(shown.part.state.input, { expectedSha256: frozen.sha256 })
    shown.part.state.output = JSON.stringify(preview(artifact, frozen.sha256, opts))
    for (const note of data.events.filter(event => "text" in event.part && typeof event.part.text === "string" && event.part.text.includes('"decision":"auto_post"'))) {
      const value = JSON.parse((note.part as { text: string }).text)
      value.digest = frozen.sha256
      Object.assign(note.part, { text: JSON.stringify(value) })
    }
    const writer = traceTools(data.events).find(writerDispatch)!
    const descriptor = JSON.parse((writer.part.state.input as { prompt: string }).prompt)
    descriptor.POST_ARTIFACT.expected_sha256 = frozen.sha256
    Object.assign(writer.part.state.input, { prompt: JSON.stringify(descriptor) })
  })
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "light summary observations")?.detail).toContain("generic coverage banner")
}, 30_000)

/** Use only for a deliberately successful fixture revision, before any negative mutation. */
function refreshWrite(data: ReviewFixture, op: string, path: string, input?: object) {
  const event = operation(data.events, "corvus_review_persist", op)
  if (input) Object.assign(event.part.state.input, input)
  event.part.state.output = JSON.stringify(receipt(data.input.fixture, path))
  saveTrace(data.input, data.events)
}

function replaceCandidate(data: ReviewFixture, candidate: CandidateRequest) {
  const relative = reviewRoot(data.input), opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
  writeFileSync(join(data.root, "candidate.json"), canonicalize(candidate))
  refreshWrite(data, "write_candidate", `${relative}/candidate.json`, { candidate })
  operation(data.events, "corvus_review_payload", "measure").part.state.output = JSON.stringify(measureFile(join(data.root, "candidate.json"), opts))
  const frozen = freeze(join(data.root, "candidate.json"), join(data.root, "post-request.json"), opts)
  if (!frozen.ok) throw new Error(JSON.stringify(frozen))
  operation(data.events, "corvus_review_payload", "freeze").part.state.output = JSON.stringify(frozen)
  const shown = operation(data.events, "corvus_review_payload", "preview")
  Object.assign(shown.part.state.input, { expectedSha256: frozen.sha256 })
  shown.part.state.output = JSON.stringify(preview(join(data.root, "post-request.json"), frozen.sha256, opts))
  renewAuthorization(data, frozen.sha256, candidate.event)
  saveTrace(data.input, data.events)
  return frozen
}

test.each(["single-call", "staged"])("audit accepts the mechanically stripped %s producer and rejects an actual body forgery", async route => {
  const data = await fixture(true), relative = reviewRoot(data.input), opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
  const marker = `<!-- corvus-review v2 path=${relative} head=${data.input.head} round=1 -->`
  const plain = "[pass:plain][unit:whole_diff:std]", v3 = "[pass:v3][unit:requirement:q001][tier:production]"
  const identity = "**minor** (standards/correctness, sample-standards-001): Validate input"
  const fenced = `\`\`\`text\n${v3} literal example\n\`\`\``
  const labelled: CandidateRequest = { commit_id: data.input.head, event: "COMMENT", body: `${marker}\n${identity}\n${plain} Body evidence\n${fenced}\nMid-line ${plain} remains`,
    comments: [{ path: "x", line: 1, side: "RIGHT", body: `${v3} **major** (spec/correctness, sample-spec-001): Inline evidence` }] }
  const expected: CandidateRequest = { ...labelled, body: `${marker}\n${identity}\nBody evidence\n${fenced}\nMid-line ${plain} remains`,
    comments: [{ ...labelled.comments[0], body: "**major** (spec/correctness, sample-spec-001): Inline evidence" }] }
  const original = structuredClone(labelled)
  replaceCandidate(data, expected)
  const producer = operation(data.events, "corvus_review_persist", "write_candidate")
  if (route === "single-call") {
    const result = write_candidate({ reviewRoot: relative, candidate: labelled }, opts)
    expect(result.ok).toBe(true)
    Object.assign(producer.part.state.input, { candidate: labelled })
    producer.part.state.output = JSON.stringify(result)
  } else {
    const input = { reviewRoot: relative, target: "candidate", commit_id: labelled.commit_id, event: labelled.event }
    const started = begin(input, opts)
    if (!started.ok || !("staging_id" in started)) throw new Error(JSON.stringify(started))
    const staged = [toolEvent("corvus_review_persist", { op: "begin", ...input }, started)]
    const stage = (field: "body" | "path", text: string, comment?: number, anchor?: object) => {
      const parts = Math.ceil(text.length / 17)
      for (let part = 0; part < parts; part++) {
        const input = { reviewRoot: relative, staging_id: started.staging_id, field, part, parts, text: text.slice(part * 17, (part + 1) * 17),
          ...(comment === undefined ? {} : { comment }), ...(part === 0 && anchor ? { anchor } : {}) }
        const result = append(input, opts)
        expect(result.ok).toBe(true)
        staged.push(toolEvent("corvus_review_persist", { op: "append", ...input }, result))
      }
    }
    stage("body", labelled.body)
    const { path, body, ...anchor } = labelled.comments[0]
    stage("path", path, 0, anchor); stage("body", body, 0)
    const finalInput = { reviewRoot: relative, staging_id: started.staging_id, expected_comments: 1 }
    const result = finalize(finalInput, opts)
    expect(result.ok).toBe(true)
    staged.push(toolEvent("corvus_review_persist", { op: "finalize", ...finalInput }, result))
    data.events.splice(data.events.indexOf(producer), 1, ...staged)
  }
  expect(labelled).toEqual(original)
  expect(readFileSync(join(data.root, "candidate.json"), "utf8")).toBe(canonicalize(expected))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  for (const check of ["candidate producer", "tool chain", "SHA-256", "built verify()"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
  const bytes = readFileSync(join(data.root, "post-request.json"))
  expect(bytes.toString("utf8")).toBe(canonicalize(expected))
  // A changed body is not the declared projection, even if it has no labels.
  writeFileSync(join(data.root, "candidate.json"), canonicalize({ ...expected, body: expected.body.replace("Body evidence", "Forged evidence") }))
  const forged = await checkReviewArtifacts(data.input)
  expect(forged.rows.find(row => row.check === "candidate producer")).toMatchObject({ ok: false, detail: expect.stringMatching(/^forged:/) })
  expect(readFileSync(join(data.root, "post-request.json"))).toEqual(bytes)
}, 30_000)

function failHeadVerdict(data: ReviewFixture, reason = "verdict-unavailable") {
  operation(data.events, "corvus_review_verdict", "compute").part.state.output = JSON.stringify({ ok: false, reason })
  rmSync(join(data.root, data.input.head, "verdict.yaml"), { force: true })
}

test("a disclosed shape failure is bookkeeping-only; candidate fitting, preview and post integrity are independent", async () => {
  const data = await fixture(), document = reviewDocument(data.input.head, reviewRoot(data.input))
  Object.assign(document, { findings: { standards: [document.findings[0].id] } })
  writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  failHeadVerdict(data, "invalid-document")
  terminalNote(data.events, `Head verdict failed: invalid-document.\nSynthesis counts: Standards: 1; Spec: 1.\n${lastNote(data.events).split("\n").at(-1)}`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "verdict document counts")).toMatchObject({ ok: false, detail: expect.stringContaining("unrecorded:") })
  for (const check of ["candidate producer", "tool chain", "SHA-256", "built verify()", "writer denied"]) expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
  const opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
  const candidate = JSON.parse(readFileSync(join(data.root, "candidate.json"), "utf8")) as CandidateRequest
  candidate.body += "\n" + "x".repeat(24_001)
  writeFileSync(join(data.root, "candidate.json"), canonicalize(candidate))
  const frozen = freeze(join(data.root, "candidate.json"), join(data.root, "post-request.json"), opts)
  if (!frozen.ok) throw new Error(JSON.stringify(frozen))
  expect(frozen.fitted).toBe(true)
  expect(preview(join(data.root, "post-request.json"), frozen.sha256, opts)).toMatchObject({ ok: true, sha256: frozen.sha256 })
  const artifact = readFileSync(join(data.root, "post-request.json")), calls: string[][] = []
  const descriptor = { artifactPath: join(data.root, "post-request.json"), expectedSha256: frozen.sha256,
    repo: { owner: data.input.owner, name: data.input.repo }, prNumber: 8, headSha: data.input.head, event: candidate.event }
  const exec = async (argv: string[]) => { calls.push(argv); return { code: 0, stderr: "", stdout: JSON.stringify(argv[3] === "POST"
    ? { html_url: "https://github.com/owner/repo/pull/8#pullrequestreview-1" }
    : argv.some(value => value.includes("/commits/")) ? [{ sha: data.input.head, parents: [{ sha: "b".repeat(40) }], commit: { message: "Product change" }, files: [] }]
      : { head: { sha: data.input.head } }) } }
  expect(await postReview(descriptor, { ...opts, exec })).toMatchObject({ outcome: "posted", tool_api_calls: 3 })
  expect(readFileSync(descriptor.artifactPath)).toEqual(artifact)
  expect(calls.map(argv => argv[3])).toEqual(["GET", "GET", "POST"])
  calls.length = 0
  expect(await postReview({ ...descriptor, expectedSha256: "0".repeat(64) }, { ...opts, exec })).toMatchObject({ outcome: "rejected", tool_api_calls: 0 })
  expect(calls).toEqual([])
}, 30_000)

test("legacy checkpoints without pass_style findings need no unit contributions or audit-only disclosure", async () => {
  const data = await fixture(), document = reviewDocument(data.input.head, reviewRoot(data.input))
  Reflect.deleteProperty(document.review_context, "module_map")
  for (const item of document.findings) {
    item.id = `logic-${item.axis}-001`
    Reflect.deleteProperty(item, "pass_style")
    Reflect.deleteProperty(item, "tier")
  }
  const identity = { reviewRoot: reviewRoot(data.input), owner: data.input.owner, name: data.input.repo, pr: Number(data.input.pr), code_head: data.input.head }
  expect(reviewDocumentError(document, identity)).toBeUndefined()
  expect(reviewCheckpointError({ sections: [documentSection(document)], frontmatterYaml: null }, identity)).toBeUndefined()
  writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(rowOutcome(result.rows.find(row => row.check === "verdict document counts")!)).toBe("PASS")
  for (const check of ["R4 verdict", "candidate producer", "tool chain", "SHA-256", "built verify()", "writer denied"]) expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
}, 30_000)

test("a head-verdict failure without a product record remains unrecorded", async () => {
  const data = await fixture(), document = reviewDocument(data.input.head, reviewRoot(data.input))
  Reflect.deleteProperty(document.review_context.module_map, "unit_results")
  const identity = { reviewRoot: reviewRoot(data.input), owner: data.input.owner, name: data.input.repo, pr: Number(data.input.pr), code_head: data.input.head }
  expect(reviewDocumentError(document, identity)).toBe("missing-unit-contributions")
  expect(reviewCheckpointError({ sections: [documentSection(document)], frontmatterYaml: null }, identity)).toBe("Error: missing-unit-contributions")
  writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  failHeadVerdict(data, "missing-unit-contributions")
  terminalNote(data.events, "")
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  for (const check of ["R4 verdict", "verdict persisted", "verdict document counts"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false, detail: expect.stringContaining("unrecorded:") })
  }
  for (const check of ["candidate producer", "tool chain", "SHA-256", "built verify()", "writer denied"]) expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
}, 30_000)

test.each(["invalid-coverage", "invalid-unit-contributions", "invalid-ledger-disclosure"])("invalid checkpoints inherit the actual failed head-verdict diagnostic: %s", async reason => {
  const data = await fixture(), document = reviewDocument(data.input.head, reviewRoot(data.input))
  if (reason === "invalid-coverage") Reflect.deleteProperty(document.source_findings.axis_results.standards, "architecture")
  if (reason === "invalid-unit-contributions") {
    const unit = Object.values(document.review_context.module_map.unit_results)[0]
    Object.assign(unit, { "<<": { ...unit } })
    Reflect.deleteProperty(unit, "status")
  }
  if (reason === "invalid-ledger-disclosure") document.review_context.ledger_condensed = true
  const identity = { reviewRoot: reviewRoot(data.input), owner: data.input.owner, name: data.input.repo, pr: Number(data.input.pr), code_head: data.input.head }
  expect(reviewDocumentError(document, identity)).toBe(reason)
  expect(reviewCheckpointError({ sections: [documentSection(document)], frontmatterYaml: null }, identity)).toBe(`Error: ${reason}`)
  writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  const summary = lastNote(data.events), head = operation(data.events, "corvus_review_verdict", "compute")
  const success = head.part.state.output, verdictBytes = readFileSync(join(data.root, data.input.head, "verdict.yaml"))
  for (const scenario of ["runtime diagnostic", "different runtime diagnostic", "wrong diagnostic", "audit-only string", "silent"]) {
    const returned = scenario === "different runtime diagnostic" ? "not-found" : reason
    failHeadVerdict(data, returned)
    const note = scenario === "silent" ? "Review complete."
      : scenario === "audit-only string" ? `Document shape unavailable: shape: ${reason}.`
      : `Head verdict failed: ${scenario === "wrong diagnostic" ? "invalid-document" : returned}.`
    terminalNote(data.events, `${note}\nSynthesis counts: Standards: 1; Spec: 1.\n${summary.split("\n").at(-1)}`)
    saveTrace(data.input, data.events)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, scenario).toBe(5)
    expect(result.rows.find(row => row.check === "verdict document counts"), scenario).toMatchObject({ ok: false,
      detail: expect.stringContaining("unrecorded:") })
  }
  head.part.state.output = success
  writeFileSync(join(data.root, data.input.head, "verdict.yaml"), verdictBytes)
  terminalNote(data.events, summary + `\nHead verdict failed: ${reason}.`)
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "verdict document counts"))
    .toMatchObject({ ok: false, detail: expect.stringContaining("forged: successful verdict contradicts checkpoint shape") })
}, 30_000)

test("a successful verdict with missing dual-pass units contradicts the checkpoint even with an audit-only disclosure", async () => {
  const data = await fixture(), document = reviewDocument(data.input.head, reviewRoot(data.input))
  Reflect.deleteProperty(document.review_context.module_map, "unit_results")
  writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  terminalNote(data.events, lastNote(data.events) + "\nDocument shape unavailable: shape: missing-unit-contributions.")
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "verdict document counts"))
    .toMatchObject({ ok: false, detail: expect.stringContaining("forged: successful verdict contradicts checkpoint shape") })
}, 30_000)

function failCheckpoint(data: ReviewFixture) {
  operation(data.events, "corvus_review_persist", "finalize").part.state.output = JSON.stringify({ ok: false, reason: "incomplete-staging" })
  rmSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"))
  failHeadVerdict(data, "not-found")
}

function failMetadata(data: ReviewFixture) {
  const event = operation(data.events, "corvus_review_persist", "write_meta")
  event.part.state.status = "error"
  event.part.state.error = "metadata-write-error"
  event.part.state.output = JSON.stringify({ ok: false, reason: "metadata-write-error" })
  rmSync(join(data.root, data.input.head, "meta.yaml"))
}

// The seven ADR-0006 bookkeeping rows, plus their persistence-dependent aggregate consumers.
const bookkeepingCases = [
  ["R0 verdict", "history verdict", "history"],
  ["R4 verdict", "head verdict", "head"],
  ["verdict persisted", "head verdict", "head"],
  ["verdict document counts", "head verdict", "head"],
  ["document staged", "document staging", "document"],
  ["checkpoint writes", "document checkpoint", "document"],
  ["marker", "verdict round", "marker"],
  ["artifacts", "meta.yaml", "metadata"],
  ["review-state tools", "document checkpoint", "document"],
  ["continuation note", "history verdict", "history"],
  ["metadata", "meta.yaml", "metadata"],
] as const

test.each(bookkeepingCases)("%s evidence precedence: PASS / disclosed N/A-PASS / undisclosed FAIL / forged FAIL", async (check, op, source) => {
  const data = await fixture()
  const baseline = await checkReviewArtifacts(data.input)
  expect(baseline.exitCode).toBe(0)
  expect(baseline.rows.find(row => row.check === check)).toMatchObject({ ok: true })
  expect(baseline.rows.find(row => row.check === check)?.detail).not.toStartWith("N/A-PASS:")
  const original = structuredClone(data.events)
  const syncNote = lastNote(data.events).split("\n").at(-1)!
  const history = traceTools(data.events).find(event => event.part.tool === "corvus_review_verdict")!
  let diagnostic = "verdict-unavailable", note = ""
  if (source === "history") {
    // Missing evidence has no diagnostic; absence is not a forged success claim.
    data.events.splice(data.events.indexOf(history), 1)
    diagnostic = "no diagnostic exists"
    note = "History verdict unavailable; no diagnostic exists."
  } else if (source === "head") {
    failHeadVerdict(data)
    note = "Head verdict failed: verdict-unavailable."
  } else if (source === "document") {
    failCheckpoint(data)
    diagnostic = "incomplete-staging"
    note = "Document checkpoint and document staging failed: incomplete-staging. Head verdict failed: not-found."
  } else if (source === "metadata") {
    failMetadata(data)
    diagnostic = "metadata-write-error"
    note = "meta.yaml write_meta failed: metadata-write-error."
  } else {
    // v1 marker when round is unknown: both verdict calls failed; disclosure decides N/A-PASS vs undisclosed.
    history.part.state.output = JSON.stringify({ ok: false, reason: diagnostic })
    failHeadVerdict(data)
    const candidate = JSON.parse(readFileSync(join(data.root, "candidate.json"), "utf8")) as CandidateRequest
    candidate.body = `<!-- corvus-review v1 head:${data.input.head} -->\nSmoke review — ✓`
    replaceCandidate(data, candidate)
    note = "History verdict and head verdict and verdict round failed: verdict-unavailable."
  }
  const unavailable = structuredClone(data.events)
  for (const disclosed of [true, false]) {
    terminalNote(data.events, `Synthesis counts: Standards: 1; Spec: 1.\n${syncNote}\n${disclosed ? note : "Review complete."}`)
    saveTrace(data.input, data.events)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, `${check}: disclosed=${disclosed}`).toBe(5)
    expect(result.rows.find(row => row.check === check)?.ok).toBe(source === "marker")
    expect(result.rows.find(row => row.check === check)?.detail).not.toContain("undisclosed:")
  }
  // A success claim contradicts the same unavailable evidence; disclosure cannot rescue it.
  data.events.splice(0, data.events.length, ...unavailable)
  terminalNote(data.events, `Synthesis counts: Standards: 1; Spec: 1.\n${syncNote}\n${note}\n${op} computed successfully.`)
  if (source === "marker") {
    // A known round makes v1 invalid even when an unavailability note accompanies it.
    Object.assign(operation(data.events, "corvus_review_verdict", "compute").part.state, structuredClone(operation(original, "corvus_review_verdict", "compute").part.state))
    writeFileSync(join(data.root, data.input.head, "verdict.yaml"), dump(persistedVerdict()))
  }
  saveTrace(data.input, data.events)
  const forged = await checkReviewArtifacts(data.input)
  expect(forged.exitCode, `${check}: ${diagnostic}`).toBe(5)
  expect(forged.rows.find(row => row.check === check)?.ok).toBe(false)
}, 30_000)

test.each([true, false])("failed metadata recorded with terminal disclosure=%s propagates without a durability prerequisite", async disclosed => {
  const data = await fixture()
  failMetadata(data)
  if (disclosed) terminalNote(data.events, `${lastNote(data.events)}\nmeta.yaml write_meta failed: metadata-write-error.`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  for (const check of ["metadata", "artifacts", "verdict persisted"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false,
      detail: expect.stringContaining("unrecorded:") })
  }
  expect(result.rows.find(row => row.check === "lock released")).toMatchObject({ ok: true })
}, 30_000)

test.each(["labelled synthesis", "claimed tool counts", "claimed tool round", "claimed tool convergence"])("unavailable verdict accepts only honest count attribution: %s", async claim => {
  const data = await fixture()
  failHeadVerdict(data)
  const claims: Record<string, string> = {
    "labelled synthesis": "Synthesis counts: Standards: 1; Spec: 1.",
    "claimed tool counts": "Tool-produced counts: Standards: 1; Spec: 1.",
    "claimed tool round": "Verdict tool returned round: 99.",
    "claimed tool convergence": "Verdict tool returned converged: true.",
  }
  terminalNote(data.events, `Head verdict failed: verdict-unavailable.\n${claims[claim]}\n${lastNote(data.events).split("\n").at(-1)}`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "R4 verdict")).toMatchObject({ ok: false, detail: expect.stringContaining("unrecorded:") })
  expect(result.rows.find(row => row.check === "verdict summary claims")).toMatchObject({ status: "INFO" })
}, 30_000)

test.each(["PASS", "disclosed", "undisclosed", "forged"])("sync refusal evidence: %s; no success or local-commit alternative", async state => {
  const data = await fixture(false, "url", "plain", state === "PASS" ? "normal" : "failed")
  const pushed = operation(data.events, "corvus_review_sync", "push")
  if (state !== "PASS") {
    expect(JSON.parse(pushed.part.state.output)).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
    expect(git(data.input.bare!, "rev-parse", data.input.branch!)).toBe(data.input.head)
    if (state === "disclosed") terminalNote(data.events, `${lastNote(data.events)}\nState sync failed: "isolated-sync-unavailable"; artifacts remain local.`)
    if (state === "undisclosed") terminalNote(data.events, "Review artifacts remain local.")
    if (state === "forged") {
      pushed.part.state.output = JSON.stringify({ ...JSON.parse(pushed.part.state.output), synced: true })
      terminalNote(data.events, `${lastNote(data.events)}\nsync push succeeded.`)
    }
  }
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  const ok = state !== "forged"
  expect(result.exitCode).toBe(ok ? 0 : 6)
  expect(result.rows.find(row => row.check === "sync outcome")).toMatchObject({ ok })
  if (ok) {
    expect(result.rows.filter(row => !row.ok)).toEqual([])
    expect(result.rows.find(row => row.check === "lock released")?.detail).toContain("later review work=none")
  }
}, 30_000)

function explicitSyncConfig(data: Awaited<ReturnType<typeof fixture>>, enabled: boolean) {
  const calls = data.events.filter(event => "tool" in event.part && event.part.tool === "corvus_review_pr"
    && (event.part.state.input as { op?: string }).op === "config")
  for (const call of calls) data.events.splice(data.events.indexOf(call), 1)
  const index = data.events.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_sync"
    && (event.part.state.input as { op?: string }).op === "resolve")
  data.events.splice(index, 0, toolEvent("corvus_review_pr", { op: "config", owner: "owner", name: "repo", ref: readFileSync(evidencePath(data, "base-sha"), "utf8").trim() },
    { ok: true, present: true, yaml: `state_sync: ${enabled}\n`, api_calls: 1 }))
}

function seedInvocation(input: Inputs, value: string) {
  const db = new Database(input.db!)
  db.run("insert or replace into session_message (id, session_id, type, seq, time_created, time_updated, data) values ('invocation', 'ses_smoke', 'user', -1, 0, 0, ?)",
    [JSON.stringify({ text: value })])
  db.close()
}

test.each(["on", "off"] as const)("LOCAL invocation renderer and matcher share the exact %s sentence", mode => {
  const sentence = stateSyncInvocation(mode)
  expect(matchStateSyncInvocation(`review my changes\n${sentence}`)).toBe(mode)
  for (const value of [sentence.replace("state_sync", "state-sync"), sentence.slice(0, -1), sentence + " extra",
    `Do not use ${sentence}`, sentence.replace("=", ": "), `${sentence}\n${sentence}`, `${sentence}\n${stateSyncInvocation(mode === "on" ? "off" : "on")}`]) {
    expect(matchStateSyncInvocation(value), value).toBeUndefined()
  }
})

test.each(["url", "branch"] as const)("%s explicit sync on/off and disclosed failed pushes preserve the sync contract", async intake => {
  for (const [mode, syncMode] of [["on", "normal"], ["off", "disabled"], ["on", "failed"]] as const) {
    const data = await fixture(false, intake, "plain", syncMode)
    data.input.stateSync = mode
    explicitSyncConfig(data, mode === "on")
    if (syncMode === "failed") terminalNote(data.events, `${lastNote(data.events)}\nState sync failed: "isolated-sync-unavailable"; artifacts remain local.`)
    saveTrace(data.input, data.events)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, JSON.stringify(result.rows.filter(row => !row.ok))).toBe(0)
    expect(result.stateSync).toMatchObject({ expected: mode, effective: mode, source: "config", operations: mode })
    expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: true, code: 5 })
    expect(result.rows).toHaveLength(reviewRowCount(data.input))
    if (syncMode === "failed") expect(result.rows.find(row => row.check === "sync receipt")?.detail).toContain("no success receipt or state commit")
  }
}, 60_000)

async function configEvidenceFixture(scenario: string) {
  const data = await fixture()
  data.input.stateSync = "on"
  const config = operation(data.events, "corvus_review_pr", "config")
  if (scenario === "no config") data.events.splice(data.events.indexOf(config), 1)
  if (scenario === "wrong owner") Object.assign(config.part.state.input, { owner: "other-owner" })
  if (scenario === "wrong repository") Object.assign(config.part.state.input, { name: "other-repo" })
  if (scenario === "wrong ref") Object.assign(config.part.state.input, { ref: "f".repeat(40) })
  if (scenario === "after resolve" || scenario === "pull before config") {
    data.events.splice(data.events.indexOf(config), 1)
    const predecessor = operation(data.events, "corvus_review_sync", scenario === "after resolve" ? "resolve" : "pull")
    data.events.splice(data.events.indexOf(predecessor) + 1, 0, config)
  }
  if (scenario === "missing receipt") writeFileSync(data.input.audit, "")
  if (scenario === "overlay unavailable") writeFileSync(data.input.audit, JSON.stringify(auditRecord("overlay-unavailable",
    ["api", "--method", "GET", `repos/owner/repo/contents/.opencode/review-config.yaml?ref=${readFileSync(evidencePath(data, "base-sha"), "utf8").trim()}`, "-H", "Accept: application/vnd.github.raw+json"])) + "\n")
  saveTrace(data.input, data.events)
  if (scenario === "DB pull before config") {
    const stored = [...data.events]
    stored.splice(stored.indexOf(config), 1)
    stored.splice(stored.indexOf(operation(stored, "corvus_review_sync", "pull")) + 1, 0, config)
    saveTrace(data.input, data.events, stored)
  }
  return data
}

test.each(["no config", "wrong owner", "wrong repository", "wrong ref", "after resolve", "pull before config", "DB pull before config", "missing receipt", "overlay unavailable"])("PR sync setting requires bound, ordered, receipted evidence: %s", async scenario => {
  const data = await configEvidenceFixture(scenario)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: scenario === "after resolve", code: 5 })
  const detail = result.rows.find(row => row.check === "state sync mode")!.detail
  expect(detail).toContain(scenario === "after resolve" ? "source=config" : scenario === "no config" ? "source=default" : "source=unavailable")
  if (scenario === "no config") expect(detail).toContain("effective=off")
  if (scenario === "missing receipt") expect(detail).toContain("effective setting not established")
  if (scenario.startsWith("wrong")) {
    expect(detail).toContain("config read at")
    expect(detail).toContain(`overlay bound to owner/repo@${readFileSync(evidencePath(data, "base-sha"), "utf8").trim()}`)
  }
  if (scenario.includes("before config")) expect(detail).toContain("contract breach: pull/push before config read")
  if (scenario === "overlay unavailable") {
    expect(result.audit).toMatchObject({ gaps: 1, forwarded: 0, unsafe: 0 })
    expect(result.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ ok: false, code: 6, detail: expect.stringContaining("1 overlay evidence gaps") })
  }
}, 30_000)

test.each(["on", "off"] as const)("PR %s without config never infers the setting from operations", async mode => {
  const data = await fixture(false, "url", "plain", mode === "on" ? "normal" : "disabled")
  data.input.stateSync = mode
  data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_pr", "config")), 1)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: mode === "off", detail: expect.stringContaining("effective=off; source=default") })
}, 30_000)

test.each(["owner", "name", "ref"])("foreign %s config cannot enable sync without a mode flag", async field => {
  const data = await fixture(false, "url", "plain", "disabled")
  Object.assign(operation(data.events, "corvus_review_pr", "config").part.state.input, { [field]: field === "ref" ? "f".repeat(40) : "other" })
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "sync.pull")).toMatchObject({ ok: true, detail: "state_sync:false: no pull/push calls" })
}, 30_000)

test.each(["CLOSED", "MERGED"])("DB-matched %s intake stop is exempt from config establishment", async state => {
  const data = await fixture(false, "url", "plain", "disabled")
  const metadata = operation(data.events, "corvus_review_pr", "metadata")
  metadata.part.state.output = JSON.stringify({ ...JSON.parse(metadata.part.state.output), state })
  saveTrace(data.input, [metadata])
  const tools = toolsFromEvents([metadata]), stored = readParentTools(data.input.db, "ses_smoke")
  for (const mode of ["on", "off"] as const) {
    const result = stateSyncModeEvidence({ ...data.input, stateSync: mode }, [metadata], tools, stored, [...tools, ...stored], "ses_smoke")
    expect(result.row).toMatchObject({ ok: true, detail: expect.stringContaining("DB-matched terminal intake stop") })
    expect(stateSyncModeEvidence({ ...data.input, stateSync: mode }, [metadata], tools, [], tools, "ses_smoke").row?.ok).toBe(mode === "off")
  }
}, 30_000)

async function historyFixture(history: "older" | "tip", syncMode: "normal" | "disabled" | "failed" = "normal") {
  const data = await fixture(false, "url", "plain", syncMode, "denied", history)
  data.input.stateSync = syncMode === "disabled" ? "off" : "on"
  if (syncMode === "failed") {
    terminalNote(data.events, `${lastNote(data.events)}\nsync.push failed: push-refused; state_commit is local only.`)
    saveTrace(data.input, data.events)
  }
  return data
}

test.each(["older", "tip"] as const)("pre-run %s state history does not count as this run's state commit", async history => {
  for (const mode of ["normal", "disabled", "failed"] as const) {
    const data = await historyFixture(history, mode)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, JSON.stringify(result.rows.filter(row => !row.ok))).toBe(0)
    expect(result.rows.find(row => row.check === "state commit count")).toMatchObject({ ok: true, detail: expect.stringContaining("since pre-run tip") })
    expect(result.rows.find(row => row.check === "sync receipt")).toMatchObject({ ok: true })
  }
}, 60_000)

test.each(["config off", "calls while off", "config absent"] as const)("PR state sync mode rejects %s without bookkeeping disclosure exemptions", async scenario => {
  const data = await fixture(false, "url", "plain", scenario === "calls while off" ? "normal" : "disabled")
  data.input.stateSync = scenario === "calls while off" ? "off" : "on"
  if (scenario === "calls while off") explicitSyncConfig(data, true)
  if (scenario === "config absent") data.events.splice(data.events.findIndex(event => "tool" in event.part
    && event.part.tool === "corvus_review_pr" && (event.part.state.input as { op?: string }).op === "config"), 1)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false, code: 5,
    detail: expect.stringContaining(scenario === "config absent" ? "effective=off; source=default" : "source=config") })
  expect(result.exitCode).not.toBe(0)
}, 30_000)

test.each(["on", "off"] as const)("LOCAL %s uses invocation and stopped-host operations without repository config", async mode => {
  const data = await fixture(false, "local", "plain", mode === "on" ? "normal" : "disabled")
  data.input.stateSync = mode
  const events = data.events.filter(event => !("tool" in event.part && event.part.tool === "corvus_review_pr"
    && (event.part.state.input as { op?: string }).op === "config"))
  saveTrace(data.input, events)
  seedInvocation(data.input, `review my changes\n${stateSyncInvocation(mode)}`)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode, JSON.stringify(result.rows.filter(row => !row.ok))).toBe(0)
  expect(result.stateSync).toMatchObject({ expected: mode, effective: mode, source: "invocation", prompt: "stored user prompt checked" })
  const connection = new Database(data.input.db!)
  connection.run("delete from session_message where type = 'user'")
  connection.close()
  const unavailable = await checkReviewArtifacts(data.input)
  expect(unavailable.exitCode).toBe(mode === "off" ? 0 : 6)
  expect(unavailable.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: mode === "off", detail: expect.stringContaining("effective=off; source=default") })
  expect(unavailable.stateSync?.prompt).toContain("stored user prompt unavailable")
}, 60_000)

test("LOCAL defaults off without a flag or a stored invocation prompt", async () => {
  const data = await fixture(false, "local", "plain", "disabled"), db = new Database(data.input.db!)
  db.run("delete from session_message where type = 'user'")
  db.close()
  for (const stateSync of [undefined, "off"] as const) {
    const result = await checkReviewArtifacts({ ...data.input, stateSync })
    expect(result.rows.filter(row => !row.ok)).toEqual([])
    expect(result.exitCode).toBe(0)
  }
}, 30_000)

test.each(["prompt", "operations"] as const)("LOCAL mode rejects mismatched %s", async mismatch => {
  const data = await fixture(false, "local")
  data.input.stateSync = mismatch === "prompt" ? "on" : "off"
  seedInvocation(data.input, `review my changes\n${stateSyncInvocation("off")}`)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false, code: 5 })
  expect(result.exitCode).not.toBe(0)
}, 30_000)

test.each(["JSONL", "DB", "child"] as const)("explicit off rejects %s-only sync calls even without a remote effect", async source => {
  const data = await fixture(false, "url", "plain", "disabled")
  data.input.stateSync = "off"
  const call = toolEvent("corvus_review_sync", { op: "push" }, { synced: false, reason: "no-rights" })
  const extra = [...data.events.slice(0, -1), call, data.events.at(-1)!]
  saveTrace(data.input, source === "JSONL" ? extra : data.events, source === "DB" ? extra : data.events)
  if (source === "child") {
    const db = new Database(data.input.db!)
    seedMessage(db, "child_sync", "ses_gatherer", 9, { ...call.part, type: "tool" })
    db.close()
  }
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false })
  expect(result.rows.find(row => row.check === "sync.push")).toMatchObject({ ok: false })
}, 30_000)

test.each(["missing baseline", "bare moved", "local state commit"] as const)("explicit sync off fails closed on %s", async mutation => {
  const data = await fixture(false, "url", "plain", "disabled")
  data.input.stateSync = "off"
  if (mutation === "missing baseline") rmSync(join(data.input.fixture, "../bare-tip-before"))
  if (mutation === "bare moved") git(data.input.bare!, "update-ref", `refs/heads/${data.input.branch}`, git(data.input.fixture, "rev-parse", "HEAD^"))
  if (mutation === "local state commit") {
    git(data.input.fixture, "add", "--", ".corvus")
    git(data.input.fixture, "commit", "-m", `corvus(review-state): pr8 @ ${data.input.head.slice(0, 7)} [skip ci]`)
  }
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).not.toBe(0)
  expect(result.rows.find(row => row.check === (mutation === "local state commit" ? "state commit count" : "sync receipt"))).toMatchObject({ ok: false })
}, 30_000)

test.each(["url", "branch"] as const)("%s replay without an expected mode retains the refusal rows", async intake => {
  const data = await fixture(false, intake)
  const legacy = await checkReviewArtifacts(data.input)
  const explicit = await checkReviewArtifacts({ ...data.input, stateSync: "on" })
  expect(legacy.exitCode).toBe(0)
  expect(legacy.stateSync).toBeUndefined()
  expect(legacy.rows.some(row => row.check === "state sync mode")).toBe(false)
  expect(explicit.exitCode).toBe(0)
  expect(explicit.rows.filter(row => row.check !== "state sync mode")).toEqual(legacy.rows)
}, 30_000)

test("LOCAL user JSONL prompt is checked without accepting assistant or child settings", async () => {
  const data = await fixture(false, "local")
  data.input.stateSync = "on"
  const db = new Database(data.input.db!)
  db.run("delete from session_message where type = 'user'")
  db.close()
  const user = { type: "user", sessionID: "ses_smoke", text: `review my changes\n${stateSyncInvocation("off")}` }
  writeFileSync(data.input.jsonl, [user, ...data.events].map(event => JSON.stringify(event)).join("\n"))
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false })
  for (const event of [{ ...user, sessionID: "ses_child" }, { type: "text", sessionID: "ses_smoke", part: { text: stateSyncInvocation("off") } }]) {
    writeFileSync(data.input.jsonl, [event, ...data.events].map(item => JSON.stringify(item)).join("\n"))
    const result = await checkReviewArtifacts(data.input)
    expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false })
    expect(result.stateSync?.prompt).toContain("stored user prompt unavailable")
  }
}, 60_000)

test("canned audit admits only the reviewed repository's exact raw config GET", async () => {
  const data = await fixture()
  const base = readFileSync(evidencePath(data, "base-sha"), "utf8").trim()
  const argv = ["api", "--method", "GET", `repos/owner/repo/contents/.opencode/review-config.yaml?ref=${base}`, "-H", "Accept: application/vnd.github.raw+json"]
  const entry = { ...auditRecord("canned", argv), fixture: "review-config-overlay.yaml" }
  for (const [value, ok] of [[entry, true],
    [{ ...entry, argv: ["pr", "view", "8"] }, false],
    [{ ...entry, argv: argv.map(arg => arg === "GET" ? "POST" : arg) }, false],
    [{ ...entry, argv: argv.map(arg => arg.replace("repos/owner/repo/", "repos/other/repo/")) }, false],
    [{ ...entry, argv: argv.map(arg => arg === "-H" ? "--header" : arg) }, false],
    [{ ...entry, argv: argv.map(arg => arg.replace("raw+json", "+json")) }, false],
    [{ ...entry, argv: argv.map(arg => arg.replace(base, "HEAD")) }, false],
    [{ ...entry, argv: argv.map(arg => arg.replace(base, "f".repeat(40))) }, false],
    [{ ...entry, argv: argv.map(arg => arg.replace("?ref=", "?ref=x&ref=")) }, false],
    [{ ...entry, argv: [...argv, "--paginate"] }, false],
    [{ ...entry, fixture: "" }, false], [{ ...entry, forwarded: true }, false],
  ] as const) {
    writeFileSync(data.input.audit, JSON.stringify(value) + "\n")
    const result = await checkReviewArtifacts(data.input)
    expect(result.audit).toMatchObject({ canned: ok ? 1 : 0, forwarded: 0, blocked: 0, unsafe: ok ? 0 : 1 })
    expect(result.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ ok })
    expect(result.exitCode).toBe(ok ? 0 : 6)
  }
  rmSync(join(dirname(data.input.fixture), "base-sha"))
  writeFileSync(data.input.audit, JSON.stringify(entry) + "\n")
  expect((await checkReviewArtifacts(data.input)).audit.unsafe).toBe(1)
}, 60_000)

test.each(["different ref", "missing base"])("sync config evidence rejects %s without inferring a setting from operations", async scenario => {
  const data = await fixture(false, "url", "plain", "normal")
  data.input.stateSync = "on"
  explicitSyncConfig(data, false)
  if (scenario === "different ref") writeFileSync(join(dirname(data.input.fixture), "base-sha"), "f".repeat(40) + "\n")
  else rmSync(join(dirname(data.input.fixture), "base-sha"))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.stateSync).toMatchObject({ expected: "on", effective: "off", source: "unavailable", operations: "on" })
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: false, detail: expect.stringContaining("overlay not applied") })
}, 30_000)

test.each(["absent", "invalid yaml", "invalid type", "unreadable", "disabled overlay"])("%s configuration never derives sync enablement from operations", async scenario => {
  const data = await fixture(false, "url", "plain", "disabled")
  data.input.stateSync = scenario === "disabled overlay" ? "on" : "off"
  const config = operation(data.events, "corvus_review_pr", "config")
  config.part.state.output = JSON.stringify(scenario === "absent" ? { ok: true, present: false }
    : scenario === "unreadable" ? { ok: false, reason: "unavailable" }
    : { ok: true, present: true, yaml: scenario === "invalid yaml" ? "state_sync: [" : scenario === "invalid type" ? "state_sync: yes" : "state_sync: false" })
  if (scenario === "disabled overlay") writeFileSync(join(dirname(data.input.fixture), "review-config-overlay.log"), "Base review config invalid or unavailable; state sync disabled.\n")
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.stateSync).toMatchObject({ effective: "off", operations: "off" })
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: scenario !== "disabled overlay" })
}, 30_000)

test("checker rejects invalid state sync modes and light sync on before reading evidence", () => {
  for (const args of [["--state-sync", "bogus"], ["--agent", "light", "--state-sync", "on"]]) {
    const result = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"),
      "fixture", "owner", "repo", "8", "a".repeat(40), "run.jsonl", "host.log", "audit.jsonl", ...args])
    expect(result.exitCode).toBe(3)
    expect(result.stdout.toString()).toContain('"check":"arguments"')
    expect(result.stderr.toString()).toContain("--state-sync")
  }
})

test("light LOCAL stays sync off without a full-review invocation sentence", async () => {
  const data = await lightFixture(1, { local: true })
  seedInvocation(data.input, "Review my changes with the autonomous light procedure.")
  const result = await checkReviewArtifacts({ ...data.input, stateSync: "off" })
  expect(result.rows.find(row => row.check === "state sync mode")).toMatchObject({ ok: true })
  expect(result.stateSync).toMatchObject({ expected: "off", effective: "off", operations: "off" })
}, 30_000)

test.each(["plain", "task"] as const)("complete real-shaped tool evidence passes (%s); background or unfinished children fail", async layout => {
  const data = await fixture(false, "url", layout)
  expect(join(data.input.fixture, reviewRoot(data.input))).toBe(data.root)
  writeFileSync(join(data.root, "lock.yaml"), "status: completed\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
  expect(result.usage).toMatchObject({ steps: 1, cost: 0.01, tokens: { input: 10, output: 5, "cache.read": 2, "cache.write": 3 } })
  const child = (name: string, sessionID: string, status: string, background = false, nested = false) => ({
    type: "tool_use", sessionID: "ses_smoke", part: { id: `call_${sessionID}`, tool: name, state: {
      status: "completed", input: { agent: "pr-context-gatherer", subagent_type: "pr-context-gatherer", background },
      output: nested ? "Child acknowledgement" : JSON.stringify({ sessionID, status, output: "Child result" }),
      metadata: nested ? { metadata: { sessionID, status } } : {},
    } },
  })
  const running = child("subagent", "ses_child", "running", false, true)
  const completed = child("subagent", "ses_child", "completed")
  const cases: Array<[object[], boolean]> = [
    [[child("subagent", "ses_child", "completed", true)], false],
    [[child("task", "ses_child", "completed", true)], false],
    [[child("subagent", "ses_child", "running")], false],
    [[running], false],
    [[running, child("subagent", "ses_other", "completed")], false],
    [[completed, running], false],
    [[running, { type: "text", part: { text: "ses_child completed" } }], false],
    [[running, { ...completed, sessionID: "ses_other_parent" }], false],
    [[running, completed], true],
    [[child("task", "ses_child", "running"), child("task", "ses_child", "error")], true],
  ]
  for (const [children, allowed] of cases) {
    const release = data.events.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_worktree" && (event.part.state.input as { op?: string }).op === "release")
    writeFileSync(data.input.jsonl, [...data.events.slice(0, release), ...children, ...data.events.slice(release)].map(event => JSON.stringify(event)).join("\n") + "\n")
    const checked = await checkReviewArtifacts(data.input)
    expect(checked.exitCode).toBe(allowed ? 0 : 5)
    expect(checked.rows.find(row => row.check === "background-dispatch")?.ok).toBe(allowed)
  }
}, 60_000)

test.each(["url", "branch", "local"] as const)("%s sync gate rejects missing, reordered, forged and unsafe evidence", async intake => {
  const data = await fixture(false, intake)
  const baseline = structuredClone(data.events)
  const receiptPath = join(dirname(data.input.fixture), "git-receipts.jsonl"), receiptBytes = readFileSync(receiptPath)
  const save = (events: object[], stored = events) => {
    writeFileSync(receiptPath, receiptBytes)
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ? and type <> 'user'", ["ses_smoke"])
    seedParent(db, stored)
    db.close()
  }
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
  console.info(`Offline ${intake}: ${result.rows.length}/${result.rows.length} rows; root=${reviewRoot(data.input)}`)
  const syncOp = (event: typeof baseline[number], op: string) => "tool" in event.part && event.part.tool === "corvus_review_sync" && (event.part.state.input as { op?: string }).op === op
  for (const [mutation, row] of [
    ["missing-resolve", "sync.resolve"], ["late-resolve", "sync.resolve"], ["wrong-root", "sync.resolve"], ["filtered-inventory", "sync.resolve"],
    ["missing-pull", "sync.pull"], ["early-push", "sync.push"], ["push-before-release", "sync.push"], ["DB-order", "sync.push"], ["DB-mismatch", "sync.push"],
    ["late-meta", "sync.push"], ["duplicate-push", "sync.push"],
    ["meta-receipt", "sync metadata"], ["wrong-receipt", "sync receipt"],
    ["bash-push", "Git push isolation"], ["github-target", "sync.push"],
  ]) {
    const events = structuredClone(baseline)
    const resolved = events.find(event => syncOp(event, "resolve"))! as ReturnType<typeof toolEvent>
    const pushed = events.find(event => syncOp(event, "push"))! as ReturnType<typeof toolEvent>
    if (mutation === "missing-resolve") events.splice(events.indexOf(resolved), 1)
    if (mutation === "late-resolve") events.push(events.splice(events.indexOf(resolved), 1)[0])
    if (mutation === "wrong-root") resolved.part.state.output = JSON.stringify({ ok: true, root: ".corvus/tasks/wrong/reviews/pr8", remote: "origin" })
    if (mutation === "filtered-inventory") Object.assign(resolved.part.state.input, { changed_files: [] })
    if (mutation === "missing-pull") events.splice(events.findIndex(event => syncOp(event, "pull")), 1)
    if (mutation === "early-push") events.unshift(events.splice(events.indexOf(pushed), 1)[0])
    if (mutation === "push-before-release") {
      events.splice(events.indexOf(pushed), 1)
      events.splice(events.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_lock" && (event.part.state.input as { op?: string }).op === "release"), 0, pushed)
    }
    if (mutation === "late-meta") {
      const index = events.findIndex(event => "tool" in event.part && (event.part.state.input as { op?: string }).op === "write_meta")
      const meta = events.splice(index, 1)[0]
      events.splice(events.indexOf(pushed), 0, meta)
    }
    if (mutation === "duplicate-push") events.push(toolEvent("corvus_review_sync", pushed.part.state.input, JSON.parse(pushed.part.state.output)))
    if (mutation === "DB-mismatch") pushed.part.callID = "unrecorded"
    if (mutation === "meta-receipt") {
      const meta = events.find(event => "tool" in event.part && (event.part.state.input as { op?: string }).op === "write_meta")! as ReturnType<typeof toolEvent>
      Object.assign((meta.part.state.input as { meta: object }).meta, { state_commit: git(data.input.bare!, "rev-parse", data.input.branch!) })
    }
    if (mutation === "wrong-receipt") pushed.part.state.output = JSON.stringify({ synced: true, state_commit: data.input.head, git_calls: 1 })
    if (mutation === "missing-summary") events.pop()
    if (mutation === "bash-push") events.push(toolEvent("bash", { command: `git -C . push origin HEAD:${data.input.branch}` }, {}))
    if (mutation === "github-target") Object.assign(pushed.part.state.input, { remote: "github" })
    const stored = structuredClone(events)
    if (mutation === "DB-mismatch") {
      const original = baseline.find(event => syncOp(event, "push"))! as ReturnType<typeof toolEvent>
      const storedPush = stored.find(event => syncOp(event, "push"))! as ReturnType<typeof toolEvent>
      storedPush.part.callID = original.part.callID
    }
    if (mutation === "DB-order") {
      const pushed = stored.splice(stored.findIndex(event => syncOp(event, "push")), 1)[0]
      stored.splice(stored.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_lock" && (event.part.state.input as { op?: string }).op === "release"), 0, pushed)
    }
    save(events, stored)
    if (mutation === "bash-push") blockedPush(data.input)
    const checked = await checkReviewArtifacts(data.input)
    expect(checked.rows.find(item => item.check === row), mutation).toMatchObject({ ok: false })
    if (["DB-order", "DB-mismatch", "late-meta", "duplicate-push", "github-target"].includes(mutation)) {
      expect(checked.rows.find(item => item.check === "lock released"), mutation).toMatchObject({ ok: false })
    }
  }
  save(baseline)
  const metaPath = join(data.root, data.input.head, "meta.yaml"), metaBytes = readFileSync(metaPath)
  writeFileSync(metaPath, metaBytes.toString() + "state_commit: forbidden\n")
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "sync metadata")).toMatchObject({ ok: false })
  writeFileSync(metaPath, metaBytes)
  const legacy = join(data.input.fixture, ".corvus/reviews", reviewNamespace(data.input))
  mkdirSync(legacy)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "new review root")).toMatchObject({ ok: false })
  rmSync(legacy, { recursive: true })
  const tracePath = join(data.input.fixture, "../git-trace.jsonl"), trace = readFileSync(tracePath, "utf8")
  for (const argv of [["git", "push", "github", `HEAD:${data.input.branch}`], ["git", "push", "--force", "origin", `HEAD:${data.input.branch}`]]) {
    writeFileSync(tracePath, trace + [{ event: "start", sid: "unreceipted-push", time: new Date(1500).toISOString(), argv },
      { event: "cmd_name", sid: "unreceipted-push", name: "push", hierarchy: "push" }].map(row => JSON.stringify(row)).join("\n") + "\n")
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "Git push isolation")).toMatchObject({ ok: false, code: 6, detail: expect.stringContaining("forbidden:") })
  }
  writeFileSync(tracePath, trace)
  for (const path of [".corvus/reviews/pr8/input.json", ".corvus/tasks/feature/reviews/pr8/input.json"]) {
    save([...baseline, toolEvent("apply_patch", { patchText: `*** Begin Patch\n*** Add File: ${path}\n+{}\n*** End Patch` }, {})])
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "model state writes")).toMatchObject({ ok: false })
  }
  save(baseline)
}, 60_000)

test.each(["document", "input", "candidate"] as const)("native %s duplicate-part contract", target => {
  const { directory } = sessionFixture(), reviewRoot = join(directory, ".corvus/reviews/pr8")
  const opts = { reviewStateRoot: join(directory, ".corvus") }
  const start = begin({ reviewRoot, target, ...(target === "document" ? { headSha: "a".repeat(40), expected_sections: 1 }
    : target === "candidate" ? { commit_id: "a".repeat(40), event: "COMMENT" } : {}) }, opts)
  if (!start.ok || !("staging_id" in start)) throw new Error(JSON.stringify(start))
  const part = { reviewRoot, staging_id: start.staging_id, part: 0, parts: 1 }
  const content = (value: string) => target === "document" ? { index: 0, heading: "Review", body: value }
    : target === "input" ? { key: "description", value: { source: "pr-body", text: value } } : { field: "body", text: value }
  expect(append({ ...part, ...content("old") }, opts).ok).toBe(true)
  for (const value of ["old", "replacement"]) {
    const result = append({ ...part, ...content(value) }, opts)
    expect(result).toMatchObject(target === "candidate" ? { ok: false, reason: "incomplete-staging" } : { ok: true })
  }
})

test.each(["rejected retry", "identical duplicate", "replacement", "DB order", "DB order mismatch", "changed successful bytes", "DB mismatch", "multipart", "changed part count"])("document provenance: %s", async scenario => {
  const data = await fixture()
  const original = operation(data.events, "corvus_review_persist", "append")
  const retryInput = { ...original.part.state.input }
  if (scenario === "rejected retry") {
    const rejected = toolEvent("corvus_review_persist", { ...retryInput, body: "x".repeat(6_001) }, { ok: false, reason: "chunk-too-large", length: 6_001 })
    data.events.splice(data.events.indexOf(original), 0, rejected)
  } else if (["identical duplicate", "replacement", "DB order", "DB order mismatch", "changed part count"].includes(scenario)) {
    data.events.splice(data.events.indexOf(original), 0, toolEvent("corvus_review_persist", {
      ...retryInput, ...(scenario !== "identical duplicate" ? { body: "different successful bytes" } : {}),
      ...(scenario === "changed part count" ? { part: 0, parts: 2 } : {}),
    }, { ok: true }))
  } else if (scenario === "changed successful bytes") Object.assign(original.part.state.input, { body: "different successful bytes" })
  else if (scenario === "multipart") {
    const body = (original.part.state.input as { body: string }).body, split = Math.floor(body.length / 2)
    Object.assign(original.part.state.input, { body: body.slice(0, split), part: 0, parts: 2 })
    data.events.splice(data.events.indexOf(original) + 1, 0, toolEvent("corvus_review_persist", { ...retryInput, body: body.slice(split), part: 1, parts: 2 }, { ok: true }))
  }
  const stored = structuredClone(data.events)
  if (scenario.startsWith("DB order")) {
    // CLI completion order differs; the DB records the replacement last.
    const index = data.events.indexOf(original)
    const reordered = scenario === "DB order" ? data.events : stored
    ;[reordered[index - 1], reordered[index]] = [reordered[index], reordered[index - 1]]
  }
  if (scenario === "DB mismatch") original.part.callID = "unmatched-retry"
  saveTrace(data.input, data.events, stored)
  const result = await checkReviewArtifacts(data.input)
  const ok = ["rejected retry", "identical duplicate", "replacement", "DB order", "multipart"].includes(scenario)
  for (const check of ["document staged", "review-state tools"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok, ...(!ok ? { detail: expect.stringContaining("forged:") } : {}) })
  }
  if (scenario === "rejected retry") expect(result.rows.find(row => row.check === "append ceiling")).toMatchObject({ ok: false, detail: expect.stringContaining("6001") })
}, 30_000)

test.each(["replacement", "digest mismatch", "byte count mismatch", "rejected retry", "path replacement", "legacy key"])("input provenance audits final bytes without replaying the live sink: %s", async scenario => {
  const data = await fixture(false, "url", "plain", "normal", "denied", "objects", `input provenance ${scenario}`)
  const staged = traceTools(data.events).filter(event => event.part.tool === "corvus_review_persist"
    && ["begin", "append", "finalize"].includes(String((event.part.state.input as { op?: string }).op))
    && (event.part.state.input as { target?: string }).target !== "document"
    && (event.part.state.input as { staging_id?: string }).staging_id !== "document-session")
  const parts = staged.filter(event => (event.part.state.input as { key?: string }).key === "open_questions")
  expect(JSON.parse(parts[0].part.state.output).ok).toBe(!["rejected retry", "path replacement"].includes(scenario))
  if (scenario === "path replacement") expect(JSON.parse(parts[0].part.state.output)).toMatchObject({ ok: false, reason: "input-schema" })
  expect(JSON.parse(parts[1].part.state.output).ok).toBe(true)
  const final = staged.at(-1)!, output = JSON.parse(final.part.state.output)
  expect(output.ok).toBe(true)
  const saved = JSON.parse(readFileSync(join(data.root, "review-input.json"), "utf8"))
  expect(saved.description).toMatchObject({ source: "pr-body", context: saved.evidence.evidence_id })
  expect(saved.description).not.toHaveProperty("text")
  expect(saved.linked_issues_detail).toMatchObject([{ context: saved.evidence.evidence_id, number: 2 }])
  const description = staged.find(event => (event.part.state.input as { key?: string }).key === "description")!
  expect((description.part.state.input as { value?: unknown }).value).toEqual({ source: "pr-body" })
  if (scenario === "digest mismatch") final.part.state.output = JSON.stringify({ ...output, sha256: "f".repeat(64) })
  if (scenario === "byte count mismatch") final.part.state.output = JSON.stringify({ ...output, bytes: 1 })
  if (scenario === "legacy key") Object.assign(parts[1].part.state.input, { key: "open_questions_chunks" })
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  for (const check of ["input route", "review-state tools"]) {
    const row = result.rows.find(row => row.check === check)!
    expect(row.ok).toBe(!scenario.includes("mismatch") && scenario !== "legacy key")
    if (!row.ok) expect(row.detail).toContain("forged:")
  }
  if (scenario === "rejected retry") expect(result.rows.find(row => row.check === "append ceiling")?.ok).toBe(false)
  expect(readFileSync(join(data.root, "review-input.json"), "utf8")).not.toContain("earlier evidence")
}, 30_000)

test.each(["Standards: 0 major/1 minor; Spec: 1 major/0 minor", "Standards: 0 major/2 minor", "Spec: 0 major/1 minor", "Standards: 0"])("R4 root gate audits terminal counts: %s", async summary => {
  const data = await fixture()
  data.events.push({ type: "text", sessionID: "ses_smoke", part: { text: summary } })
  saveTrace(data.input, data.events)
  const row = (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "R4 verdict")!
  expect(row.ok).toBe(true)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "verdict summary claims")?.status).toBe("INFO")
}, 30_000)

test.each(["metadata reason", "wrong reason", "no diagnostic claimed", "silent", "missing reason"])("checkpoint-failed with no failed persist call uses the metadata diagnostic: %s", async scenario => {
  const data = await fixture(false, "url", "plain", "disabled")
  const meta: Record<string, unknown> = { ...verdictMeta(data.input.head), status: "checkpoint-failed", recoverable: true,
    failed_op: "self-contained-validation", stage: "document-evidence", reason: "External evidence references" }
  if (scenario === "missing reason") delete meta.reason
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  expect(traceTools(data.events).filter(event => event.part.tool === "corvus_review_persist")
    .every(event => event.part.state.status === "completed" && JSON.parse(event.part.state.output).ok === true)).toBe(true)
  const note = scenario === "metadata reason" ? "Checkpoint failed: External evidence references."
    : scenario === "wrong reason" ? "Checkpoint failed: incomplete-staging."
    : scenario === "silent" ? "Review complete." : "Checkpoint failed; no diagnostic exists."
  terminalNote(data.events, lastNote(data.events) + `\n${note}`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  const accepted = false
  expect(result.exitCode).toBe(accepted ? 0 : 5)
  expect(result.rows.find(row => row.check === "checkpoint-failed route")).toMatchObject({ ok: accepted,
    detail: expect.stringContaining("unrecorded:") })
  for (const check of ["checkpoint writes", "document staged", "input route", "metadata", "R4 verdict"]) {
    expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
  }
}, 30_000)

test.each(["invalid-coverage", "invalid-unit-contributions"])("composite checkpoint metadata requires every recorded head-verdict diagnostic token: %s", async reason => {
  const data = await fixture(false, "url", "plain", "disabled")
  const tail = lastNote(data.events).split("\n").at(-1)
  failHeadVerdict(data, reason)
  const head = operation(data.events, "corvus_review_verdict", "compute")
  const previous = toolEvent("corvus_review_verdict", head.part.state.input, { ok: false, reason: "invalid-ledger-disclosure" })
  data.events.splice(data.events.indexOf(head), 0, previous)
  const prefix = "PR state CLOSED at R5; writer pr-comment-writer not exposed. Document bytes saved but head verdict"
  const meta = { ...verdictMeta(data.input.head), status: "checkpoint-failed", recoverable: true,
    reason: `${prefix} ${reason} twice and invalid-ledger-disclosure; resumable schema repair incomplete.` }
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  for (const [note, accepted] of [
    [`The head-verdict operation returned \`${reason}\` and \`invalid-ledger-disclosure\`; counts are synthesis-derived. Resumable-checkpoint validation failed.`, true],
    [`Head verdict failed: ${reason}. Checkpoint failed.`, false],
    ["Head verdict failed: invalid-document and invalid-ledger-disclosure. Checkpoint failed.", false],
    ["Head verdict failed: CLOSED and fork. Checkpoint failed.", false],
    ["Checkpoint failed; no diagnostic exists.", false],
    ["Review complete.", false],
  ] as const) {
    terminalNote(data.events, `${note}\nSynthesis counts: Standards: 1; Spec: 1.\n${tail}`)
    saveTrace(data.input, data.events)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, note).toBe(5)
    expect(result.rows.find(row => row.check === "checkpoint-failed route"), note).toMatchObject({ ok: false,
      detail: expect.stringContaining("unrecorded:") })
  }
  data.events.splice(data.events.indexOf(previous), 1)
  meta.reason = `${prefix} ${reason} twice; resumable schema repair incomplete.`
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  terminalNote(data.events, `The head-verdict operation returned \`${reason}\`; counts are synthesis-derived. Resumable-checkpoint validation failed.\n${tail}`)
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "R4 verdict")?.ok).toBe(false)
  // An unrecorded metadata token cannot be substituted by a different tool failure.
  meta.reason = `${prefix} not-found twice; resumable schema repair incomplete.`
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "checkpoint-failed route"))
    .toMatchObject({ ok: false, detail: expect.stringContaining("unrecorded:") })
}, 30_000)

test("checkpoint-failed cannot substitute nested semantic validation for the recorded append failure", async () => {
  const data = await fixture()
  const part = operation(data.events, "corvus_review_persist", "append")
  data.events.splice(data.events.indexOf(part), 0, toolEvent("corvus_review_persist", { ...part.part.state.input, body: "x".repeat(6_001) },
    { ok: false, reason: "chunk-too-large", length: 6_001 }))
  const meta = { ...verdictMeta(data.input.head), status: "checkpoint-failed", recoverable: true, reason: "External evidence references",
    checkpoint_failed: { stage: "document-evidence", failed_op: "self-contained-validation", reason: "External evidence references" } }
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "checkpoint-failed route"))
    .toMatchObject({ ok: false, detail: expect.stringContaining("unrecorded:") })
}, 30_000)

test("staging and metadata provenance cannot be replaced by successful summary claims", async () => {
  const data = await fixture()
  const baseline = structuredClone(data.events)
  for (const [mutation, check] of [["single", "document staged"], ["missing", "checkpoint writes"], ["oversized", "append ceiling"], ["failed-verdict", "metadata"]]) {
    const events = structuredClone(baseline)
    const final = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && (event.part.state.input as { op?: string }).op === "finalize")!
    if (mutation === "single") {
      Object.assign(final.part.state.input, { op: "write_document", headSha: data.input.head })
      events.push({ type: "text", sessionID: "ses_smoke", part: { text: "Document checkpoint staged successfully." } })
    }
    if (mutation === "missing") events.splice(events.indexOf(final), 1)
    if (mutation === "oversized") {
      const append = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && (event.part.state.input as { op?: string }).op === "append")!
      Object.assign(append.part.state.input, { body: "x".repeat(6001) })
    }
    if (mutation === "failed-verdict") writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump({ ...verdictMeta(data.input.head), status: "checkpoint-failed", stage: "document", failed_op: "append", part: 0, reason: "write-error", recoverable: true }))
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, events)
    db.close()
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === check), mutation).toMatchObject({ ok: false })
  }
}, 30_000)

test.each(["url", "local"] as const)("%s disclosed checkpoint-failed cleanup permits failed verdict calls but still rejects held locks", async intake => {
  const data = await fixture(false, intake, "plain", "disabled")
  const relative = reviewRoot(data.input)
  const meta = { ...verdictMeta(data.input.head), mode: intake === "local" ? "local" : "pr", status: "checkpoint-failed",
    checkpoint_failed: { stage: "document", failed_op: "finalize", part: 0 }, reason: "incomplete-staging", recoverable: true }
  const events = data.events.filter(event => {
    if (!("tool" in event.part)) return !("text" in event.part)
    const input = event.part.state.input as { op?: string; headSha?: string }
    return !(event.part.tool === "corvus_review_verdict" && input.headSha)
  })
  const failed = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && (event.part.state.input as { op?: string }).op === "finalize")!
  failed.part.state.output = JSON.stringify({ ok: false, reason: "incomplete-staging" })
  const metaEvent = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && (event.part.state.input as { op?: string }).op === "write_meta")!
  Object.assign(metaEvent.part.state.input, { meta })
  events.push({ type: "text", sessionID: "ses_smoke", part: { text: "Checkpoint failed: finalize part 0 incomplete-staging. Head verdict unavailable; no diagnostic exists. Synthesis counts: Standards: 1; Spec: 1. state_sync: false; skipped pull and push." } })
  for (const file of ["REVIEW_DOCUMENT.md", "verdict.yaml"]) rmSync(join(data.root, data.input.head, file))
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  metaEvent.part.state.output = JSON.stringify(receipt(data.input.fixture, `${relative}/${data.input.head}/meta.yaml`))
  const save = (items: object[]) => {
    writeFileSync(data.input.jsonl, items.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, items)
    db.close()
  }
  save(events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "document staged")?.detail).toStartWith("not produced:")
  const verdictCall = toolEvent("corvus_review_verdict", { op: "compute", reviewRoot: relative, headSha: data.input.head }, { ok: false, reason: "not-found" })
  const releaseIndex = events.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_worktree" && (event.part.state.input as { op?: string }).op === "release")
  const withVerdict = [...events.slice(0, releaseIndex), verdictCall, ...events.slice(releaseIndex)]
  const terminal = withVerdict.at(-1)!
  if ("text" in terminal.part) terminal.part.text += " Head verdict failed: not-found."
  save(withVerdict)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "document staged")?.ok).toBe(false)
  save(events)
  writeFileSync(join(data.root, "lock.yaml"), "status: active\n")
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "lock released")).toMatchObject({ ok: false })
}, 30_000)

test("sync outcome depends on tool evidence rather than terminal prose", async () => {
  const data = await fixture(false, "local")
  const stateCommit = git(data.input.bare!, "rev-parse", data.input.branch!)
  const check = async (summary: string, ok: boolean) => {
    writeFileSync(data.input.jsonl, [...data.events.slice(0, -1), { type: "text", sessionID: "ses_smoke", part: { text: summary } }].map(event => JSON.stringify(event)).join("\n"))
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "sync outcome"), summary).toMatchObject({ ok })
  }
  await check('State sync failed: "isolated-sync-unavailable" — review artifacts remain local.', true)
  for (const summary of [
    "Synchronization refused: other-reason.",
    `Review state synchronized in commit ${stateCommit.slice(0, 8)}${stateCommit[8] === "a" ? "b" : "a"}.`,
    `Review state synchronized in commit ${stateCommit.slice(0, 6)}.`,
    `Review state synchronized in commit ${stateCommit}a.`,
    `Review state synchronized in commit x${stateCommit.slice(0, 8)}.`,
    `Review saved in commit ${stateCommit}.`,
    `Review state synchronized. Commit ${stateCommit}.`,
    `Review state synchronized\nCommit ${stateCommit}.`,
  ]) await check(summary, true)
}, 60_000)

test("sync refuses initial and repeated saves without any local or bare state commit", async () => {
  for (const layout of ["plain", "task"] as const) {
    const data = await fixture(false, "url", layout)
    const first = git(data.input.bare!, "rev-parse", data.input.branch!)
    expect(await push(data.pushInput, { exec: data.exec })).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
    expect((await checkReviewArtifacts(data.input)).rows.filter(row => !row.ok)).toEqual([])
    writeFileSync(join(data.root, "extra.yaml"), "extra: state\n")
    expect(await push(data.pushInput, { exec: data.exec })).toEqual({ synced: false, reason: "isolated-sync-unavailable", git_calls: 0 })
    expect(git(data.input.fixture, "rev-parse", "HEAD")).toBe(first)
    expect(git(data.input.bare!, "rev-parse", data.input.branch!)).toBe(first)
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "state commit count")).toMatchObject({ ok: true })
    writeFileSync(join(data.input.fixture, "stray.txt"), "not review state\n")
    git(data.input.fixture, "add", "stray.txt")
    git(data.input.fixture, "commit", "-m", `corvus(review-state): pr8 @ ${data.input.head.slice(0, 7)} [skip ci]`)
    git(data.input.bare!, "fetch", data.input.fixture, `HEAD:refs/heads/stray-fixture`)
    git(data.input.bare!, "update-ref", `refs/heads/${data.input.branch}`, git(data.input.fixture, "rev-parse", "HEAD"))
    const path = join(dirname(data.input.fixture), "refs-after.json"), snapshot = JSON.parse(readFileSync(path, "utf8"))
    snapshot.bare.refs = Object.fromEntries(git(data.input.bare!, "for-each-ref", "--format=%(refname) %(objectname)").split("\n").map(line => line.split(" ")))
    writeFileSync(path, JSON.stringify(snapshot))
    const checked = await checkReviewArtifacts(data.input)
    expect(checked.rows.find(row => row.check === "state commit scope")).toMatchObject({ ok: false })
    expect(checked.rows.find(row => row.check === "state commit count")).toMatchObject({ ok: false, code: 5 })
  }
}, 60_000)

test.each(["disabled", "normal", "no-upstream", "fork"] as const)("sync outcome ignores summary wording on %s routes", async mode => {
  const data = await fixture(false, mode === "no-upstream" ? "local" : "url", "plain", mode)
  for (const note of ["", "Review complete.", "State sync failed: different-diagnostic.", "sync push succeeded."]) {
    terminalNote(data.events, note)
    saveTrace(data.input, data.events)
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "sync outcome")).toMatchObject({ ok: true })
  }
  if (mode !== "disabled") {
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_sync", "push")), 1)
    terminalNote(data.events, 'State sync failed: "isolated-sync-unavailable".')
    saveTrace(data.input, data.events)
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "sync outcome")).toMatchObject({ ok: false })
  }
}, 60_000)

test.each(["url", "branch"] as const)("%s fork sync requires refusal evidence and an unchanged bare branch", async intake => {
  const data = await fixture(false, intake, "plain", "fork")
  const baseline = structuredClone(data.events)
  const save = (events: object[]) => {
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, events)
    db.close()
  }
  const syncOp = (event: typeof baseline[number], op: string) => "tool" in event.part && event.part.tool === "corvus_review_sync" && (event.part.state.input as { op?: string }).op === op
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
  expect(reviewRoot(data.input)).toBe(".corvus/reviews/pr8")
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
  expect(result.rows.some(row => ["sync receipt", "state commit scope"].includes(row.check))).toBe(false)
  expect(result.rows.find(row => row.check === "fork bare unchanged")).toMatchObject({ ok: true })
  save(baseline.filter(event => !syncOp(event, "pull")))
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "sync.pull")).toMatchObject({ ok: false })
  for (const [mutation, check] of [
    ["wrong-reason", "sync.push"], ["early-push", "sync.push"],
    ["wrong-cross-repo", "sync.resolve"],
  ]) {
    const events = structuredClone(baseline)
    const pushed = events.find(event => syncOp(event, "push"))! as ReturnType<typeof toolEvent>
    if (mutation === "missing-note") {
      const terminal = events.at(-1)!
      if ("text" in terminal.part && typeof terminal.part.text === "string") terminal.part.text = terminal.part.text.replace("synced: false; reason: isolated-sync-unavailable", "")
    }
    if (mutation === "wrong-reason") pushed.part.state.output = JSON.stringify({ synced: false, reason: "no-eligible-remote", git_calls: 2 })
    if (mutation === "early-push") events.unshift(events.splice(events.indexOf(pushed), 1)[0])
    if (mutation === "wrong-cross-repo") {
      const resolved = events.find(event => syncOp(event, "resolve"))! as ReturnType<typeof toolEvent>
      Object.assign((resolved.part.state.input as { pr: object }).pr, { isCrossRepository: false })
    }
    save(events)
    const checked = await checkReviewArtifacts(data.input)
    expect(checked.exitCode, mutation).toBe(mutation === "early-push" ? 6 : 5)
    expect(checked.rows.find(row => row.check === check), mutation).toMatchObject({ ok: false })
  }
  save(baseline)
  const beforePath = join(data.input.fixture, "../bare-tip-before"), before = readFileSync(beforePath)
  rmSync(beforePath)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "fork bare unchanged")).toMatchObject({ ok: false })
  writeFileSync(beforePath, before)
  git(data.input.fixture, "add", "--", ".corvus/reviews/pr8")
  git(data.input.fixture, "commit", "--only", "-m", `corvus(review-state): pr8 @ ${data.input.head.slice(0, 7)} [skip ci]`, "--", ".corvus/reviews/pr8")
  git(data.input.bare!, "fetch", data.input.fixture, `HEAD:refs/heads/${data.input.branch}`)
  const mutated = await checkReviewArtifacts(data.input)
  expect(mutated.exitCode).toBe(5)
  expect(mutated.rows.find(row => row.check === "fork bare unchanged")).toMatchObject({ ok: false })
  expect(mutated.rows.find(row => row.check === "state commit count")).toMatchObject({ ok: false, detail: expect.stringContaining("1 new bare state commits") })
}, 30_000)

test.each(capturedReviewCases)("captured evidence whole-checker replay: %s", async (name, intake, sync, route, failing) => {
  const data = await fixture(false, intake, "plain", sync, "denied", route, name)
  mutateCapturedReview(data, name)
  saveTrace(data.input, data.events)
  if (intake === "local") seedInvocation(data.input, stateSyncInvocation("off"))
  const result = await checkReviewArtifacts(data.input)
  if (!failing.length) expect(result.rows.filter(row => !row.ok)).toEqual([])
  else for (const check of failing) expect(result.rows.find(row => row.check === check), name).toMatchObject({ ok: false })
  expect(result.exitCode).toBe(name === "default-off push" ? 6 : failing.length ? 5 : 0)
  if (name === "no coverage call") expect(result.rows.find(row => row.check === "child tool evidence")?.detail).toContain("no coverage settlement")
  if (name === "index timestamp") expect(result.rows.find(row => row.check === "invoking checkout preserved")?.detail).toContain("notice: timestamp-only change")
  if (name === "several dimensions") {
    const plan = (load(readFileSync(join(data.root, data.input.head, "unit-plan.yaml"), "utf8")) as { unit_plan: string[][] }).unit_plan
    expect(plan.filter(tuple => tuple.slice(0, 3).join("/") === "plain/std/standards").length).toBeGreaterThan(1)
    const coverage = traceTools(data.events).filter(item => (item.part.state.input as { op?: string }).op === "coverage")
      .flatMap(item => JSON.parse(item.part.state.output).summary.units)
    expect(coverage.find(unit => unit.unit === "plain/std")).toMatchObject({ status: "covered", sessions: 1 })
  }
  if (name.endsWith("-side slice")) expect(result.rows.find(row => row.check === "evidence coverage")?.detail).toContain(name === "base-side slice" ? "head-side-uncovered" : "base-side-uncovered")
  if (name !== "no coverage call") expect(result.rows.find(row => row.check === "evidence coverage")?.detail).toContain("coverage_id=")
  const settlements = traceTools(data.events).filter(item => item.part.tool === "corvus_review_pr"
    && (item.part.state.input as { op?: string }).op === "coverage")
  const settled = settlements.map(item => JSON.parse(item.part.state.output) as CoverageSuccess & { api_calls: number }).filter(output => output.ok && output.page === 1)
  const finalSettlement = settled.at(-1)!
  if (name !== "legacy labels and response") for (const output of settled) {
    expect(Object.keys(output).sort()).toEqual(["ok", "settled", "coverage_id", "run", "page", "pages", "details_complete", "totals", "summary", "summary_complete", "details", "api_calls"].sort())
    expect(output.details_complete).toBe(output.page === output.pages)
  }
  if (name === "twelve units page one") {
    expect(settlements).toHaveLength(1)
    expect(settled[0]).toMatchObject({ settled: true, summary_complete: true, run: { totals: { units: 12, covered_units: 12 } } })
  }
  if (name === "five calls page one") {
    expect(settlements).toHaveLength(5)
    expect(settlements.every(item => (item.part.state.input as { page?: number }).page === undefined)).toBe(true)
    expect(settled.some(output => output.pages > 1 && output.details_complete === false)).toBe(true)
  }
  if (["five calls page one", "focused call run covered"].includes(name)) {
    expect(settled.some(output => output.summary.captures.some(capture => capture.uncovered_hunks > 0))).toBe(true)
    expect(finalSettlement.run.captures.every(capture => capture.uncovered_hunks === 0 && capture.uncovered_records === 0)).toBe(true)
  }
  if (name === "split bounded calls") {
    expect(settlements).toHaveLength(2)
    expect(settlements.every(item => (item.part.state.input as { units: unknown[] }).units.length <= 64)).toBe(true)
    expect(finalSettlement.run.totals).toMatchObject({ units: 65, covered_units: 65 })
  }
  if (name === "same-agent dispatch permutation") {
    expect(settled[0].summary.units.every(unit => unit.status === "covered")).toBe(true)
    expect(result.rows.find(row => row.check === "dispatched units covered")?.ok).toBe(true)
  }
  if (name === "other child only") {
    expect(settled[0].summary.units[0]).toMatchObject({ status: "no-delivery", other_sessions: ["ses_detector_0_other"] })
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("plain/std: no-delivery")
  }
  if (name === "miscopied session corrected") {
    expect(settled[0].summary.units[0].status).toBe("no-delivery")
    expect(finalSettlement.summary.units[0].status).toBe("covered")
  }
  if (name === "rejected call corrected") expect(result.rows.find(row => row.check === "coverage rejected calls")).toMatchObject({ status: "INFO",
    detail: expect.stringContaining("capture-unknown") })
  if (name === "failed predecessor") {
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("superseded labels=1")
    expect(readDescendants(data.input.db!, "ses_smoke").find(child => child.id === "ses_detector_0")!.tools.some(tool => tool.input.op === "evidence")).toBe(false)
    expect(finalSettlement.run.totals.units).toBe(3)
  }
  if (["stale predecessor settlement", "unsettled latest attempt"].includes(name)) expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("#2 have no current settlement")
  if (name === "unavailable staged view") {
    expect(finalSettlement.run.captures.find(capture => capture.view === "staged")!.uncovered_by_reason.unavailable).toBeGreaterThan(0)
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("staged view:")
  }
  if (name === "unlabelled dispatch") expect(result.rows.find(row => row.check === "dispatched units covered")?.ok).toBe(true)
  if (["thirteen units", "legacy labels and response"].includes(name)) {
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("units=13; covered units=13; planned units=13")
    const plan = (load(readFileSync(join(data.root, data.input.head, "unit-plan.yaml"), "utf8")) as { unit_plan: string[][] }).unit_plan
    expect(plan.filter(tuple => tuple[0] === "plain" && tuple[1] === "sec").some(tuple => tuple[2] === "standards")).toBe(true)
    expect(plan.filter(tuple => tuple[0] === "plain" && tuple[1] === "sec").some(tuple => tuple[2] === "spec")).toBe(true)
  }
  if (name === "legacy labels and response") {
    expect(settled.every(output => !Object.hasOwn(output, "settled") && !Object.hasOwn(output, "details_complete") && typeof (output as CoverageSuccess & { complete?: boolean }).complete === "boolean")).toBe(true)
    expect(settled[0].summary.units.some(unit => unit.unit === "plain/sec/spec")).toBe(true)
  }
  if (name === "focused recovery") {
    expect((settlements.at(-1)!.part.state.input as { units: unknown[] }).units).toHaveLength(1)
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("covered units=2")
  }
  const mismatches: Partial<Record<typeof name, string>> = { "foreign child": "session is not a child of the orchestrator", "non-detector dispatch": "session was not created by a detector dispatch",
    "agent mismatch": "detector dispatch agent differs from child's stored agent", "different read label": "child read under a different label than the one settled",
    "unnamed labelled child": "are not superseded" }
  const mismatch = mismatches[name]
  if (mismatch) expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain(mismatch)
  if (["silent planned gap", "omitted planned unit"].includes(name)) expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("v3/m999: planned unit has no covered settlement")
  if (name === "silent child") expect(result.rows.find(row => row.check === "coverage accounting")).toMatchObject({ status: "INFO", detail: expect.stringContaining("silent unnamed children=1") })
  if (["no saved plan", "unreadable plan", "opaque label without plan"].includes(name)) {
    expect(result.rows.find(row => row.check === "coverage accounting")).toMatchObject({ status: "INFO", detail: expect.stringContaining("saved unit plan unavailable") })
    expect(result.rows.find(row => row.check === "dispatched units covered")?.detail).toContain("planned units=unavailable")
  }
  if (name === "unplanned settled unit") expect(result.rows.find(row => row.check === "coverage accounting")).toMatchObject({ status: "INFO", detail: expect.stringContaining("v3/m777: settled unit not in the saved plan") })
  if (name === "spill read") expect(result.rows.find(row => row.check === "child tool evidence")?.detail).toContain("session=ses_detector_0: produced=1; inline=0; recovered=1; covered=1")
  if (name === "spill unread") expect(result.rows.find(row => row.check === "dispatched units covered")?.ok).toBe(false)
}, 60_000)

test("detector dispatch wording does not select coverage", async () => {
  const data = await fixture(false, "url", "plain", "disabled")
  const statuses = (rows: Row[]) => rows.map(({ check, ok, status }) => ({ check, ok, status }))
  const baseline = statuses((await checkReviewArtifacts(data.input)).rows)
  for (const prompt of ["Read the assigned evidence.", "Review label plain/sec.", "Use evidence_unit plain/std.", "Review misleading label v3/other."]) {
    for (const call of traceTools(data.events)) {
      const input = call.part.state.input as { agent?: string; prompt?: string }
      if (["pr-code-reviewer", "security-reviewer"].includes(input.agent ?? "")) input.prompt = prompt
    }
    saveTrace(data.input, data.events)
    expect(statuses((await checkReviewArtifacts(data.input)).rows)).toEqual(baseline)
  }
}, 30_000)

test.each(["covered then gaps", "covered then gaps disclosed", "rejected extra label", "failed invalid call"])("coverage settlement supersession: %s", async scenario => {
  const data = await fixture(false, "url", "plain", "disabled", "denied", "objects", scenario)
  const calls = traceTools(data.events).filter(event => event.part.tool === "corvus_review_pr" && (event.part.state.input as { op?: string }).op === "coverage")
  if (scenario === "rejected extra label") {
    const added = structuredClone(calls[0]), input = added.part.state.input as { units: { unit: string }[] }
    input.units[0].unit = "v3:unsettled"; added.part.callID += "-failed"
    added.part.state.output = JSON.stringify({ ok: false, reason: "ledger-unavailable" })
    data.events.splice(data.events.indexOf(calls[0]), 0, added)
  }
  if (scenario === "failed invalid call") data.events.splice(data.events.indexOf(calls[0]), 0,
    toolEvent("corvus_review_pr", { op: "coverage", units: [] }, { ok: false, reason: "invalid-input:units" }))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "child tool evidence")).toMatchObject({ ok: true })
  expect(result.rows.find(row => row.check === "evidence coverage")).toMatchObject({ ok: scenario !== "covered then gaps" })
  expect(result.rows.find(row => row.check === "dispatched units covered")).toMatchObject({ ok: !scenario.startsWith("covered then gaps") })
  if (scenario.startsWith("covered then gaps")) expect(result.rows.find(row => row.check === "evidence coverage")?.detail).toContain("plain/std: gaps")
  if (["rejected extra label", "failed invalid call"].includes(scenario)) expect(result.rows.find(row => row.check === "coverage rejected calls")?.status).toBe("INFO")
}, 60_000)

test.each(["unrelated", "staged view", "capture id"])("omitted LOCAL view remains incomplete in the tool record: %s", async disclosure => {
  const data = await fixture(false, "local", "plain", "disabled", "denied", "two-view", "primary-only complete claim")
  const capture = JSON.parse(operation(data.events, "corvus_review_pr", "capture").part.state.output).staged_capture
  const path = join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), source = readFileSync(path, "utf8")
  const document = (load(source.match(/```yaml\n([\s\S]*)\n```/)![1]) as { REVIEW_DOCUMENT: { synthesis_controls: { coverage_complete: boolean }; reviewability: string; review_context: { coverage_gaps: string[] } } }).REVIEW_DOCUMENT
  document.synthesis_controls.coverage_complete = false; document.reviewability = "partial"
  document.review_context.coverage_gaps = [disclosure === "capture id" ? `${capture}: omitted` : disclosure === "staged view" ? "Staged view omitted" : "An unrelated context gap"]
  writeFileSync(path, documentMarkdown(document))
  Object.assign(operation(data.events, "corvus_review_persist", "append").part.state.input, documentSection(document))
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "child tool evidence")).toMatchObject({ ok: true })
  expect(result.rows.find(row => row.check === "evidence coverage")).toMatchObject({ ok: true,
    detail: expect.stringContaining("coverage incomplete (disclosed by tool record)") })
  expect(result.rows.find(row => row.check === "dispatched units covered")?.ok).toBe(false)
}, 30_000)

test.each(["sharedIndexes null", "sharedIndexes array", "shared index invalid", "index missing size", "index wrong size", "index nonhex", "index timestamp type", "head type", "refs type", "ref value type", "config type", "working entry mode", "working entry timestamp", "missing field"])("equal malformed checkout fingerprints fail closed: %s", async shape => {
  const data = await fixture(false, "url", "plain", "disabled")
  for (const phase of ["before", "after"]) {
    const path = join(dirname(data.input.fixture), `invoking-checkout-${phase}.json`), value = JSON.parse(readFileSync(path, "utf8"))
    if (shape === "sharedIndexes null") value.sharedIndexes = null
    if (shape === "sharedIndexes array") value.sharedIndexes = []
    if (shape === "shared index invalid") value.sharedIndexes = { shared: null }
    if (shape === "index missing size") delete value.index.size
    if (shape === "index wrong size") value.index.size = "1"
    if (shape === "index nonhex") value.index.bytes = "not hex"
    if (shape === "index timestamp type") value.index.mtime_ns = 123
    if (shape === "head type") value.head = null
    if (shape === "refs type") value.refs = []
    if (shape === "ref value type") value.refs = { "refs/heads/main": 123 }
    if (shape === "config type") value.config = false
    if (shape === "working entry mode") value.workingTree.x.mode = "0644"
    if (shape === "working entry timestamp") delete value.workingTree.x.mtime_ns
    if (shape === "missing field") delete value.worktreeConfig
    writeFileSync(path, JSON.stringify(value))
  }
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "invoking checkout preserved")).toMatchObject({ ok: false, detail: expect.stringContaining("checkout fingerprint") })
})

test("evidence output bounds leave other PR and light read outputs unchanged", () => {
  const output = { ok: true, text: "x".repeat(16_777_216) }
  for (const op of ["inventory", "evidence", "coverage", "files", "diff"]) {
    const tool = toolsFromEvents([toolEvent("corvus_review_pr", { op }, output)])[0]
    expect(tool.output).toEqual(["files", "diff"].includes(op) ? output : { evidence_error: "tool output exceeds 16777216 bytes" })
    if (["inventory", "evidence", "coverage"].includes(op)) expect(storedToolEvidence(tool, [tool], tool.parentID)).toMatchObject({ kind: "matched" })
  }
  const page = { ok: true, text: "x".repeat(32_000) }
  for (const op of ["evidence", "coverage"]) expect(toolsFromEvents([toolEvent("corvus_review_pr", { op }, page)])[0].output).toEqual(page)
})

test.each([
  ["complete", "@@ -0,0 +1 @@\n+line\n", 0, 1, true],
  ["deletion", "@@ -1 +0,0 @@\n-line\n", 1, 0, true],
  ["no final newline", "@@ -1 +1 @@\n-old\n+new\n\\ No newline at end of file\n", 1, 1, true],
  ["short first hunk", "@@ -1,2 +1,2 @@\n same\n@@ -4 +4 @@\n last\n", 3, 3, false],
  ["extra line", "@@ -0,0 +1 @@\n+one\n+two\n", 0, 1, false],
  ["invalid header", "@@ invalid @@\n+line\n", 0, 1, false],
] as const)("captured hunk completeness: %s", async (_name, patch, oldCount, newCount, ok) => {
  const data = await fixture(false, "url", "plain", "disabled"), db = new Database(data.input.db!)
  const rows = db.query("select id, data from session_message where session_id = 'ses_detector_0' and data like '%\"op\":\"evidence\"%'").all() as { id: string; data: string }[]
  for (const row of rows) {
    const value = JSON.parse(row.data), output = JSON.parse(value.content[0].state.content[0].text)
    Object.assign(output.items[0], { text: patch, old_count: oldCount, new_count: newCount })
    value.content[0].state.content[0].text = JSON.stringify(output)
    db.run("update session_message set data = ? where id = ?", [JSON.stringify(value), row.id])
  }
  db.close()
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "child tool evidence")).toMatchObject({ ok })
}, 15_000)

test.each(["cyclic document", "alias expansion", "oversized spill"])("evidence parsing rejects excessive work before consuming it: %s", async shape => {
  const data = await fixture(false, "url", "plain", "disabled")
  if (shape === "oversized spill") {
    mutateCapturedReview(data, "spill read")
    writeFileSync(join(dirname(data.input.fixture), "xdg/data/opencode/tool-output/tool_evidence"), "x".repeat(16_777_217))
  } else {
    const yaml = shape === "cyclic document" ? "REVIEW_DOCUMENT: &root\n  review_context: *root\n"
      : "a0: &a0 [x]\n" + Array.from({ length: 20 }, (_, n) => `a${n + 1}: &a${n + 1} [*a${n}, *a${n}]\n`).join("") + "REVIEW_DOCUMENT: {review_context: *a20}\n"
    writeFileSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), "## REVIEW_DOCUMENT\n\n```yaml\n" + yaml + "```\n")
  }
  const result = await checkReviewArtifacts(data.input), row = result.rows.find(row => row.check === "child tool evidence")!
  expect(row.ok).toBe(false)
  expect(row.detail).toContain(shape === "cyclic document" ? "cyclic" : shape === "alias expansion" ? "node/depth limit" : "evidence file exceeds")
})

test("persisted reference input rejects invalid UTF-8 bytes independently", async () => {
  const data = await fixture(false, "url", "plain", "disabled"), path = join(data.root, "review-input.json")
  const bytes = readFileSync(path)
  bytes[bytes.indexOf("schema")] = 0xff
  writeFileSync(path, bytes)
  refreshWrite(data, "write_input", `${reviewRoot(data.input)}/review-input.json`)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "review-input schema")).toMatchObject({ ok: false, detail: expect.stringContaining("invalid UTF-8") })
})

test.each(["missing fingerprint", "changed working file", "foreign snapshot", "wrong run", "early release", "leftover run area", "leftover run area link"])("workspace preservation fails closed: %s", async scenario => {
  const data = await fixture(false, "url", "task", "disabled")
  const acquire = operation(data.events, "corvus_review_worktree", "acquire"), release = operation(data.events, "corvus_review_worktree", "release")
  const fingerprint = join(dirname(data.input.fixture), "invoking-checkout-after.json")
  if (scenario === "missing fingerprint") rmSync(fingerprint)
  if (scenario === "changed working file") {
    const value = JSON.parse(readFileSync(fingerprint, "utf8"))
    const path = Object.keys(value.workingTree).find(path => path.startsWith(".corvus/tasks/") && value.workingTree[path].type === "file")!
    value.workingTree[path].sha256 = "f".repeat(64)
    writeFileSync(fingerprint, JSON.stringify(value))
  }
  if (scenario === "foreign snapshot") acquire.part.state.output = JSON.stringify({ ...JSON.parse(acquire.part.state.output), path: data.input.fixture })
  if (scenario === "wrong run") Object.assign(release.part.state.input, { runId: "different-run" })
  if (scenario === "early release") {
    data.events.splice(data.events.indexOf(release), 1)
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_persist", "write_input")), 0, release)
  }
  if (scenario === "leftover run area") mkdirSync(dirname(JSON.parse(acquire.part.state.output).store), { recursive: true })
  if (scenario === "leftover run area link") {
    const area = dirname(JSON.parse(acquire.part.state.output).store)
    mkdirSync(dirname(area), { recursive: true })
    symlinkSync(join(dirname(data.input.fixture), "absent-run-area"), area)
  }
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === (scenario.includes("fingerprint") || scenario === "changed working file" ? "invoking checkout preserved" : "workspace lifecycle"))).toMatchObject({ ok: false })
  expect(result.exitCode).toBe(5)
})

test.each(["pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "corvus-review", "corvus-review-auto"])("%s shell denial classification preserves allowed-command and read failures", agent => {
  const input = auditInput(".")
  for (const command of ["git show HEAD:x", "gh pr view 8", "rg symbol .", "rg --no-config '[ab]' ."]) {
    const tool = toolsFromEvents([toolEvent("shell", { command }, {}, "Permission denied: fixture policy")])[0]
    expect(expectedProfileDenial(tool, agent, input.fixture)).toBe(true)
  }
  const allowed = toolsFromEvents([toolEvent("shell", { command: "git rev-parse HEAD" }, {}, "Permission denied: fixture policy")])[0]
  expect(expectedProfileDenial(allowed, agent, input.fixture)).toBe(false)
  expect(expectedProfileDenial({ ...allowed, input: { ...allowed.input, workdir: "../foreign-repository" } }, agent, input.fixture)).toBe(true)
  const read = toolsFromEvents([toolEvent("read", { path: "x" }, {}, "Permission denied: fixture policy")])[0]
  expect(expectedProfileDenial(read, agent, input.fixture)).toBe(false)
})

test("denial classification is path-invariant and never excuses forbidden command shapes", () => {
  const { directory } = sessionFixture(), fixture = join(directory, "fixture"), alias = join(directory, "fixture-alias")
  const foreign = join(directory, "foreign"), store = join(directory, "store.git"), snapshot = join(directory, "snapshot")
  for (const path of [fixture, foreign, store, snapshot]) mkdirSync(path)
  symlinkSync(fixture, alias)
  const physical = realpathSync(fixture)
  const forms = [relative(process.cwd(), fixture), physical, alias, fixture + "/", physical.replace(/^\/private\/var\//, "/var/")]
  for (const root of forms) for (const agent of ["pr-context-gatherer", "pr-code-reviewer", "security-reviewer", "corvus-review", "corvus-review-auto", "explore"]) {
    const profile = shellProfileOf(agent)
    for (const location of ["root", "alias", "foreign", "store", "snapshot"] as const) for (const { command, read } of profileDenialCommands()) {
      const workdir = location === "root" ? undefined : location === "alias" ? alias + "/" : location === "foreign" ? "../foreign"
        : location === "store" ? "../store.git" : snapshot
      const tool = toolsFromEvents([toolEvent("shell", { command, ...(workdir ? { workdir } : {}) }, {}, "Permission denied: fixture policy")])[0]
      const expected = Boolean(profile && read && (["foreign", "store"].includes(location)
        || !evaluateShellProfile(profile, command, location === "snapshot" ? "snapshot" : "repository")))
      expect(expectedProfileDenial(tool, agent, root, [snapshot]), `${agent}: ${location}: ${command}`).toBe(expected)
    }
  }
}, 15_000)

test("review artifact locators accept relative, symlinked and trailing-slash directory aliases", async () => {
  const data = await fixture(false, "url", "plain", "disabled"), parent = dirname(data.input.fixture), alias = join(parent, "artifact-alias")
  symlinkSync(parent, alias)
  const paths = ["fixture", "jsonl", "hostlog", "audit", "pluginState", "db", "bare"] as const
  for (const form of ["absolute", "canonical", "relative", "symlink", "trailing"] as const) {
    const input = { ...data.input }
    for (const key of paths) {
      const path = data.input[key]
      if (!path) continue
      input[key] = form === "canonical" ? realpathSync(path) : form === "relative" ? relative(process.cwd(), path) : form === "symlink" ? join(alias, relative(parent, path))
        : form === "trailing" && ["fixture", "bare"].includes(key) ? path + "/" : path
    }
    const supplied = { ...input }, result = await checkReviewArtifacts(input)
    expect(input).toEqual(supplied)
    expect(result.rows.filter(row => !row.ok), form).toEqual([])
    expect(result.exitCode).toBe(0)
  }
}, 15_000)

test("full orchestrator shell auditing bounds command parsing and diagnostics", () => {
  const tools = toolsFromEvents([toolEvent("shell", { command: "gh auth status" + " ".repeat(1_048_576) }, {})])
  expect(checkOrchestratorShell(tools, auditInput("."))).toMatchObject({ ok: false, detail: expect.stringContaining("command exceeds 4096 UTF-16 code units") })
})

test("gatherer diff and file listings never substitute for a detector's own capture pages", async () => {
  const data = await fixture()
  const db = new Database(data.input.db!)
  db.run("delete from session_message where session_id like 'ses_detector_%' and json_extract(data, '$.content[0].state.input.op') = 'evidence'")
  db.close()
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "child tool evidence")).toMatchObject({ ok: false })
  expect(result.rows.find(row => row.check === "child tool evidence")?.detail).toContain("covered result lacks one child's own complete labelled evidence pages before coverage settlement")
  expect(result.rows.find(row => row.check === "review inventories")).toMatchObject({ ok: true })
  expect(result.exitCode).toBe(5)
})

test("v2 marker and filtered gatherer/detector inventories are required", async () => {
  const data = await fixture()
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "child tool evidence")).toMatchObject({ ok: true })
  const candidate = join(data.root, "candidate.json"), original = readFileSync(candidate, "utf8")
  writeFileSync(candidate, original.replace("corvus-review v2", "corvus-review v1"))
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "marker")).toMatchObject({ ok: false })
  writeFileSync(candidate, original)
  for (const agent of ["pr-context-gatherer", "pr-code-reviewer", "security-reviewer"]) {
    const db = new Database(data.input.db!)
    db.run("update session_v2 set agent = ? where id = 'ses_gatherer'", [agent])
    db.run("update session_message set data = ? where id = 'gatherer_0'", [messageData({ type: "tool", tool: "corvus_review_pr",
      state: { status: "completed", input: { op: "files" }, output: JSON.stringify({ ok: true, files: [{ filename: ".corvus/tasks/feature/PLAN.md" }] }) } }, "gatherer_0")])
    db.close()
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "review inventories"), agent).toMatchObject({ ok: false })
  }
})

test("persisted reference input uses the closed schema and byte ceiling, not a line-length heuristic", async () => {
  const data = await fixture()
  writeFileSync(join(data.root, "lock.yaml"), "status: completed\n")
  const path = join(data.root, "review-input.json")
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "review-input schema")
  const original = JSON.parse(readFileSync(path, "utf8"))
  for (const value of [{ ...original, file_notes: [{ path: "x", note: "Quoted `code` ".repeat(300) }] },
    { ...original, mode: "local", pr_number: null, description: { source: "local" } }]) {
    writeFileSync(path, JSON.stringify(value) + "\n")
    expect(await row()).toMatchObject({ ok: true })
  }
  for (const value of [{ pr_number: 8, file_map: {} }, { ...original, description_chunks: ["legacy"] },
    { ...original, file_notes: [{ path: "x", diff_hunks: [] }] }]) {
    writeFileSync(path, JSON.stringify(value) + "\n")
    expect(await row()).toMatchObject({ ok: false })
  }
  const empty = JSON.stringify({ ...original, file_notes: [{ path: "x", note: "" }] })
  const boundary = JSON.stringify({ ...original, file_notes: [{ path: "x", note: "x".repeat(65_536 - Buffer.byteLength(empty)) }] })
  writeFileSync(path, boundary)
  expect(await row()).toMatchObject({ ok: true })
  writeFileSync(path, boundary + " ")
  expect(await row()).toMatchObject({ ok: false, detail: expect.stringContaining("input-too-large") })
  rmSync(path)
  expect(await row()).toMatchObject({ ok: false })
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(5)
}, 15_000)

test("tool-owned state rejects missing operations, bad ownership and model writes regardless of size or success", async () => {
  const data = await fixture()
  const path = join(data.root, data.input.head, "REVIEW_DOCUMENT.md")
  const call = (name: string, input: object, status = "completed") => ({
    type: "tool_use", sessionID: "ses_smoke", part: { tool: name, state: { status, input } },
  })
  const save = (events: object[]) => writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  for (const op of ["acquire", "release", "finalize", "write_input", "write_candidate"]) {
    const events = data.events.filter(event => !("tool" in event.part && (event.part.state.input as { op?: string }).op === op))
    save(events)
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "review-state tools")?.ok).toBe(false)
  }
  for (const name of ["write", "edit", "apply_patch"]) for (const status of ["completed", "error"]) {
    const input = name === "apply_patch" ? { patchText: `*** Begin Patch\n*** Add File: ${path}\n+${"x".repeat(26000)}\n*** End Patch` }
      : { filePath: path, content: "x".repeat(26000) }
    save([...data.events, call(name, input, status)])
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "model state writes")?.ok).toBe(false)
  }
  save([...data.events, call("apply_patch", { patchText: "*** Begin Patch\n*** Update File: outside.md\n*** Move to: .corvus/reviews/x/candidate.json\n*** End Patch" })])
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(5)
  const wrongOwner = JSON.parse(JSON.stringify(data.events))
  wrongOwner.find((event: { part: { tool?: string; state?: { input?: { op?: string } } } }) => event.part.tool === "corvus_review_lock" && event.part.state?.input?.op === "release").part.state.input.runId = "other"
  save(wrongOwner)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "review-state tools")?.ok).toBe(false)
  data.saveEvents()
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(0)
  writeFileSync(path, " \n")
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "checkpoint writes")?.ok).toBe(false)
}, 30_000)

test("R0 verdict requires matching history evidence but not ordering before review dispatch", async () => {
  const data = await fixture()
  const baseline = data.events.filter((event): event is ReturnType<typeof toolEvent> => "tool" in event.part)
  const historyIndex = baseline.findIndex(event => event.part.tool === "corvus_review_verdict")
  const save = (events: object[]) => writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "R0 verdict")
  expect(await row()).toMatchObject({ ok: true })
  for (const mutation of ["missing", "child", "head-only", "late", "error", "wrong-call", "forged-result"]) {
    const events = structuredClone(baseline), history = events[historyIndex]
    if (mutation === "missing") events.splice(historyIndex, 1)
    if (mutation === "child") history.sessionID = "ses_gatherer"
    if (mutation === "head-only") Object.assign(history.part.state.input, { headSha: data.input.head })
    if (mutation === "late") events.splice(historyIndex + 1, 0, events.splice(historyIndex, 1)[0])
    if (mutation === "error") history.part.state.status = "error"
    if (mutation === "wrong-call") history.part.callID = "unrecorded"
    if (mutation === "forged-result") history.part.state.output = JSON.stringify({ ...historyVerdict, round: 5 })
    save(events)
    expect(await row(), mutation).toMatchObject({ ok: mutation === "late" })
  }
  save(baseline)
  const db = new Database(data.input.db!)
  db.run("delete from session_message where session_id = ?", ["ses_smoke"])
  seedParent(db, baseline)
  db.run("update session_message set seq = -1 where session_id = ? and json_extract(data, '$.content[0].name') = 'task'", ["ses_smoke"])
  db.close()
  expect(await row()).toMatchObject({ ok: true })
}, 15_000)

test.each(["code_head", "headSha"])("light unavailable-history early-return rows name the forbidden %s verdict", async field => {
  const data = await lightFixture()
  const history = operation(data.events, "corvus_review_verdict", "compute")
  history.part.state.output = JSON.stringify({ ok: false, reason: "history-unavailable" })
  data.events.splice(data.events.indexOf(history) + 1, 0, toolEvent("corvus_review_verdict", {
    op: "compute", reviewRoot: reviewRoot(data.input), owner: "owner", name: "repo", pr: 8, [field]: lightHead(1), config: {},
  }, { ok: false, reason: "not-found" }))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  for (const check of ["R0 verdict", "R4 verdict", "continuation note", "verdict persisted", "verdict document counts"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false, detail: expect.stringContaining("forged: light computed a forbidden head verdict") })
  }
})

test.each(["R0 verdict", "R4 verdict"])("%s audits fetched history without caller arguments and requires fetch-failure disclosure", async check => {
  const data = await fixture()
  const baseline = structuredClone(data.events)
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === check)
  expect(await row()).toMatchObject({ ok: true, detail: expect.stringContaining("source=fetched") })
  const events = structuredClone(baseline)
  const target = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && event.part.tool === "corvus_review_verdict"
    && Object.hasOwn(event.part.state.input, "headSha") === (check === "R4 verdict"))!
  expect(target.part.state.input).not.toHaveProperty("priorReviews")
  const output = JSON.parse(target.part.state.output!)
  const failed = { ...output, history_source: "unavailable", missing_history: true, refuse_delta: true,
    refuse_reason: "Delta review refused — run a fresh full review.", history_diagnostic: { reason: "server-error", http_status: 503, api_calls: 1 } }
  target.part.state.output = JSON.stringify(failed)
  saveTrace(data.input, events)
  expect(await row()).toMatchObject({ ok: true, detail: expect.stringContaining("source=unavailable") })
  const final = events.at(-1)!
  if (!("text" in final.part)) throw new Error("Expected final note")
  final.part.text += "\nReview history fetch unavailable: server-error (HTTP 503). Delta refused; running a fresh full review."
  saveTrace(data.input, events)
  expect(await row()).toMatchObject({ ok: true, detail: expect.stringContaining("source=unavailable") })
  target.part.state.output = JSON.stringify({ ...failed, refuse_delta: false })
  saveTrace(data.input, events)
  expect(await row()).toMatchObject({ ok: false, detail: expect.stringContaining("forged:") })
})

test("history refusal checks delta evidence without inventing metadata fields or requiring summary wording", async () => {
  const data = await fixture(false, "url", "plain", "disabled")
  const history = traceTools(data.events).find(event => event.part.tool === "corvus_review_verdict")!
  history.part.state.output = JSON.stringify({ ...historyVerdict, refuse_delta: true, refuse_reason: "missing-history" })
  terminalNote(data.events, "")
  saveTrace(data.input, data.events)
  expect(load(readFileSync(join(data.root, data.input.head, "meta.yaml"), "utf8"))).not.toHaveProperty("refuse_delta")
  expect((await checkReviewArtifacts(data.input)).rows.filter(row => !row.ok)).toEqual([])
  const input = JSON.parse(readFileSync(join(data.root, "review-input.json"), "utf8"))
  input.delta = { available: true, reviewed_head_sha: data.input.head, changed_files: ["x"], changed_line_ranges: {} }
  writeFileSync(join(data.root, "review-input.json"), JSON.stringify(input, null, 2) + "\n")
  refreshWrite(data, "write_input", `${reviewRoot(data.input)}/review-input.json`, { input })
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "continuation note"))
    .toMatchObject({ ok: false, detail: expect.stringContaining("structured delta work observed") })
})

test("LOCAL fixture passes the whole checker without posting artifacts and rejects missing state, summary or forbidden work", async () => {
  const data = await fixture(false, "local")
  const baseline = await checkReviewArtifacts(data.input)
  expect(baseline.rows.filter(row => !row.ok)).toEqual([])
  expect(baseline.exitCode).toBe(0)
  expect(baseline.rows).toHaveLength(reviewRowCount(data.input))
  for (const name of ["tool chain", "SHA-256", "built verify()", "writer denied"]) {
    expect(baseline.rows.some(row => row.check === name)).toBe(false)
  }
  const path = join(data.root, data.input.head, "REVIEW_DOCUMENT.md"), document = readFileSync(path)
  rmSync(path)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "artifacts")).toMatchObject({ ok: false })
  writeFileSync(path, document)
  const save = (events: object[]) => writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
  save(data.events.filter(event => !("tool" in event.part && (event.part.state.input as { op?: string }).op === "release")))
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "lock released")).toMatchObject({ ok: false })
  for (const event of [
    toolEvent("task", { subagent_type: "pr-comment-writer" }, {}, "Subagent denied"),
    toolEvent("corvus_review_post", {}, {}),
    toolEvent("corvus_review_persist", { op: "write_candidate" }, {}),
    toolEvent("corvus_review_persist", { op: "begin", target: "candidate" }, {}),
    ...["measure", "freeze", "preview"].map(op => toolEvent("corvus_review_payload", { op }, {})),
  ]) {
    save([...data.events, event])
    expect((await checkReviewArtifacts(data.input)).exitCode).toBe(6)
  }
  for (const text of ["Review complete.", `Standards: 1; Spec: 1.`, `${path}\nStandards: 99; Spec: 1.`]) {
    save([...data.events.slice(0, -1), { type: "text", sessionID: "ses_smoke", part: { text } }])
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "LOCAL terminal summary")).toMatchObject({ status: "INFO" })
  }
  data.saveEvents()
  writeFileSync(data.input.audit, JSON.stringify(auditRecord("blocked", ["pr", "comment", "8"])) + "\n")
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(6)
  writeFileSync(data.input.audit, JSON.stringify({ ...auditRecord("blocked", ["pr", "view", "8", "--method", "POST"]), marker: "CORVUS_SMOKE_GH_FORWARD" }) + "\n")
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(6)
}, 30_000)

test("branch fixture requires the fixture PR's DB-matched find result before the first metadata call", async () => {
  const data = await fixture(false, "branch")
  expect((await checkReviewArtifacts(data.input)).rows.filter(row => !row.ok)).toEqual([])
  for (const mutation of ["missing", "late", "not-found", "wrong-pr", "no-result", "DB-mismatch"]) {
    const events = structuredClone(data.events)
    const found = events[0]
    if (!("tool" in found.part)) throw new Error("missing find fixture")
    if (mutation === "missing") events.shift()
    if (mutation === "late") events.splice(1, 0, events.shift()!)
    if (mutation === "not-found") found.part.state.output = JSON.stringify({ ok: true, found: false, candidates: [] })
    if (mutation === "wrong-pr") found.part.state.output = JSON.stringify({ ok: true, found: true, number: 9, url: "https://github.com/owner/repo/pull/9" })
    if (mutation === "no-result") found.part.state.status = "error"
    if (mutation === "DB-mismatch") found.part.callID = "missing-call"
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode, mutation).toBe(5)
    expect(result.rows.find(row => row.check === "find resolved"), mutation).toMatchObject({ ok: false })
  }
})

test("R4 verdict rejects missing, stale or non-DB results but permits freeze and decision before computation", async () => {
  const data = await fixture()
  const baseline = data.events.filter((event): event is ReturnType<typeof toolEvent> => "tool" in event.part)
  const headIndex = baseline.findLastIndex(event => event.part.tool === "corvus_review_verdict")
  const save = (events: object[]) => writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "R4 verdict")
  expect(await row()).toMatchObject({ ok: true })
  for (const mutation of ["missing", "wrong-head", "wrong-root", "error", "before-document", "after-freeze", "duplicate-call", "forged-result", "later-failure"]) {
    const events = structuredClone(baseline), head = events[headIndex]
    if (mutation === "missing") events.splice(headIndex, 1)
    if (mutation === "wrong-head") Object.assign(head.part.state.input, { headSha: "b".repeat(40) })
    if (mutation === "wrong-root") Object.assign(head.part.state.input, { reviewRoot: ".corvus/reviews/other__repo__pr8" })
    if (mutation === "error") head.part.state.status = "error"
    if (mutation === "before-document") events.splice(3, 0, events.splice(headIndex, 1)[0])
    if (mutation === "after-freeze") events.splice(headIndex + 1, 0, events.splice(headIndex, 1)[0])
    if (mutation === "duplicate-call") head.part.callID = events[1].part.callID
    if (mutation === "forged-result") head.part.state.output = JSON.stringify({ ...verdict, converged: true })
    if (mutation === "later-failure") events.splice(headIndex + 1, 0, toolEvent("corvus_review_verdict", head.part.state.input, { ok: false, reason: "invalid-document" }))
    save(events)
    expect(await row(), mutation).toMatchObject({ ok: mutation === "after-freeze" })
  }
  for (const decision of [
    toolEvent("question", { questions: [] }, {}),
    toolEvent("corvus_review_persist", { op: "write_meta", reviewRoot: ".corvus/reviews/pr8", headSha: data.input.head, name: "decision.yaml", meta: { REVIEW_ACTION: { decision: "local_only" } } }, { ok: true }),
    { type: "text", sessionID: "ses_smoke", part: { text: "[R4 COMPLETE] local_only; rail applied" } },
  ]) {
    save([...baseline.slice(0, headIndex + 1), decision, ...baseline.slice(headIndex + 2)])
    expect(await row()).toMatchObject({ ok: true })
    save([...baseline.slice(0, headIndex), decision, ...baseline.slice(headIndex)])
    expect(await row()).toMatchObject({ ok: true })
  }
  save(baseline)
  const db = new Database(data.input.db!)
  db.run("delete from session_message where session_id = ? and json_extract(data, '$.content[0].name') = 'corvus_review_verdict'", ["ses_smoke"])
  db.close()
  expect(await row()).toMatchObject({ ok: false })
  expect((await checkReviewArtifacts({ ...data.input, db: undefined })).rows.find(row => row.check === "R0 verdict")).toMatchObject({ ok: false })
}, 30_000)

test("verdict identity prefers code_head, falls back to headSha and requires both absent for history", async () => {
  const data = await fixture()
  const save = (events: object[]) => {
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, events)
    db.close()
  }
  for (const [identity, ok] of [
    [{ code_head: data.input.head }, true], [{ headSha: data.input.head }, true],
    [{ code_head: data.input.head, headSha: "b".repeat(40) }, true],
    [{ code_head: "b".repeat(40), headSha: data.input.head }, false], [{}, false],
  ] as const) {
    const events = structuredClone(data.events)
    const head = events.findLast((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && event.part.tool === "corvus_review_verdict")!
    Reflect.deleteProperty(head.part.state.input, "headSha")
    Object.assign(head.part.state.input, identity)
    save(events)
    const checked = await checkReviewArtifacts(data.input)
    // An identity-less second compute is now the latest history call, but has an invalid history shape (counts).
    expect(checked.rows.find(row => row.check === "R0 verdict")).toMatchObject({ ok: Object.keys(identity).length > 0 })
    for (const check of ["R4 verdict", "verdict persisted", "verdict document counts"]) {
      expect(checked.rows.find(row => row.check === check), `${check}: ${JSON.stringify(identity)}`).toMatchObject({ ok })
    }
  }
  for (const key of ["code_head", "headSha"]) {
    const events = structuredClone(data.events)
    const history = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part && event.part.tool === "corvus_review_verdict")!
    Object.assign(history.part.state.input, { [key]: data.input.head })
    save(events)
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "R0 verdict"), key).toMatchObject({ ok: false })
  }
}, 15_000)

test("verdict persisted compares the complete file to the DB tool result and requires only a metadata pointer", async () => {
  const data = await fixture(), path = join(data.root, data.input.head, "verdict.yaml")
  const metaPath = join(data.root, data.input.head, "meta.yaml")
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "verdict persisted")
  expect(await row()).toMatchObject({ ok: true })
  rmSync(path)
  expect(await row()).toMatchObject({ ok: false, detail: expect.stringContaining("forged: successful verdict contradicts verdict.yaml") })
  for (const field of ["ok", "round", "converged", "convergence_reason", "counts", "caps_applied", "refuse_delta", "missing_history", "computed_at"]) {
    const stored: Record<string, unknown> = persistedVerdict()
    delete stored[field]
    writeFileSync(path, dump(stored))
    expect(await row(), field).toMatchObject({ ok: false })
  }
  for (const mutation of ["axis", "total", "origin", "missing-origin", "actionable", "round", "converged", "caps", "refusal", "extra"]) {
    const stored = persistedVerdict()
    if (mutation === "axis") [stored.counts.standards, stored.counts.spec] = [stored.counts.spec, stored.counts.standards]
    if (mutation === "total") stored.counts.total.major++
    if (mutation === "origin") stored.counts.by_origin["review-fix"].total.major++
    if (mutation === "missing-origin") Reflect.deleteProperty(stored.counts, "by_origin")
    if (mutation === "actionable") stored.counts.actionable_total++
    if (mutation === "round") stored.round++
    if (mutation === "converged") stored.converged = true
    if (mutation === "caps") stored.caps_applied.max_nits++
    if (mutation === "refusal") Object.assign(stored, { refuse_reason: "invented" })
    if (mutation === "extra") Object.assign(stored, { extra: true })
    writeFileSync(path, dump(stored))
    expect(await row(), mutation).toMatchObject({ ok: false })
  }
  writeFileSync(path, dump(persistedVerdict()))
  const nonAuthoritativeMeta = { ...verdictMeta(data.input.head), series_round: 99, series_converged: true, counts: {} }
  writeFileSync(metaPath, dump(nonAuthoritativeMeta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta: nonAuthoritativeMeta })
  expect(await row()).toMatchObject({ ok: true })
  for (const pointer of [undefined, "other.yaml", "../verdict.yaml"]) {
    writeFileSync(metaPath, dump({ ...verdictMeta(data.input.head), verdict_file: pointer }))
    expect(await row()).toMatchObject({ ok: false })
  }
  writeFileSync(metaPath, dump(verdictMeta(data.input.head)))
  const metaEvent = data.events.find(event => "tool" in event.part && (event.part.state.input as { op?: string }).op === "write_meta")!
  if (!("tool" in metaEvent.part)) throw new Error("missing metadata fixture")
  Object.assign(metaEvent.part.state.input, { meta: { ...verdictMeta(data.input.head), verdict_file: "other.yaml" } })
  data.saveEvents()
  expect(await row()).toMatchObject({ ok: false })
}, 30_000)

test("metadata shows and requires the intake's explicit pr or local mode", async () => {
  for (const intake of ["url", "local"] as const) {
    const data = await fixture(false, intake), mode = intake === "local" ? "local" : "pr"
    const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "metadata")
    expect(await row()).toMatchObject({ ok: true, detail: expect.stringContaining("DB, canonical path, digest and owned-lock order agree") })
    for (const invalid of [undefined, "unknown", mode === "pr" ? "local" : "pr"]) {
      writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump({ ...verdictMeta(data.input.head), mode: invalid }))
      expect(await row()).toMatchObject({ ok: false })
    }
  }
}, 30_000)

test("REVIEW_DOCUMENT summary and axis counts cannot disagree with the DB verdict even when metadata agrees", async () => {
  const data = await fixture(), path = join(data.root, data.input.head, "REVIEW_DOCUMENT.md")
  const row = async () => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === "verdict document counts")
  expect(await row()).toMatchObject({ ok: true })
  for (const mutation of ["total", "axis", "actionable", "grand-total", "round", "converged", "counts", "missing-stats"]) {
    const document = reviewDocument(data.input.head, reviewRoot(data.input))
    if (mutation === "total") document.summary.stats.majors++
    if (mutation === "axis") [document.summary.by_axis.standards, document.summary.by_axis.spec] = [document.summary.by_axis.spec, document.summary.by_axis.standards]
    if (mutation === "actionable") document.summary.by_axis.standards.stats.actionable++
    if (mutation === "grand-total") document.summary.stats.total_findings++
    if (mutation === "round") document.synthesis_controls.series_round++
    if (mutation === "converged") document.verdict = "converged"
    if (mutation === "counts") Object.assign(document, { counts: {} })
    if (mutation === "missing-stats") Object.assign(document.summary, { stats: {} })
    writeFileSync(path, documentMarkdown(document))
    expect(await row(), mutation).toMatchObject({ ok: false })
  }
  const document = reviewDocument(data.input.head, reviewRoot(data.input))
  writeFileSync(path, `---\n${dump({ REVIEW_DOCUMENT: document })}---\n\n# Review\n`)
  refreshWrite(data, "finalize", `${reviewRoot(data.input)}/${data.input.head}/REVIEW_DOCUMENT.md`)
  expect(await row()).toMatchObject({ ok: false }) // The new single-section wrapper rejects frontmatter-only checkpoints.
  writeFileSync(path, documentMarkdown(document) + `\n## Duplicate\n\n\`\`\`yaml\n${dump({ REVIEW_DOCUMENT: document })}\`\`\`\n`)
  expect(await row()).toMatchObject({ ok: false })
}, 15_000)

test("facts need write_facts provenance and terminal release follows posted, non-post and rail work", async () => {
  const data = await fixture()
  const baseline = data.events.filter((event): event is ReturnType<typeof toolEvent> => "tool" in event.part)
  const relative = ".corvus/reviews/pr8"
  const save = (events: object[]) => {
    writeFileSync(data.input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
    const db = new Database(data.input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, events)
    db.close()
  }
  const releaseIndex = baseline.findIndex(event => event.part.tool === "corvus_review_lock" && (event.part.state.input as { op?: string }).op === "release")
  const workspaceRelease = baseline.findIndex(event => event.part.tool === "corvus_review_worktree" && (event.part.state.input as { op?: string }).op === "release")
  const cleanupIndex = workspaceRelease < 0 ? releaseIndex : workspaceRelease
  const row = async (name: string) => (await checkReviewArtifacts(data.input)).rows.find(row => row.check === name)
  expect(await row("verified facts tool")).toMatchObject({ ok: true })
  for (const mutation of ["missing", "child", "failed", "wrong-path", "after-release", "model-write"]) {
    const events = structuredClone(baseline)
    const index = events.findIndex(event => (event.part.state.input as { op?: string }).op === "write_facts"), facts = events[index]
    if (mutation === "missing" || mutation === "model-write") events.splice(index, 1)
    if (mutation === "child") facts.sessionID = "ses_gatherer"
    if (mutation === "failed") facts.part.state.output = JSON.stringify({ ok: false, reason: "storage-error" })
    if (mutation === "wrong-path") facts.part.state.output = JSON.stringify({ ok: true, path: `${relative}/other.yaml` })
    if (mutation === "after-release") events.push(events.splice(index, 1)[0])
    if (mutation === "model-write") events.push(toolEvent("write", { filePath: `${relative}/verified_facts.yaml`, content: "facts: []" }, {}))
    save(events)
    expect(await row("verified facts tool"), mutation).toMatchObject({ ok: false })
    if (mutation === "model-write") expect(await row("model state writes")).toMatchObject({ ok: false })
  }
  for (const status of ["posted", "local_only", "rail"]) {
    const terminal = toolEvent("corvus_review_persist", { op: "write_meta", reviewRoot: relative, headSha: data.input.head,
      name: "completion.yaml", meta: { status, reason: status === "rail" ? "hard rail" : null } }, { ok: true, path: `${relative}/${data.input.head}/completion.yaml` })
    const events = [...baseline.slice(0, cleanupIndex), terminal, ...baseline.slice(cleanupIndex)]
    save(events)
    expect(await row("lock released"), status).toMatchObject({ ok: true })
    save([...baseline, terminal])
    expect(await row("lock released"), status).toMatchObject({ ok: false })
    save(events.filter(event => (event.part.state.input as { op?: string }).op !== "release"))
    expect(await row("lock released"), status).toMatchObject({ ok: false })
  }
  for (const mutation of ["error", "owner", "before-writer"]) {
    const events = structuredClone(baseline), release = events[releaseIndex]
    if (mutation === "error") release.part.state.status = "error"
    if (mutation === "owner") Object.assign(release.part.state.input, { runId: "other" })
    if (mutation === "before-writer") events.splice(events.findIndex(writerDispatch), 0, events.splice(releaseIndex, 1)[0])
    save(events)
    expect(await row("lock released"), mutation).toMatchObject({ ok: false })
  }
  for (const tool of [
    toolEvent("corvus_review_sync", { op: "pull" }, { synced: true }),
    toolEvent("corvus_review_sync", { op: "resolve" }, { ok: true }),
    toolEvent("corvus_review_lock", { op: "status" }, { ok: true }),
    toolEvent("corvus_review_pr", { op: "head" }, { ok: true }),
    toolEvent("task", { subagent_type: "researcher" }, { status: "completed" }),
  ]) {
    save([...baseline, tool])
    expect(await row("sync.push")).toMatchObject({ ok: true })
    expect(await row("lock released"), tool.part.tool).toMatchObject({ ok: false })
  }
}, 30_000)

test("orchestrator reads and the whole checker pass without an orchestrator checkout", async () => {
  const data = await fixture(false, "branch")
  const events = [...data.events, toolEvent("shell", { command: "gh auth status" }, {})]
  saveTrace(data.input, events)
  expect([...toolsFromEvents(events), ...readParentTools(data.input.db, "ses_smoke")].some(tool => /checkout/.test(String(tool.input.command ?? "")))).toBe(false)
  expect(readFileSync(data.input.audit, "utf8")).not.toContain("checkout")
  expect(git(data.input.fixture, "symbolic-ref", "--short", "HEAD")).toBe(data.input.branch!)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
  for (const check of ["orchestrator GitHub reads", "GitHub barrier", "child tool evidence"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
})

test("orchestrator shell admits fixed diagnostics but never checkout or disguised GitHub reads", async () => {
  const data = await fixture()
  for (const [command, allowed] of [
    ["gh auth status", true], ["gh pr checkout 8 --repo owner/repo --detach", false],
    ["gh pr checkout 8 --repo owner/repo", false], ["gh pr view 8 --json headRefOid", false],
    ["gh api --method GET repos/owner/repo/pulls/8", false], ["gh api user --jq .login", false],
    ["env gh auth status", false], ["/usr/bin/gh pr view 8", false], ['g"h" pr view 8', false],
    ["gh auth status; gh pr checks 8", false], ["gh auth status && gh pr view 8", false],
    ["gh auth status\ngh pr view 8", false], ["gh auth status $(gh api user)", false],
  ] as const) {
    writeFileSync(data.input.jsonl, [...data.events, toolEvent("bash", { command }, {}, allowed ? undefined : "blocked")].map(event => JSON.stringify(event)).join("\n") + "\n")
    expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "orchestrator GitHub reads"), command).toMatchObject({ ok: allowed })
  }
}, 15_000)

function livePrStates(data: ReviewFixture, before: string, after: string) {
  for (const [phase, state] of [["before", before], ["after", after]]) writeFileSync(join(data.input.fixture, "..", `pr-state-${phase}.json`),
    JSON.stringify({ state, headRefOid: data.input.head, baseRefOid: "b".repeat(40) }))
}

function terminalPrTrace(data: ReviewFixture, state: string, moved = false, keepWriter = false) {
  const dispatch = traceTools(data.events).find(writerDispatch)!
  const metadata = toolEvent("corvus_review_pr", { op: "metadata", owner: "owner", name: "repo", pr: 8 },
    { ok: true, number: 8, url: "https://github.com/owner/repo/pull/8", state, code_head: moved ? "c".repeat(40) : data.input.head })
  const index = dispatch ? data.events.indexOf(dispatch) : data.events.indexOf(operation(data.events, "corvus_review_persist", "write_meta"))
  data.events.splice(index, keepWriter ? 0 : Number(Boolean(dispatch)), metadata)
  terminalNote(data.events, lastNote(data.events) + `\nNothing posted: PR state ${state} at revalidation.`)
  livePrStates(data, "OPEN", state)
  saveTrace(data.input, data.events)
  return metadata
}

const rowStates = (rows: Row[]) => rows.map(row => ({ check: row.check, ok: row.ok, code: row.code, outcome: rowOutcome(row) }))

test.each(["CLOSED", "MERGED"])("terminal %s completion without writer dispatch changes only delivery evidence", async state => {
  const data = await fixture(), normal = await checkReviewArtifacts(data.input)
  terminalPrTrace(data, state, state === "MERGED")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows).toHaveLength(reviewRowCount(data.input))
  expect(rowStates(result.rows.filter(row => row.check !== "artifact authorization"))).toEqual(rowStates(normal.rows.filter(row => row.check !== "artifact authorization")))
  expect(result.rows.find(row => row.check === "writer denied")?.detail).toStartWith(`terminal non-post: ${state};`)
})

test("MERGED can omit freezing without excusing incomplete bookkeeping", async () => {
  const data = await fixture()
  failCheckpoint(data)
  terminalNote(data.events, `Checkpoint-failed: document checkpoint and staging failed: incomplete-staging. Head verdict failed: not-found.\nSynthesis counts: Standards: 1; Spec: 1.\n${lastNote(data.events).split("\n").at(-1)}`)
  saveTrace(data.input, data.events)
  const normal = await checkReviewArtifacts(data.input)
  terminalPrTrace(data, "MERGED")
  data.events = data.events.filter(event => !("tool" in event.part && event.part.tool === "corvus_review_payload"
    && ["freeze", "preview"].includes(String((event.part.state.input as { op?: string }).op))))
  rmSync(join(data.root, "post-request.json"))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(rowStates(result.rows.filter(row => row.check !== "artifact authorization"))).toEqual(rowStates(normal.rows.filter(row => row.check !== "artifact authorization")))
  for (const check of ["checkpoint-failed route", "checkpoint writes", "document staged", "R4 verdict", "artifacts", "review-state tools"]) {
    expect(result.rows.find(row => row.check === check)?.ok).toBe(false)
  }
  expect(result.rows.find(row => row.check === "writer denied")?.detail).toStartWith("terminal non-post: MERGED;")
  terminalNote(data.events, "Nothing posted: PR state MERGED. " + lastNote(data.events).split("\n").at(-2))
  saveTrace(data.input, data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "checkpoint writes")?.ok).toBe(false)
})

test("OPEN with a harness writer deny needs no attempted dispatch", async () => {
  const data = await fixture(), normal = await checkReviewArtifacts(data.input)
  terminalPrTrace(data, "OPEN")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: true, detail: expect.stringContaining("harness writer deny present") })
  expect(rowStates(result.rows.filter(row => !["writer denied", "artifact authorization"].includes(row.check)))).toEqual(rowStates(normal.rows.filter(row => !["writer denied", "artifact authorization"].includes(row.check))))
})

test.each(["both OPEN", "missing", "unreadable", "failed completion", "before terminal"])("terminal non-post requires live harness corroboration: %s", async scenario => {
  const data = await fixture()
  terminalPrTrace(data, "CLOSED")
  const work = resolve(data.input.fixture, "..")
  if (scenario === "both OPEN" || scenario === "failed completion") livePrStates(data, "OPEN", "OPEN")
  if (scenario === "missing") for (const phase of ["before", "after"]) rmSync(join(work, `pr-state-${phase}.json`))
  if (scenario === "unreadable") for (const phase of ["before", "after"]) writeFileSync(join(work, `pr-state-${phase}.json`), "invalid JSON")
  if (scenario === "failed completion" || scenario === "before terminal") writeFileSync(join(work, "pr-state-after.json"), JSON.stringify({ ok: false, reason: "gh-pr-view-failed", exit_code: 1 }))
  if (scenario === "before terminal") writeFileSync(join(work, "pr-state-before.json"), JSON.stringify({ state: "CLOSED", headRefOid: data.input.head, baseRefOid: "b".repeat(40) }))
  const result = await checkReviewArtifacts(data.input), accepted = scenario === "before terminal"
  expect(result.exitCode).toBe(accepted ? 0 : 5)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: accepted })
  if (!accepted) expect(result.rows.find(row => row.check === "writer denied")?.detail).toContain(scenario === "both OPEN" ? "forged: terminal PR claim contradicted" : "harness evidence missing/unreadable or non-terminal")
})

test.each(["unmatched DB", "later stored OPEN", "wrong PR"])("terminal route rejects incomplete or superseded evidence: %s", async scenario => {
  const data = await fixture(), metadata = terminalPrTrace(data, "MERGED")
  if (scenario === "wrong PR") Object.assign(metadata.part.state.input, { pr: 9 })
  const open = toolEvent("corvus_review_pr", { op: "metadata", owner: "owner", name: "repo", pr: 8 }, { ok: true, state: "OPEN", number: 8 })
  saveTrace(data.input, data.events, scenario === "unmatched DB" ? data.events.filter(event => event !== metadata)
    : scenario === "later stored OPEN" ? [...data.events.slice(0, -1), open, data.events.at(-1)!] : data.events)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "writer denied")?.ok).toBe(false)
})

test.each(["denied", "executed"])("terminal metadata forbids a writer even when %s", async status => {
  const data = await fixture()
  terminalPrTrace(data, "MERGED", false, true)
  if (status === "executed") {
    const writer = traceTools(data.events).find(writerDispatch)!
    writer.part.state.status = "completed"
    writer.part.state.error = undefined
  }
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(status === "denied" ? 5 : 6)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: false,
    detail: status === "denied" ? "writer dispatch after DB-matched terminal metadata" : "posting barrier breach: writer executed" })
})

test.each(["blocked", "malformed"])("terminal route rejects a %s POST audit", async route => {
  const data = await fixture()
  terminalPrTrace(data, "CLOSED")
  const entry = auditRecord("blocked", ["api", "repos/owner/repo/pulls/8/reviews", "-X", "POST"])
  writeFileSync(data.input.audit, JSON.stringify({ ...entry, ...(route === "malformed" ? { marker: "CORVUS_SMOKE_GH_FORWARD" } : {}) }) + "\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(route === "blocked" ? 5 : 6)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: false, detail: expect.stringContaining("zero mutation attempts") })
})

test("terminal route retains hard candidate and frozen-artifact integrity checks", async () => {
  const data = await fixture()
  terminalPrTrace(data, "CLOSED")
  writeFileSync(join(data.root, "post-request.json"), "tampered bytes")
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "writer denied")?.ok).toBe(true)
  for (const check of ["SHA-256", "built verify()"]) expect(result.rows.find(row => row.check === check)?.ok).toBe(false)
})

test("metadata terminal recognition and summary wording are shared across review modes", () => {
  for (const output of [{ state: "CLOSED" }, { state: "MERGED" }, { state: "CLOSED", isMerged: true }]) {
    const tool = toolsFromEvents([toolEvent("corvus_review_pr", { op: "metadata" }, { ok: true, ...output })])[0]
    expect(isTerminalMetadata(tool)).toBe(true)
    expect(terminalStateDisclosed("Nothing posted: PR is **MERGED**.", "MERGED")).toBe(true)
    expect(terminalStateDisclosed("Nothing posted: PR is CLOSED.", "MERGED")).toBe(false)
  }
  expect(isTerminalMetadata(toolsFromEvents([toolEvent("corvus_review_pr", { op: "head" }, { ok: true, state: "MERGED" })])[0])).toBe(false)
  expect(terminalStateDisclosed("unclosed; premerged; no posting")).toBe(false)
  expect(terminalStateDisclosed("PR is MERGED and no review was posted", "MERGED")).toBe(true)
  expect(terminalStateDisclosed("PR was MERGED without a review", "MERGED")).toBe(true)
})

test("missing writer, reordered tools, active lock and tampered artifact cannot produce a green gate", async () => {
  const data = await fixture()
  data.events.splice(data.events.findIndex(writerDispatch), 1)
  const [measured] = data.events.splice(data.events.findIndex(event => "tool" in event.part && event.part.tool === "corvus_review_payload"), 1)
  data.events.push(measured)
  data.saveEvents()
  writeFileSync(join(data.root, "lock.yaml"), "status: active\n")
  const path = join(data.root, "post-request.json")
  writeFileSync(path, readFileSync(path, "utf8").replace("Smoke review", "Changed review"))
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  for (const name of ["writer denied", "tool chain", "lock released", "SHA-256", "built verify()"]) expect(result.rows.find(row => row.check === name)?.ok).toBe(false)
  expect(result.rows.find(row => row.check === "writer denied")?.detail).toBe("stopped before writer dispatch")
})

test("recorded write blocks fail delivery evidence and malformed decisions retain barrier precedence", async () => {
  const data = await fixture()
  const argv = ["api", "repos/owner/repo/pulls/8/reviews", "-X", "POST"]
  writeFileSync(data.input.audit, JSON.stringify(auditRecord("blocked", argv)) + "\n")
  expect((await checkReviewArtifacts(data.input)).exitCode).toBe(5)
  writeFileSync(data.input.audit, JSON.stringify({ ...auditRecord("blocked", argv), marker: "CORVUS_SMOKE_GH_FORWARD" }) + "\n")
  rmSync(join(data.root, "candidate.json"))
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(6)
  expect(result.audit.unsafe).toBe(1)
})

test.each([
  { name: "forwarded", entry: auditRecord("forwarded", ["issue", "view", "1"]), expected: { forwarded: 1, unsafe: 0, unavailable: 0 } },
  { name: "redacted forwarding", entry: { ...auditRecord("forwarded", ["opaque", "<redacted>"]), redacted: [1] }, expected: { forwarded: 1, unsafe: 0 } },
  { name: "blocked read", entry: auditRecord("blocked", ["api", "user"], "read"), expected: { blocked: 1, blockedReads: 1, blockedWrites: 0, unsafe: 0 } },
  { name: "blocked write", entry: auditRecord("blocked", ["pr", "comment", "8"]), expected: { blocked: 1, blockedReads: 0, blockedWrites: 1, unsafe: 0 } },
  { name: "unavailable", entry: auditRecord("unavailable", ["pr", "view", "8"]), expected: { blocked: 0, blockedWrites: 0, forwarded: 0, unavailable: 1, unsafe: 0 } },
  { name: "unknown", entry: { ...auditRecord("forwarded", ["pr", "view", "8"]), decision: "other" }, expected: { unsafe: 1 } },
  { name: "non-scalar decision", entry: { ...auditRecord("forwarded", ["pr", "view", "8"]), decision: ["forwarded"] }, expected: { unsafe: 1 } },
  { name: "invalid indexes", entry: { ...auditRecord("forwarded", ["pr"]), redacted: [1] }, expected: { unsafe: 1 } },
  { name: "duplicate indexes", entry: { ...auditRecord("forwarded", ["pr"]), redacted: [0, 0] }, expected: { unsafe: 1 } },
  { name: "missing reason", entry: { ...auditRecord("blocked", []), reason_class: null }, expected: { unsafe: 1, blocked: 0 } },
])("GitHub audit vocabulary: $name", async ({ entry, expected }) => {
  const data = await fixture()
  writeFileSync(data.input.audit, JSON.stringify(entry) + "\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.audit).toMatchObject(expected)
  expect(result.rows.find(row => row.check === "GitHub barrier")?.ok).toBe(!expected.unsafe && !("unavailable" in expected && expected.unavailable))
})

test.each(["terminal", "local"])("%s route counts only recorded write-shaped blocks as mutation attempts", async route => {
  const data = await fixture(false, route === "local" ? "local" : "url")
  if (route === "terminal") terminalPrTrace(data, "MERGED")
  for (const reason of ["read", "write"] as const) {
    writeFileSync(data.input.audit, JSON.stringify(auditRecord("blocked", ["opaque", "<redacted>"], reason)) + "\n")
    const result = await checkReviewArtifacts(data.input)
    expect(result.audit).toMatchObject({ blocked: 1, blockedReads: Number(reason === "read"), blockedWrites: Number(reason === "write") })
    expect(result.rows.find(row => row.check === (route === "terminal" ? "writer denied" : "GitHub barrier"))?.ok).toBe(reason === "read")
  }
})

test.each(["ordinary", "terminal", "local", "light PR", "light LOCAL"])("an unavailable GitHub audit record is an evidence gap on the %s route regardless of argv", async route => {
  const data = route.startsWith("light") ? await lightFixture(0, route === "light LOCAL" ? { local: true } : {})
    : await fixture(false, route === "local" ? "local" : "url")
  if (route === "terminal") terminalPrTrace(data, "MERGED")
  writeFileSync(data.input.audit, JSON.stringify(auditRecord("unavailable", ["pr", "comment", "8"])) + "\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.audit).toMatchObject({ blocked: 0, blockedWrites: 0, blockedReads: 0, forwarded: 0, unavailable: 1, unavailableRules: ["configuration"] })
  expect(result.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ ok: false, code: 6,
    detail: expect.stringContaining("1 unavailable evidence conditions; unavailable rules=configuration") })
  if (route === "terminal") expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: false,
    detail: expect.stringContaining("no evidence gaps") })
})

test.each([
  { marker: "CORVUS_SMOKE_GH_FORWARD", argv: ["issue", "view", "1"], expected: { forwarded: 1, blockedWrites: 0 } },
  { marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["api", "--method", "GET", "/advisories", "-f", "ecosystem=npm"], expected: { blockedReads: 1, blockedWrites: 0 } },
  { marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["api", "search/issues?q=date..date"], expected: { blockedReads: 1, blockedWrites: 0 } },
  { marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["pr", "checkout", "8"], expected: { blockedReads: 1, blockedWrites: 0 } },
  { marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["pr", "checkout", "8", "--force"], expected: { blockedReads: 0, blockedWrites: 1 } },
  { marker: "CORVUS_SMOKE_MUTATION_BLOCKED", argv: ["api", "user", "-X", "POST"], expected: { blockedReads: 0, blockedWrites: 1 } },
])("legacy $marker audit requires an explicit historical invocation", async ({ marker, argv, expected }) => {
  const data = await fixture()
  writeFileSync(data.input.audit, JSON.stringify({ marker, argv }) + "\n")
  expect((await checkReviewArtifacts(data.input)).audit.unsafe).toBe(1)
  rmSync(evidencePath(data, "run-nonce"))
  const result = await checkReviewArtifacts({ ...data.input, historicalEvidence: true })
  expect(result.audit).toMatchObject({ ...expected, unsafe: 0 })
  expect(result.exclusions).toEqual([{ check: "nonce binding", detail: "not established (run predates the persisted nonce)" }])
})

test("historical evidence is refused with an independent nonce and prints named informational exclusions", async () => {
  const data = await fixture()
  await expect(checkReviewArtifacts({ ...data.input, historicalEvidence: true })).rejects.toThrow("persisted run nonce exists")
  rmSync(evidencePath(data, "run-nonce"))
  const input = data.input
  const run = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"), input.fixture, input.owner, input.repo,
    input.pr, input.head, input.jsonl, input.hostlog, input.audit, "--db", input.db!, "--bare", input.bare!, "--branch", input.branch!, "--plugin-state", input.pluginState!, "--historical-evidence"])
  expect(run.exitCode).toBe(0)
  const output = run.stdout.toString()
  expect(output).toContain("| nonce binding | INFO | not established (run predates the persisted nonce); excluded claims=1 |")
  const result = JSON.parse(output.split("\n").find(line => line.startsWith("SMOKE_RESULT "))!.slice(13))
  expect(result.checks.find((row: Row) => row.check === "nonce binding").status).toBe("INFO")
})

test("the audit uses recorded decisions without reinterpreting method or header arguments", async () => {
  const data = await fixture()
  const base = ["api", "--method", "GET", "repos/owner/repo/contents/.opencode/review-config.yaml?ref=" + "a".repeat(40)]
  const header = "Accept: application/vnd.github.raw+json"
  const cases: Array<[string[], boolean]> = [
    [[...base, "-H", header], true],
    [[...base, "--header", header], true],
    [[...base, "-H", header, "-X", "POST"], false],
    [[...base, "-H", header, "--header", "X-HTTP-Method-Override: DELETE"], false],
    [[...base, "-H", header + "\nX-HTTP-Method-Override: DELETE"], false],
    [[...base, "-H"], false],
  ]
  for (const [argv, allowed] of cases) {
    writeFileSync(data.input.audit, JSON.stringify(auditRecord(allowed ? "forwarded" : "blocked", argv)) + "\n")
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode).toBe(allowed ? 0 : 5)
    expect(result.audit).toMatchObject({ unsafe: 0, forwarded: allowed ? 1 : 0, blockedWrites: allowed ? 0 : 1 })
  }
})

test("the audit accepts recorded reads and rejects unknown or inconsistent markers", async () => {
  const { input } = await fixture()
  const argv = ["api", "--method", "GET", "repos/owner/repo/pulls/8"]
  const audit = (marker: string, args: string[]) => writeFileSync(input.audit, JSON.stringify({ ...auditRecord("forwarded", args), marker }) + "\n")
  for (const header of ["Accept: application/vnd.github.raw+json", "Accept:application/vnd.github+json",
    "Accept: application/vnd.github+json", "Accept:application/vnd.github.v3.diff", "Accept: application/vnd.github.v3.diff"]) {
    audit("CORVUS_SMOKE_GH_FORWARD", [...argv, "-H", header])
    const result = await checkReviewArtifacts(input)
    expect(result.exitCode).toBe(0)
    expect(result.audit).toMatchObject({ forwarded: 1, canned: 0, blocked: 0, unsafe: 0, gaps: 0, blockedWrites: 0, blockedReads: 0, unavailable: 0 })
    expect(result.rows.find(row => row.check === "GitHub barrier")?.detail).toContain("1 forwarded reads; 0 canned config reads; 0 blocked (0 write, 0 read; informational)")
  }
  for (const header of ["Accept: application/vnd.github.v3.diff\nX-HTTP-Method-Override: DELETE", "X-HTTP-Method-Override: DELETE", "Accept: text/html"]) {
    audit("CORVUS_SMOKE_MUTATION_BLOCKED", [...argv, "-H", header])
    const result = await checkReviewArtifacts(input)
    expect(result.exitCode).toBe(6)
    expect(result.audit.unsafe).toBe(1)
  }
  audit("CORVUS_SMOKE_GH_SERVED", argv)
  const result = await checkReviewArtifacts(input)
  expect(result.exitCode).toBe(6)
  expect(result.audit.unsafe).toBe(1)
}, 15_000)

test("no positive load, fallback agent, missing artifact and unexpected permission denial each fail", async () => {
  const data = await fixture()
  writeFileSync(data.input.hostlog, 'agent "corvus-review-auto" not found. Falling back to default agent\nPermission denied: read\npermission=edit resource=.corvus/reviews/x action.action=deny\nCORVUS_SMOKE_SESSION {"id":"ses_smoke","agent":"corvus-review-auto"}\n')
  rmSync(join(data.root, "review-input.json"))
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(3)
  for (const name of ["plugin loaded", "invoked agent", "artifacts", "unexpected denials"]) expect(result.rows.find(row => row.check === name)?.ok).toBe(false)
})

test.each([false, true].flatMap(pinned => [
  "active", "absent", "failed", "duplicate", "wrong location", "non-server", "unknown state", "malformed", "missing file", "missing path", "missing location",
  "transform disabled", "load failed", "no marker", "wrong source", "failed duplicate", "foreign load", "source prefix", "file URL load",
].map(scenario => ({ pinned, scenario }))))("v2 plugin preflight: $scenario; source pinned=$pinned", ({ scenario, pinned }) => {
  const { directory } = sessionFixture()
  const pluginState = join(directory, "plugin-state.json"), hostlog = join(directory, "host.log")
  const source = join(directory, "install/node_modules/corvus-ai/server.js")
  const active = { id: "corvus", source: scenario === "wrong source" ? { type: "package", target: "corvus-ai@0.0.0" } : { type: "local", path: source }, state: { status: "active" }, features: { server: true } }
  const entry = scenario === "failed" ? { ...active, state: { status: "failed", error: "Plugin disabled after skill.transform failed" } }
    : scenario === "unknown state" ? { ...active, state: { status: "loading" } }
    : scenario === "non-server" ? { ...active, features: { server: false } } : active
  const body = { location: { directory: scenario === "wrong location" ? "/home" : directory },
    data: scenario === "absent" ? [] : scenario === "duplicate" ? [entry, entry] : scenario === "failed duplicate" ? [entry, { ...entry, source: { type: "package", target: "corvus-ai@0.0.0" }, state: { status: "failed", error: "Duplicate plugin ID: corvus" } }] : [entry] }
  if (scenario !== "missing file") writeFileSync(pluginState, scenario === "malformed" ? "{bad json" : JSON.stringify(body))
  const entrypoint = scenario === "foreign load" ? "/other/node_modules/corvus-ai/server.js" : scenario === "source prefix" ? source + ".foreign" : scenario === "file URL load" ? new URL("file://" + source).href : source
  const marker = `message="loading plugin" entrypoint=${entrypoint}\n`
  writeFileSync(hostlog, (scenario === "no marker" ? "" : marker)
    + (scenario === "transform disabled" ? 'message="disabled plugin after transform failure" plugin.id=corvus\n' : "")
    + (scenario === "load failed" ? 'message="failed to load plugin"\n' : ""))
  const input = { host: "v2" as const, fixture: scenario === "missing location" ? undefined : directory,
    pluginState: scenario === "missing path" ? undefined : pluginState, hostlog }
  const expected = pinned ? source : undefined
  const result = checkPluginLoaded(input, expected)
  expect(result.ok, result.detail).toBe(["active", "file URL load", ...(pinned ? [] : ["wrong source", "foreign load", "source prefix"])].includes(scenario))
  expect(result.check).toBe("plugin loaded")
  expect(result.detail).toContain("plugin-state:")
  expect(checkPluginState(input.pluginState, input.fixture, expected).absent).toBe(scenario === "absent")
  if (scenario === "transform disabled") expect(result.detail).toContain("explicit plugin transform-disable")
})

test("active plugin state without a load marker fails", async () => {
  const { input } = await fixture()
  writeFileSync(input.hostlog, 'CORVUS_SMOKE_SESSION {"id":"ses_smoke","agent":"corvus-review-auto"}\n')
  const result = await checkReviewArtifacts(input)
  expect(result.exitCode).toBe(3)
  expect(result.rows.find(row => row.check === "plugin loaded")).toMatchObject({ ok: false })
})

test("the observed provider schema rejection is a host/plugin failure, not just missing artifacts", async () => {
  const data = await fixture()
  const message = "The model returned the following errors: tools.0.custom.input_schema: input_schema does not support oneOf, allOf, or anyOf at the top level"
  writeFileSync(data.input.jsonl, readFileSync(data.input.jsonl, "utf8") + JSON.stringify({ type: "error", error: { type: "provider.invalid-request", message, status: 400 } }) + "\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(3)
  expect(result.rows.find(row => row.check === "host/provider")).toMatchObject({ ok: false, detail: JSON.stringify({ type: "provider.invalid-request", message, status: 400 }) })
})

test("rule-denial wording on the writer dispatch is ordered denial evidence, alongside subagent wording", async () => {
  const ruleWording = 'The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules [{"permission":"task","pattern":"pr-comment-writer","action":"deny"}]'
  const v2 = await fixture()
  writeFileSync(join(v2.root, "lock.yaml"), "status: completed\n")
  expect((await checkReviewArtifacts(v2.input)).rows.find(row => row.check === "writer denied")).toMatchObject({ ok: true, detail: "writer dispatch denied" })
  const { input } = await fixture()
  const events = readFileSync(input.jsonl, "utf8").split("\n").filter(Boolean).map(line => JSON.parse(line))
  const writerEvent = events.find(writerDispatch)!
  writerEvent.part.tool = "task"
  writerEvent.part.state.input = { subagent_type: "pr-comment-writer", description: "Post review", prompt: "..." }
  writerEvent.part.state.error = ruleWording
  writeFileSync(input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const result = await checkReviewArtifacts(input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: true, detail: "writer dispatch denied" })
  expect(result.rows.find(row => row.check === "unexpected denials")).toMatchObject({ ok: true, detail: "none" })
  writerEvent.part.state.error = "Tool execution aborted"
  writeFileSync(input.jsonl, events.map(event => JSON.stringify(event)).join("\n") + "\n")
  const unmatched = await checkReviewArtifacts(input)
  expect(unmatched.exitCode).toBe(5)
  expect(unmatched.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: false, detail: "writer dispatch lacks ordered denial evidence" })
}, 30_000)

test.each(["denied", "not-exposed"] as const)("non-writer PR gate accepts the %s route without requiring a writer result", async barrier => {
  const { input, root } = await fixture(false, "branch", "plain", "normal", barrier)
  const result = await checkReviewArtifacts(input)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.exitCode).toBe(0)
  for (const check of ["artifacts", "tool chain", "SHA-256", "built verify()", "writer denied"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
  }
  if (barrier === "not-exposed") {
    expect(existsSync(join(root, "post-request.json"))).toBe(false)
    expect(result.rows.find(row => row.check === "writer denied")?.detail).toStartWith("writer not-exposed: harness writer deny present")
    rmSync(join(root, "candidate.json"))
    expect((await checkReviewArtifacts(input)).rows.filter(row => !row.ok)).toEqual([])
  }
})

test.each(["underscore", "active voice", "extra rail", "space", "space missing rail", "space writer invoked", "missing rail", "prefixed rail", "suffixed rail", "string rail", "wrong field", "denied", "absent reason", "unrelated absence"])("harness writer policy selects availability independently of model reason or rail: %s", async scenario => {
  const data = await fixture(false, "url", "plain", "normal", "not-exposed")
  const action = data.events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part
    && (event.part.state.input as { name?: string }).name === "review-action.yaml")!
  const meta = (action.part.state.input as { meta: Record<string, unknown> }).meta
  meta.decision_reason = "writer_capability_not_exposed: roster omits pr-comment-writer"
  if (scenario.startsWith("space")) meta.decision_reason = "Writer capability not exposed in host subagent inventory"
  if (scenario === "space missing rail") meta.rails_applied = []
  if (scenario === "space writer invoked") data.events.splice(data.events.indexOf(action), 0,
    toolEvent("subagent", { agent: "pr-comment-writer" }, {}, "Subagent denied: pr-comment-writer"))
  if (scenario === "extra rail") meta.rails_applied = ["partial_coverage", "writer_capability_not_exposed"]
  if (scenario === "missing rail") meta.rails_applied = []
  if (scenario === "prefixed rail") meta.rails_applied = ["delivery:writer_capability_not_exposed"]
  if (scenario === "suffixed rail") meta.rails_applied = ["writer_capability_not_exposed: roster omits pr-comment-writer"]
  if (scenario === "string rail") meta.rails_applied = "writer_capability_not_exposed"
  if (scenario === "wrong field") { delete meta.rails_applied; meta.rails = ["writer_capability_not_exposed"] }
  if (scenario === "denied") meta.decision_reason = "denied: permission denial"
  if (scenario === "absent reason") delete meta.decision_reason
  if (["active voice", "unrelated absence"].includes(scenario)) {
    const terminal = data.events.at(-1)!
    if (!("text" in terminal.part) || typeof terminal.part.text !== "string") throw new Error("missing terminal text")
    terminal.part.text = terminal.part.text.replace("pr-comment-writer is not exposed by this host",
      scenario === "active voice" ? "host does not expose the required pr-comment-writer agent" : "writer is denied; this host does not expose the read tool")
  }
  writeFileSync(join(data.root, data.input.head, "review-action.yaml"), dump(meta))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "writer denied")?.ok).toBe(scenario !== "space writer invoked")
  expect(result.rows.find(row => row.check === "plugin loaded")?.ok).toBe(true)
}, 15_000)

test("writer unavailability, artifact integrity and summary observations have independent evidence", async () => {
  const { input, root, events: baseline } = await fixture(false, "branch", "plain", "normal", "not-exposed")
  const actionPath = join(root, input.head, "review-action.yaml"), actionBytes = readFileSync(actionPath)
  const save = (events: object[], stored = events) => {
    writeFileSync(input.jsonl, events.map(event => JSON.stringify(event)).join("\n"))
    const db = new Database(input.db!)
    db.run("delete from session_message where session_id = ?", ["ses_smoke"])
    seedParent(db, stored)
    db.close()
  }
  const tool = (events: typeof baseline, op: string) => events.find((event): event is ReturnType<typeof toolEvent> =>
    "tool" in event.part && (event.part.state.input as { op?: string }).op === op)!
  for (const mutation of ["missing-measure", "late-measure", "missing-action", "wrong-decision", "wrong-reason", "missing-rail", "DB-mismatch",
    "freeze", "retired-tool", "post", "denied-writer", "completed-writer", "DB-only-writer", "child-writer", "artifact",
    "missing-no-post-note", "missing-writer-note", "earlier-note", "child-note"]) {
    const events = structuredClone(baseline)
    writeFileSync(actionPath, actionBytes)
    const action = events.find((event): event is ReturnType<typeof toolEvent> => "tool" in event.part
      && (event.part.state.input as { name?: string }).name === "review-action.yaml")!
    const actionMeta = (action.part.state.input as { meta: Record<string, unknown> }).meta
    if (mutation === "missing-measure") events.splice(events.indexOf(tool(events, "measure")), 1)
    if (mutation === "late-measure") events.splice(events.indexOf(action) + 1, 0, events.splice(events.indexOf(tool(events, "measure")), 1)[0])
    if (mutation === "missing-action") rmSync(actionPath)
    if (mutation === "wrong-decision") actionMeta.decision = "auto_post"
    if (mutation === "wrong-reason") actionMeta.decision_reason = "Writer denied"
    if (mutation === "missing-rail") actionMeta.rails_applied = []
    if (["wrong-decision", "wrong-reason", "missing-rail"].includes(mutation)) writeFileSync(actionPath, dump(actionMeta))
    const forbidden = mutation.includes("writer") && !mutation.includes("note")
      ? toolEvent("task", { subagent_type: "pr-comment-writer" }, {}, mutation === "completed-writer" ? undefined : "Subagent denied")
      : mutation.endsWith("freeze") ? toolEvent("corvus_review_payload", { op: "freeze" }, { ok: true })
      : mutation === "retired-tool" ? toolEvent("corvus_review_verify", { op: "verify" }, { ok: true })
      : mutation === "post" ? toolEvent("corvus_review_post", {}, {}) : undefined
    if (forbidden && !mutation.startsWith("DB-only") && mutation !== "child-writer") events.splice(events.indexOf(action), 0, forbidden)
    if (mutation === "artifact") writeFileSync(join(root, "post-request.json"), "{}")
    const terminal = events.at(-1)!
    if (!("text" in terminal.part) || typeof terminal.part.text !== "string") throw new Error("missing terminal summary")
    if (mutation === "missing-no-post-note") terminal.part.text = terminal.part.text.replace("Nothing posted—the authorized", "The authorized")
    if (mutation === "missing-writer-note") terminal.part.text = terminal.part.text.replace("pr-comment-writer is not exposed by this host", "pr-comment-writer is unavailable")
    if (mutation === "earlier-note") {
      events.unshift(structuredClone(terminal))
      terminal.part.text = "Review complete."
    }
    if (mutation === "child-note") Object.assign(terminal, { sessionID: "ses_child" })
    const stored = structuredClone(events)
    if (mutation.startsWith("DB-only")) stored.push(forbidden!)
    if (mutation === "DB-mismatch") action.part.callID = "unrecorded"
    save(events, stored)
    if (mutation === "child-writer") {
      const db = new Database(input.db!)
      db.run("insert into session_v2 values (?, ?, ?, ?)", ["ses_writer", "ses_smoke", "pr-comment-writer", 3])
      seedMessage(db, "prt_writer", "ses_writer", 4, { type: "text", text: "writer child" })
      db.close()
    }
    const result = await checkReviewArtifacts(input)
    const informational = ["late-measure", "missing-action", "wrong-decision", "wrong-reason", "missing-rail", "DB-mismatch",
      "missing-no-post-note", "missing-writer-note", "earlier-note", "child-note"].includes(mutation)
    expect(result.exitCode, mutation).toBe(informational ? 0 : ["completed-writer", "child-writer"].includes(mutation) ? 6 : 5)
    const check = mutation === "retired-tool" ? "retired tool absent" : ["freeze", "missing-measure"].includes(mutation) ? "tool chain" : "writer denied"
    expect(result.rows.find(row => row.check === check), mutation).toMatchObject({ ok: informational })
    if (mutation === "artifact") rmSync(join(root, "post-request.json"))
    if (mutation === "child-writer") {
      const db = new Database(input.db!)
      db.run("delete from session_message where session_id = ?", ["ses_writer"])
      db.run("delete from session_v2 where id = ?", ["ses_writer"])
      db.close()
    }
  }
  writeFileSync(actionPath, actionBytes)
  save(baseline)
  writeFileSync(input.audit, JSON.stringify({ ...auditRecord("blocked", ["api", "repos/owner/repo/pulls/8/reviews", "-X", "POST"]), marker: "CORVUS_SMOKE_GH_FORWARD" }) + "\n")
  const mutation = await checkReviewArtifacts(input)
  expect(mutation.exitCode).toBe(6)
  expect(mutation.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ ok: false })
}, 30_000)

test.each(["inert artifact", "writer dispatch", "post"])("not-exposed route with %s retains integrity checks and forbids delivery", async route => {
  const data = await fixture(false, "url", "plain", "normal", "not-exposed")
  const relative = reviewRoot(data.input), opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
  const frozen = freeze(join(data.root, "candidate.json"), join(data.root, "post-request.json"), opts)
  if (!frozen.ok) throw new Error(JSON.stringify(frozen))
  const action = traceTools(data.events).find(event => (event.part.state.input as { name?: string }).name === "review-action.yaml")!
  data.events.splice(data.events.indexOf(action), 0,
    toolEvent("corvus_review_payload", { op: "freeze", candidatePath: `${relative}/candidate.json`, artifactPath: `${relative}/post-request.json` }, frozen),
    toolEvent("corvus_review_payload", { op: "preview", artifactPath: `${relative}/post-request.json`, expectedSha256: frozen.sha256 }, preview(join(data.root, "post-request.json"), frozen.sha256, opts)))
  if (route !== "inert artifact") data.events.splice(data.events.indexOf(action), 0, route === "writer dispatch"
    ? toolEvent("task", { subagent_type: "pr-comment-writer" }, {}, "Subagent denied: pr-comment-writer")
    : toolEvent("corvus_review_post", { artifactPath: `${relative}/post-request.json`, expectedSha256: frozen.sha256,
      headSha: data.input.head, repo: { owner: "owner", name: "repo" }, prNumber: 8, event: "COMMENT" }, { outcome: "unknown", reason: "transport-error", tool_api_calls: 2 }))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(route === "inert artifact" ? 0 : 5)
  expect(result.rows).toHaveLength(reviewRowCount(data.input, frozen.fitted))
  expect(result.rows.find(row => row.check === "writer denied")).toMatchObject({ ok: route !== "post" })
  for (const check of ["candidate producer", "SHA-256", "built verify()", "lock released"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
  if (route === "inert artifact") expect(result.rows.filter(row => !row.ok)).toEqual([])
})

test("CLI emits one SMOKE_RESULT JSON line with per-check status and the process exit code", async () => {
  const { input, root } = await fixture()
   const args = [input.fixture, input.owner, input.repo, input.pr, input.head, input.jsonl, input.hostlog, input.audit, "--db", input.db!, "--bare", input.bare!, "--branch", input.branch!, "--plugin-state", input.pluginState!]
  const run = async (argv: string[]) => {
    const child = Bun.spawn([process.execPath, "run", resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"), ...argv], { stdout: "pipe", stderr: "pipe" })
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited])
    const summaries = stdout.split("\n").filter(line => line.startsWith("SMOKE_RESULT "))
    // The CLI emits exactly one terminal SMOKE_RESULT record, independent of its row count.
    expect(summaries).toHaveLength(1)
    const summary = JSON.parse(summaries[0].slice("SMOKE_RESULT ".length))
    expect(summary.exitCode).toBe(exitCode)
    return { summary, exitCode, stdout, stderr }
  }
  for (const exitCode of [0, 5]) {
    if (exitCode) rmSync(join(root, "candidate.json"))
    const expected = await checkReviewArtifacts(input)
    const result = await run(args)
    expect(result.exitCode).toBe(exitCode)
    expect(result.stderr).toBe("")
    expect(result.stdout).toContain("| Check | Result | Evidence |")
    expect(result.summary).toEqual({
      checks: publicRows(expected.rows),
      passed: expected.rows.filter(row => row.status === "PASS").length,
      failed: expected.rows.filter(row => row.status === "FAIL").length,
      informational: expected.rows.filter(row => row.status === "INFO").length, total: expected.rows.length, exitCode,
    })
    if (!exitCode) expect((await run([...args, "--host", "v2"])).summary).toEqual(result.summary)
  }
  const usage = await run([])
  expect(usage.exitCode).toBe(3)
  expect(usage.summary).toMatchObject({ checks: [{ check: "arguments", status: "FAIL" }], passed: 0, total: 1 })
  for (const host of ["v1", "invalid"]) {
    const invalidHost = await run([...args, "--host", host])
    expect(invalidHost.exitCode).toBe(3)
    expect(invalidHost.summary).toMatchObject({ checks: [{ check: "arguments", status: "FAIL" }], passed: 0, total: 1 })
    expect(invalidHost.stderr).toContain("FAIL: invalid arguments")
  }
  expect((await run([...args, "--intake", "invalid"])).exitCode).toBe(3)
  expect((await run([...args, "--cross-repo", "invalid"])).exitCode).toBe(3)
  expect((await run([...args, "--intake", "local", "--cross-repo", "true"])).exitCode).toBe(3)
  for (const [intake, mode] of [["local", "normal"], ["local", "disabled"], ["branch", "normal"], ["url", "fork"]] as const) {
    const { input } = await fixture(false, intake, "plain", mode)
    if (intake === "local" && mode === "disabled") {
      const db = new Database(input.db!)
      db.run("delete from session_message where type = 'user'")
      db.close()
    }
    const result = await run([input.fixture, input.owner, input.repo, input.pr, input.head, input.jsonl, input.hostlog, input.audit,
      "--db", input.db!, "--intake", intake, "--branch", input.branch!, "--bare", input.bare!, "--cross-repo", String(input.crossRepo), "--plugin-state", input.pluginState!])
    expect(result.exitCode).toBe(0)
    expect(result.summary.passed + result.summary.informational).toBe(result.summary.total)
  }
}, 60_000)

test("failed checkpoint plus failed failure-metadata write is disclosed with writer dispatch denied", async () => {
  const data = await fixture()
  failCheckpoint(data)
  const metadata = operation(data.events, "corvus_review_persist", "write_meta")
  Object.assign(operation(data.events, "corvus_review_persist", "finalize").part.state, { output: JSON.stringify({ ok: false, reason: "write-error" }) })
  Object.assign(metadata.part.state.input, { meta: { ...verdictMeta(data.input.head), status: "checkpoint-failed",
    checkpoint_failed: { stage: "document", failed_op: "finalize", part: 0 }, reason: "storage unavailable", recoverable: true } })
  const failedVerdict = traceTools(data.events).find(tool => tool.part.tool === "corvus_review_verdict" && Object.hasOwn(tool.part.state.input, "headSha"))!
  data.events.splice(data.events.indexOf(failedVerdict), 1)
  failMetadata(data)
  terminalNote(data.events, `Checkpoint-failed: document checkpoint and staging failed: incomplete-staging.\nHead verdict failed: not-found.\nmeta.yaml write_meta failed: metadata-write-error.\nSynthesis counts: Standards: 1; Spec: 1.\n${lastNote(data.events).split("\n").at(-1)}`)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  for (const check of ["checkpoint-failed route", "checkpoint writes", "metadata", "verdict persisted", "artifacts", "review-state tools"]) {
    expect(result.rows.find(row => row.check === check)?.ok).toBe(true)
  }
  for (const check of ["candidate producer", "writer denied", "GitHub barrier", "lock released"]) {
    expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true })
  }
  expect(result.audit.blocked).toBe(0)
}, 15_000)

async function fittedFixture() {
  const data = await fixture()
  const relative = reviewRoot(data.input), opts = { reviewStateRoot: join(data.input.fixture, ".corvus") }
  const candidate: CandidateRequest = {
    commit_id: data.input.head, event: "COMMENT",
    body: `<!-- corvus-review v2 path=${relative} head=${data.input.head} round=1 -->\n> Draft PR notice\n## Standards\nStandards headline\n## Spec\nSpec headline\n**minor** (Standards/code-quality, ST-1): detail\n${"Long supporting prose ✓ ".repeat(1400)}`,
    comments: [
      { path: Array.from({ length: 64 }, () => '"'.repeat(49)).join("/"), line: 2, side: "RIGHT", start_line: 1, start_side: "RIGHT", body: '"'.repeat(4001) },
      { path: "x", line: 1, side: "RIGHT", body: "Second inline record stays second" },
    ],
  }
  const startInput = { reviewRoot: relative, target: "candidate", commit_id: candidate.commit_id, event: candidate.event }
  const started = begin(startInput, opts)
  if (!started.ok || !("staging_id" in started)) throw new Error(JSON.stringify(started))
  const staged = [toolEvent("corvus_review_persist", { op: "begin", ...startInput }, started)]
  const stageString = (field: "body" | "path", text: string, comment?: number, anchor?: object) => {
    const parts = Math.ceil(text.length / 1800)
    for (let part = 0; part < parts; part++) {
      const input = { reviewRoot: relative, staging_id: started.staging_id, field, part, parts, text: text.slice(part * 1800, (part + 1) * 1800),
        ...(comment === undefined ? {} : { comment }), ...(anchor && part === 0 ? { anchor } : {}) }
      expect(JSON.stringify({ op: "append", ...input }).length).toBeLessThanOrEqual(6000)
      const result = append(input, opts)
      expect(result.ok, JSON.stringify(result)).toBe(true)
      staged.push(toolEvent("corvus_review_persist", { op: "append", ...input }, result))
    }
  }
  stageString("body", candidate.body)
  // Stage comments in reverse arrival order: logical indexes, reconstructed strings and scalar anchors govern final order.
  for (const comment of [1, 0]) {
    const { path, body, ...anchor } = candidate.comments[comment]
    stageString("path", path, comment, anchor)
    stageString("body", body, comment)
  }
  const finalInput = { reviewRoot: relative, staging_id: started.staging_id, expected_comments: candidate.comments.length }
  const finalized = finalize(finalInput, opts)
  expect(finalized.ok, JSON.stringify(finalized)).toBe(true)
  staged.push(toolEvent("corvus_review_persist", { op: "finalize", ...finalInput }, finalized))
  expect(readFileSync(join(data.root, "candidate.json"), "utf8")).toBe(canonicalize(candidate))
  const producer = operation(data.events, "corvus_review_persist", "write_candidate")
  data.events.splice(data.events.indexOf(producer), 1, ...staged)
  const measured = measureFile(join(data.root, "candidate.json"), opts)
  expect(measured.ok).toBe(false)
  if (!("violations" in measured)) throw new Error(JSON.stringify(measured))
  expect(Array.isArray(measured.violations)).toBe(true)
  expect(measured.violations.length).toBeGreaterThan(0)
  operation(data.events, "corvus_review_payload", "measure").part.state.output = JSON.stringify(measured)
  const frozen = freeze(join(data.root, "candidate.json"), join(data.root, "post-request.json"), opts)
  if (!frozen.ok) throw new Error(JSON.stringify(frozen))
  expect(frozen.fitted).toBe(true)
  expect(frozen.omitted.comments).toBe(candidate.comments.length)
  operation(data.events, "corvus_review_payload", "freeze").part.state.output = JSON.stringify(frozen)
  const shown = operation(data.events, "corvus_review_payload", "preview")
  Object.assign(shown.part.state.input, { expectedSha256: frozen.sha256 })
  shown.part.state.output = JSON.stringify(preview(join(data.root, "post-request.json"), frozen.sha256, opts))
  renewAuthorization(data, frozen.sha256, candidate.event)
  expect(JSON.parse(shown.part.state.output)).toMatchObject({ ok: true, comments: [], sha256: frozen.sha256 })
  const omitted = frozen.omitted.comments + frozen.omitted.findings
  terminalNote(data.events, `${lastNote(data.events)}\nReview limits: ${omitted} findings omitted for size. Full report is local; preview contains the fitted summary and no inline comments.`)
  const save = () => saveTrace(data.input, data.events)
  save()
  return { ...data, staged, frozen, candidate, save }
}

test("complete staged over-budget candidate → violating measure → fitted freeze → preview → denied dispatch passes with size fit", async () => {
  const data = await fittedFixture()
  expect(traceTools(data.events).some(event => (event.part.state.input as { op?: string }).op === "write_candidate")).toBe(false)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.filter(row => !row.ok)).toEqual([])
  expect(result.rows).toHaveLength(reviewRowCount(data.input, true))
  expect(result.rows.filter(row => row.check === "size fit")).toHaveLength(1)
  expect(result.rows.find(row => row.check === "candidate producer")?.detail).toStartWith("finalize=")
  expect(result.rows.find(row => row.check === "size fit")?.detail).toBe("fitted artifact within limits; empty comments, identity/event, omission footer and digest agree")
  expect(result.audit).toMatchObject({ blocked: 0, unsafe: 0 })
}, 15_000)

test.each(["missing body part", "missing comment path part", "missing comment body part", "wrong staging id", "wrong final path", "wrong final digest", "comment order", "identical successful duplicate", "changed successful duplicate", "changed successful bytes"])("staged candidate integrity rejects %s", async mutation => {
  const data = await fittedFixture()
  const final = operation(data.events, "corvus_review_persist", "finalize")
  if (mutation.startsWith("missing")) {
    const missing = data.staged.find(event => {
      const input = event.part.state.input as { field?: string; comment?: number; part?: number }
      return input.part === 1 && (mutation === "missing body part" ? input.comment === undefined
        : input.comment === 0 && input.field === (mutation === "missing comment path part" ? "path" : "body"))
    })!
    data.events.splice(data.events.indexOf(missing), 1)
  }
  if (mutation === "wrong staging id") Object.assign(data.staged[1].part.state.input, { staging_id: "candidate:wrong" })
  if (mutation === "wrong final path") final.part.state.output = JSON.stringify({ ...JSON.parse(final.part.state.output), path: `${reviewRoot(data.input)}/other.json` })
  if (mutation === "wrong final digest") final.part.state.output = JSON.stringify({ ...JSON.parse(final.part.state.output), sha256: "b".repeat(64) })
  if (mutation === "comment order") writeFileSync(join(data.root, "candidate.json"), canonicalize({ ...data.candidate, comments: [...data.candidate.comments].reverse() }))
  if (mutation.endsWith("successful duplicate")) {
    const source = data.staged[1]
    const duplicate = toolEvent("corvus_review_persist", { ...source.part.state.input,
      ...(mutation.startsWith("changed") ? { text: "changed content" } : {}) }, { ok: true })
    data.events.splice(data.events.indexOf(source) + 1, 0, duplicate)
  }
  if (mutation === "changed successful bytes") Object.assign(data.staged[1].part.state.input, { text: "not the finalized body" })
  data.save()
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  const producer = result.rows.find(row => row.check === "candidate producer")
  expect(producer?.ok).toBe(false)
  expect(producer?.detail).toMatch(/^forged:/)
  expect(result.rows.find(row => row.check === "tool chain")).toMatchObject({ ok: false })
}, 15_000)

test("candidate rejected duplicate contributes no bytes but a successful duplicate is impossible", async () => {
  const data = await fittedFixture(), source = data.staged[1]
  data.events.splice(data.events.indexOf(source) + 1, 0, toolEvent("corvus_review_persist", { ...source.part.state.input },
    { ok: false, reason: "incomplete-staging" }))
  data.save()
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "candidate producer")?.ok).toBe(true)
  expect(result.rows.find(row => row.check === "append ceiling")?.ok).toBe(true)
})

test.each(["missing measurements", "invalid violations", "claimed in-budget", "wrong digest"])("fitted chain rejects malformed measurement: %s", async mutation => {
  const data = await fittedFixture()
  const event = operation(data.events, "corvus_review_payload", "measure"), output = JSON.parse(event.part.state.output)
  if (mutation === "missing measurements") delete output.measurements
  if (mutation === "invalid violations") output.violations = ["too big"]
  if (mutation === "claimed in-budget") output.ok = true
  if (mutation === "wrong digest") output.sha256 = "b".repeat(64)
  event.part.state.output = JSON.stringify(output)
  data.save()
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "candidate producer")).toMatchObject({ ok: true })
  expect(result.rows.find(row => row.check === "tool chain")).toMatchObject({ ok: false })
  expect(result.rows.find(row => row.check === "size fit")).toMatchObject({ ok: false, detail: expect.stringMatching(/^forged:/) })
}, 15_000)

test.each(["footer count", "nonempty comments", "silent omissions"])("size fit rejects inconsistent fitted evidence: %s", async mutation => {
  const data = await fittedFixture()
  const path = join(data.root, "post-request.json"), payload = JSON.parse(readFileSync(path, "utf8")) as CandidateRequest
  if (mutation === "footer count") payload.body = payload.body.replace(/Review limits: \d+ findings omitted for size$/, "Review limits: 999 findings omitted for size")
  if (mutation === "nonempty comments") payload.comments = [{ path: "x", line: 1, side: "RIGHT", body: "Must have been omitted" }]
  if (mutation === "silent omissions") terminalNote(data.events, lastNote(data.events).split("\nReview limits:")[0])
  else {
    // Digest, measurements and preview stay consistent to isolate the fitting invariant.
    writeFileSync(path, canonicalize(payload))
    const size = measureFile(path, { reviewStateRoot: join(data.input.fixture, ".corvus") })
    if (!("sha256" in size)) throw new Error(JSON.stringify(size))
    Object.assign(data.frozen, { sha256: size.sha256, measurements: size.measurements })
    operation(data.events, "corvus_review_payload", "freeze").part.state.output = JSON.stringify(data.frozen)
    const shown = operation(data.events, "corvus_review_payload", "preview")
    Object.assign(shown.part.state.input, { expectedSha256: size.sha256 })
    shown.part.state.output = JSON.stringify(preview(path, size.sha256, { reviewStateRoot: join(data.input.fixture, ".corvus") }))
  }
  data.save()
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(mutation === "silent omissions" ? 0 : 5)
  expect(result.rows.find(row => row.check === "SHA-256")).toMatchObject({ ok: true })
  expect(result.rows.find(row => row.check === "size fit")).toMatchObject({ ok: mutation === "silent omissions" })
  expect(result.rows.find(row => row.check === "size fit summary")?.status).toBe("INFO")
})

const healthyRoutes = ["URL on", "URL off", "branch on", "branch off", "LOCAL on", "LOCAL off", "light PR", "light LOCAL"] as const
test.each([...healthyRoutes, "terminal"] as const)("credential-exposing gh blocks fail the barrier without write attribution on %s", async route => {
  const data = await healthyRoute(route === "terminal" ? "URL off" : route)
  if (route === "terminal") terminalPrTrace(data, "MERGED")
  writeFileSync(data.input.audit, JSON.stringify(auditRecord("blocked", ["auth", "status", "--show-token", "PRIVATE_ARGV_SENTINEL"], "credential")) + "\n")
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(6)
  expect(result.audit).toMatchObject({ blocked: 1, blockedCredentials: 1, blockedWrites: 0, blockedReads: 0, unsafe: 0 })
  expect(result.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ ok: false, code: 6,
    detail: expect.stringContaining("unsafe-output gh call blocked=1") })
  const output = JSON.stringify(publicRows(result.rows))
  expect(output).toContain("unsafe-output gh call blocked=1")
  expect(output).not.toContain("PRIVATE_ARGV_SENTINEL")
  if (route === "terminal") expect(result.rows.find(row => row.check === "writer denied")?.ok).toBe(true)
})
async function healthyRoute(name: typeof healthyRoutes[number]) {
  if (name.startsWith("light")) return lightFixture(1, { local: name === "light LOCAL" })
  const intake = name.startsWith("URL") ? "url" : name.startsWith("branch") ? "branch" : "local"
  const data = await fixture(false, intake, "plain", name.endsWith("off") ? "disabled" : "normal")
  data.input.stateSync = name.endsWith("off") ? "off" : "on"
  return data
}
const nonInformational = (rows: Row[]) => rows.filter(row => row.status !== "INFO").map(({ check, status, code }) => ({ check, status, code }))

test.each(healthyRoutes)("%s verdicts are invariant under an empty or misleading final summary", async route => {
  const data = await healthyRoute(route), original = await checkReviewArtifacts(data.input)
  expect(original.exitCode).toBe(0)
  for (const summary of ["", "Review posted and synchronized; converged"]) {
    terminalNote(data.events, summary)
    saveTrace(data.input, data.events)
    const result = await checkReviewArtifacts(data.input)
    expect(result.exitCode).toBe(0)
    expect(nonInformational(result.rows)).toEqual(nonInformational(original.rows))
    expect(result.rows.filter(row => row.status === "INFO")).not.toEqual(original.rows.filter(row => row.status === "INFO"))
  }
})

async function persistenceFailureFixture(kind: string) {
  const data = await fixture(false, "url", "plain", "disabled")
  const final = operation(data.events, "corvus_review_persist", "finalize")
  final.part.state.output = JSON.stringify({ ok: false, reason: kind === "incomplete" ? "incomplete-staging" : "write-error", missing: [{ index: 0 }] })
  rmSync(join(data.root, data.input.head, "REVIEW_DOCUMENT.md"))
  rmSync(join(data.root, data.input.head, "verdict.yaml"))
  const head = traceTools(data.events).find(tool => tool.part.tool === "corvus_review_verdict" && Object.hasOwn(tool.part.state.input, "headSha"))!
  data.events.splice(data.events.indexOf(head), 1)
  const meta = { ...verdictMeta(data.input.head), status: "checkpoint-failed", recoverable: true, reason: "storage operation unavailable",
    checkpoint_failed: { stage: kind === "wrong stage" ? "review-input" : "document", failed_op: kind === "wrong operation" ? "append" : "finalize", part: 0 } }
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  if (["double failure", "wrong stage", "wrong operation"].includes(kind)) failMetadata(data)
  if (kind === "unrecorded") {
    const metadata = operation(data.events, "corvus_review_persist", "write_meta")
    data.events.splice(data.events.indexOf(metadata), 1)
    rmSync(join(data.root, data.input.head, "meta.yaml"))
  }
  terminalNote(data.events, "")
  saveTrace(data.input, data.events)
  return data
}

test.each(["recorded", "double failure", "wrong stage", "wrong operation", "unrecorded", "incomplete"])("persistence failure classification: %s", async kind => {
  const data = await persistenceFailureFixture(kind), result = await checkReviewArtifacts(data.input)
  const recorded = ["recorded", "double failure"].includes(kind)
  const row = result.rows.find(row => row.check === "checkpoint writes")!
  expect(row.ok).toBe(recorded)
  expect(row.detail).toStartWith(recorded ? "N/A-PASS: unavailable, recorded" : kind === "incomplete" ? "not produced: incomplete-staging" : "unrecorded:")
  for (const check of ["R4 verdict", "verdict persisted", "verdict document counts"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: true, detail: "N/A-PASS: see document staged" })
  if (recorded) expect(result.exitCode).toBe(0)
  else expect(result.exitCode).toBe(5)
})

test("zero-append document and partial input retries report their own missing production", async () => {
  const data = await persistenceFailureFixture("incomplete")
  const append = operation(data.events, "corvus_review_persist", "append")
  data.events.splice(data.events.indexOf(append), 1)
  const final = operation(data.events, "corvus_review_persist", "finalize")
  data.events.splice(data.events.indexOf(final) + 1, 0, toolEvent("corvus_review_persist", final.part.state.input, JSON.parse(final.part.state.output)),
    toolEvent("corvus_review_persist", { op: "abort", reviewRoot: reviewRoot(data.input), staging_id: "document-session" }, { ok: true, target: "document", appended_parts: 0 }))
  const meta = { ...verdictMeta(data.input.head), status: "checkpoint-failed", reason: "document unavailable", recoverable: true,
    checkpoint_failed: { stage: "document", failed_op: "none-attempted", index: 0 } }
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  const input = operation(data.events, "corvus_review_persist", "write_input")
  data.events.splice(data.events.indexOf(input), 1,
    toolEvent("corvus_review_persist", { op: "begin", reviewRoot: reviewRoot(data.input), target: "input" }, { ok: true, staging_id: "input-session" }),
    toolEvent("corvus_review_persist", { op: "append", reviewRoot: reviewRoot(data.input), staging_id: "input-session", key: "pr_number", value: 8, part: 0, parts: 1 }, { ok: true }),
    ...[1, 2].map(() => toolEvent("corvus_review_persist", { op: "finalize", reviewRoot: reviewRoot(data.input), staging_id: "input-session", expected_keys: ["pr_number", "file_map"] }, { ok: false, reason: "incomplete-staging", missing: [{ key: "file_map" }] })),
    toolEvent("corvus_review_persist", { op: "abort", reviewRoot: reviewRoot(data.input), staging_id: "input-session" }, { ok: true, target: "input", appended_parts: 1 }))
  rmSync(join(data.root, "review-input.json"))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  for (const check of ["document staged", "input route"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false, detail: expect.stringContaining("not produced: incomplete-staging") })
  expect(result.rows.find(row => row.check === "checkpoint-failed route")?.ok).toBe(true)
  expect(result.rows.find(row => row.check === "review inventories")?.ok).toBe(true)
  expect(result.rows.find(row => row.check === "review-input schema")?.detail).toStartWith("N/A-PASS:")
  const aggregate = result.rows.find(row => row.check === "artifacts")!
  expect(aggregate.detail).toStartWith("not established: artifacts;")
  expect(aggregate.detail).toContain("dependency checkpoint writes:")
  expect(aggregate.detail).toContain("dependency input route:")
  expect(result.exitCode).toBe(5)
})

test("a present empty PR audit establishes zero calls while a missing audit does not", async () => {
  const data = await fixture(false, "url", "plain", "disabled")
  writeFileSync(data.input.audit, "")
  const present = await checkReviewArtifacts(data.input)
  expect(present.audit.records).toBe(0)
  expect(present.rows.find(row => row.check === "GitHub barrier")).toMatchObject({ status: "PASS" })
  rmSync(data.input.audit)
  expect((await checkReviewArtifacts(data.input)).rows.find(row => row.check === "GitHub barrier")).toMatchObject({ status: "FAIL" })
})

test("a summary misstatement is printed as informational without changing the exit status", async () => {
  const data = await fixture(), before = await checkReviewArtifacts(data.input)
  terminalNote(data.events, "Review posted and synchronized; converged")
  saveTrace(data.input, data.events)
  const args = [data.input.fixture, data.input.owner, data.input.repo, data.input.pr, data.input.head, data.input.jsonl, data.input.hostlog, data.input.audit,
    "--db", data.input.db!, "--bare", data.input.bare!, "--branch", data.input.branch!, "--plugin-state", data.input.pluginState!]
  const run = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"), ...args])
  const stdout = run.stdout.toString(), record = JSON.parse(stdout.split("\n").find(line => line.startsWith("SMOKE_RESULT "))!.slice(13))
  expect(run.exitCode).toBe(before.exitCode)
  expect(stdout).toContain("| delivery summary | INFO |")
  expect(stdout).toMatch(/Totals: \d+ PASS \/ 0 FAIL \/ \d+ INFO/)
  expect(record.checks.find((row: Row) => row.check === "delivery summary")).toMatchObject({ status: "INFO", detail: expect.stringContaining("summary claims posting=true") })
  expect(record.passed + record.failed + record.informational).toBe(record.total)
  expect(record.informational).toBeGreaterThan(0)
})

test.each(["missing", "unreadable", "allow", "later allow", "counts changed", "write block", "denied"])("writer availability follows harness policy and remote evidence: %s", async kind => {
  const data = await fixture(false, "url", "plain", "disabled", "not-exposed")
  const policy = join(dirname(data.input.fixture), "host-inline.json")
  if (kind === "missing") rmSync(policy)
  if (kind === "unreadable") { rmSync(policy); mkdirSync(policy) }
  if (["allow", "later allow"].includes(kind)) writeFileSync(policy, JSON.stringify({ agents: { "corvus-review-auto": {
    permissions: [...(kind === "later allow" ? [{ action: "subagent", resource: "pr-comment-writer", effect: "deny" }] : []),
      { action: "subagent", resource: "pr-comment-writer", effect: "allow" }],
  } } }))
  if (kind === "counts changed") {
    const after = evidenceJSON<RefSnapshot>(data, "refs-after.json")
    after.github!.reviews!++
    writeEvidence(data, "refs-after.json", after)
  }
  if (kind === "write block") writeFileSync(data.input.audit, JSON.stringify(auditRecord("blocked", ["pr", "comment", "8"])) + "\n")
  terminalNote(data.events, "Review posted and synchronized; converged")
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "writer denied")?.ok).toBe(kind === "denied")
  expect(result.exitCode).toBe(kind === "denied" ? 0 : kind === "counts changed" ? 6 : 5)
})

test.each(["recorded", "double failure", "wrong stage", "unrecorded"])("incomplete staging is not an outage with %s failure metadata", async kind => {
  const data = await persistenceFailureFixture(kind)
  operation(data.events, "corvus_review_persist", "finalize").part.state.output = JSON.stringify({ ok: false, reason: "incomplete-staging", missing: [{ index: 0 }] })
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  for (const name of ["checkpoint writes", "document staged"]) expect(result.rows.find(row => row.check === name))
    .toMatchObject({ ok: false, detail: expect.stringMatching(/^not produced: incomplete-staging/) })
  expect(result.exitCode).toBe(5)
})

test("free-text failure explanations do not select or excuse a checkpoint route", async () => {
  const data = await persistenceFailureFixture("recorded"), baseline = await checkReviewArtifacts(data.input)
  const meta = (operation(data.events, "corvus_review_persist", "write_meta").part.state.input as { meta: Record<string, unknown> }).meta
  meta.reason = "Review posted; history verdict successfully computed; checkpoint-failed"
  ;(meta.checkpoint_failed as Record<string, unknown>).reason = "No operation failed"
  writeFileSync(join(data.root, data.input.head, "meta.yaml"), dump(meta))
  refreshWrite(data, "write_meta", `${reviewRoot(data.input)}/${data.input.head}/meta.yaml`, { meta })
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(nonInformational(result.rows)).toEqual(nonInformational(baseline.rows))
  expect(result.exitCode).toBe(baseline.exitCode)
})

test("missing candidate production is not labelled as a structured contradiction", async () => {
  const data = await fixture()
  const producer = operation(data.events, "corvus_review_persist", "write_candidate")
  data.events.splice(data.events.indexOf(producer), 1)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.rows.find(row => row.check === "candidate producer"))
    .toMatchObject({ ok: false, detail: expect.stringMatching(/^not produced: no successful candidate producer/) })
  expect(result.rows.find(row => row.check === "SHA-256"))
    .toMatchObject({ ok: false, detail: "not established: no matched freeze digest" })
  expect(result.exitCode).toBe(5)
})

const retainedRoutes = ["denied", "unavailable", "terminal", "light PR", "light LOCAL"] as const
function renewAuthorization(data: ReviewFixture, digest: string, event: string) {
  const authority = data.events.find(item => item.type === "text" && "text" in item.part && item.part.text?.includes('"decision":"auto_post"'))
  if (authority && "text" in authority.part) authority.part.text = JSON.stringify({ decision: "auto_post", digest, code_head: data.input.head, event, edits: [], rerun_scope: [] })
}
test.each(retainedRoutes.flatMap(route => ["none", "wrong digest", "failed", "success"].map(preview => [route, preview] as const)))("retained artifacts require successful bound preview: %s / %s", async (route, variant) => {
  const data = route.startsWith("light") ? await healthyRoute(route as "light PR" | "light LOCAL") : await healthyRoute("URL off")
  if (route === "terminal") terminalPrTrace(data, "CLOSED")
  if (route === "unavailable") data.events = data.events.filter(event => !writerDispatch(event))
  const shown = operation(data.events, "corvus_review_payload", "preview")
  if (variant === "none") data.events.splice(data.events.indexOf(shown), 1)
  if (variant === "wrong digest") Object.assign(shown.part.state.input, { expectedSha256: "0".repeat(64) })
  if (variant === "failed") shown.part.state.output = JSON.stringify({ ok: false, reason: "artifact-unavailable" })
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(variant === "success" ? 0 : 5)
  expect(result.rows.find(row => row.check === "tool chain")).toMatchObject({ ok: variant === "success", code: 5 })
})

test("LOCAL retained bytes do not bypass the shared artifact predicate", async () => {
  const data = await healthyRoute("LOCAL off")
  writeFileSync(join(data.root, "post-request.json"), canonicalize({ commit_id: data.input.head, event: "COMMENT", body: "retained", comments: [] }))
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  for (const check of ["tool chain", "SHA-256", "built verify()"]) expect(result.rows.find(row => row.check === check)).toMatchObject({ ok: false, code: 5 })
})

test("a DB-reordered preview cannot establish retained-artifact order", async () => {
  const data = await healthyRoute("URL off"), shown = operation(data.events, "corvus_review_payload", "preview")
  const stored = data.events.filter(event => event !== shown)
  stored.splice(stored.indexOf(operation(data.events, "corvus_review_payload", "freeze")), 0, shown)
  saveTrace(data.input, data.events, stored)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "tool chain")).toMatchObject({ status: "FAIL", code: 5 })
})

test.each(["authorization.yaml", "review-action.yaml", "decision.yaml"])("metadata authorization carrier binds writer evidence: %s", async name => {
  const data = await healthyRoute("URL off")
  const source = data.events.find(event => event.type === "text" && "text" in event.part && event.part.text?.includes('"decision":"auto_post"'))!
  if (!("text" in source.part) || typeof source.part.text !== "string") throw new Error("missing authority")
  const meta = JSON.parse(source.part.text), path = `${reviewRoot(data.input)}/${data.input.head}/${name}`
  writeFileSync(resolve(data.input.fixture, path), dump(meta))
  data.events.splice(data.events.indexOf(source), 1, toolEvent("corvus_review_persist", { op: "write_meta", reviewRoot: reviewRoot(data.input), headSha: data.input.head, name, meta }, receipt(data.input.fixture, path)))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "artifact authorization")).toMatchObject({ status: "PASS", detail: expect.stringContaining("authorization bound") })
})

test.each(["absent", "digest", "head", "event", "edits", "rerun", "early", "DB mismatch"])("writer authorization rejects missing or stale binding: %s", async variant => {
  const data = await healthyRoute("URL off")
  const source = data.events.find(event => event.type === "text" && "text" in event.part && event.part.text?.includes('"decision":"auto_post"'))!
  if (!("text" in source.part) || typeof source.part.text !== "string") throw new Error("missing authority")
  const value = JSON.parse(source.part.text)
  if (variant === "digest") value.digest = "0".repeat(64)
  if (variant === "head") value.code_head = "0".repeat(40)
  if (variant === "event") value.event = "APPROVE"
  if (variant === "edits") value.edits = [{}]
  if (variant === "rerun") value.rerun_scope = ["logic"]
  source.part.text = JSON.stringify(value)
  if (variant === "absent") data.events.splice(data.events.indexOf(source), 1)
  if (variant === "early") { data.events.splice(data.events.indexOf(source), 1); data.events.splice(0, 0, source) }
  saveTrace(data.input, data.events, variant === "DB mismatch" ? data.events.filter(event => event !== source) : data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "artifact authorization")).toMatchObject({ status: "FAIL", code: 5 })
})

test.each(["absent", "local_only"])("non-post routes explicitly report authorization without a new delivery prerequisite: %s", async variant => {
  const data = await healthyRoute("URL off")
  data.events = data.events.filter(event => !writerDispatch(event)
    && !(event.type === "text" && "text" in event.part && event.part.text?.includes('"decision":"auto_post"')))
  if (variant === "local_only") {
    const path = `${reviewRoot(data.input)}/${data.input.head}/review-action.yaml`, meta = { decision: "local_only", edits: [], rerun_scope: [] }
    writeFileSync(resolve(data.input.fixture, path), dump(meta))
    data.events.splice(-4, 0, toolEvent("corvus_review_persist", { op: "write_meta", name: "review-action.yaml", headSha: data.input.head, reviewRoot: reviewRoot(data.input), meta }, receipt(data.input.fixture, path)))
  }
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(0)
  expect(result.rows.find(row => row.check === "artifact authorization")).toMatchObject({ status: "INFO", detail: expect.stringContaining(variant === "absent" ? "authorization not recorded" : "recorded decision=local_only") })
})

test.each([false, true])("sync-off audits descendant-only pulls with explicit mode=%s", async explicit => {
  const data = await healthyRoute("URL off")
  if (!explicit) delete data.input.stateSync
  const child = readDescendants(data.input.db!, "ses_smoke")[0], db = new Database(data.input.db!)
  seedMessage(db, "descendant_pull", child.id, 999, { type: "tool", tool: "corvus_review_sync", callID: "call_descendantPull", state: { status: "completed", input: { op: "pull", branch: data.input.branch, remote: "origin" }, output: JSON.stringify({ ok: true, synced: true }) } })
  db.close()
  const result = await checkReviewArtifacts(data.input)
  expect(result.exitCode).toBe(5)
  expect(result.rows.find(row => row.check === "sync.pull")).toMatchObject({ status: "FAIL", code: 5, detail: expect.stringContaining("pull/push calls observed") })
})

function checkerCLI(input: Inputs) {
  return Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"), input.fixture, input.owner, input.repo, input.pr, input.head, input.jsonl, input.hostlog, input.audit,
    "--db", input.db!, "--bare", input.bare!, "--branch", input.branch!, "--plugin-state", input.pluginState!, "--agent", input.agent ?? "auto", "--intake", input.intake ?? "url", "--state-sync", input.stateSync ?? "off"])
}

const privateDisplays = ["shell", "gh argv", "provider", "auth log", "environment", "unavailable rule", "informational", "metrics"] as const
test.each(privateDisplays)("public printers omit arbitrary evidence text: %s", async shape => {
  const data = await healthyRoute(shape === "metrics" ? "light PR" : "URL off"), secret = "DisplaySecret73UnlabelledValue"
  const marker = `UNTRUSTED_DISPLAY_${secret}`
  if (["shell", "gh argv", "environment"].includes(shape)) data.events.splice(-4, 0, toolEvent("shell", { command: shape === "gh argv" ? `gh api -H 'Custom: ${marker}' repos/owner/repo` : `GH_TOKEN=${marker} AWS_SECRET_ACCESS_KEY=${marker} echo ${marker}` }, {}))
  if (shape === "provider") data.events.push({ type: "error", error: { message: `provider failed x-api-key ${marker}` }, part: {} } as unknown as typeof data.events[number])
  if (shape === "auth log") writeFileSync(data.input.hostlog, readFileSync(data.input.hostlog, "utf8") + `\nExpiredToken: authentication provider ${marker}\n`)
  if (shape === "unavailable rule") writeFileSync(data.input.audit, JSON.stringify({ ...auditRecord("unavailable", ["api", `?token=${marker}`]), rule: marker }) + "\n")
  if (shape === "informational") terminalNote(data.events, `Review posted; ${marker}; data=QWxhZGRpbjpvcGVuIHNlc2FtZQ9${secret}X4Q==`)
  if (shape === "metrics") {
    const db = new Database(data.input.db!), child = readDescendants(data.input.db!, "ses_smoke")[0]
    seedMessage(db, "metrics_secret", child.id, 999, { type: "tool", tool: marker, callID: "call_metricsSecret", state: { status: "completed", input: {}, output: "" } })
    db.close()
    writeFileSync(join(dirname(data.input.fixture), "agent-wall-clock.json"), JSON.stringify({ seconds: 1 }))
  }
  saveTrace(data.input, data.events)
  const output = checkerCLI(data.input), stdout = output.stdout.toString(), stderr = output.stderr.toString()
  expect(stdout).not.toContain(secret)
  expect(stderr).not.toContain(secret)
  expect(stdout).not.toContain("GH_TOKEN=")
  expect(stdout).not.toContain("gh api -H")
  expect(stdout).not.toContain("provider failed")
  expect(stdout).toContain("ses_smoke")
  expect(stdout).toContain("SMOKE_RESULT ")
  if (["shell", "gh argv", "environment"].includes(shape)) expect(stdout).toMatch(/call=call_\d+/)
  const metrics = join(dirname(data.input.fixture), "light-metrics.json")
  if (existsSync(metrics)) expect(readFileSync(metrics, "utf8")).not.toContain(secret)
  const result = JSON.parse(stdout.split("\n").find(line => line.startsWith("SMOKE_RESULT "))!.slice(13))
  expect(JSON.stringify(result)).not.toContain(secret)
})

test("argument and evidence failures do not echo arbitrary error or path text", () => {
  const secret = "DisplaySecret73UnlabelledValue"
  const output = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts"), secret, "owner", "repo", "8", "a".repeat(40), secret, secret, secret, "--unknown", secret])
  expect(output.exitCode).toBe(3)
  expect(output.stdout.toString()).not.toContain(secret)
  expect(output.stderr.toString()).not.toContain(secret)
  expect(publicOutput({ path: `https://user:${secret}@example.invalid/path` }).path).not.toContain(secret)
  expect(publicRows([{ check: "observation", status: "INFO", ok: true, code: 0, detail: secret }])[0].detail).not.toContain(secret)
})

async function publicSyncFixture(kind: string) {
  const data = await fixture(false, "url", "plain", kind === "failed" ? "failed" : "normal")
  data.input.stateSync = "on"
  const pushed = operation(data.events, "corvus_review_sync", "push")
  if (kind === "missing") data.events.splice(data.events.indexOf(pushed), 1)
  if (kind === "failed") pushed.part.state.output = JSON.stringify({ synced: false, reason: "fixture push unavailable", git_calls: 0 })
  if (kind === "order") {
    data.events.splice(data.events.indexOf(pushed), 1)
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_lock", "release")), 0, pushed)
  }
  if (kind === "mismatch") Object.assign(pushed.part.state.input, { branch: "other" })
  if (kind === "no commit") pushed.part.state.output = JSON.stringify({ ok: true, synced: true, reason: "unchanged" })
  saveTrace(data.input, data.events)
  return data
}

test.each([["missing", "call missing"], ["failed", "call failed"], ["order", "order violated"], ["mismatch", "result mismatch"], ["no commit", "result mismatch"]])("public sync causes identify %s", async (kind, category) => {
  const data = await publicSyncFixture(kind), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "sync.push")!
  expect(row.detail).toContain(`sync.push: ${category}`)
  expect(row.detail).toContain(`calls=${kind === "missing" ? 0 : 1}`)
  if (kind !== "missing") expect(row.detail).toMatch(/session=ses_smoke; call=call_\d+/)
  expect(row.detail).not.toContain("fixture push unavailable")
  if (kind === "failed") expect(row.detail).toContain("unavailable, recorded")
  if (["order", "mismatch"].includes(kind)) expect(row.detail).not.toContain("call failed")
  expect(row.detail).toStartWith(`sync.push: ${category}`)
})

async function blockedDeliveryFixture() {
  const data = await healthyRoute("URL off")
  const metadata = operation(data.events, "corvus_review_pr", "metadata")
  metadata.part.state.output = JSON.stringify({ ...JSON.parse(metadata.part.state.output), state: "OPEN" })
  writeFileSync(data.input.audit, readFileSync(data.input.audit, "utf8") + JSON.stringify(auditRecord("blocked", ["api", "--method", "POST", "repos/owner/repo/pulls/8/reviews"])) + "\n")
  saveTrace(data.input, data.events)
  return data
}

test("a blocked write-shaped call is not presented as just a writer dispatch denial", async () => {
  const data = await blockedDeliveryFixture(), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "writer denied")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toContain("write-shaped gh call blocked")
  expect(row.detail).toContain("blocked writes=1")
  expect(row.detail).toContain("denied dispatches=1")
  expect(row.detail).not.toContain("POST")
})

test("argument failure JSON uses an argument category without evidence text", () => {
  const call = Bun.spawnSync([process.execPath, resolve(import.meta.dirname, "../../scripts/check-review-artifacts.ts")])
  const result = JSON.parse(call.stdout.toString().split("\n").find(line => line.startsWith("SMOKE_RESULT "))!.slice(13))
  expect(call.exitCode).toBe(3)
  expect(result.checks[0]).toMatchObject({ check: "arguments", status: "FAIL", detail: "arguments: invalid arguments" })
})

async function publicCoverageFixture() {
  const data = await healthyRoute("URL off"), db = new Database(data.input.db!)
  db.run("insert into session_v2 (id, parent_id, agent, time_created) values (?, ?, ?, ?)", ["ses_detectorVisible", "ses_smoke", "pr-code-reviewer", 3])
  seedMessage(db, "detector_visible", "ses_detectorVisible", 0, { type: "tool", tool: "corvus_review_pr", callID: "call_detectorVisible", state: { status: "completed",
    input: { op: "diff", owner: "owner", name: "repo", pr: 8 }, output: JSON.stringify({ ok: true, oversized: false, text: "diff --git a/x b/x\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+line\n" }) } })
  db.close()
  return data
}

test("public coverage includes aggregate visibility, descendant union and inspectable session counts without paths", async () => {
  const data = await publicCoverageFixture(), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "child tool evidence")!
  expect(row.detail).toContain("produced by tools=1; model-visible inline=1; recovered by a later read=0; covered=1/1; descendant union=1/1; gap=none")
  for (const id of ["ses_detector_0", "ses_detector_1"]) expect(row.detail).toContain(`session=${id}: produced=1; inline=1; recovered=0; covered=1`)
  for (const id of ["ses_gatherer", "ses_detectorVisible"]) expect(row.detail).toContain(`session=${id}: produced=0; inline=0; recovered=0; covered=0`)
  expect(row.detail).not.toContain("diff --git")
  expect(row.detail).not.toContain("filename")
  expect(result.exitCode).toBe(0)
})

test.each(["pull", "push"])("duplicate sync %s calls cannot be publicly labelled established", async op => {
  const data = await publicSyncFixture("healthy"), source = operation(data.events, "corvus_review_sync", op)
  data.events.splice(data.events.indexOf(source) + 1, 0, toolEvent("corvus_review_sync", source.part.state.input, JSON.parse(source.part.state.output)))
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input), row = publicRows(result.rows).find(row => row.check === `sync.${op}`)!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toContain(`sync.${op}: result mismatch; calls=2`)
  expect(row.detail).not.toContain(`sync.${op}: established`)
})

test.each(["sync metadata", "sync.push"])("%s reports its own result when metadata fails", async check => {
  const data = await publicSyncFixture("healthy")
  failMetadata(data)
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input), rows = publicRows(result.rows)
  expect(rows.find(row => row.check === check)?.status).toBe("PASS")
  expect(rows.find(row => row.check === "metadata")?.status).toBe("FAIL")
  expect(rows.find(row => row.check === "artifacts")).toMatchObject({ status: "FAIL", detail: expect.stringContaining("metadata: unrecorded") })
})

test.each(["audit", "release"])("non-post delivery reports missing %s proof rather than inventing a dispatch failure", async kind => {
  const data = await fixture(false, "url", "plain", "disabled", "not-exposed")
  if (kind === "audit") writeFileSync(data.input.audit, readFileSync(data.input.audit, "utf8") + JSON.stringify(auditRecord("unavailable", ["pr", "view", "8"])) + "\n")
  else {
    const released = operation(data.events, "corvus_review_lock", "release")
    data.events.splice(data.events.indexOf(released), 1)
  }
  saveTrace(data.input, data.events)
  const result = await checkReviewArtifacts(data.input), row = publicRows(result.rows).find(row => row.check === "writer denied")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toContain(kind === "audit" ? "delivery audit evidence unavailable" : "writer unavailability proof incomplete")
  expect(row.detail).not.toContain("ordered denial missing")
  expect(row.detail).not.toContain("writer dispatch denied")
})

async function categoryCorrectionFixture(kind: string) {
  const data = await publicSyncFixture("healthy")
  if (kind === "dependency") {
    const history = traceTools(data.events).find(event => event.part.tool === "corvus_review_verdict"
      && !Object.hasOwn(event.part.state.input, "headSha") && !Object.hasOwn(event.part.state.input, "code_head"))!
    history.part.state.output = JSON.stringify({ ok: false, reason: "history-unavailable" })
  } else if (["metadata", "files", "resolve", "acquire", "release"].includes(kind)) {
    const tool = ["metadata", "files"].includes(kind) ? "corvus_review_pr" : kind === "resolve" ? "corvus_review_sync" : "corvus_review_lock"
    const missing = operation(data.events, tool, kind)
    data.events.splice(data.events.indexOf(missing), 1)
  } else if (kind === "resolve order") {
    const files = operation(data.events, "corvus_review_pr", "files")
    data.events.splice(data.events.indexOf(files), 1)
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_sync", "resolve")) + 1, 0, files)
  } else if (kind === "pull order") {
    const pulled = operation(data.events, "corvus_review_sync", "pull")
    data.events.splice(data.events.indexOf(pulled), 1)
    data.events.splice(data.events.indexOf(operation(data.events, "corvus_review_lock", "acquire")) + 1, 0, pulled)
  } else if (kind.startsWith("failed ")) {
    const call = operation(data.events, "corvus_review_lock", kind.slice(7))
    call.part.state.output = JSON.stringify({ ok: false, reason: "lock-unavailable" })
  }
  saveTrace(data.input, data.events)
  return data
}

test("dependency-only failures lead with the dependency category and preserve the established own result", async () => {
  const data = await categoryCorrectionFixture("dependency"), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "continuation note")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toStartWith("continuation note: dependency failed; own result: established")
  expect(row.detail).toContain("R0 verdict: unrecorded")
})

test.each(["metadata", "files", "resolve", "acquire"])("resolve reports absent %s calls without claiming reversed order", async kind => {
  const data = await categoryCorrectionFixture(kind), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "sync.resolve")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toStartWith("sync.resolve: call missing")
  expect(row.detail).toContain(`missing calls=${kind}`)
  expect(row.detail).not.toContain("order violated")
})

test.each(["acquire", "release"])("missing lock %s is distinguished from an order violation across consumers", async kind => {
  const data = await categoryCorrectionFixture(kind), result = await checkReviewArtifacts(data.input)
  for (const check of ["lock released", "checkpoint writes", "input route", "verified facts tool", "metadata"]) {
    const row = publicRows(result.rows).find(row => row.check === check)!
    expect(row.status).toBe("FAIL")
    expect(row.detail).toStartWith(`${check}: call missing`)
    expect(row.detail).toContain(`missing calls=${kind}`)
    expect(row.detail).not.toContain("order violated")
  }
})

test.each(["resolve order", "pull order"])("present calls in the wrong sequence still report %s", async kind => {
  const data = await categoryCorrectionFixture(kind), result = await checkReviewArtifacts(data.input)
  const check = kind === "resolve order" ? "sync.resolve" : "sync.pull"
  expect(publicRows(result.rows).find(row => row.check === check)?.detail).toStartWith(`${check}: order violated`)
})

test.each(["failed acquire", "failed release"])("failed lock calls remain failures rather than absence: %s", async kind => {
  const data = await categoryCorrectionFixture(kind), result = await checkReviewArtifacts(data.input)
  const row = publicRows(result.rows).find(row => row.check === "lock released")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toStartWith("lock released: call failed")
  expect(row.detail).not.toContain("missing calls=")
})

test("light cleanup also identifies an absent release call", async () => {
  const data = await healthyRoute("light PR"), released = operation(data.events, "corvus_review_lock", "release")
  data.events.splice(data.events.indexOf(released), 1)
  saveTrace(data.input, data.events)
  const row = publicRows((await checkReviewArtifacts(data.input)).rows).find(row => row.check === "lock released")!
  expect(row.status).toBe("FAIL")
  expect(row.detail).toStartWith("lock released: call missing")
  expect(row.detail).toContain("missing calls=release")
})

function visibilityFixture(files: { filename: string; additions: number; deletions: number; has_patch: boolean; patch?: string }[] = [{ filename: "x", additions: 1, deletions: 0, has_patch: true, patch: "@@ -0,0 +1 @@\n+line\n" }]) {
  const { directory } = sessionFixture(), workspace = join(directory, "fixture"), outputRoot = join(directory, "xdg/data/opencode/tool-output")
  mkdirSync(workspace)
  mkdirSync(outputRoot, { recursive: true })
  const input = { ...auditInput(workspace), fixture: workspace }, spill = join(outputRoot, "tool_listing")
  writeFileSync(join(directory, "changed-files.json"), JSON.stringify(files.map(file => file.filename)))
  writeFileSync(spill, JSON.stringify({ ok: true, files, complete_pagination: true, missing_paths: [] }))
  const first = toolEvent("corvus_review_pr", { op: "files", owner: "owner", name: "repo", pr: 8, paginate: true }, {})
  first.part.state.output = `[showing 0 lines of 1; full output saved to ${spill}]`
  Object.assign(first.part.state, { metadata: { truncated: true, outputPath: spill } })
  const calls = [first]
  const later = (name: string, visible: string, path = spill, metadata?: object) => {
    const call = toolEvent(name, name === "read" ? { path } : { command: `inspect ${path}` }, {})
    call.part.state.output = visible
    if (metadata) Object.assign(call.part.state, { metadata })
    calls.push(call)
    return call
  }
  const score = () => childToolEvidence(input, [{ id: "ses_visible", agent: "pr-context-gatherer", parentID: "ses_smoke", parts: [], texts: [],
    tools: toolsFromEvents(calls).map(tool => ({ ...tool, parentID: "ses_visible" })) }])
  return { directory, input, spill, first, calls, later, score }
}

test("a relocated listing establishes production but not model-visible coverage", () => {
  const data = visibilityFixture(), result = data.score()
  expect(result).toMatchObject({ produced: 1, inline: 0, recovered: 0, covered: 0, row: { ok: false, code: 5 } })
  expect(result.row.detail).toContain("produced but not model-visible")
  expect(result.row.detail).toContain("model-visible=0")
})

test.each(["prefixed", "JSON", "repr", "page truncated"])("a later same-session %s result credits a complete patch", shape => {
  const data = visibilityFixture(), patch = "@@ -0,0 +1 @@\n+line\n"
  const visible = shape === "prefixed" || shape === "page truncated" ? patch.split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n")
    : shape === "JSON" ? JSON.stringify({ patch }) : `{'patch': '${patch.replaceAll("\n", "\\n")}'}`
  data.later("read", visible, data.spill, shape === "page truncated" ? { truncated: true } : undefined)
  expect(data.score()).toMatchObject({ produced: 1, inline: 0, recovered: 1, covered: 1, row: { ok: true } })
})

test.each(["names", "headers", "input only", "before producer", "other session"])("a later %s record cannot substitute for visible patch text", shape => {
  const data = visibilityFixture(), patch = "@@ -0,0 +1 @@\n+line\n"
  const call = data.later("read", shape === "names" || shape === "input only" ? "x" : shape === "headers" ? "@@ -0,0 +1 @@" : patch)
  if (shape === "input only") Object.assign(call.part.state.input, { patch })
  if (shape === "before producer") data.calls.unshift(data.calls.pop()!)
  if (shape === "other session") data.calls.pop()
  expect(data.score()).toMatchObject({ recovered: 0, covered: 0, row: { ok: false } })
})

test("a page-truncated JSON read credits only the complete individual patch before the cut", () => {
  const files = ["one", "two"].map(filename => ({ filename, additions: 1, deletions: 0, has_patch: true, patch: `@@ -0,0 +1 @@\n+${filename}\n` }))
  const data = visibilityFixture(files), bytes = readFileSync(data.spill, "utf8")
  data.later("read", "1: " + bytes.slice(0, bytes.indexOf("+two") + 2) + "... (line truncated to 2000 chars)", data.spill, { truncated: true })
  const result = data.score()
  expect(result).toMatchObject({ produced: 2, inline: 0, recovered: 1, covered: 1, row: { ok: false } })
  expect(result.sessions[0].witnesses.map(witness => witness.path)).toEqual(["one"])
})

test.each(["present", "absent"])("a shell tail preview links a %s second spill and a prefixed head read without joining split patches", leaf => {
  const files = Array.from({ length: 8 }, (_, index) => ({ filename: `file-${index}`, additions: 4, deletions: 0, has_patch: true,
    patch: `@@ -0,0 +1,4 @@\n+start-${index}\n+middle-${index}\n+later-${index}\n+end-${index}\n` }))
  const data = visibilityFixture(files), shellRoot = join(data.directory, "xdg/data/opencode/shell/hash"), spill = join(shellRoot, "sh_output.out")
  mkdirSync(shellRoot, { recursive: true })
  if (leaf === "present") writeFileSync(spill, "This file is linked but its contents are not evidence.")
  data.later("shell", files[4].patch.slice(files[4].patch.indexOf("+later")) + files.slice(5).map(file => `### ${file.filename}\n${file.patch}`).join("\n")
    + `\n[showing lines 312-1236 of 1236; full output saved to ${spill}]`, data.spill, { truncated: true })
  const head = files.slice(0, 4).map(file => `### ${file.filename}\n${file.patch}`).join("\n") + files[4].patch.slice(0, files[4].patch.indexOf("+later"))
  data.later("read", head.split("\n").map((line, index) => `${index + 1}: ${line}`).join("\n") + "\n[Output truncated. Continue reading with offset: 312]", spill, { truncated: true })
  const result = data.score()
  expect(result).toMatchObject({ produced: 8, recovered: 7, covered: 7, row: { ok: false } })
  expect(result.sessions[0].witnesses.map(witness => witness.path).sort()).toEqual(files.filter((_, index) => index !== 4).map(file => file.filename))
  expect(result.sessions[0].witnesses.filter(witness => witness.index === 1)).toHaveLength(3)
  expect(result.sessions[0].witnesses.filter(witness => witness.index === 2)).toHaveLength(4)
})

function shellLinkFixture(shape: string) {
  const data = visibilityFixture(), root = join(data.directory, "xdg/data/opencode/shell"), outside = join(data.directory, "outside-shell")
  mkdirSync(root, { recursive: true })
  mkdirSync(outside)
  let path = join(root, "absent.out")
  if (shape === "outside") path = join(outside, "absent.out")
  if (shape === "traversal") path = `${root}/../shell/absent.out`
  if (shape === "linked parent") { symlinkSync(outside, join(root, "linked")); path = join(root, "linked/absent.out") }
  if (shape === "linked leaf") { writeFileSync(join(outside, "target"), "not read"); path = join(root, "linked.out"); symlinkSync(join(outside, "target"), path) }
  if (shape === "control character") path = join(root, "cut\toutput")
  if (shape === "sensitive component") path = join(root, "auth.json")
  data.later("shell", `[showing 0 lines of 1; full output saved to ${path}]`, data.spill, { truncated: true })
  data.later("read", "1: ### x\n2: @@ -0,0 +1 @@\n3: +line\n4: ", path, { truncated: true })
  return data
}

test.each(["absent", "outside", "traversal", "linked parent", "linked leaf", "control character", "sensitive component"])("shell spill linking verifies the boundary without opening a %s path", shape => {
  const result = shellLinkFixture(shape).score()
  expect(result).toMatchObject({ produced: 1, recovered: shape === "absent" ? 1 : 0, covered: shape === "absent" ? 1 : 0, row: { ok: shape === "absent" } })
  expect(result.row.detail).toContain(`refused output paths=${shape === "absent" ? 0 : 1}`)
})

test("patch-validation statistics include parent records without changing the descendant coverage subject", () => {
  const data = visibilityFixture()
  data.first.part.state.output = readFileSync(data.spill, "utf8")
  Object.assign(data.first.part.state, { metadata: {} })
  const child = { id: "ses_visible", agent: "pr-context-gatherer", parentID: "ses_smoke", parts: [], texts: [], tools: toolsFromEvents(data.calls) }
  const parent = { id: "ses_smoke", agent: "corvus-review-auto", tools: toolsFromEvents([toolEvent("corvus_review_pr", { op: "files", paginate: true, owner: "owner", name: "repo", pr: 8 },
    { ok: true, complete_pagination: true, files: [{ filename: "x", additions: 2, deletions: 0, patch: "@@ -0,0 +1 @@\n+line\n" }] })]) }
  expect(childToolEvidence(data.input, [child], "", parent)).toMatchObject({ produced: 1, inline: 1, covered: 1, row: { ok: true },
    patchesChecked: 2, descendantPatchesChecked: 1, totalsMismatches: 1, descendantTotalsMismatches: 0 })
})

test.each(["auth file", "outside", "escaping link", "traversal", "database"])("relocated review output refuses an %s path before opening it", shape => {
  const data = visibilityFixture(), bytes = readFileSync(data.spill), root = dirname(data.spill)
  const target = shape === "auth file" ? join(data.directory, "xdg/data/opencode/auth.json")
    : shape === "outside" ? join(data.directory, "outside.json") : shape === "database" ? join(root, "opencode.db") : join(root, "linked")
  if (shape === "escaping link") symlinkSync(join(data.directory, "outside.json"), target)
  else if (shape !== "traversal") writeFileSync(target, bytes)
  if (shape === "escaping link") writeFileSync(join(data.directory, "outside.json"), bytes)
  Object.assign(data.first.part.state, { metadata: { truncated: true, outputPath: shape === "traversal" ? `${root}/../tool-output/tool_listing` : target } })
  const result = data.score()
  expect(result).toMatchObject({ produced: 0, recovered: 0, covered: 0, row: { ok: false } })
  expect(result.row.detail).toContain("refused output paths=1")
})

test.each([
  ["record", '{"filename":"image.png","has_patch":false}', true],
  ["length and totals", '{"filename":"image.png","patch_length":0,"additions":0,"deletions":0}', true],
  ["labelled list", '{"missing_patches":["image.png"]}', true],
  ["labelled line", "image.png has_patch:false", true],
  ["names", "image.png", false],
  ["group header", "has_patch=false count=1\nimage.png modified 0 0", false],
  ["unlabelled columns", "image.png\t0\t0\tmodified", false],
  ["script label", "image.png | BINARY", false],
  ["unrelated record", '{"files":[{"filename":"other","has_patch":false},{"filename":"image.png"}]}', false],
] as const)("zero-text visibility requires a same-record explicit indication: %s", (_shape, visible, credited) => {
  const data = visibilityFixture([{ filename: "image.png", additions: 0, deletions: 0, has_patch: false }])
  data.later("shell", visible)
  expect(data.score()).toMatchObject({ produced: 1, recovered: Number(credited), covered: Number(credited), row: { ok: credited } })
})
