import * as nodeFs from "node:fs"
import { createHash } from "node:crypto"
import { resolve } from "node:path"
import { isDeepStrictEqual } from "node:util"
import yaml from "js-yaml"
import { read_document, read_facts, resolveReviewDirectory, ReviewDirectoryError, writeVerdictRecord, type PersistOptions } from "./review-persist"
import type { PrData, PrOptions, PrResult } from "./review-pr"
import { parseReviewMarker, reviews } from "./review-pr"
import { documentSnapshot as snapshot, identityFromRoot, invocationIdentity, matchesIdentity, parseReviewCheckpoint,
  reviewDocumentEvidence, isUnitPlan, VerdictError, type DocumentEvidence, type Identity, type LabelCounts, type UnitTuple, type VerdictCounts } from "./review-document-shape"
export { reviewDocumentError } from "./review-document-shape"
export type { LabelCounts, VerdictCounts } from "./review-document-shape"

export type VerdictInput = {
  reviewRoot: string
  headSha?: string
  code_head?: string
  owner?: string
  name?: string
  pr?: number | null
  branch?: string
  legacy_root?: string
  priorReviews?: PrResult<PrData["reviews"]>
  config: { max_nits?: number; max_minors?: number; [key: string]: unknown }
  forceDelta?: boolean
}
export type VerdictOptions = PersistOptions & { fs?: PersistOptions["fs"] & { readdirSync(path: string): string[] } }
export type HistoryVerdict = {
  ok: true; round: number; refuse_delta: boolean; refuse_reason?: string; missing_history: boolean
  history_source: "fetched" | "local" | "unavailable"
  history_diagnostic?: { reason: string; http_status?: number; api_calls: number }
}
export type DocumentVerdict = HistoryVerdict & {
  counts: VerdictCounts
  caps_applied: { max_nits: number; max_minors: number; totals: { minor: number; nitpick: number } }
  converged: boolean
  convergence_reason?: string
}
export type VerdictResult = HistoryVerdict | (DocumentVerdict & { persisted: string }) | { ok: false; reason: string }
type RecordValue = Record<string, unknown>
type Round = { round: number; head: string; evidence?: DocumentEvidence; time?: string; id?: number }
const record = (value: unknown): value is RecordValue => value !== null && typeof value === "object" && !Array.isArray(value)
const integer = (value: unknown, min = 0): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= min
const text = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0
const sha = (value: unknown): value is string => typeof value === "string" && value.length === 40 && /^[a-f0-9]{40}$/.test(value)
const fail = (reason: string): never => { throw new VerdictError(reason) }
const mapping = (value: unknown): RecordValue => record(value) ? value : fail("invalid-document")

/** Shared read-only preflight runs before either host fetches history and again
 * before compute reads it. Invocation identity, optional legacy identity and
 * contained directories plus numeric caps are the oracles. Any invalid input
 * rejects without API calls or writes; neither LOCAL nor forceDelta bypasses it.
 */
function preflight(args: ReturnType<typeof verdictArguments>, opts: VerdictOptions) {
  const identity = invocationIdentity(args.reviewRoot, args)
  const historyRoots = [{ root: args.reviewRoot, directory: historyDirectory(args.reviewRoot, opts) }]
  if (typeof args.legacy_root === "string") {
    const legacyIdentity = identityFromRoot(args.legacy_root)
    const { path: _path, ...expected } = identity
    if (!isDeepStrictEqual(legacyIdentity, expected)) return fail("invalid-review-identity")
    historyRoots.push({ root: args.legacy_root, directory: historyDirectory(args.legacy_root, opts) })
  }
  const nits = args.config.max_nits ?? 3, minors = args.config.max_minors ?? 6
  if (!integer(nits) || !integer(minors, 1)) return fail("invalid-config")
  return { identity, historyRoots, nits, minors }
}

/** Contained head directories and regular metadata leaves are checked before reads; every escape/error rejects, with no mkdir or bypass. */
function metadata(root: string, head: string, opts: VerdictOptions, name: "meta.yaml" | "verdict.yaml" = "meta.yaml"): RecordValue | undefined {
  const fs = opts.fs ?? nodeFs
  try {
    const directory = resolveReviewDirectory(`${root}/${head}`, opts.reviewStateRoot, fs, false).path
    const path = resolve(directory, name)
    const stat = fs.lstatSync(path)
    if (stat.isSymbolicLink() || !fs.statSync(path).isFile()) return fail("invalid-metadata-file")
    const bytes = fs.readFileSync(path), source = bytes.toString("utf8")
    if (!Buffer.from(source).equals(bytes)) return fail("invalid-metadata")
    return mapping(snapshot(yaml.load(source, { schema: yaml.JSON_SCHEMA })))
  } catch (error) {
    if ((record(error) && error.code === "ENOENT") || (error instanceof ReviewDirectoryError && error.reason === "not-found")) return undefined
    throw error
  }
}

/** Read parent-only <namespace>/<code_head>/unit-plan.yaml before the head verdict
 * write, checking contained head directories and regular non-symlink leaves first.
 * Invocation root takes precedence, then its identity-validated legacy namespace;
 * the first existing file is authoritative. Absent files alone skip this optional
 * check; malformed files fail closed, never fall through to a legacy plan.
 * Shared review-input.json is not read. No config or input head field bypasses it. */
function currentUnitPlan(roots: string[], head: string, opts: VerdictOptions): UnitTuple[] | undefined {
  const fs = opts.fs ?? nodeFs
  for (const root of roots) {
    try {
      const directory = resolveReviewDirectory(`${root}/${head}`, opts.reviewStateRoot, fs, false).path
      const path = resolve(directory, "unit-plan.yaml"), stat = fs.lstatSync(path)
      if (stat.isSymbolicLink() || !fs.statSync(path).isFile()) return fail("invalid-metadata-file")
      const bytes = fs.readFileSync(path), source = bytes.toString("utf8")
      if (!Buffer.from(source).equals(bytes)) return fail("invalid-unit-contributions")
      let plan: unknown
      try { plan = snapshot(yaml.load(source, { schema: yaml.JSON_SCHEMA })) } catch { return fail("invalid-unit-contributions") }
      if (!record(plan) || Object.keys(plan).length !== 1 || !isUnitPlan(plan.unit_plan)) return fail("invalid-unit-contributions")
      return plan.unit_plan
    } catch (error) {
      if ((record(error) && error.code === "ENOENT") || (error instanceof ReviewDirectoryError && error.reason === "not-found")) continue
      throw error
    }
  }
}
function loadEvidence(root: string, head: string, identity: Identity, opts: VerdictOptions, planRoots = [root]): DocumentEvidence {
  const result = read_document({ reviewRoot: root, headSha: head }, opts)
  if (!result.ok) return fail(result.reason)
  const fs = opts.fs ?? nodeFs
  let candidate: unknown
  let candidateSha256: string
  try {
    const directory = resolveReviewDirectory(`${root}/${head}`, opts.reviewStateRoot, fs, false).path
    const path = resolve(directory, "candidate.json"), stat = fs.lstatSync(path)
    if (stat.isSymbolicLink() || !fs.statSync(path).isFile()) return fail("invalid-candidate")
    const bytes = fs.readFileSync(path), source = bytes.toString("utf8")
    if (!Buffer.from(source).equals(bytes)) return fail("invalid-candidate")
    candidate = JSON.parse(source)
    candidateSha256 = createHash("sha256").update(bytes).digest("hex")
  } catch (error) {
    if (record(error) && error.code === "ENOENT") return fail("missing-candidate")
    return fail("invalid-candidate")
  }
  return reviewDocumentEvidence(parseReviewCheckpoint(result), head, identity, candidate, currentUnitPlan(planRoots, head, opts), candidateSha256)
}
const clean = (round: Round | undefined): boolean => !!round?.evidence?.full
  && ["blocker", "critical", "major"].every(label => round.evidence!.counts.total[label as keyof LabelCounts] === 0)

function verdictArguments(input: unknown): RecordValue & { reviewRoot: string; config: RecordValue } {
  const args = mapping(snapshot(input))
  if (Object.keys(args).some(key => !["reviewRoot", "headSha", "code_head", "owner", "name", "pr", "branch", "legacy_root", "priorReviews", "config", "forceDelta"].includes(key))
    || typeof args.reviewRoot !== "string" || !record(args.config)
    || (Object.hasOwn(args, "priorReviews") && !record(args.priorReviews))
    || (Object.hasOwn(args, "headSha") && !sha(args.headSha))
    || (Object.hasOwn(args, "code_head") && !sha(args.code_head))
    || (Object.hasOwn(args, "legacy_root") && typeof args.legacy_root !== "string")
    || (Object.hasOwn(args, "forceDelta") && typeof args.forceDelta !== "boolean")) return fail("invalid-arguments")
  return args as RecordValue & { reviewRoot: string; config: RecordValue }
}

function historyDirectory(root: string, opts: VerdictOptions): string | undefined {
  try { return resolveReviewDirectory(root, opts.reviewStateRoot, opts.fs ?? nodeFs, false).path }
  catch (error) { if (!(error instanceof ReviewDirectoryError) || error.reason !== "not-found") throw error }
}

/**
 * Policy: skill/corvus-review-extras/SKILL.md#convergence-and-continuation.
 * Identity-matching persisted documents/metadata, series knowledge and the complete
 * PR reviews result are the history oracle, read before any verdict write;
 * history-only calls never mutate state. Counts use presented candidate identities,
 * not control-document presentation fields, unit references or model totals.
 * Missing/contradictory history closes convergence and delta admission; invalid
 * current evidence returns an error.
 * Only the trusted invocation's forceDelta argument disables delta refusal, not
 * coverage, validation or posting rails. Config/prose cannot supply that override.
 * Local roots use the same persisted-history checks with a schema-empty complete
 * prior-review result instead of GitHub history; absent local history starts at
 * round 1. Missing/incomplete remote-shaped input still closes admission.
 * A metadata verdict_file pointer selects the tool-owned round; legacy metadata
 * supplies series_round only without that pointer. A broken pointer closes history
 * admission rather than falling back. Head computations persist their exact result
 * plus computed_at through the contained writer before success; write/readback
 * failure returns an error, never a successful unpersisted verdict.
 */
export function compute(input: VerdictInput, opts: VerdictOptions): VerdictResult {
  try {
    const args = verdictArguments(input)
    const root = args.reviewRoot, head = (args.code_head ?? args.headSha) as string | undefined, fs = opts.fs ?? nodeFs
    const { identity, historyRoots, nits, minors } = preflight(args, opts)
    const prior = record(args.priorReviews) ? args.priorReviews : { ok: false, reason: "history-unavailable", api_calls: 0 }
    const available = prior.ok === true && prior.complete_pagination === true && prior.complete_threads === true && Array.isArray(prior.reviews)
    const provenance: Pick<HistoryVerdict, "history_source" | "history_diagnostic"> = {
      history_source: identity.mode === "local" ? "local" : available ? "fetched" : "unavailable",
      ...(!available && identity.mode === "pr" ? { history_diagnostic: {
        reason: text(prior.reason) ? prior.reason : "incomplete-review-history",
        ...(integer(prior.http_status) ? { http_status: prior.http_status } : {}), api_calls: integer(prior.api_calls) ? prior.api_calls : 0,
      } } : {}),
    }
    let missing = prior.ok !== true || prior.complete_pagination !== true || prior.complete_threads !== true || !Array.isArray(prior.reviews)
    if (identity.mode === "local") {
      missing ||= [prior.reviews, prior.threads, prior.dispositions].some(items => !Array.isArray(items) || items.length !== 0)
    }
    let facts = read_facts({ reviewRoot: root }, opts)
    if (!facts.ok && facts.reason === "not-found" && typeof args.legacy_root === "string") facts = read_facts({ reviewRoot: args.legacy_root }, opts)
    if (!facts.ok && facts.reason !== "not-found") return fail(facts.reason)
    const factsMap = facts.ok ? mapping(facts.facts) : {}
    const rounds: Round[] = []
    const seenReviews = new Set<number>()
    for (const value of Array.isArray(prior.reviews) ? prior.reviews : []) {
      if (!record(value) || typeof value.body !== "string") { missing = true; continue }
      const first = value.body.split(/\r?\n/, 1)[0]
      const marker = parseReviewMarker(first)
      if (!marker) continue
      if (marker.path && identity.path && marker.path !== identity.path) { missing = true; continue }
      const reviewedHead = marker.head
      if (identity.mode === "local" || !integer(value.id, 1) || seenReviews.has(value.id) || (!marker.path && value.commit_id !== reviewedHead) || !sha(value.commit_id)
        || !text(value.submitted_at) || !Number.isFinite(Date.parse(value.submitted_at))
        || !text(value.html_url) || !value.html_url.startsWith(`https://github.com/${identity.owner}/${identity.repo}/pull/${identity.pr_number}#`)) {
        missing = true; continue
      }
      seenReviews.add(value.id)
      rounds.push({ round: marker.round ?? 0, head: reviewedHead, time: value.submitted_at, id: value.id })
    }
    rounds.sort((a, b) => Date.parse(a.time!) - Date.parse(b.time!) || a.id! - b.id!)
    rounds.forEach((round, index) => { if (round.round === 0) round.round = index + 1 })
    const local: Round[] = []
    for (const historyRoot of historyRoots) for (const candidate of historyRoot.directory ? fs.readdirSync(historyRoot.directory).filter(sha) : []) {
      const meta = metadata(historyRoot.root, candidate, opts)
      if (!meta) continue
      if (!matchesIdentity(meta, identity) || (meta.code_head ?? meta.head_sha) !== candidate || meta.schema_version !== 1) { missing = true; continue }
      try {
        const stored = Object.hasOwn(meta, "verdict_file")
          ? meta.verdict_file === "verdict.yaml" ? metadata(historyRoot.root, candidate, opts, "verdict.yaml") : undefined
          : undefined
        const round = Object.hasOwn(meta, "verdict_file") ? stored?.ok === true ? stored.round : undefined : meta.series_round
        if (!integer(round, 1)) { missing = true; continue }
        if (!local.some(item => item.head === candidate && item.evidence)) {
          const item: Round = { round, head: candidate }
          try {
            item.evidence = loadEvidence(historyRoot.root, candidate, identity, opts)
            if (mapping(item.evidence.document.synthesis_controls).series_round !== round) { item.evidence = undefined; missing = true }
          } catch (error) {
            if (!(error instanceof VerdictError) || error.message !== "missing-candidate") missing = true
          }
          const existing = local.find(value => value.head === candidate)
          if (existing) Object.assign(existing, item)
          else local.push(item)
        }
      } catch { missing = true }
    }
    for (const item of local) {
      const same = rounds.find(round => round.head === item.head)
      if (same) {
        if (same.round > item.round) missing = true
        same.round = item.round
        same.evidence = item.evidence
      } else rounds.push(item)
    }
    rounds.sort((a, b) => a.round - b.round)
    const resumed = head ? local.find(round => round.head === head) : undefined
    const apiResume = head ? rounds.find(round => round.head === head) : undefined
    const round = resumed?.round ?? apiResume?.round ?? (rounds.at(-1)?.round ?? 0) + 1
    if (!integer(round, 1)) return fail("invalid-history")
    const previous = rounds.find(item => item.round === round - 1)
    const currentRoot = historyRoots.find(item => item.directory && fs.readdirSync(item.directory).includes(head ?? ""))?.root ?? root
    const current = head ? loadEvidence(currentRoot, head, identity, opts, historyRoots.map(item => item.root)) : undefined
    if (current) {
      const indexed = rounds.find(item => item.head === head)
      if (indexed) indexed.evidence = current
    }
    // Candidate-backed evidence establishes the format boundary. Earlier foreign
    // heads retain round numbering, but cannot poison later complete history;
    // the first backed round and any gap within the backed suffix remain missing.
    const backed = [...rounds.filter(item => item.evidence).map(item => item.round), ...(current ? [round] : [])]
    const boundary = backed.length ? Math.min(...backed) : 1
    const active = rounds.filter(item => item.round >= boundary)
    if (active.some((item, index) => item.round !== boundary + index || !item.evidence)) missing = true
    if (Object.hasOwn(factsMap, "review_history")) {
      if (!Array.isArray(factsMap.review_history)) missing = true
      else for (const value of factsMap.review_history) {
        if (!record(value) || !matchesIdentity(value, identity) || !sha(value.code_head ?? value.head_sha) || !integer(value.series_round, 1)) { missing = true; continue }
        if (value.series_round < boundary) continue
        const same = rounds.find(item => item.head === (value.code_head ?? value.head_sha) && item.round === value.series_round)
        if (!same?.evidence) missing = true
      }
    }
    const currentControls = current ? mapping(current.document.synthesis_controls) : undefined
    const context = current ? mapping(current.document.review_context) : undefined
    const delta = !!context && record(context.delta) && context.delta.available === true
    if (currentControls && Object.hasOwn(currentControls, "series_round") && currentControls.series_round !== round) missing = true
    if (delta && !previous?.evidence) missing = true
    const pair = head ? [previous, { round, head, evidence: current }] : [rounds.at(-2), rounds.at(-1)]
    if ((round > 1 && !previous?.evidence?.full) || (round >= 3 && !pair[0]?.evidence?.full)) missing = true
    const zeroPair = pair.every(clean)
    const refuse = args.forceDelta !== true && (missing || (round >= 5 && zeroPair))
    const history: HistoryVerdict = { ok: true, round, refuse_delta: refuse, missing_history: missing, ...provenance,
      ...(refuse ? { refuse_reason: missing ? "Delta review refused — missing or inconsistent round history; run a fresh full review, restore evidence or request trusted force_delta."
        : "Delta review refused — round ≥5 has no major-or-higher findings in the last two rounds; recommend human review instead of another polish cycle." } : {}) }
    if (!current) return history
    const max_nits = delta && round >= 2 ? 0 : nits
    const totals = { minor: current.counts.total.minor, nitpick: current.counts.total.nitpick }
    if (totals.minor > minors || totals.nitpick > max_nits) return fail("presentation-caps-exceeded")
    const converged = !missing && zeroPair
    const result: DocumentVerdict = { ...history, counts: current.counts, caps_applied: { max_nits, max_minors: minors, totals }, converged,
      ...(!converged ? { convergence_reason: missing ? "missing-history" : !previous ? "no-previous-round"
        : !pair.every(item => item?.evidence?.full) ? "incomplete-coverage" : "major-or-higher-findings" } : {}) }
    const written = writeVerdictRecord({ reviewRoot: root, headSha: head!, verdict: { ...result, computed_at: new Date().toISOString() } }, opts)
    if (!written.ok) return fail(written.reason)
    return { ...result, persisted: written.path }
  } catch (error) {
    return { ok: false, reason: error instanceof ReviewDirectoryError ? error.reason : error instanceof VerdictError ? error.message : "invalid-document" }
  }
}

/**
 * Both hosts call this path after their host-identity fence. Validated invocation
 * identity (or the legacy namespace), never caller history, selects reviews().
 * Capture host cwd/exec options before calls; containment and identity are checked
 * before fetching, and the complete result is read before any verdict mutation.
 * LOCAL constructs schema-empty history without PR I/O. Failed/incomplete fetches
 * retain only a diagnostic, never caller or partial history: compute closes delta
 * admission/convergence, with only trusted forceDelta disabling delta refusal.
 * No caller/config flag disables fetching or the identity/marker checks.
 */
export function createVerdictExecutor(reviewStateRoot: string, options: Omit<VerdictOptions, "reviewStateRoot"> = {}, prOptions: PrOptions = {}): (input: unknown) => Promise<string> {
  const fetchOptions = { cwd: prOptions.cwd, exec: prOptions.exec, timeoutMs: prOptions.timeoutMs }
  return async input => {
    try {
      const value = mapping(snapshot(input)), { op, ...args } = value
      if (op !== "compute") return JSON.stringify({ ok: false, reason: "invalid-op" })
      const validated = verdictArguments(args)
      const { identity } = preflight(validated, { ...options, reviewStateRoot })
      const fetched: PrResult<PrData["reviews"]> = identity.mode === "local"
        ? { ok: true, reviews: [], threads: [], dispositions: [], complete_pagination: true, complete_threads: true, api_calls: 0 }
        : await reviews({ owner: identity.owner, name: identity.repo, pr: identity.pr_number }, fetchOptions)
      const priorReviews = fetched.ok && fetched.complete_pagination && fetched.complete_threads ? fetched
        : { ok: false as const, reason: fetched.ok ? "incomplete-review-history" : fetched.reason,
          ...(!fetched.ok && fetched.http_status !== undefined ? { http_status: fetched.http_status } : {}),
          api_calls: fetched.api_calls, complete_pagination: false as const }
      return JSON.stringify(compute({ ...validated, priorReviews } as VerdictInput, { ...options, reviewStateRoot }))
    } catch (error) {
      return JSON.stringify({ ok: false, reason: error instanceof ReviewDirectoryError ? error.reason : error instanceof VerdictError ? error.message : "invalid-arguments" })
    }
  }
}
