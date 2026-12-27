import assert from "node:assert/strict"
import { Database } from "bun:sqlite"
import { mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join, relative } from "node:path"
import type { Inputs } from "../../../scripts/check-review-artifacts"
import { savedRoundOptions } from "../../../scripts/review-round-audit"
import { inspectDeliverySeal } from "../../review-delivery"
import { createPersistExecutor } from "../../review-persist"
import { acquire, release } from "../../review-lock"
import { computeHistory, computeRound } from "../../review-round-compute"
import { createHistoryProvider } from "../../review-history"
import { captureEvidence, type CaptureApi, type EvidenceOptions } from "../../review-evidence-ops"
import { createPrExecutor } from "../../review-pr"
import { runWorkspace } from "../../review-workspace"
import { fingerprintRepository } from "./review-repo-preservation"
import { createReviewer, done } from "./review-reviewer"
import { registerHooks } from "../../v2/register-hooks"
import { createFakeContext } from "../fake-context"
import { execFileSync } from "node:child_process"
import { freeze, measureFile, preview } from "../../review-payload"
import type { CandidateRequest } from "../../review-payload"
import { post } from "../../review-post"
import { parseRoundEntryName } from "../../review-storage-class"

type Value = Record<string, any>
type Fixture = { input: Inputs; root: string; events: Value[] }
let sequence = 0
const event = (name: string, input: Value, output: unknown): Value => ({ type: "tool_use", sessionID: "ses_smoke", part: {
  type: "tool", tool: name, callID: `saved-${++sequence}`, state: { status: "completed", input, output: JSON.stringify(output) },
} })
const args = (item: Value): Value => item.part?.state?.input ?? {}
const output = (item: Value): Value => JSON.parse(item.part.state.output)

/** Every planned unit is reviewed by its own stored child session through the real brief, evidence and report operations. `first` changes the first unit's `done`. */
export async function reviewUnits(db: Database, options: EvidenceOptions, captured: { evidence_id: string; capture: string | null; staged_capture?: string | null }, dispatch: Value[], first: Value = {}): Promise<Value[]> {
  const fake = createFakeContext(options.cwd!), issued: Value[] = []
  await registerHooks(fake.ctx)
  const run = async (tool: string, args: Value, agent: string, session: string, id: string) => {
    const text = await createPrExecutor({ ...options, sessionId: session, agent, callId: id })(args), seq = ++sequence
    db.run("insert into session_message values (?, ?, 'assistant', ?, ?, ?, ?)", [`saved-message-${seq}`, session, seq, seq, seq,
      JSON.stringify({ content: [{ type: "tool", name: tool, id, state: { status: "completed", input: args, content: [{ type: "text", text }] } }] })])
    return text
  }
  for (const capture of [captured.capture, captured.staged_capture].filter(Boolean)) for (let cursor: string | undefined, page: Value = {}; !page.complete; cursor = page.next) {
    page = JSON.parse(await run("corvus_review_pr", { op: "inventory", capture, ...(cursor ? { cursor } : {}) }, "pr-context-gatherer", "ses_gatherer", `inventory-${++sequence}`))
    assert(page.ok, JSON.stringify(page))
  }
  for (const [index, { unit, agent, prompt }] of dispatch.entries()) {
    const session = `ses_detector_${index}`
    db.run("insert into session_v2 values (?, 'ses_smoke', ?, ?)", [session, agent, ++sequence])
    const { read, report } = createReviewer(fake, (tool, args, ...caller) => run(tool, args, ...caller), captured.evidence_id)(unit, session, agent)
    await read()
    const finished = await report({ done: { ...done, ...(index ? {} : first) } })
    assert(finished.ok, JSON.stringify(finished))
    issued.push(event("subagent", { agent, prompt }, { sessionID: session, status: "completed" }))
  }
  return issued
}

async function liveCoverage(data: Fixture, runId: string, presentationOnly = false, first: Value = {}) {
  const { input, events, root } = data, work = dirname(input.fixture), local = input.intake === "local"
  const base = execFileSync("git", ["-C", input.fixture, "rev-parse", "main"], { encoding: "utf8" }).trim()
  const options: EvidenceOptions = { cwd: input.fixture, stateDirectory: input.fixture, gitExec: async (argv, options) => {
    assert(!argv.includes("fetch") && !argv.includes("push"), "network transport is forbidden")
    const result = Bun.spawnSync(["git", ...argv], { cwd: options.cwd, env: options.env, stdin: options.input })
    return { code: result.exitCode ?? 1, stdout: result.stdout, stderr: result.stderr.toString() }
  } }
  const api: CaptureApi = { heads: async () => ({ ok: true, head: input.head, base }), compare: async () => ({ ok: true, merge_base: base }),
    files: async () => { throw new Error("API patch fallback is forbidden") },
    commitReader: { header: async () => { throw new Error("API commit fallback is forbidden") },
      paths: async () => { throw new Error("API commit fallback is forbidden") } },
    context: { description: () => ({ body: "Review fixture changes." }), pull: async () => ({ ok: true, value: { body: "Review fixture changes.", closingIssuesReferences: [] } }),
      issue: async () => { throw new Error("Unexpected issue lookup") } } }
  const captureArgs = { op: "capture", runId, name: input.repo, ...(local ? { mode: "local" as const, base }
    : { owner: input.owner, pr: Number(input.pr), head_sha: input.head, base_sha: base }) }
  writeFileSync(join(work, "base-sha"), base + "\n")
  writeFileSync(join(work, "invoking-checkout-before.json"), JSON.stringify(fingerprintRepository(input.fixture)))
  const captured = await captureEvidence(captureArgs, options, api)
  assert(captured.ok, JSON.stringify(captured))
  assert(captured.capture, "Object-backed capture required")
  const workspaceArgs = { op: "acquire" as const, runId, evidence_id: captured.evidence_id, mode: "isolated" as const }
  const workspace = await runWorkspace(workspaceArgs, options)
  assert(workspace.ok, JSON.stringify(workspace))
  const issued = [event("corvus_review_pr", captureArgs, captured), event("corvus_review_worktree", workspaceArgs, workspace)]
  if (!presentationOnly) {
  const persist = createPersistExecutor(join(input.fixture, ".corvus"), { stateDirectory: input.fixture })
  const notesArgs = { op: "notes", evidence_id: captured.evidence_id, notes: [] }
  const notes = JSON.parse(await createPrExecutor({ ...options, agent: "corvus-review" })(notesArgs)); assert(notes.ok, JSON.stringify(notes))
  const planArgs = { op: "write_meta", reviewRoot: root, headSha: input.head, name: "unit-plan.yaml",
    meta: { evidence_id: captured.evidence_id, groups: {}, final: true } }
  const planResult = JSON.parse(persist(planArgs)); assert(planResult.ok)
  issued.push(event("corvus_review_pr", notesArgs, notes), event("corvus_review_persist", planArgs, planResult))
  const db = new Database(input.db!)
  issued.push(...await reviewUnits(db, options, captured, planResult.dispatch, first))
  db.close()
  }
  const at = events.findIndex(item => args(item).op === "acquire" && item.part?.tool === "corvus_review_lock")
  events.splice(at + 1, 0, ...issued)
  return async () => {
    const releaseArgs = { op: "release" as const, runId }, result = await runWorkspace(releaseArgs, options)
    assert(result.ok)
    writeFileSync(join(work, "invoking-checkout-after.json"), JSON.stringify(fingerprintRepository(input.fixture)))
    return event("corvus_review_worktree", releaseArgs, result)
  }
}

async function refuseApproval(args: Value, options: Parameters<typeof computeRound>[1]): Promise<Value> {
  const rejected = await computeRound(args, options)
  assert(!rejected.ok && rejected.reason === "approval-not-justified", JSON.stringify(rejected))
  return event("corvus_review_verdict", { op: "compute", ...args }, rejected)
}

export async function installSavedRound(data: Fixture, settings: { live?: boolean; degraded?: boolean; recovered?: boolean; revision?: boolean;
  reuse?: boolean; posted?: boolean; edit?: boolean; lightGap?: boolean; seeded?: boolean; candidate?: CandidateRequest; reported?: Map<string, { finding: Value }[]>;
  editDisclosure?: boolean; editNote?: string; rejectedRevision?: "event-action-mismatch" | "revision-gains-identities"; staleRevision?: boolean;
  refused?: "fresh" | "revision"; keepLock?: boolean; keepCoverage?: boolean; scope?: "full" | "delta"; deltaBase?: string; done?: Value } = {}) {
  const { input, root, events } = data, local = input.intake === "local", namespace = relative(input.fixture, root), runId = "run-1"
  const options = { ...savedRoundOptions(input), stateDirectory: input.fixture, caller: "corvus-review-auto",
    ...(settings.candidate ? { decisionSource: () => ({ ok: true as const, aliases: [], ...(settings.candidate!.body.includes("Origin: ") ? { claims: new Map([["logic-standards-plain-std-001", []]]), rated: { "logic-standards-plain-std-001": settings.refused === "fresh" ? 4 : 3 } } : {}), reported: settings.reported }) as never } : {}), // These cases test presentation, not decisions.
    historyProvider: createHistoryProvider(local ? undefined : { ok: true, author: "reviewer", reviews: settings.lightGap ? [{ id: 1, user: "reviewer",
      state: "COMMENTED", commit_id: input.head, submitted_at: "2026-12-22T00:00:00Z", html_url: "https://github.com/owner/repo/pull/8#pullrequestreview-1",
      body: `<!-- corvus-review v2 path=${namespace} head=${input.head} round=1 -->\nLight review` }] : [], api_calls: 1 }) }
  const identity = local ? { name: input.repo, pr: null, branch: input.branch! } : { owner: input.owner, name: input.repo, pr: Number(input.pr) }
  const cache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(dirname(input.fixture), "xdg/cache")
  try {
    for (const name of ["REVIEW_DOCUMENT.md", "meta.yaml", "verdict.yaml"]) rmSync(join(root, input.head, name), { force: true })
    const locked = acquire({ reviewRoot: root, runId }, options)
    assert(locked.ok, JSON.stringify(locked))
    const finishCoverage = settings.live ? await liveCoverage(data, runId, false, settings.done) : undefined
    const persist = createPersistExecutor(options.reviewStateRoot, options)
    const call = (value: Value) => {
      const result = JSON.parse(persist({ ...value, reviewRoot: namespace }))
      assert(result.ok, JSON.stringify(result))
      return event("corvus_review_persist", { ...value, reviewRoot: namespace }, result)
    }
    const historyArgs = { op: "compute", intent: "history", reviewRoot: namespace, ...identity, config: {}, runId }
    const { op: ignored, ...historyInput } = historyArgs
    const history = await computeHistory(historyInput, options)
    assert(history.ok, JSON.stringify(history))
    const savedCandidate = events.find(item => item.part?.tool === "corvus_review_persist" && args(item).op === "write_candidate")
    const candidate: CandidateRequest = settings.candidate ? structuredClone(settings.candidate) : savedCandidate ? structuredClone(args(savedCandidate).candidate) : {
      commit_id: input.head, event: "COMMENT", body: `<!-- corvus-review v2 path=${namespace} head=${input.head} round=${history.round} -->\nSmoke review`, comments: [],
    }
    candidate.body = candidate.body.replace(/round=\d+/, `round=${history.round}`)
    const written = call({ op: "write_candidate", candidate })
    const captured = events.find(item => item.part?.tool === "corvus_review_pr" && args(item).op === "capture")
    const computeArgs = { reviewRoot: namespace, ...identity, config: {}, intent: "fresh" as const, runId, code_head: input.head,
      evidence: captured ? { evidence_id: output(captured).evidence_id } : { unavailable: "repository-unavailable" }, scope: settings.scope ?? "full",
      ...(settings.scope === "delta" ? { delta_base: settings.deltaBase ?? history.delta_base ?? undefined } : {}) }
    const refused = settings.refused !== "fresh" ? [] : [call({ op: "write_candidate", candidate: { ...candidate, event: "APPROVE" } }), await refuseApproval(computeArgs, options), call({ op: "write_candidate", candidate })]
    const computed = await computeRound(computeArgs, options)
    assert(computed.ok, JSON.stringify(computed))
    const sealed = [...refused, event("corvus_review_verdict", { op: "compute", ...computeArgs }, computed)]
    if (settings.recovered) sealed.push(event("corvus_review_verdict", { op: "compute", ...computeArgs }, await computeRound(computeArgs, options)))
    if (settings.staleRevision) {
      const args = { reviewRoot: namespace, ...identity, config: {}, intent: "revision" as const, runId, code_head: input.head,
        round: computed.round, base_generation: "11111111-1111-4111-8111-111111111111" }
      const rejected = await computeRound(args, options)
      assert(!rejected.ok && rejected.reason === "stale-generation", JSON.stringify(rejected))
      sealed.push(event("corvus_review_verdict", { op: "compute", ...args }, rejected))
    }
    let final: Awaited<ReturnType<typeof computeRound>> = computed
    if (settings.revision || settings.reuse) {
      if (!settings.reuse) candidate.body += "\nPresentation clarification."
      const revised: Value[] = []
      if (settings.seeded) {
        const started = call({ op: "begin", target: "candidate", ...identity, code_head: input.head,
          base: { round: computed.round, generation_id: computed.generation_id } })
        const staging_id = output(started).staging_id
        revised.push(started, call({ op: "append", staging_id, field: "body", text: candidate.body, part: 0, parts: 1 }),
          call({ op: "finalize", staging_id, expected_comments: candidate.comments.length }))
      } else revised.push(call({ op: "write_candidate", candidate }))
      const revisionArgs = { reviewRoot: namespace, ...identity, config: {}, intent: "revision" as const, runId, code_head: input.head,
        round: computed.round, base_generation: computed.generation_id }
      if (settings.refused === "revision") {
        candidate.body = candidate.body.replace("**minor**", "**critical**")
        revised.push(call({ op: "write_candidate", candidate }), await refuseApproval(revisionArgs, options), call({ op: "write_candidate", candidate: Object.assign(candidate, { event: "COMMENT" }) }))
      }
      final = await computeRound(revisionArgs, options)
      assert(final.ok, JSON.stringify(final))
      sealed.push(...revised, event("corvus_review_verdict", { op: "compute", ...revisionArgs }, final))
    }
    if (settings.edit) {
      if (settings.rejectedRevision === "revision-gains-identities") candidate.body += "\n**major** (standards/correctness, logic-standards-plain-std-099): Added identity."
      else candidate.event = "REQUEST_CHANGES"
      if (settings.editDisclosure !== false) candidate.body += "\nReview limits: saved round reflects the review before this edit"
      sealed.push(call({ op: "write_candidate", candidate }))
      if (settings.rejectedRevision) {
        const revisionArgs = { reviewRoot: namespace, ...identity, config: {},
          intent: "revision" as const, runId, code_head: input.head, round: final.round, base_generation: final.generation_id }
        const rejected = await computeRound(revisionArgs, options)
        assert(!rejected.ok && rejected.reason === settings.rejectedRevision, JSON.stringify(rejected))
        sealed.push(event("corvus_review_verdict", { op: "compute", ...revisionArgs }, rejected))
      }
    }
    const payload: Value[] = []
    const action = events.find(item => item.part?.tool === "corvus_review_persist" && args(item).op === "write_meta"
      && args(item).name === "review-action.yaml" && args(item).meta?.rails_applied?.includes("writer_capability_not_exposed"))
    if (!local) {
      const candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
      const payloadOptions = { ...options, storageClass: "full" as const,
        sealStatus: (path: string, value: CandidateRequest, sha256: string) => inspectDeliverySeal(path, value, sha256, options) }
      const measured = measureFile(candidatePath, payloadOptions)
      payload.push(event("corvus_review_payload", { op: "measure", candidatePath }, measured))
      if (!action) {
      const frozen = freeze(candidatePath, artifactPath, payloadOptions)
      assert(frozen.ok, JSON.stringify(frozen))
      payload.push(event("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, frozen),
        event("corvus_review_payload", { op: "preview", artifactPath, expectedSha256: frozen.sha256 }, preview(artifactPath, frozen.sha256, payloadOptions)))
      payload.push({ type: "text", sessionID: "ses_smoke", part: { text: JSON.stringify({ decision: "auto_post", digest: frozen.sha256,
        code_head: input.head, event: candidate.event, edits: [], rerun_scope: [] }) } })
      if (settings.posted) {
        const postArgs = { artifactPath, expectedSha256: frozen.sha256, repo: { owner: input.owner, name: input.repo }, prNumber: Number(input.pr),
          headSha: input.head, event: candidate.event }
        const result = await post(postArgs, { ...payloadOptions, exec: async argv => {
          if (argv[3] === "POST") {
            assert.equal(readFileSync(argv[argv.indexOf("--input") + 1], "utf8"), readFileSync(artifactPath, "utf8"))
            const record = { outcome: "posted", review_url: `https://github.com/${input.owner}/${input.repo}/pull/${input.pr}#pullrequestreview-9`, sha256: frozen.sha256 }
            writeFileSync(join(dirname(input.fixture), "post-transport.json"), JSON.stringify(record))
            return { code: 0, stdout: JSON.stringify({ html_url: record.review_url }), stderr: "" }
          }
          const value = argv.some(value => value.includes("/commits/")) ? [{ sha: input.head, parents: [], commit: { message: "Product change" }, files: [] }]
            : { head: { sha: input.head } }
          return { code: 0, stdout: JSON.stringify(value), stderr: "" }
        } })
        assert.equal(result.outcome, "posted")
        payload.push(event("corvus_review_post", postArgs, result))
      }
      }
    }
    if (action) payload.push(action)
    const delivery = call({ op: "write_delivery", ...identity, runId, code_head: input.head, round: final.round, generation_id: final.generation_id,
      delivery: { status: local ? "local-only-final" : settings.posted ? "posted" : "synthesized",
        reason: (settings.edit ? settings.editNote ?? "Delivered review differs from saved round after in-session action edit. " : "") + final.delivery_summary,
        recoverable: true, posted: settings.posted ?? false,
        review_url: settings.posted ? `https://github.com/${input.owner}/${input.repo}/pull/${input.pr}#pullrequestreview-9` : null,
        posted_at: settings.posted ? "2026-12-22T00:00:00Z" : null, artifact_sha256: !local && !action ? output(payload.find(item => args(item).op === "freeze")!).sha256 : null,
        history: { source: local ? "local" : "fetched", authenticated_author: local ? null : "reviewer" } } })
    const writer = events.find(item => ["subagent", "task"].includes(item.part?.tool) && (args(item).agent ?? args(item).subagent_type) === "pr-comment-writer")
    const historyEvent = event("corvus_review_verdict", historyArgs, history)
    const retained = events.filter(item => {
      if (item.type === "text") {
        try { if (JSON.parse(item.part.text).decision) return false } catch {}
      }
      if (item.part?.tool === "corvus_review_verdict" || item.part?.tool === "corvus_review_payload" || item === writer || item === action) return false
      if (item.part?.tool !== "corvus_review_persist") return true
      return !["document-session"].includes(args(item).staging_id) && args(item).target !== "document"
        && !(args(item).op === "write_meta" && !args(item).name) && args(item).op !== "write_candidate"
    })
    const lockIndex = retained.findIndex(item => item.part?.tool === "corvus_review_lock" && args(item).op === "acquire")
    retained.splice(lockIndex + 1, 0, historyEvent)
    const releaseIndex = retained.findIndex(item => item.part?.tool === "corvus_review_worktree" && args(item).op === "release"
      || item.part?.tool === "corvus_review_lock" && args(item).op === "release")
    retained.splice(releaseIndex, 0, written, ...sealed, ...payload, ...(writer ? [writer] : []), delivery)
    if (finishCoverage && !settings.keepCoverage) retained.splice(retained.findIndex(item => item.part?.tool === "corvus_review_lock" && args(item).op === "release"), 0, await finishCoverage())
    events.splice(0, events.length, ...retained)
    if (!settings.keepLock) {
      const released = release({ reviewRoot: root, runId, mode: "delete" }, options)
      assert(released.ok, JSON.stringify(released))
    }
    mkdirSync(join(dirname(input.fixture), "publication-receipts"), { recursive: true })
    return { computed: final, history, candidate, options, releaseCoverage: async () => {
      const prior = process.env.XDG_CACHE_HOME
      process.env.XDG_CACHE_HOME = join(dirname(input.fixture), "xdg/cache")
      try { if (settings.keepCoverage) await finishCoverage?.() }
      finally { if (prior === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = prior }
    } }
  } finally { if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache }
}

export function fixturePayloadOptions(data: Fixture) {
  const options = savedRoundOptions(data.input)
  return { ...options, storageClass: "full" as const,
    sealStatus: (path: string, candidate: CandidateRequest, sha256: string) => inspectDeliverySeal(path, candidate, sha256, options) }
}

/** Releases the run's evidence and records the call before the lock release. */
export async function releaseEvidence({ input, events }: Fixture, runId: string) {
  const releaseArgs = { op: "release" as const, runId }, released = await runWorkspace(releaseArgs, { cwd: input.fixture, stateDirectory: input.fixture })
  assert(released.ok && "state" in released && released.state === "released", JSON.stringify(released))
  events.splice(events.findIndex(item => item.part?.tool === "corvus_review_lock" && args(item).op === "release"), 0, event("corvus_review_worktree", releaseArgs, released))
}

export async function resealPresentedRound(data: Fixture, candidate: CandidateRequest) {
  const stages = new Set(data.events.filter(item => args(item).op === "begin" && args(item).target === "candidate").map(item => output(item).staging_id))
  data.events.splice(0, data.events.length, ...data.events.filter(item => !stages.has(args(item).staging_id)
    && !(args(item).op === "begin" && args(item).target === "candidate")))
  for (const name of readdirSync(join(data.root, data.input.head))) if (parseRoundEntryName(name)) rmSync(join(data.root, data.input.head, name), { recursive: true })
  rmSync(join(dirname(data.input.fixture), "publication-receipts"), { recursive: true, force: true })
  rmSync(join(data.root, "attempts.json"), { force: true })
  const saved = await installSavedRound(data, { candidate }), cache = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(dirname(data.input.fixture), "xdg/cache")
  try { await releaseEvidence(data, "run-1") } finally { if (cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = cache }
  return saved
}

export async function installResumedRound(data: Fixture, explicitRecovery = false, omitEvidence = false, refused = false) {
  const { input, root, events } = data, namespace = relative(input.fixture, root), runId = "resume-1"
  const options = { ...savedRoundOptions(input), stateDirectory: input.fixture, caller: "corvus-review-auto",
    historyProvider: createHistoryProvider({ ok: true, author: "reviewer", reviews: [], api_calls: 1 }) }
  const identity = { owner: input.owner, name: input.repo, pr: Number(input.pr) }, previous = process.env.XDG_CACHE_HOME
  process.env.XDG_CACHE_HOME = join(dirname(input.fixture), "xdg/cache")
  try {
    assert(acquire({ reviewRoot: root, runId }, options).ok)
    const cleanup = await liveCoverage(data, runId, true), persist = createPersistExecutor(options.reviewStateRoot, options)
    const call = (value: Value) => {
      const result = JSON.parse(persist({ ...value, reviewRoot: namespace }))
      assert(result.ok, JSON.stringify(result))
      return event("corvus_review_persist", { ...value, reviewRoot: namespace }, result)
    }
    const historyArgs = { reviewRoot: namespace, ...identity, intent: "history" as const, config: {}, runId }
    const history = await computeHistory(historyArgs, options)
    const captured = events.find(item => args(item).op === "capture")!
    const select = { ...identity, code_head: input.head }
    const readDelivery = call({ op: "read_delivery", ...select })
    const indexed = call({ op: "read_generation", ...select, ...(omitEvidence ? {} : { evidence_id: output(captured).evidence_id }) })
    const index = output(indexed), reads = [readDelivery, indexed]
    for (const value of index.strings) for (let part = 0; part < value.parts; part++) {
      const comment = /^comments\[(\d+)\]\.(path|body)$/.exec(value.id)
      reads.push(call({ op: "read_generation", ...select, round: index.round, generation_id: index.generation_id,
        field: comment ? comment[2] : value.id, ...(comment ? { comment: Number(comment[1]) } : {}), part }))
    }
    reads.push(call({ op: "read_facts" }))
    const started = call({ op: "begin", target: "candidate", ...select, base: { round: index.round, generation_id: index.generation_id } })
    const body = reads.filter(item => args(item).field === "body" && args(item).comment === undefined).map(item => output(item).text).join("").replace("**minor**", "**critical**") + "\nPresentation clarification."
    const staging_id = output(started).staging_id
    const candidateCalls = [started, call({ op: "append", staging_id, field: "body", text: body, part: 0, parts: 1 }),
      call({ op: "finalize", staging_id, expected_comments: index.comments })]
    const revisionArgs = { reviewRoot: namespace, ...select, intent: "revision" as const, config: {}, runId,
      round: index.round, base_generation: index.generation_id }
    if (refused) candidateCalls.push(await refuseApproval(revisionArgs, options), call({ op: "write_candidate", candidate: { ...JSON.parse(readFileSync(join(root, "candidate.json"), "utf8")), event: "COMMENT" } }))
    const computed = await computeRound(revisionArgs, options); assert(computed.ok, JSON.stringify(computed))
    const payloadOptions = fixturePayloadOptions(data), candidatePath = join(root, "candidate.json"), artifactPath = join(root, "post-request.json")
    const measured = measureFile(candidatePath, payloadOptions), frozen = freeze(candidatePath, artifactPath, payloadOptions); assert(frozen.ok)
    const candidate = JSON.parse(readFileSync(candidatePath, "utf8")) as CandidateRequest
    const payload = [event("corvus_review_payload", { op: "measure", candidatePath }, measured),
      event("corvus_review_payload", { op: "freeze", candidatePath, artifactPath }, frozen),
      event("corvus_review_payload", { op: "preview", artifactPath, expectedSha256: frozen.sha256 }, preview(artifactPath, frozen.sha256, payloadOptions)),
      { type: "text", sessionID: "ses_smoke", part: { text: JSON.stringify({ decision: "auto_post", digest: frozen.sha256, code_head: input.head,
        event: candidate.event, edits: [], rerun_scope: [] }) } }]
    const delivery = call({ op: "write_delivery", ...select, runId, round: computed.round, generation_id: computed.generation_id,
      delivery: { status: "synthesized", reason: computed.delivery_summary, recoverable: true, posted: false, review_url: null, posted_at: null,
        artifact_sha256: frozen.sha256, history: { source: "fetched", authenticated_author: "reviewer" } } })
    const writer = events.find(item => ["task", "subagent"].includes(item.part?.tool) && (args(item).agent ?? args(item).subagent_type) === "pr-comment-writer")
    const retained = events.filter(item => !(item.part?.tool === "corvus_review_verdict" || item.part?.tool === "corvus_review_payload" || item === writer)
      && !(item.part?.tool === "corvus_review_persist" && !["unit-plan.yaml"].includes(args(item).name))
      && !(item.part?.tool === "task" && args(item).subagent_type === "pr-context-gatherer")
      && !(item.type === "text" && item.part.text.startsWith("{\"decision\"")))
    const db = new Database(input.db!)
    db.run("delete from session_message where session_id = 'ses_gatherer'")
    db.run("delete from session_v2 where id = 'ses_gatherer'")
    db.close()
    for (const item of retained) if (item.part?.tool === "corvus_review_lock") args(item).runId = runId
    const lock = retained.findIndex(item => item.part?.tool === "corvus_review_lock" && args(item).op === "acquire")
    retained.splice(lock + 1, 0, event("corvus_review_verdict", { op: "compute", ...historyArgs }, history))
    const terminal = retained.findIndex(item => item.part?.tool === "corvus_review_lock" && args(item).op === "release")
    retained.splice(terminal, 0, ...reads, ...candidateCalls, event("corvus_review_verdict", { op: "compute", ...revisionArgs }, computed),
      ...payload, ...(writer ? [writer] : []), delivery, await cleanup())
    events.splice(0, events.length, ...retained)
    input.resumeSaved = explicitRecovery
    assert(release({ reviewRoot: root, runId, mode: "delete" }, options).ok)
    return { history, computed, index }
  } finally { if (previous === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previous }
}
